import { isResearchErrorCode } from "shared/research";
/**
 * Desktop ↔ sidecar client.
 *
 * The sidecar exposes a WebSocket JSON-RPC (see apps/sidecar/src/protocol.ts)
 * and a parallel stream of server events. This module wraps that wire
 * format in a small typed client so the rest of the desktop code can
 * treat sidecar runs the same way it treats server-backed runs.
 *
 * Design decisions:
 *
 *  - The WebSocket constructor is injected so tests can substitute a
 *    mock without monkey-patching globals.
 *  - Requests are promises keyed by requestId. Events fan out through
 *    subscription handlers. We never mix the two queues.
 *  - Sidecar AgentEvents are projected into the `AgentTaskStreamEvent`
 *    shape the existing task-card renderer already understands. The
 *    sidecar runtime has no notion of "task" / "plan step" / "final
 *    result" — we use the sidecar runId for both taskId and runId in
 *    the projected events so the UI can key off a single identifier.
 *  - Approvals coming from the sidecar are surfaced through a separate
 *    onApproval callback because they need an out-of-band response
 *    (the sidecar is blocking the run waiting for `approvals.respond`).
 */

import { readSearchExecutionSource } from "shared/search-settings";
import type {
  AttachmentPart,
  ChatStreamErrorCode,
  ModelContextMetadata,
  NativeWebOptions,
  ProviderChatMetadata,
  ProviderChatState,
  SearchExecutionSource,
} from "shared/types";
import type { AgentTaskStreamEvent } from "./agentTaskStream";

/**
 * Minimal WebSocket surface we depend on. The browser built-in satisfies
 * it; tests inject a mock that conforms to the same shape.
 */
export interface SidecarWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void,
  ): void;
  removeEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void,
  ): void;
}

export type SidecarWebSocketFactory = (url: string) => SidecarWebSocketLike;

export interface SidecarEndpoint {
  host: string;
  port: number;
  token: string;
}

export interface SidecarApprovalRequest {
  runId: string;
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  decisionReason?: string;
  blockedPath?: string;
}

export interface SidecarChatStreamInput {
  apiKey: string;
  baseUrl?: string;
  protocol: string;
  model: string;
  contextWindow?: number | null;
  contextMetadata?: ModelContextMetadata | null;
  messages: Array<{ role: string; content: unknown; providerState?: ProviderChatState }>;
  nativeWeb?: NativeWebOptions;
  onEvent: (event: AgentTaskStreamEvent) => void | Promise<void>;
  onError: (message: string, errorCode?: ChatStreamErrorCode) => void;
  onDone: (runId: string) => void;
}

