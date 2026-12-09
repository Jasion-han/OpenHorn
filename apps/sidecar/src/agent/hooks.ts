import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeChildEnv } from "./childEnv";

export type HookEventName = "PreToolUse" | "PostToolUse";

export interface HookRule {
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

export interface HooksConfig {
  PreToolUse?: HookRule[];
  PostToolUse?: HookRule[];
}

export interface PreToolHookResult {
  blocked: boolean;
  reason?: string;
}

export interface PostToolHookResult {
  additionalContext?: string;
}

const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MAX_HOOK_TIMEOUT_MS = 30_000;
const MAX_HOOK_OUTPUT_BYTES = 16 * 1024;
const MAX_ADDITIONAL_CONTEXT_CHARS = 2_000;

function resolveOpenHornHome(): string {
  return process.env.OPENHORN_HOME?.trim() || path.join(os.homedir(), ".openhorn");
}

function isValidRule(value: unknown): value is HookRule {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.command === "string" && rec.command.trim().length > 0;
}

async function readHooksFile(filePath: string): Promise<HooksConfig> {
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const rec = parsed as Record<string, unknown>;
    return {
      PreToolUse: Array.isArray(rec.PreToolUse) ? rec.PreToolUse.filter(isValidRule) : [],
      PostToolUse: Array.isArray(rec.PostToolUse) ? rec.PostToolUse.filter(isValidRule) : [],
    };
  } catch {
    return {};
  }
}

export async function loadHooksConfig(cwd: string): Promise<HooksConfig> {
  const userPath = path.join(resolveOpenHornHome(), "hooks.json");
  const projectPath = path.join(cwd, ".openhorn", "hooks.json");
  const [userCfg, projectCfg] = await Promise.all([
    readHooksFile(userPath),
    readHooksFile(projectPath),
  ]);
  return {
    PreToolUse: [...(userCfg.PreToolUse ?? []), ...(projectCfg.PreToolUse ?? [])],
    PostToolUse: [...(userCfg.PostToolUse ?? []), ...(projectCfg.PostToolUse ?? [])],
  };
}

export function matchesHookTool(matcher: string | undefined, toolName: string): boolean {
  const trimmed = matcher?.trim();
  if (!trimmed || trimmed === "*") return true;
  if (trimmed === toolName) return true;
  if (trimmed.includes("|") && !/[\\^$+?()[\]{}]/.test(trimmed)) {
    const parts = trimmed.split("|").map((s) => s.trim());
    return parts.includes(toolName);
  }
  try {
    return new RegExp(`^(?:${trimmed})$`).test(toolName);
  } catch {
    return trimmed === toolName;
  }
}

function runSingleHookCommand(
  rule: HookRule,
  payload: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false });
  }
  const timeoutMs = Math.min(
    MAX_HOOK_TIMEOUT_MS,
    Math.max(500, rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS),
  );
  return new Promise((resolve) => {
    const child = spawn(rule.command, [], {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: sanitizeChildEnv(process.env),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;

    const killGroup = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    };
    const onAbort = () => killGroup();
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutLen < MAX_HOOK_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stdoutLen);
        stdoutChunks.push(slice);
        stdoutLen += slice.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrLen < MAX_HOOK_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stderrLen);
        stderrChunks.push(slice);
        stderrLen += slice.length;
      }
    });
    child.once("error", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf-8").trim(),
        stderr: Buffer.concat(stderrChunks).toString("utf-8").trim(),
        timedOut,
      });
    });

    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      /* ignore broken pipe */
    }
  });
}

function parseHookJson(stdout: string): Record<string, unknown> | null {
  if (!stdout) return null;
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function runPreToolHooks(input: {
  config: HooksConfig;
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  signal?: AbortSignal;
}): Promise<PreToolHookResult> {
  const rules = (input.config.PreToolUse ?? []).filter((rule) =>
    matchesHookTool(rule.matcher, input.toolName),
  );
  for (const rule of rules) {
    if (input.signal?.aborted) return { blocked: false };
    const result = await runSingleHookCommand(
      rule,
      {
        hookEvent: "PreToolUse",
        hook_event_name: "PreToolUse",
        toolName: input.toolName,
        tool_name: input.toolName,
        toolInput: input.toolInput,
        tool_input: input.toolInput,
        cwd: input.cwd,
      },
      input.cwd,
      input.signal,
    );
    if (result.timedOut) continue;
    const json = parseHookJson(result.stdout);
    const decision = typeof json?.decision === "string" ? json.decision.toLowerCase() : "";
    if (decision === "block" || decision === "deny") {
      const reason =
        (typeof json?.reason === "string" && json.reason.trim()) ||
        result.stderr ||
        `Blocked by PreToolUse hook (${rule.command})`;
      return { blocked: true, reason };
    }
    if (result.exitCode === 2) {
      const reason =
        result.stderr || result.stdout || `Blocked by PreToolUse hook (${rule.command})`;
      return { blocked: true, reason };
    }
  }
  return { blocked: false };
}

export async function runPostToolHooks(input: {
  config: HooksConfig;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResult: string;
  cwd: string;
  signal?: AbortSignal;
}): Promise<PostToolHookResult> {
  const rules = (input.config.PostToolUse ?? []).filter((rule) =>
    matchesHookTool(rule.matcher, input.toolName),
  );
  const notes: string[] = [];
  for (const rule of rules) {
    if (input.signal?.aborted) break;
    const result = await runSingleHookCommand(
      rule,
      {
        hookEvent: "PostToolUse",
        hook_event_name: "PostToolUse",
        toolName: input.toolName,
        tool_name: input.toolName,
        toolInput: input.toolInput,
        tool_input: input.toolInput,
        toolResult: input.toolResult.slice(0, 8_000),
        tool_response: input.toolResult.slice(0, 8_000),
        cwd: input.cwd,
      },
      input.cwd,
      input.signal,
    );
    if (result.timedOut) continue;
    const json = parseHookJson(result.stdout);
    if (typeof json?.additionalContext === "string" && json.additionalContext.trim()) {
      notes.push(json.additionalContext.trim());
    }
  }
  if (notes.length === 0) return {};
  const combined = notes.join("\n");
  return {
    additionalContext:
      combined.length > MAX_ADDITIONAL_CONTEXT_CHARS
        ? `${combined.slice(0, MAX_ADDITIONAL_CONTEXT_CHARS)}…`
        : combined,
  };
}
