import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadHooksConfig, matchesHookTool, runPostToolHooks, runPreToolHooks } from "./hooks";

const tempDirs: string[] = [];
const prevHome = process.env.OPENHORN_HOME;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.OPENHORN_HOME;
  else process.env.OPENHORN_HOME = prevHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("hooks system", () => {
  test("matchesHookTool supports wildcards, pipes, exact names and regex", () => {
    expect(matchesHookTool(undefined, "Bash")).toBe(true);
    expect(matchesHookTool("*", "Read")).toBe(true);
    expect(matchesHookTool("Bash|bash", "bash")).toBe(true);
    expect(matchesHookTool("Bash|bash", "Read")).toBe(false);
    expect(matchesHookTool("Write|Edit", "Edit")).toBe(true);
    expect(matchesHookTool("mcp__.*", "mcp__fs__read")).toBe(true);
  });

  test("loadHooksConfig merges user and project hooks.json", async () => {
    const fakeHome = makeTempDir("openhorn-home-");
    const ws = makeTempDir("openhorn-ws-");
    process.env.OPENHORN_HOME = fakeHome;

    writeFileSync(
      path.join(fakeHome, "hooks.json"),
      JSON.stringify({ PreToolUse: [{ matcher: "Bash", command: "echo user" }] }),
    );
    mkdirSync(path.join(ws, ".openhorn"), { recursive: true });
    writeFileSync(
      path.join(ws, ".openhorn", "hooks.json"),
      JSON.stringify({
        PreToolUse: [{ matcher: "Write", command: "echo project" }],
        PostToolUse: [{ matcher: "*", command: "echo post" }],
      }),
    );

    const cfg = await loadHooksConfig(ws);
    expect(cfg.PreToolUse).toHaveLength(2);
    expect(cfg.PostToolUse).toHaveLength(1);
  });

  test("PreToolUse blocks when hook exits with code 2 or returns JSON block decision", async () => {
    const ws = makeTempDir("openhorn-hook-pre-");
    const exit2 = await runPreToolHooks({
      config: {
        PreToolUse: [{ matcher: "Bash", command: "echo 'policy denied' >&2; exit 2" }],
      },
      toolName: "Bash",
      toolInput: { command: "rm -rf ." },
      cwd: ws,
    });
    expect(exit2.blocked).toBe(true);
    expect(exit2.reason).toContain("policy denied");

    const jsonBlock = await runPreToolHooks({
      config: {
        PreToolUse: [
          {
            matcher: "Write",
            command: `printf '{"decision":"block","reason":"protected file"}'`,
          },
        ],
      },
      toolName: "Write",
      toolInput: { file_path: ".env" },
      cwd: ws,
    });
    expect(jsonBlock.blocked).toBe(true);
    expect(jsonBlock.reason).toBe("protected file");

    const allowed = await runPreToolHooks({
      config: {
        PreToolUse: [{ matcher: "Write", command: "exit 2" }],
      },
      toolName: "Read",
      toolInput: { file_path: "README.md" },
      cwd: ws,
    });
    expect(allowed.blocked).toBe(false);
  });

  test("PostToolUse passes payload via stdin and returns additionalContext", async () => {
    const ws = makeTempDir("openhorn-hook-post-");
    const res = await runPostToolHooks({
      config: {
        PostToolUse: [
          {
            matcher: "Edit",
            command: `printf '{"additionalContext":"lint reminder"}'`,
          },
        ],
      },
      toolName: "Edit",
      toolInput: { file_path: "a.ts" },
      toolResult: "File edited",
      cwd: ws,
    });
    expect(res.additionalContext).toBe("lint reminder");
  });
});