export interface SidecarRunAgentInput {
  research?: boolean;
  documentInput?: boolean;
  prompt: string;
  apiKey: string;
  model: string;
  contextWindow?: number | null;
  contextMetadata?: ModelContextMetadata | null;
  /** This turn's resolved workspace; independent of other workspace RPCs. */
  workspaceRoot?: string;
  baseUrl?: string;
  protocol?: string;
  sdkSessionId?: string;
  permissionMode?: "default" | "full-access";
  systemPrompt?: string;
  webSearchEnabled?: boolean;
  tavilyApiKey?: string;
  deepseekApiKey?: string;
  toolConnection?: import("shared/tool-connection").ToolConnection;
  nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
  openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
  searchProvider?: "auto" | "tavily" | "deepseek" | "deepseek-native" | "openrouter" | "duckduckgo";
  /** Enabled MCP servers keyed by name, in the Claude Agent SDK shape. */
  mcpServers?: Record<string, Record<string, unknown>>;
  targetMcpServer?: string;
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Normalized attachment parts (image base64 / extracted file text). */
  attachments?: AttachmentPart[];
  /**
   * Enabled Agent Skills, read IN PLACE from their real folders (Claude-style):
   * each carries its name/description + the absolute folder path. No copy — the
   * sidecar reads SKILL.md and scripts directly from `path`.
   */
  skills?: Array<{ name: string; description: string; path: string }>;
  /** Local ACP agent launch config; required when protocol is "acp". */
  acpAgent?: { command: string; args?: string[]; env?: Record<string, string> };
  /** Maximum token budget for a single agent run. */
  tokenBudgetPerRun?: number;
  onEvent: (event: AgentTaskStreamEvent) => void | Promise<void>;
  onApproval: (request: SidecarApprovalRequest) => void | Promise<void>;
  onError: (message: string, errorCode?: ChatStreamErrorCode) => void;
  onDone: (runId: string) => void;
  onSdkSessionId?: (sessionId: string) => void;
  /**
   * Fires when the sidecar wrote a rollback manifest for this run — i.e. the
   * run actually mutated files. Absence means a rollback would ENOENT, so the
   * UI must not offer one.
   */
  onCheckpointReady?: (runId: string) => void;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface SidecarOutgoingRequest {
  type: "request";
  requestId: string;
  method: string;
  params?: unknown;
}

interface SidecarIncomingResponse {
  type: "response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface SidecarIncomingEvent {
  type: "event";
  event: string;
  data?: unknown;
}

type SidecarIncoming = SidecarIncomingResponse | SidecarIncomingEvent;

/** Sidecar AgentEvent — see apps/sidecar/src/agent/events.ts. */
interface SidecarAgentEvent {
  type:
    | "text"
    | "final_text"
    | "reasoning"
    | "clear_streaming_text"
    | "thinking"
    | "tool_start"
    | "tool_result"
    | "user_message"
    | "usage"
    | "done"
    | "error"
    | "tool_call_detail"
    | "plan"
    | "agent_info"
    | "available_models"
    | "chat_metadata";
  metadata?: ProviderChatMetadata;
  content?: string;
  errorCode?: ChatStreamErrorCode;
  toolName?: string;
  searchSource?: SearchExecutionSource;
  toolInput?: unknown;
  userMessageId?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  contextSize?: number;
  cost?: { amount: number; currency: string };
  // tool_call_detail fields
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  locations?: Array<{ path: string; line?: number }>;
  rawInput?: Record<string, unknown>;
  diff?: { path: string; oldText: string | null; newText: string };
  // plan fields
  entries?: Array<{ content: string; priority: string; status: string }>;
  // agent_info fields
  agentName?: string;
  agentVersion?: string;
  // available_models fields
  models?: Array<{ id: string; name: string; description?: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function generateRequestId(): string {
  // crypto.randomUUID is available in modern Tauri webviews and in
  // Node/Bun test runtimes.
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Projects a sidecar AgentEvent (see apps/sidecar/src/agent/events.ts)
 * into the desktop's AgentTaskStreamEvent shape. The sidecar runtime
 * does not have plan steps / task status / artifacts, so this mapping
 * is strictly "raw agent output → execution_event" plus done/error.
 *
 * Exported for unit testing.
 */
export function projectSidecarAgentEvent(runId: string, raw: unknown): AgentTaskStreamEvent | null {
  if (!isRecord(raw)) return null;
  const event = raw as unknown as SidecarAgentEvent;

  switch (event.type) {
    case "chat_metadata":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "chat_metadata",
        metadata: event.metadata,
      };
    case "text":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "text",
        content: typeof event.content === "string" ? event.content : "",
      };
    case "final_text":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "final_text",
        content: typeof event.content === "string" ? event.content : "",
      };
    case "reasoning":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "reasoning",
        content: typeof event.content === "string" ? event.content : "",
      };
    case "clear_streaming_text":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "clear_streaming_text",
      };
    case "usage":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "usage",
        metadata: {
          promptTokens: event.promptTokens ?? 0,
          completionTokens: event.completionTokens ?? 0,
          totalTokens: event.totalTokens ?? 0,
          contextSize: event.contextSize,
          cost: event.cost,
        },
      };
    case "thinking":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "thinking",
        content: typeof event.content === "string" ? event.content : "",
      };
    case "tool_start":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "tool_start",
        toolName: typeof event.toolName === "string" ? event.toolName : undefined,
        toolInput: event.toolInput,
        metadata: {
          toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
          ...(readSearchExecutionSource(event.searchSource)
            ? { searchSource: readSearchExecutionSource(event.searchSource) }
            : {}),
        },
      };
    case "tool_result":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "tool_result",
        content: typeof event.content === "string" ? event.content : "",
        toolName: typeof event.toolName === "string" ? event.toolName : undefined,
        metadata: {
          toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
          ...(readSearchExecutionSource(event.searchSource)
            ? { searchSource: readSearchExecutionSource(event.searchSource) }
            : {}),
        },
      };
    case "tool_call_detail":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "tool_call_detail",
        metadata: {
          toolCallId: event.toolCallId,
          title: event.title,
          kind: event.kind,
          status: event.status,
          locations: event.locations,
          rawInput: event.rawInput,
          diff: event.diff,
          content: event.content,
        },
      };
    case "plan":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "plan",
        metadata: { entries: event.entries ?? [] },
      };
    case "agent_info":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "agent_info",
        metadata: {
          agentName: event.agentName,
          agentVersion: event.agentVersion,
        },
      };
    case "available_models":
      return {
        type: "execution_event",
        taskId: runId,
        runId,
        eventType: "available_models",
        metadata: { models: event.models ?? [] },
      };
    case "done":
      return { type: "done", taskId: runId, runId };
    case "error":
      return {
        type: "error",
        taskId: runId,
        runId,
        content: typeof event.content === "string" ? event.content : "Agent error",
        ...(event.errorCode === "document_vision" ||
        isResearchErrorCode(event.errorCode) ||
        event.errorCode === "response_truncated" ||
        event.errorCode === "chat_context_budget_exceeded" ||
        event.errorCode === "response_refused"
          ? { errorCode: event.errorCode }
          : {}),
      };
    case "user_message":
      // The desktop renderer has no use for this; swallow it.
      return null;
    default:
      return null;
  }
}

