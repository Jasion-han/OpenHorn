import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sanitizeChildEnv } from "./childEnv";

/**
 * Bridges enabled MCP servers into the pi-agent-core "direct" runtime so the
 * OpenAI-protocol path (and any non-Claude model) can call MCP tools too — the
 * Claude Agent SDK does this natively; here we do it by hand.
 *
 * Each MCP tool becomes an AgentTool whose `parameters` is the MCP tool's raw
 * JSON Schema. pi-ai validates raw JSON-Schema tool parameters natively (it
 * detects the absence of TypeBox metadata), so no schema conversion is needed.
 */

export type McpServerTools = {
  serverName: string;
  tools: AgentTool<TSchema>[];
};

export type ConnectedMcp = {
  tools: AgentTool<TSchema>[];
  /** Per-server grouping in the order the servers were passed in. */
  toolsByServer: McpServerTools[];
  cleanup: () => Promise<void>;
};

const CONNECT_TIMEOUT_MS = 15_000;

// Bound each MCP tool invocation. A slow/hung stdio server must not stall the
// whole agent turn indefinitely; on timeout we surface a tool error so the turn
// can proceed instead of hanging (and the client is still closed on cleanup).
const TOOL_CALL_TIMEOUT_MS = 60_000;

// OpenAI rejects requests carrying more than 128 tool definitions; cap the
// combined built-in + MCP tool count at 120 to keep headroom under that limit.
export const MAX_TOTAL_TOOLS = 120;

// Cap individual tool output fed back to the model so a single noisy command
// or MCP response cannot blow out the context budget.
export const MAX_MODEL_TOOL_OUTPUT_CHARS = 48_000;

