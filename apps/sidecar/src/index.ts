import type { ModelContextMetadata } from "shared/types";
import { modelSupportsVision } from "shared/vision";

// The SDK's embedded Claude CLI refuses to launch inside a Claude Code session
// (CLAUDECODE=1, AI_AGENT). When pnpm dev is started from a Claude Code
// terminal, the sidecar binary inherits these variables. Strip them at process
// level so the SDK's child process never sees them.
delete process.env.CLAUDECODE;
delete process.env.AI_AGENT;
delete process.env.CLAUDE_CODE_CHILD_SESSION;
delete process.env.CLAUDE_CODE_MESSAGING_SOCKET;
delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
delete process.env.CLAUDE_CODE_BRIDGE_SESSION_ID;
delete process.env.CLAUDE_CODE_SESSION_ID;

import { stat } from "node:fs/promises";
import { preconnectAcpAgent, runAcpAgent } from "./agent/acp";
import { waitForApproval } from "./agent/approval";
import { runChatStream } from "./agent/chat";
import { runCodexChat } from "./agent/chatCodex";
import { runClaudeAgent } from "./agent/claude";
import { runCodexAgent } from "./agent/codex";
import { runDirectAgent } from "./agent/direct";
import { drainMcpPool, testMcpServer } from "./agent/mcp-tools";
import { resolveSkills } from "./agent/skills";
import { detectAllCredentials, detectCredentialForProtocol } from "./auth";
import type { CheckpointSession } from "./checkpoints";
import {
  createCheckpointSession,
  discardCheckpointIfEmpty,
  rollbackCheckpoint,
} from "./checkpoints";
import { shouldReapIdleConnection } from "./connectionIdle";

function isChatGptOAuthToken(key: string): boolean {
  if (!key.startsWith("eyJ")) return false;
  try {
    const payload = key.split(".")[1];
    if (!payload) return false;
    const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    const json = JSON.parse(atob(padded.replace(/-/g, "+").replace(/_/g, "/")));
    const scopes: string[] = json.scp || [];
    return scopes.includes("api.connectors.invoke") && !scopes.includes("api.responses.write");
  } catch {
    return false;
  }
}

import type { ChatMessage } from "adapters";
import { fsList, fsReadText, fsWriteText } from "./fs";
import { isParentWatchEnabled, startParentWatchdog } from "./parent-watch";
import {
  buildErrorResponse,
  buildEvent,
  buildOkResponse,
  parseIncomingJsonMessage,
  validateMethodParams,
  type WsRequest,
} from "./protocol";
import { canonicalizeWorkspaceRoot, resolveDefaultWorkspaceRoot } from "./workspace";

type ConnectionState = {
  authed: boolean;
  closed: boolean;
  workspaceRoot: string | null;
  pendingApprovals: Map<string, (allow: boolean) => void>;
  agentRuns: Map<string, { abortController: AbortController }>;
  /**
   * Run IDs that this connection has executed (whether currently running
   * or already finalized). checkpoint.rollback is gated on this map so
   * one connection can't roll back another connection's runs even if it
   * happens to know the runId. Capture each Agent run's canonical cwd so a
   * later workspace selection cannot redirect its rollback. Chat owns no checkpoint.
   */
  ownedRunIds: Map<string, string | null>;
  lastActivityAt: number;
};

const wsStates = new WeakMap<import("bun").ServerWebSocket<unknown>, ConnectionState>();
const activeConnections = new Set<import("bun").ServerWebSocket<unknown>>();

function getEnv(name: string): string | null {
  const v = process.env[name];
  return typeof v === "string" && v.trim() ? v : null;
}

const HANDSHAKE_TOKEN = getEnv("OPENHORN_HANDSHAKE_TOKEN");
if (!HANDSHAKE_TOKEN) {
  console.error("OPENHORN_HANDSHAKE_TOKEN is required");
  process.exit(1);
}