/** Result of a single-server MCP health probe — see sidecar "mcp.test". */
export interface SidecarMcpTestResult {
  ok: boolean;
  toolCount?: number;
  toolNames?: string[];
  error?: string;
  elapsedMs: number;
}

export interface DetectedCredential {
  provider: "openai" | "anthropic" | "google";
  source: "codex_cli" | "claude_code" | "gemini_cli" | "env_var";
  type: "oauth_token" | "api_key";
  expiresAt?: string;
  email?: string;
}

export interface SidecarClientOptions {
  endpoint: SidecarEndpoint;
  createSocket?: SidecarWebSocketFactory;
}

export class SidecarFeatureUnavailableError extends Error {
  constructor(readonly feature: "research" | "documentInput") {
    super("sidecar_feature_unavailable");
  }
}
export class SidecarClient {
  private features: { research?: unknown; documentInput?: unknown } = {};
  get supportsResearch() {
    return this.features.research === 1;
  }
  get supportsDocumentInput() {
    return this.features.documentInput === 1;
  }
  private socket: SidecarWebSocketLike | null = null;
  private pending = new Map<string, PendingRequest & { timer?: ReturnType<typeof setTimeout> }>();
  private earlyRunEvents = new Map<
    string,
    { events: SidecarIncomingEvent[]; timer: ReturnType<typeof setTimeout> }
  >();
  private runHandlers = new Map<
    string,
    {
      onEvent: (event: AgentTaskStreamEvent) => void | Promise<void>;
      onApproval: (request: SidecarApprovalRequest) => void | Promise<void>;
      onError: (message: string, errorCode?: ChatStreamErrorCode) => void;
      onDone: (runId: string) => void;
      onSdkSessionId?: (sessionId: string) => void;
      onCheckpointReady?: (runId: string) => void;
    }
  >();
  private closePromise: Promise<void> | null = null;
  private closeResolve: (() => void) | null = null;
  private readonly endpoint: SidecarEndpoint;
  private readonly createSocket: SidecarWebSocketFactory;
  onDisconnect: (() => void) | null = null;

  constructor(options: SidecarClientOptions) {
    this.endpoint = options.endpoint;
    this.createSocket =
      options.createSocket ??
      ((url: string) => new WebSocket(url) as unknown as SidecarWebSocketLike);
  }