export function truncateToolOutput(
  text: string,
  maxChars: number = MAX_MODEL_TOOL_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.75);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return `${text.slice(0, head)}\n\n...[${omitted.toLocaleString()} chars truncated]...\n\n${text.slice(text.length - tail)}`;
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${label} cancelled`));
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const racePromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    if (signal) {
      onAbort = () => reject(new Error(`${label} cancelled`));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return Promise.race([promise, racePromise]).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  });
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function processEnvStrings(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

type AnyTransport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;

function buildTransport(config: Record<string, unknown>): AnyTransport | null {
  const declared = typeof config.type === "string" ? config.type.toLowerCase() : "";
  const url = typeof config.url === "string" ? config.url : "";

  if (url || declared === "http" || declared === "sse") {
    if (!url) return null;
    const headers = asStringRecord(config.headers);
    const opts = headers ? { requestInit: { headers } } : undefined;
    if (declared === "sse") return new SSEClientTransport(new URL(url), opts);
    return new StreamableHTTPClientTransport(new URL(url), opts);
  }

  const command = typeof config.command === "string" ? config.command : "";
  if (!command) return null;
  const args = Array.isArray(config.args)
    ? config.args.filter((a): a is string => typeof a === "string")
    : undefined;
  // The SDK replaces (does not merge) inherited env when `env` is given, so we
  // merge process.env ourselves to keep PATH etc. available for npx/uvx — but
  // strip the sidecar's secrets/handshake token first so an arbitrary
  // user-configured stdio server can't read them (config.env still wins).
  const env = { ...sanitizeChildEnv(processEnvStrings()), ...(asStringRecord(config.env) ?? {}) };
  return new StdioClientTransport({ command, ...(args ? { args } : {}), env });
}

function extractText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((c) => (c as { type?: string })?.type === "text")
      .map((c) => (c as { text?: string }).text ?? "");
    if (parts.length > 0) return parts.join("\n");
    return JSON.stringify(content);
  }
  return typeof result === "string" ? result : JSON.stringify(result ?? {});
}

async function connectServer(
  serverName: string,
  config: Record<string, unknown>,
  signal?: AbortSignal,
  onUnhealthy?: (client: Client) => void,
): Promise<{ client: Client; tools: AgentTool<TSchema>[]; childPid?: number } | null> {
  const transport = buildTransport(config);
  if (!transport) return null;
  const client = new Client({ name: "openhorn", version: "1.0.0" });
  // Any failure after this point (connect timeout included — the transport may
  // have already spawned a stdio child) must close the client, or the orphaned
  // process/connection leaks for the sidecar's lifetime.
  try {
    await withTimeout(
      client.connect(transport),
      CONNECT_TIMEOUT_MS,
      `connect ${serverName}`,
      signal,
    );
    const listed = await withTimeout(
      client.listTools(),
      CONNECT_TIMEOUT_MS,
      `listTools ${serverName}`,
      signal,
    );
    const childPid = (transport as unknown as { _process?: { pid?: number } })?._process?.pid;
    if (onUnhealthy) {
      client.onclose = () => onUnhealthy(client);
      transport.onclose = () => onUnhealthy(client);
    }
    const tools: AgentTool<TSchema>[] = listed.tools.map((tool) => ({
      name: `mcp__${serverName}__${tool.name}`,
      label: tool.name,
      description: tool.description || `MCP tool "${tool.name}" from ${serverName}.`,
      parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as unknown as TSchema,
      execute: async (_toolCallId, params, callSignal) => {
        try {
          const result = await withTimeout(
            client.callTool(
              {
                name: tool.name,
                arguments: (params ?? {}) as Record<string, unknown>,
              },
              undefined,
              callSignal ? { signal: callSignal } : undefined,
            ),
            TOOL_CALL_TIMEOUT_MS,
            `callTool ${serverName}/${tool.name}`,
            callSignal,
          );
          return {
            content: [{ type: "text", text: truncateToolOutput(extractText(result)) }],
            details: undefined,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Evict hung/timed-out MCP servers immediately so they cannot poison
          // subsequent runs for the entire 5-minute idle TTL.
          if (/timed out|closed|eof|broken pipe/i.test(message)) {
            onUnhealthy?.(client);
          }
          return {
            content: [{ type: "text", text: `MCP tool "${tool.name}" failed: ${message}` }],
            details: undefined,
          };
        }
      },
    }));
    return { client, tools, childPid };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

export type McpTestResult = {
  ok: boolean;
  toolCount?: number;
  toolNames?: string[];
  error?: string;
  elapsedMs: number;
};

/**
 * Health-checks a single MCP server with the exact same transport + timeout
 * semantics an agent run uses (buildTransport + 15s connect/listTools via
 * connectServer), so the result reflects real runtime behavior. The
 * connection is closed immediately after listTools — this is a probe, not a
 * session. Failure reasons are passed through verbatim for the UI.
 */
export async function testMcpServer(
  serverName: string,
  config: Record<string, unknown>,
): Promise<McpTestResult> {
  const startedAt = Date.now();
  try {
    const connected = await connectServer(serverName, config);
    if (!connected) {
      return {
        ok: false,
        error: "invalid config: requires a url (http/sse) or a command (stdio)",
        elapsedMs: Date.now() - startedAt,
      };
    }
    const toolNames = connected.tools.map((tool) => tool.label);
    await connected.client.close().catch(() => {});
    return {
      ok: true,
      toolCount: toolNames.length,
      toolNames,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

// ---------------------------------------------------------------------------
// Connection pool — keeps MCP connections alive between agent runs so stdio
// servers don't respawn on every turn.  Keyed by serverName; config changes
// (detected via JSON fingerprint) evict the stale entry and reconnect.
// ---------------------------------------------------------------------------

const POOL_IDLE_TTL_MS = 5 * 60 * 1000;

type PoolEntry = {
  client: Client;
  tools: AgentTool<TSchema>[];
  configHash: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeRefs: number;
  childPid?: number;
};

const pool = new Map<string, PoolEntry>();
const inFlightConnects = new Map<
  string,
  { hash: string; promise: Promise<{ tools: AgentTool<TSchema>[]; entry: PoolEntry } | null> }
>();

function evictEntryIfCurrent(serverName: string, client: Client) {
  const current = pool.get(serverName);
  if (current && current.client === client) {
    pool.delete(serverName);
    if (current.idleTimer) clearTimeout(current.idleTimer);
    void current.client.close().catch(() => {});
  }
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(",")}}`;
}

function configFingerprint(config: Record<string, unknown>): string {
  return stableSerialize(config);
}