// Loopback-only. We refuse to listen on a non-loopback interface even
// if OPENHORN_HOST is misconfigured. The handshake token is the second
// line of defense, but exposing the WebSocket on 0.0.0.0 would let any
// other user on the same machine try to brute-force the token, and
// would let any program on a shared LAN attempt connections too.
const REQUESTED_HOST = getEnv("OPENHORN_HOST") ?? "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
if (!LOOPBACK_HOSTS.has(REQUESTED_HOST)) {
  console.error(
    `OPENHORN_HOST must be a loopback address (127.0.0.1, ::1, localhost); got ${REQUESTED_HOST}`,
  );
  process.exit(1);
}
const HOST = REQUESTED_HOST;
const PORT = Number.parseInt(getEnv("OPENHORN_PORT") ?? "0", 10);

// Allow-list of Origin headers we will accept on the WebSocket upgrade.
// This is the third defense layer, on top of loopback-only listen +
// handshake token: it stops a malicious web page in another tab from
// even reaching the upgrade flow.
const ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
const EXTRA_DEV_ORIGIN = getEnv("OPENHORN_DEV_ORIGIN");
if (EXTRA_DEV_ORIGIN && /^http:\/\/(localhost|127\.0\.0\.1):[0-9]{2,5}$/.test(EXTRA_DEV_ORIGIN)) {
  ALLOWED_ORIGINS.add(EXTRA_DEV_ORIGIN);
}

// Allow 2 concurrent connections: one for the desktop webview and one
// for diagnostic tooling (E2E smoke tests, developer CLI, etc.). The
// real access gate is the handshake token, not the connection count.
const MAX_CONCURRENT_CONNECTIONS = 2;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const IDLE_CHECK_INTERVAL_MS = 30 * 1000;

function decodeMessage(message: unknown): string {
  if (typeof message === "string") return message;
  if (message instanceof ArrayBuffer) return new TextDecoder().decode(message);
  if (message instanceof Uint8Array) return new TextDecoder().decode(message);
  return "";
}

const server = Bun.serve({
  hostname: HOST,
  port: Number.isFinite(PORT) ? PORT : 0,
  fetch(req, server) {
    // Origin check: refuse the upgrade unless the request comes from a
    // known desktop renderer or our local dev server. The token check
    // happens after the upgrade, but enforcing Origin first stops
    // browser-side attackers from even establishing a socket.
    const origin = req.headers.get("origin");
    // A null Origin is permitted on purpose: native / non-browser clients
    // (the desktop host's own tooling, CLI diagnostics) don't send an Origin
    // header. This is safe because access is still gated by the handshake
    // token after the upgrade — the Origin check only blocks in-browser tabs.
    const originIsAllowed = origin === null || ALLOWED_ORIGINS.has(origin);
    if (!originIsAllowed) {
      return new Response("Forbidden", { status: 403 });
    }

    // Connection limit: one slot for the desktop webview and one for
    // out-of-band tooling (see MAX_CONCURRENT_CONNECTIONS). Refusing
    // additional sockets caps resource exhaustion; the handshake token
    // remains the real access gate.
    if (activeConnections.size >= MAX_CONCURRENT_CONNECTIONS) {
      return new Response("Too many connections", { status: 429 });
    }

    if (server.upgrade(req)) return;
    return new Response("OpenHorn sidecar", { status: 200 });
  },
  websocket: {
    // Application-aware reaping below keeps active runs and approval waits alive.
    idleTimeout: 0,
    // Bound native WebSocket send buffers so a stalled renderer cannot grow RAM unboundedly.
    backpressureLimit: 4 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      wsStates.set(ws, {
        authed: false,
        closed: false,
        workspaceRoot: null,
        pendingApprovals: new Map(),
        agentRuns: new Map(),
        ownedRunIds: new Map(),
        lastActivityAt: Date.now(),
      });
      activeConnections.add(ws);
      ws.send(JSON.stringify(buildEvent("server.ready")));
    },
    close(ws) {
      const state = wsStates.get(ws);
      if (state) {
        state.closed = true;
        for (const run of state.agentRuns.values()) {
          run.abortController.abort();
        }
        state.pendingApprovals.clear();
        state.agentRuns.clear();
      }
      activeConnections.delete(ws);
    },
    message(ws, message) {
      const state = wsStates.get(ws);
      if (state) {
        state.lastActivityAt = Date.now();
      }
      const raw = decodeMessage(message);
      let request: WsRequest;
      try {
        const msg = parseIncomingJsonMessage(raw);
        if (msg.type !== "request") return;
        request = msg;
      } catch (error) {
        ws.send(
          JSON.stringify(
            buildEvent("protocol.error", {
              error: error instanceof Error ? error.message : "Invalid message",
            }),
          ),
        );
        return;
      }

      void onRequest(ws, request);
    },
  },
});