  /**
   * Opens the socket, performs the auth.handshake RPC, and resolves
   * when the sidecar confirms the connection. Rejects on auth failure
   * or socket-level error.
   */
  async connect(): Promise<void> {
    this.features = {};
    const url = `ws://${this.endpoint.host}:${this.endpoint.port}/`;
    const socket = this.createSocket(url);
    this.socket = socket;
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        resolve();
      };
      const onError = (err: unknown) => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        reject(new Error(`sidecar socket error: ${describeError(err)}`));
      };
      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
    });

    socket.addEventListener("message", (event) => {
      const data = extractMessageData(event);
      if (typeof data !== "string") return;
      this.onIncomingMessage(data);
    });
    socket.addEventListener("close", () => {
      this.handleSocketClose();
    });
    socket.addEventListener("error", (err) => {
      // Forward late socket errors to all in-flight runs.
      const message = `sidecar socket error: ${describeError(err)}`;
      for (const handlers of this.runHandlers.values()) {
        handlers.onError(message);
      }
    });

    const handshake = await this.request("auth.handshake", { token: this.endpoint.token });
    this.features = isRecord(handshake) && isRecord(handshake.features) ? handshake.features : {};
  }

  /** Sets the workspace root on the sidecar. */
  async setWorkspace(root: string): Promise<{ workspaceRoot: string }> {
    const result = (await this.request("workspace.setCurrent", { root })) as {
      workspaceRoot: string;
    };
    return result;
  }

  /**
   * Reads a text file by workspace-relative path. The sidecar validates the
   * path against the current workspace root and rejects anything outside it.
   */
  async readFile(path: string): Promise<{ content: string }> {
    const result = (await this.request("fs.read", { path })) as { content: string };
    return result;
  }

  /**
   * Starts a Claude agent run inside the sidecar. Returns the runId
   * once the sidecar accepts the request. The event / approval / done
   * callbacks fire asynchronously until the run terminates.
   */
  async runAgent(input: SidecarRunAgentInput): Promise<string> {
    if (input.research && !this.supportsResearch)
      throw new SidecarFeatureUnavailableError("research");
    if (input.documentInput && !this.supportsDocumentInput)
      throw new SidecarFeatureUnavailableError("documentInput");
    const {
      research,
      documentInput,
      prompt,
      apiKey,
      model,
      contextWindow,
      contextMetadata,
      workspaceRoot,
      baseUrl,
      protocol,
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
      skills,
      acpAgent,
      tokenBudgetPerRun,
      onEvent,
      onApproval,
      onError,
      onDone,
      onSdkSessionId,
      onCheckpointReady,
    } = input;
    const result = (await this.request("agent.run", {
      ...(research ? { research: true } : {}),
      ...(documentInput ? { documentInput: true } : {}),
      prompt,
      apiKey,
      model,
      ...(contextWindow != null ? { contextWindow } : {}),
      ...(contextMetadata ? { contextMetadata } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(protocol ? { protocol } : {}),
      ...(sdkSessionId ? { sdkSessionId } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(webSearchEnabled !== undefined ? { webSearchEnabled } : {}),
      ...(tavilyApiKey ? { tavilyApiKey } : {}),
      ...(deepseekApiKey ? { deepseekApiKey } : {}),
      ...(toolConnection ? { toolConnection } : {}),
      ...(nativeSearchConnection ? { nativeSearchConnection } : {}),
      ...(openRouterSearchConnection ? { openRouterSearchConnection } : {}),
      ...(searchProvider ? { searchProvider } : {}),
      ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
      ...(targetMcpServer ? { targetMcpServer } : {}),
      ...(conversationHistory && conversationHistory.length > 0 ? { conversationHistory } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(skills && skills.length > 0 ? { skills } : {}),
      ...(acpAgent ? { acpAgent } : {}),
      ...(tokenBudgetPerRun ? { tokenBudgetPerRun } : {}),
    })) as { runId: string };
    const runId = result.runId;
    this.runHandlers.set(runId, {
      onEvent,
      onApproval,
      onError,
      onDone,
      onSdkSessionId,
      onCheckpointReady,
    });
    this.flushEarlyRunEvents(runId);
    return runId;
  }

  async chatStream(input: SidecarChatStreamInput): Promise<string> {
    const {
      apiKey,
      baseUrl,
      protocol,
      model,
      contextWindow,
      contextMetadata,
      messages,
      nativeWeb,
      onEvent,
      onError,
      onDone,
    } = input;
    const result = (await this.request("chat.stream", {
      apiKey,
      protocol,
      model,
      ...(contextWindow != null ? { contextWindow } : {}),
      ...(contextMetadata ? { contextMetadata } : {}),
      messages,
      ...(nativeWeb ? { nativeWeb } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    })) as { runId: string };
    const runId = result.runId;
    this.runHandlers.set(runId, {
      onEvent,
      onApproval: () => {},
      onError: (message, errorCode) => {
        // Chat error is terminal; it does not emit a subsequent done event.
        this.runHandlers.delete(runId);
        onError(message, errorCode);
      },
      onDone,
    });
    this.flushEarlyRunEvents(runId);
    return runId;
  }

  async cancelRun(runId: string): Promise<void> {
    await this.request("agent.cancel", { runId });
  }

  async respondApproval(toolUseId: string, allow: boolean): Promise<void> {
    await this.request("approvals.respond", { toolUseId, allow });
  }

  async rollbackCheckpoint(runId: string): Promise<{ ok: true }> {
    const result = (await this.request("checkpoint.rollback", { runId })) as { ok: true };
    return result;
  }

  /**
   * Probes a single MCP server through the sidecar (real runtime env: local
   * PATH / process env), returning tool count on success or the raw failure
   * reason. The sidecar caps connect + listTools at 15s each.
   */
  async testMcpServer(server: {
    name: string;
    config: Record<string, unknown>;
  }): Promise<SidecarMcpTestResult> {
    const result = await this.request("mcp.test", {
      name: server.name,
      config: server.config,
    });
    return result as SidecarMcpTestResult;
  }

  /**
   * Pre-connects to an ACP agent: spawns the process, completes the ACP
   * handshake, and returns the session id, dynamic model list, and agent
   * identity. If an idle entry for the same config already exists inside the
   * sidecar, it is reused without spawning a second process.
   */
  async preconnectAcp(params: {
    acpAgent: { command: string; args?: string[]; env?: Record<string, string> };
    mcpServers?: Record<string, Record<string, unknown>>;
  }): Promise<{
    sessionId: string;
    models: Array<{ id: string; name: string; description?: string }>;
    agentInfo?: { name: string; version: string };
  }> {
    const result = await this.request("acp.preconnect", params);
    return result as {
      sessionId: string;
      models: Array<{ id: string; name: string; description?: string }>;
      agentInfo?: { name: string; version: string };
    };
  }

  async detectCredentials(): Promise<DetectedCredential[]> {
    const result = await this.request("auth.detectCredentials", {});
    return (result as { credentials: DetectedCredential[] }).credentials;
  }

  close(): Promise<void> {
    if (this.socket) {
      try {
        this.socket.close(1000, "client disposing");
      } catch {
        // ignore
      }
    }
    return this.closePromise ?? Promise.resolve();
  }

  private request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.socket) {
      return Promise.reject(new Error("sidecar socket not open"));
    }
    const requestId = generateRequestId();
    const effectiveTimeoutMs =
      timeoutMs ??
      (method === "acp.preconnect" || method === "mcp.test" || method === "checkpoint.rollback"
        ? 60_000
        : 30_000);
    const payload: SidecarOutgoingRequest = {
      type: "request",
      requestId,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new Error(`sidecar request timed out: ${method}`));
        }
      }, effectiveTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.socket?.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new Error(`failed to send request: ${describeError(error)}`));
      }
    });
  }

  private bufferEarlyRunEvent(runId: string, event: SidecarIncomingEvent) {
    const existing = this.earlyRunEvents.get(runId);
    if (existing) {
      if (existing.events.length < 50) existing.events.push(event);
      return;
    }
    const timer = setTimeout(() => {
      this.earlyRunEvents.delete(runId);
    }, 5_000);
    this.earlyRunEvents.set(runId, { events: [event], timer });
  }

  private flushEarlyRunEvents(runId: string) {
    const buffered = this.earlyRunEvents.get(runId);
    if (!buffered) return;
    clearTimeout(buffered.timer);
    this.earlyRunEvents.delete(runId);
    for (const event of buffered.events) {
      this.onServerEvent(event);
    }
  }

  private onIncomingMessage(raw: string) {
    let parsed: SidecarIncoming;
    try {
      parsed = JSON.parse(raw) as SidecarIncoming;
    } catch {
      return;
    }

    if (parsed.type === "response") {
      const pending = this.pending.get(parsed.requestId);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(parsed.requestId);
      if (parsed.ok) {
        pending.resolve(parsed.result);
      } else {
        pending.reject(new Error(parsed.error || "sidecar request failed"));
      }
      return;
    }

    if (parsed.type === "event") {
      this.onServerEvent(parsed);
    }
  }

  private onServerEvent(event: SidecarIncomingEvent) {
    if (event.event === "agent.event") {
      if (!isRecord(event.data)) return;
      const runId = typeof event.data.runId === "string" ? event.data.runId : null;
      if (!runId) return;
      const handlers = this.runHandlers.get(runId);
      if (!handlers) {
        this.bufferEarlyRunEvent(runId, event);
        return;
      }

      const projected = projectSidecarAgentEvent(runId, event.data.event);
      if (projected === null) return;

      if (projected.type === "done") {
        handlers.onDone(runId);
        void handlers.onEvent(projected);
        this.runHandlers.delete(runId);
        return;
      }
      if (projected.type === "error") {
        handlers.onError(projected.content, projected.errorCode);
        this.runHandlers.delete(runId);
        // Still surface the error into the event stream so the UI can
        // show it alongside whatever process rows have already landed.
        void handlers.onEvent(projected);
        return;
      }
      void handlers.onEvent(projected);
      return;
    }

    if (event.event === "approval.request") {
      if (!isRecord(event.data)) return;
      const runId = typeof event.data.runId === "string" ? event.data.runId : null;
      if (!runId) return;
      const handlers = this.runHandlers.get(runId);
      if (!handlers) {
        this.bufferEarlyRunEvent(runId, event);
        return;
      }
      const request: SidecarApprovalRequest = {
        runId,
        toolUseId: typeof event.data.toolUseId === "string" ? event.data.toolUseId : "",
        toolName: typeof event.data.toolName === "string" ? event.data.toolName : "",
        toolInput: isRecord(event.data.toolInput)
          ? (event.data.toolInput as Record<string, unknown>)
          : {},
        decisionReason:
          typeof event.data.decisionReason === "string" ? event.data.decisionReason : undefined,
        blockedPath:
          typeof event.data.blockedPath === "string" ? event.data.blockedPath : undefined,
      };
      void handlers.onApproval(request);
      return;
    }

    if (event.event === "agent.session") {
      if (!isRecord(event.data)) return;
      const runId = typeof event.data.runId === "string" ? event.data.runId : null;
      if (!runId) return;
      const handlers = this.runHandlers.get(runId);
      if (!handlers) {
        this.bufferEarlyRunEvent(runId, event);
        return;
      }
      if (!handlers.onSdkSessionId) return;
      const sessionId =
        typeof event.data.sdkSessionId === "string" ? event.data.sdkSessionId : null;
      if (sessionId) handlers.onSdkSessionId(sessionId);
      return;
    }

    if (event.event === "checkpoint.ready") {
      if (!isRecord(event.data)) return;
      const runId = typeof event.data.runId === "string" ? event.data.runId : null;
      if (!runId) return;
      const handlers = this.runHandlers.get(runId);
      if (!handlers) {
        this.bufferEarlyRunEvent(runId, event);
        return;
      }
      handlers.onCheckpointReady?.(runId);
      return;
    }

    if (event.event === "protocol.error") {
      const message =
        isRecord(event.data) && typeof event.data.error === "string"
          ? event.data.error
          : "sidecar protocol error";
      for (const handlers of this.runHandlers.values()) {
        handlers.onError(message);
      }
    }
  }

  private handleSocketClose() {
    this.features = {};
    this.socket = null;
    for (const handlers of this.runHandlers.values()) {
      handlers.onError("sidecar connection closed");
    }
    this.runHandlers.clear();
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error("sidecar connection closed"));
    }
    this.pending.clear();
    for (const buffered of this.earlyRunEvents.values()) {
      clearTimeout(buffered.timer);
    }
    this.earlyRunEvents.clear();
    if (this.closeResolve) {
      this.closeResolve();
      this.closeResolve = null;
    }
    this.onDisconnect?.();
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return "unknown error";
}

function extractMessageData(event: unknown): unknown {
  if (isRecord(event) && "data" in event) {
    return (event as { data?: unknown }).data;
  }
  return event;
}