function scheduleEviction(serverName: string, entry: PoolEntry) {
  if (entry.activeRefs > 0) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(async () => {
    if (pool.get(serverName) === entry && entry.activeRefs <= 0) {
      pool.delete(serverName);
      await entry.client.close().catch(() => {});
    }
  }, POOL_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
}

async function acquireServer(
  serverName: string,
  config: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ tools: AgentTool<TSchema>[]; entry: PoolEntry } | null> {
  const hash = configFingerprint(config);
  const existing = pool.get(serverName);

  if (existing && existing.configHash === hash) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    existing.activeRefs++;
    return { tools: existing.tools, entry: existing };
  }

  const inflight = inFlightConnects.get(serverName);
  if (inflight && inflight.hash === hash) {
    const res = await inflight.promise;
    if (res) {
      res.entry.activeRefs++;
      if (res.entry.idleTimer) {
        clearTimeout(res.entry.idleTimer);
        res.entry.idleTimer = null;
      }
    }
    return res;
  }

  if (existing) {
    pool.delete(serverName);
    if (existing.idleTimer) clearTimeout(existing.idleTimer);
    await existing.client.close().catch(() => {});
  }

  const connectPromise = (async () => {
    const connected = await connectServer(serverName, config, signal, (deadClient) =>
      evictEntryIfCurrent(serverName, deadClient),
    );
    if (!connected) return null;

    const entry: PoolEntry = {
      client: connected.client,
      tools: connected.tools,
      configHash: hash,
      idleTimer: null,
      activeRefs: 0,
      childPid: connected.childPid,
    };
    pool.set(serverName, entry);
    return { tools: entry.tools, entry };
  })().finally(() => {
    if (inFlightConnects.get(serverName)?.promise === connectPromise) {
      inFlightConnects.delete(serverName);
    }
  });

  inFlightConnects.set(serverName, { hash, promise: connectPromise });
  const result = await connectPromise;
  if (result) {
    result.entry.activeRefs++;
  }
  return result;
}

/**
 * Connects to every provided MCP server, reusing pooled connections when the
 * config hasn't changed.  Servers that need a fresh connection connect in
 * parallel; pooled hits return instantly.  Tool order stays deterministic.
 */
export async function connectMcpTools(
  mcpServers: Record<string, Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<ConnectedMcp> {
  const entries = Object.entries(mcpServers);
  const settled = await Promise.allSettled(
    entries.map(([serverName, config]) => acquireServer(serverName, config, signal)),
  );

  const acquired: Array<{ serverName: string; entry: PoolEntry }> = [];
  const toolsByServer: McpServerTools[] = [];
  settled.forEach((result, index) => {
    const serverName = entries[index]?.[0] ?? "";
    if (result.status === "rejected") {
      console.error(
        `[mcp] skipping server "${serverName}":`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      );
      return;
    }
    if (!result.value) return;
    acquired.push({ serverName, entry: result.value.entry });
    toolsByServer.push({ serverName, tools: result.value.tools });
  });

  let cleanedUp = false;
  return {
    tools: toolsByServer.flatMap((s) => s.tools),
    toolsByServer,
    cleanup: async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      for (const { serverName, entry } of acquired) {
        entry.activeRefs = Math.max(0, entry.activeRefs - 1);
        if (pool.get(serverName) === entry && entry.activeRefs === 0) {
          scheduleEviction(serverName, entry);
        }
      }
    },
  };
}

export function drainMcpPool() {
  for (const [, entry] of pool) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (typeof entry.childPid === "number" && entry.childPid > 1) {
      try {
        process.kill(entry.childPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    entry.client.close().catch(() => {});
  }
  pool.clear();
  inFlightConnects.clear();
}

/**
 * Enforces the total tool cap at the merge point (where the built-in tool
 * count is known): MCP tools are kept in server order until the combined
 * count would exceed MAX_TOTAL_TOOLS, and anything dropped is reported loudly
 * so a missing tool is never a silent mystery. Callers that must guarantee a
 * specific server survives put it first in the map.
 */
export function capMcpTools(
  builtinToolCount: number,
  toolsByServer: McpServerTools[],
): AgentTool<TSchema>[] {
  const budget = Math.max(0, MAX_TOTAL_TOOLS - builtinToolCount);
  const kept: AgentTool<TSchema>[] = [];
  const dropped: string[] = [];
  for (const { serverName, tools } of toolsByServer) {
    const remaining = budget - kept.length;
    if (remaining >= tools.length) {
      kept.push(...tools);
    } else {
      if (remaining > 0) kept.push(...tools.slice(0, remaining));
      dropped.push(`${serverName} (${tools.length - Math.max(remaining, 0)} tools)`);
    }
  }
  if (dropped.length > 0) {
    const total = builtinToolCount + toolsByServer.reduce((n, s) => n + s.tools.length, 0);
    console.error(
      `[mcp] tool limit exceeded: ${total} tools > cap ${MAX_TOTAL_TOOLS} ` +
        `(${builtinToolCount} built-in). Dropped MCP tools from: ${dropped.join(", ")}. ` +
        `Disable unused MCP servers or call one directly via /<server>.`,
    );
  }
  return kept;
}
