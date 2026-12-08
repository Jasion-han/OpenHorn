import { describe, expect, test } from "bun:test";
import { buildSubagentUserPrompt, runClaudeSubagent, SUBAGENT_ALLOWED_TOOLS } from "./subagent";

describe("subagent tool", () => {
  test("buildSubagentUserPrompt combines task and optional context", () => {
    expect(buildSubagentUserPrompt("Find auth files")).toBe("Find auth files");
    expect(buildSubagentUserPrompt("Find auth files", "Focus on apps/server")).toContain(
      "Focus on apps/server",
    );
  });

  test("enforces read-only tool allow-list (never allows write, edit, bash or nested subagent)", () => {
    expect(SUBAGENT_ALLOWED_TOOLS.has("read_file")).toBe(true);
    expect(SUBAGENT_ALLOWED_TOOLS.has("grep")).toBe(true);
    expect(SUBAGENT_ALLOWED_TOOLS.has("glob")).toBe(true);
    expect(SUBAGENT_ALLOWED_TOOLS.has("list_dir")).toBe(true);
    expect(SUBAGENT_ALLOWED_TOOLS.has("write_file")).toBe(false);
    expect(SUBAGENT_ALLOWED_TOOLS.has("edit_file")).toBe(false);
    expect(SUBAGENT_ALLOWED_TOOLS.has("bash")).toBe(false);
    expect(SUBAGENT_ALLOWED_TOOLS.has("subagent")).toBe(false);
  });

  test("runClaudeSubagent executes read-only tools, denies disallowed tools, and aggregates usage", async () => {
    const calls: string[] = [];
    let round = 0;
    const fakeClient = {
      messages: {
        create: async () => {
          round++;
          if (round === 1) {
            return {
              stop_reason: "tool_use",
              usage: { input_tokens: 100, output_tokens: 25 },
              content: [
                { type: "tool_use", id: "t1", name: "read_file", input: { path: "README.md" } },
                { type: "tool_use", id: "t2", name: "bash", input: { command: "rm -rf ." } },
              ],
            };
          }
          return {
            stop_reason: "end_turn",
            usage: { input_tokens: 150, output_tokens: 40 },
            content: [{ type: "text", text: "Found README summary." }],
          };
        },
      },
    };

    const controller = new AbortController();
    const res = await runClaudeSubagent({
      task: "Summarize README",
      cwd: "/tmp/ws",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-6",
      signal: controller.signal,
      clientOverride: fakeClient as unknown as Parameters<
        typeof runClaudeSubagent
      >[0]["clientOverride"],
      executeReadOnlyTool: async (name) => {
        calls.push(name);
        return "# OpenHorn";
      },
    });

    expect(calls).toEqual(["read_file"]);
    expect(res.output).toBe("Found README summary.");
    expect(res.usage).toEqual({ promptTokens: 250, completionTokens: 65 });
  });
});