// Idle reaper: periodically close any connection that has been silent
// for longer than IDLE_TIMEOUT_MS. This prevents an abandoned client
// from holding the single allowed connection slot indefinitely.
setInterval(() => {
  const now = Date.now();
  for (const ws of activeConnections) {
    const state = wsStates.get(ws);
    if (!state) continue;
    if (shouldReapIdleConnection(state, now, IDLE_TIMEOUT_MS)) {
      try {
        ws.close(1000, "Idle timeout");
      } catch {
        // ignore
      }
    }
  }
}, IDLE_CHECK_INTERVAL_MS).unref();

async function onRequest(ws: import("bun").ServerWebSocket<unknown>, request: WsRequest) {
  const state = wsStates.get(ws);
  if (!state) {
    throw new Error("Missing connection state");
  }

  try {
    if (request.method === "auth.handshake") {
      const { token } = validateMethodParams(request.method, request.params) as { token: string };
      if (token !== HANDSHAKE_TOKEN) {
        ws.send(JSON.stringify(buildErrorResponse(request.requestId, "Unauthorized")));
        ws.close(1008, "Unauthorized");
        return;
      }
      state.authed = true;
      ws.send(
        JSON.stringify(
          buildOkResponse(request.requestId, {
            ok: true,
            features: { research: 1, documentInput: 1 },
          }),
        ),
      );
      return;
    }

    if (!state.authed) {
      ws.send(JSON.stringify(buildErrorResponse(request.requestId, "Unauthorized")));
      return;
    }

    const params = validateMethodParams(request.method, request.params);

    switch (request.method) {
      case "workspace.setCurrent": {
        const { root } = params as { root?: string };
        // An empty root means "use the default" — resolving it here (rather
        // than hard-coding a path in the client) keeps the choice next to the
        // deny-list that validates it.
        state.workspaceRoot = root?.trim()
          ? await canonicalizeWorkspaceRoot(root)
          : await resolveDefaultWorkspaceRoot();
        ws.send(
          JSON.stringify(
            buildOkResponse(request.requestId, { workspaceRoot: state.workspaceRoot }),
          ),
        );
        return;
      }
      case "fs.list": {
        if (!state.workspaceRoot) throw new Error("Workspace not set");
        const { dir } = params as { dir: string };
        const result = await fsList({ workspaceRoot: state.workspaceRoot, dir });
        ws.send(JSON.stringify(buildOkResponse(request.requestId, result)));
        return;
      }
      case "fs.read": {
        if (!state.workspaceRoot) throw new Error("Workspace not set");
        const { path: filePath } = params as { path: string };
        const result = await fsReadText({ workspaceRoot: state.workspaceRoot, filePath });
        ws.send(JSON.stringify(buildOkResponse(request.requestId, result)));
        return;
      }
      case "fs.write": {
        if (!state.workspaceRoot) throw new Error("Workspace not set");
        const { path: filePath, content } = params as { path: string; content: string };
        const result = await fsWriteText({ workspaceRoot: state.workspaceRoot, filePath, content });
        ws.send(JSON.stringify(buildOkResponse(request.requestId, result)));
        return;
      }
      case "approvals.respond": {
        const { toolUseId, allow } = params as { toolUseId: string; allow: boolean };
        const resolver = state.pendingApprovals.get(toolUseId);
        if (!resolver) {
          ws.send(JSON.stringify(buildErrorResponse(request.requestId, "Approval not found")));
          return;
        }
        state.pendingApprovals.delete(toolUseId);
        resolver(Boolean(allow));
        ws.send(JSON.stringify(buildOkResponse(request.requestId, { ok: true })));
        return;
      }
      case "chat.stream": {
        const {
          apiKey,
          baseUrl,
          protocol,
          model,
          contextWindow,
          contextMetadata,
          messages,
          nativeWeb,
        } = params as {
          apiKey: string;
          baseUrl?: string;
          protocol: string;
          model: string;
          contextWindow?: number | null;
          contextMetadata?: ModelContextMetadata | null;
          // Asserted straight to the shape runChatStream needs. The wire payload
          // is already being asserted here, so widening it to
          // `{ role: string; content: unknown }` bought no safety — it only
          // forced an `as any` at the call site, which switched checking off for
          // every field rather than just the two that are genuinely unverified.
          messages: ChatMessage[];
          nativeWeb?: import("shared/types").NativeWebOptions;
        };

        let resolvedApiKey = apiKey;
        let useCodexResponses = false;
        if (protocol === "openai" && resolvedApiKey && isChatGptOAuthToken(resolvedApiKey)) {
          useCodexResponses = true;
        } else if (!resolvedApiKey || resolvedApiKey.startsWith("__sidecar_auto__")) {
          const cred = await detectCredentialForProtocol(protocol);
          if (cred) {
            resolvedApiKey = cred.token;
          } else if (protocol === "openai") {
            const allCreds = await detectAllCredentials();
            const codexCred = allCreds.find((c) => c.source === "codex_cli");
            if (codexCred) {
              resolvedApiKey = codexCred.token;
              useCodexResponses = true;
            } else {
              ws.send(
                JSON.stringify(
                  buildErrorResponse(
                    request.requestId,
                    "未检测到 OpenAI 认证。请设置 OPENAI_API_KEY 环境变量或登录 Codex CLI。",
                  ),
                ),
              );
              return;
            }
          } else {
            ws.send(
              JSON.stringify(
                buildErrorResponse(
                  request.requestId,
                  "未检测到本地认证凭据，请配置 API Key 或登录对应的 CLI 工具",
                ),
              ),
            );
            return;
          }
        }

        // Credential discovery can finish after the owning socket closes.
        if (state.closed) return;
        const abortController = new AbortController();
        const runId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        state.agentRuns.set(runId, { abortController });
        state.ownedRunIds.set(runId, null);
        ws.send(JSON.stringify(buildOkResponse(request.requestId, { runId })));

        const onEvent = (event: import("./agent/events").AgentEvent) => {
          if (state.closed) return;
          state.lastActivityAt = Date.now();
          ws.send(JSON.stringify(buildEvent("agent.event", { runId, event })));
        };

        if (useCodexResponses) {
          void runCodexChat({
            model,
            contextWindow,
            contextMetadata,
            messages,
            abortController,
            onEvent,
          })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : "Codex chat crashed";
              onEvent({ type: "error", content: msg });
            })
            .finally(() => {
              state.agentRuns.delete(runId);
            });
        } else {
          void runChatStream({
            apiKey: resolvedApiKey,
            baseUrl,
            protocol,
            model,
            contextWindow,
            contextMetadata,
            messages,
            nativeWeb,
            abortController,
            onEvent,
          })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : "Chat stream crashed";
              onEvent({ type: "error", content: msg });
            })
            .finally(() => {
              state.agentRuns.delete(runId);
            });
        }

        return;
      }
      case "agent.run": {
        // Never fall back to the home directory: it is on the forbidden-roots
        // list, so silently using it would hand the agent read/write over
        // everything the user owns. The default workspace is a real, allowed
        // directory instead.
        // A stopped preparation can finish workspace.setCurrent after a newer
        // turn selected another project. Capture and validate this request's
        // root independently; later connection-level changes cannot redirect it.
        // Older clients without the field retain their current-workspace behavior.
        const { workspaceRoot } = params as { workspaceRoot?: string };
        const selectedRoot = workspaceRoot ?? state.workspaceRoot;
        const cwd = selectedRoot
          ? await canonicalizeWorkspaceRoot(selectedRoot)
          : await resolveDefaultWorkspaceRoot();
        if (!(await stat(cwd)).isDirectory()) throw new Error("Workspace root must be a directory");
        const {
          research,
          documentInput,
          prompt,
          apiKey,
          model,
          contextWindow,
          contextMetadata,
          baseUrl,
          protocol,
          sdkSessionId,
          permissionMode,
          systemPrompt,
          conversationHistory,
          webSearchEnabled,
          tavilyApiKey,
          deepseekApiKey,
          toolConnection,
          nativeSearchConnection,
          openRouterSearchConnection,
          searchProvider,
          mcpServers,
          targetMcpServer,
          attachments,
          skills,
          acpAgent,
          tokenBudgetPerRun: rawTokenBudget,
        } = params as {
          research?: boolean;
          documentInput?: boolean;
          prompt: string;
          apiKey: string;
          model: string;
          contextWindow?: number | null;
          contextMetadata?: ModelContextMetadata | null;
          baseUrl?: string;
          protocol?: string;
          sdkSessionId?: string;
          permissionMode?: "default" | "full-access";
          systemPrompt?: string;
          conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
          webSearchEnabled?: boolean;
          tavilyApiKey?: string;
          deepseekApiKey?: string;
          toolConnection?: import("shared/tool-connection").ToolConnection;
          nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
          openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
          searchProvider?:
            | "auto"
            | "tavily"
            | "deepseek"
            | "deepseek-native"
            | "openrouter"
            | "duckduckgo";
          mcpServers?: Record<string, Record<string, unknown>>;
          targetMcpServer?: string;
          attachments?: import("shared/types").AttachmentPart[];
          skills?: import("./agent/skills").SkillMeta[];
          acpAgent?: { command: string; args?: string[]; env?: Record<string, string> };
          tokenBudgetPerRun?: number;
        };
        const tokenBudgetPerRun =
          typeof rawTokenBudget === "number" && rawTokenBudget > 0 ? rawTokenBudget : undefined;

        let resolvedApiKey = apiKey;
        let forceCodexCli = false;
        if (protocol === "openai" && resolvedApiKey && isChatGptOAuthToken(resolvedApiKey)) {
          forceCodexCli = true;
        } else if ((!resolvedApiKey || resolvedApiKey.startsWith("__sidecar_auto__")) && protocol) {
          const cred = await detectCredentialForProtocol(protocol);
          if (cred) {
            resolvedApiKey = cred.token;
          } else if (protocol === "openai") {
            const allCreds = await detectAllCredentials();
            if (allCreds.find((c) => c.source === "codex_cli")) {
              forceCodexCli = true;
            }
          }
        }

        const abortController = new AbortController();

        const initRun = (prefix: string) => {
          const runId = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          state.agentRuns.set(runId, { abortController });
          state.ownedRunIds.set(runId, cwd);
          ws.send(JSON.stringify(buildOkResponse(request.requestId, { runId })));
          const onEvent = (event: import("./agent/events").AgentEvent) => {
            if (state.closed) return;
            state.lastActivityAt = Date.now();
            ws.send(JSON.stringify(buildEvent("agent.event", { runId, event })));
          };
          const guard = (label: string, promise: Promise<void>, checkpoint?: CheckpointSession) => {
            void promise
              .catch((err) => {
                if (abortController.signal.aborted) {
                  onEvent({ type: "done" });
                  return;
                }
                const msg = err instanceof Error ? err.message : `${label} crashed`;
                onEvent({ type: "error", content: msg });
              })
              .finally(() => {
                state.agentRuns.delete(runId);
                if (checkpoint) {
                  void discardCheckpointIfEmpty(checkpoint);
                }
              });
          };
          const prepareCheckpoint = async () => {
            try {
              const checkpoint = await createCheckpointSession(cwd, runId);
              if (!abortController.signal.aborted && !state.closed) return checkpoint;
              void discardCheckpointIfEmpty(checkpoint);
            } catch (error) {
              if (!abortController.signal.aborted) {
                onEvent({
                  type: "error",
                  content: error instanceof Error ? error.message : "Checkpoint preparation failed",
                });
              }
            }
            state.agentRuns.delete(runId);
            onEvent({ type: "done" });
            return null;
          };
          return { runId, onEvent, guard, prepareCheckpoint };
        };

        if (research) {
          const { runResearchAgent } = await import("./agent/research");
          if (state.closed) return;
          const { onEvent, guard } = initRun("research");
          guard(
            "Research",
            runResearchAgent({
              prompt,
              apiKey: resolvedApiKey,
              model,
              protocol: protocol ?? "openai",
              baseUrl,
              contextWindow,
              contextMetadata,
              cwd,
              abortController,
              onEvent,
              conversationHistory,
              systemPrompt,
              webSearchEnabled,
              tavilyApiKey,
              deepseekApiKey,
              toolConnection,
              nativeSearchConnection,
              openRouterSearchConnection,
              searchProvider,
              targetMcpServer,
              attachments,
            }),
          );
          return;
        }
        if (
          documentInput &&
          (forceCodexCli ||
            protocol === "codex_cli" ||
            protocol === "acp" ||
            !modelSupportsVision(model))
        ) {
          const { runId, onEvent } = initRun("document");
          onEvent({ type: "error", content: "document_vision", errorCode: "document_vision" });
          onEvent({ type: "done" });
          state.agentRuns.delete(runId);
          return;
        }

        // Skills are read IN PLACE from their real folders (Claude-style): the
        // run carries each skill's name/description + absolute folder path. Each
        // runtime builds its own Level-1 prompt block naming its real read tool.
        // Skills target the Claude + direct runtimes (codex_cli and acp are out of scope).
        const usesCodex = protocol === "codex_cli" || forceCodexCli;
        const materializedSkills =
          usesCodex || protocol === "acp" ? [] : await resolveSkills(skills);
        // Workspace/credential/skill preparation is owned by this connection.
        if (state.closed) return;

        if (protocol === "codex_cli" || forceCodexCli) {
          const { runId, onEvent, guard } = initRun("codex");
          guard(
            "Codex agent",
            runCodexAgent({
              model,
              contextWindow,
              contextMetadata,
              prompt,
              systemPrompt,
              permissionMode,
              cwd,
              abortController,
              attachments,
              conversationHistory,
              requestApproval: (approvalInput, signal) => {
                const approvalId = `approval-${runId}-${crypto.randomUUID()}`;
                return waitForApproval(state.pendingApprovals, approvalId, signal, () => {
                  ws.send(
                    JSON.stringify(
                      buildEvent("approval.request", {
                        runId,
                        ...approvalInput,
                        toolUseId: approvalId,
                      }),
                    ),
                  );
                });
              },
              onEvent,
            }),
          );
          return;
        }

        if (protocol === "acp") {
          const { runId, onEvent, guard, prepareCheckpoint } = initRun("acp");
          if (!acpAgent?.command) {
            onEvent({ type: "error", content: "ACP 渠道缺少 agent 启动命令，请检查渠道配置" });
            onEvent({ type: "done" });
            state.agentRuns.delete(runId);
            return;
          }
          // Same rationale as the Claude branch: key the snapshot dir by the
          // SAME runId the client receives so checkpoint.rollback resolves the
          // directory that was actually written.
          const checkpoint = await prepareCheckpoint();
          if (!checkpoint) return;
          guard(
            "ACP agent",
            runAcpAgent({
              agent: acpAgent,
              prompt,
              systemPrompt,
              permissionMode,
              cwd,
              abortController,
              checkpoint,
              // The desktop stores the ACP session id in the same per-conversation
              // slot the Claude runtime uses for SDK resume.
              acpSessionId: sdkSessionId,
              model,
              contextWindow,
              contextMetadata,
              conversationHistory,
              attachments,
              mcpServers,
              requestApproval: async (approvalInput, signal = abortController.signal) => {
                const approvalId = `approval-${runId}-${crypto.randomUUID()}`;
                return waitForApproval(state.pendingApprovals, approvalId, signal, () => {
                  ws.send(
                    JSON.stringify(
                      buildEvent("approval.request", {
                        runId,
                        toolUseId: approvalId,
                        toolName: approvalInput.toolName,
                        toolInput: approvalInput.toolInput,
                        decisionReason: approvalInput.decisionReason,
                      }),
                    ),
                  );
                });
              },
              onEvent,
              onSessionId: (sid) => {
                ws.send(JSON.stringify(buildEvent("agent.session", { runId, sdkSessionId: sid })));
              },
              onCheckpointReady: () => {
                ws.send(JSON.stringify(buildEvent("checkpoint.ready", { runId })));
              },
            }),
            checkpoint,
          );
          return;
        }

        if (protocol === "anthropic") {
          const { runId, onEvent, guard, prepareCheckpoint } = initRun("claude");
          // Key the snapshot dir by the SAME runId the client receives, so
          // checkpoint.rollback (which looks up snapshots/<runId>) resolves the
          // directory that was actually written.
          const checkpoint = await prepareCheckpoint();
          if (!checkpoint) return;
          guard(
            "Claude agent",
            runClaudeAgent({
              apiKey: resolvedApiKey,
              baseUrl,
              model,
              contextWindow,
              contextMetadata,
              prompt,
              cwd,
              abortController,
              checkpoint,
              sdkSessionId,
              permissionMode,
              systemPrompt,
              webSearchEnabled,
              tavilyApiKey,
              deepseekApiKey,
              toolConnection,
              nativeSearchConnection,
              openRouterSearchConnection,
              searchProvider,
              mcpServers,
              targetMcpServer,
              conversationHistory,
              attachments,
              skills: materializedSkills,
              tokenBudgetPerRun,
              requestApproval: async (approvalInput) => {
                const approvalId = `approval-${runId}-${crypto.randomUUID()}`;
                return waitForApproval(
                  state.pendingApprovals,
                  approvalId,
                  abortController.signal,
                  () => {
                    ws.send(
                      JSON.stringify(
                        buildEvent("approval.request", {
                          runId,
                          ...approvalInput,
                          toolUseId: approvalId,
                        }),
                      ),
                    );
                  },
                );
              },
              onEvent,
              // Only fires when the run actually backed up files (manifest
              // written) — the desktop uses it to gate the rollback button, so
              // a chat-only run never offers a rollback that would ENOENT.
              onCheckpointReady: () => {
                ws.send(JSON.stringify(buildEvent("checkpoint.ready", { runId })));
              },
              onSdkSessionId: (sid) => {
                ws.send(JSON.stringify(buildEvent("agent.session", { runId, sdkSessionId: sid })));
              },
            }),
            checkpoint,
          );
          return;
        }

        {
          const { runId, onEvent, guard, prepareCheckpoint } = initRun("direct");
          const checkpoint = await prepareCheckpoint();
          if (!checkpoint) return;
          guard(
            "Direct agent",
            runDirectAgent({
              apiKey: resolvedApiKey,
              baseUrl,
              protocol,
              model,
              contextWindow,
              contextMetadata,
              prompt,
              cwd,
              abortController,
              checkpoint,
              conversationHistory,
              permissionMode,
              systemPrompt,
              webSearchEnabled,
              tavilyApiKey,
              deepseekApiKey,
              toolConnection,
              nativeSearchConnection,
              openRouterSearchConnection,
              searchProvider,
              mcpServers,
              attachments,
              targetMcpServer,
              skills: materializedSkills,
              tokenBudgetPerRun,
              requestApproval: async (approvalInput) => {
                // Must be unique across concurrent runs on this connection:
                // state.pendingApprovals is shared, so a time-only id would let
                // two runs collide and resume the wrong resolver.
                const approvalId = `approval-${runId}-${crypto.randomUUID()}`;
                return waitForApproval(
                  state.pendingApprovals,
                  approvalId,
                  abortController.signal,
                  () => {
                    ws.send(
                      JSON.stringify(
                        buildEvent("approval.request", {
                          runId,
                          toolUseId: approvalId,
                          toolName: approvalInput.toolName,
                          toolInput: approvalInput.toolInput,
                          decisionReason: approvalInput.reason,
                        }),
                      ),
                    );
                  },
                );
              },
              onEvent,
              onCheckpointReady: () => {
                ws.send(JSON.stringify(buildEvent("checkpoint.ready", { runId })));
              },
            }),
            checkpoint,
          );
        }

        return;
      }
      case "acp.preconnect": {
        const cwd = state.workspaceRoot || (await resolveDefaultWorkspaceRoot());
        const { acpAgent, mcpServers } = params as {
          acpAgent: { command: string; args?: string[]; env?: Record<string, string> };
          mcpServers?: Record<string, Record<string, unknown>>;
        };
        const preconnectResult = await preconnectAcpAgent({
          agent: acpAgent,
          cwd,
          mcpServers,
        });
        ws.send(JSON.stringify(buildOkResponse(request.requestId, preconnectResult)));
        return;
      }
      case "mcp.test": {
        // Standalone health probe: opens its own client, lists tools, closes.
        // It never touches state.agentRuns, so concurrent agent runs (and
        // their MCP connections) are unaffected.
        const { name, config } = params as { name: string; config: Record<string, unknown> };
        const result = await testMcpServer(name, config);
        ws.send(JSON.stringify(buildOkResponse(request.requestId, result)));
        return;
      }
      case "agent.cancel": {
        const { runId } = params as { runId: string };
        const run = state.agentRuns.get(runId);
        if (!run) {
          ws.send(JSON.stringify(buildErrorResponse(request.requestId, "Run not found")));
          return;
        }
        run.abortController.abort();
        ws.send(JSON.stringify(buildOkResponse(request.requestId, { ok: true })));
        return;
      }
      case "checkpoint.rollback": {
        const { runId } = params as { runId: string };
        // Authorization: this connection must have actually executed the
        // run it's trying to roll back. Without this check any authed
        // connection that guesses or learns a runId could revert another
        // session's work.
        const checkpointRoot = state.ownedRunIds.get(runId);
        if (!checkpointRoot) {
          ws.send(
            JSON.stringify(buildErrorResponse(request.requestId, "Unknown runId for this session")),
          );
          return;
        }
        const result = await rollbackCheckpoint(checkpointRoot, runId);
        ws.send(JSON.stringify(buildOkResponse(request.requestId, result)));
        return;
      }
      case "auth.detectCredentials": {
        const credentials = await detectAllCredentials();
        const safe = credentials.map(({ token: _token, ...rest }) => rest);
        ws.send(JSON.stringify(buildOkResponse(request.requestId, { credentials: safe })));
        return;
      }
      default:
        ws.send(
          JSON.stringify(
            buildErrorResponse(request.requestId, `Unknown method: ${request.method}`),
          ),
        );
    }
  } catch (error) {
    if (state.closed) return;
    ws.send(
      JSON.stringify(
        buildErrorResponse(request.requestId, error instanceof Error ? error.message : "Error"),
      ),
    );
  }
}

process.on("exit", () => drainMcpPool());

// The Tauri host sets OPENHORN_PARENT_WATCH=1. If the host dies without
// killing us (crash, kill -9, `tauri dev` restart) we get reparented; exit so
// we don't linger holding a loopback port. process.exit runs the "exit"
// handlers above (MCP pool drain, ACP/Codex child teardown).
if (isParentWatchEnabled(process.env)) {
  startParentWatchdog(() => {
    console.error("sidecar parent process is gone; exiting");
    process.exit(0);
  });
}

console.log(
  JSON.stringify({
    type: "ready",
    host: HOST,
    port: server.port,
  }),
);
