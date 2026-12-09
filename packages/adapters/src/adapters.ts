import type { NativeWebOptions, ProviderChatMetadata, ProviderChatState } from "shared/types";
import {
  ChatResponseRefusedError,
  finishChatStream,
  finishOpenAIChatStream,
} from "./chatStreamError";
import {
  DeepSeekChatMetadata,
  deepseekNativeWebIdentity,
  validateProviderChatState,
} from "./deepseek-native-web";
import {
  disposeResponseReader,
  readErrorResponseText,
  readResponseChunk,
  readResponseText,
  sniffOpenAIStream,
} from "./responseLifecycle";

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; dataBase64: string; fileName?: string };

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string | ChatContentPart[];
  providerState?: ProviderChatState;
}

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  nativeWeb?: NativeWebOptions;
  onMetadata?: (metadata: ProviderChatMetadata) => void;
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  streamFirstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  streamTotalTimeoutMs?: number;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatResponse {
  id: string;
  model: string;
  content: string;
  usage?: ChatUsage;
}

export interface ProviderAdapter {
  chat(options: ChatOptions): Promise<ChatResponse>;
  /**
   * Yields text deltas and *returns* the turn's token usage when the provider
   * reported it.
   *
   * The usage rides on the generator's return value rather than the yield
   * stream so `for await (const chunk of stream)` keeps seeing plain strings.
   * Callers that want the counts must drive the iterator by hand and read
   * `value` from the `done: true` result.
   * Explicit output-limit termination throws ChatStreamTruncatedError after
   * yielded text; the error carries final usage when reported by the provider.
   */
  chatStream(options: ChatOptions): AsyncGenerator<string, ChatUsage | undefined>;
}

import {
  anthropicAuthHeaders,
  buildAnthropicBillingMarker,
  buildAnthropicSystem,
  isAnthropicOAuthToken,
  normalizeAnthropicModelId,
} from "./anthropic-oauth";
import type {
  GenericAgentConversationMessage,
  GenericAgentTurnResult,
  GenericToolDefinition,
} from "./types";

export interface ToolCallingOptions {
  /** Explicitly disable retry for budgeted or charge-sensitive operations. */
  noRetry?: boolean;
  model: string;
  messages: GenericAgentConversationMessage[];
  tools: GenericToolDefinition[];
  toolChoice?: "auto" | { type: "tool"; name: string };
  maxTokens?: number;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
}

export type ToolCallingStreamEvent =
  | { type: "text_delta"; content: string }
  | { type: "tool_call_delta" }
  | { type: "done"; result: GenericAgentTurnResult };

export interface ToolCallingAdapter extends ProviderAdapter {
  runToolCallingTurn(options: ToolCallingOptions): Promise<GenericAgentTurnResult>;
}

export interface StreamingToolCallingAdapter extends ToolCallingAdapter {
  runToolCallingTurnStream(options: ToolCallingOptions): AsyncGenerator<ToolCallingStreamEvent>;
}

export type AdapterProtocol = "openai" | "anthropic" | "google";

type NonSystemChatMessage = Omit<ChatMessage, "role"> & { role: "user" | "assistant" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sleep(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
// Real-world providers, compatible gateways, and multimodal requests can all
// take noticeably longer before the first streamed chunk arrives.
const DEFAULT_STREAM_FIRST_TOKEN_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_CALLING_STREAM_FIRST_TOKEN_TIMEOUT_MS = 90_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_STREAM_TOTAL_TIMEOUT_MS = 180_000;

export function resolveToolCallingStreamFirstTokenTimeoutMs(requestTimeoutMs?: number) {
  const requestTimeout = toFiniteNumber(requestTimeoutMs);
  if (requestTimeout !== null && requestTimeout > 0) {
    return Math.min(requestTimeout, DEFAULT_TOOL_CALLING_STREAM_FIRST_TOKEN_TIMEOUT_MS);
  }
  return DEFAULT_TOOL_CALLING_STREAM_FIRST_TOKEN_TIMEOUT_MS;
}

function shouldRetryStatus(status: number) {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529
  );
}

const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8_000;

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  retry = true,
): Promise<Response> {
  const attempts = retry ? MAX_RETRY_ATTEMPTS : 0;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal });
    } catch (error) {
      if (signal?.aborted || attempt === attempts) throw error;
      const delayMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
      const jitter = Math.random() * delayMs * 0.25;
      await sleep(Math.min(delayMs + jitter, RETRY_MAX_DELAY_MS), signal);
      continue;
    }
    if (response.ok) return response;
    if (!shouldRetryStatus(response.status) || attempt === attempts) return response;
    // This response is being discarded; it must not keep a pooled connection
    // alive after the retry moves on. A stalled cancellation cannot block retry.
    try {
      void response.body?.cancel().catch(() => {});
    } catch {}

    let delayMs: number;
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const parsed = retryAfter ? Number(retryAfter) : NaN;
      delayMs =
        Number.isFinite(parsed) && parsed > 0
          ? Math.min(parsed * 1000, RETRY_MAX_DELAY_MS)
          : RETRY_BASE_DELAY_MS * 2 ** attempt;
    } else {
      delayMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
    }
    const jitter = Math.random() * delayMs * 0.25;
    await sleep(Math.min(delayMs + jitter, RETRY_MAX_DELAY_MS), signal);
  }
  throw new Error("Retry attempts exhausted without a response");
}

function createTimeoutError(message: string) {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

function linkAbortSignal(signal?: AbortSignal) {
  const controller = new AbortController();
  if (!signal) {
    return { controller, cleanup: () => undefined };
  }
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { controller, cleanup: () => undefined };
  }

  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

function createRequestTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const { controller, cleanup: cleanupLinkedSignal } = linkAbortSignal(signal);
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(
        createTimeoutError(`模型响应超时（${Math.round(timeoutMs / 1000)}s）已停止。`),
      );
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      cleanupLinkedSignal();
    },
  };
}

function createStreamTimeoutSignal(options?: {
  signal?: AbortSignal;
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}) {
  const firstTokenTimeoutMs = options?.firstTokenTimeoutMs ?? DEFAULT_STREAM_FIRST_TOKEN_TIMEOUT_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_STREAM_TOTAL_TIMEOUT_MS;
  const { controller, cleanup: cleanupLinkedSignal } = linkAbortSignal(options?.signal);

  let sawFirstChunk = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const firstTokenTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(
        createTimeoutError(
          `模型首个响应超时（${Math.round(firstTokenTimeoutMs / 1000)}s）已停止。`,
        ),
      );
    }
  }, firstTokenTimeoutMs);
  const totalTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(
        createTimeoutError(`模型响应总时长超时（${Math.round(totalTimeoutMs / 1000)}s）已停止。`),
      );
    }
  }, totalTimeoutMs);

  return {
    signal: controller.signal,
    markChunk: () => {
      if (!sawFirstChunk) {
        sawFirstChunk = true;
        clearTimeout(firstTokenTimer);
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(
            createTimeoutError(
              `模型流式输出空闲超时（${Math.round(idleTimeoutMs / 1000)}s）已停止。`,
            ),
          );
        }
      }, idleTimeoutMs);
    },
    cleanup: () => {
      clearTimeout(firstTokenTimer);
      clearTimeout(totalTimer);
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      cleanupLinkedSignal();
    },
  };
}

/**
 * Extracts the payload from a single SSE line, or null when the line carries
 * none (blank line, `:` comment, or a non-`data` field).
 *
 * Shared by all three protocols so they agree on the wire format. The spec
 * makes the space after `data:` optional, and gateways do emit `data:{...}`.
 * Anthropic and Google used to hard-code `"data: "`, which silently dropped
 * *every* event from such a gateway while OpenAI handled it fine — the same
 * relay would stream on one protocol and return an empty reply on another.
 */
export function parseSseDataLine(rawLine: string): string | null {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(":")) return null;
  if (!trimmed.startsWith("data:")) return null;
  return trimmed.slice(5).trimStart();
}

/**
 * Detects a mid-stream error payload (`{"error": {...}}` / `{"type":"error"}`)
 * and returns its message. Gateways emit these when they hit a rate limit or
 * upstream failure part-way through a response; ignoring them makes the answer
 * look like it simply stopped mid-sentence.
 */
export function extractStreamErrorMessage(parsed: unknown): string | null {
  if (!isRecord(parsed)) return null;
  const err = parsed.error;
  if (isRecord(err) && typeof err.message === "string" && err.message.trim()) {
    return err.message;
  }
  if (typeof err === "string" && err.trim()) return err;
  if (parsed.type === "error") {
    return isRecord(err) && typeof err.message === "string" ? err.message : "Streaming error";
  }
  return null;
}

/**
 * Builds a ChatUsage from whatever counts a provider reported, filling missing
 * fields with 0 and deriving the total when it wasn't sent. Returns null when
 * the payload carried no usage at all, so callers can tell "not reported" from
 * "reported as zero".
 */
function buildChatUsage(
  promptTokens: number | null,
  completionTokens: number | null,
  totalTokens: number | null,
): ChatUsage | null {
  if (promptTokens === null && completionTokens === null && totalTokens === null) {
    return null;
  }
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: totalTokens ?? prompt + completion,
  };
}

function rethrowAbortReason(signal: AbortSignal, error: unknown): never {
  if (signal.aborted && signal.reason instanceof Error) {
    throw signal.reason;
  }
  throw error instanceof Error ? error : new Error(String(error));
}

async function readErrorDetail(response: Response, signal?: AbortSignal): Promise<string> {
  let text: string;
  try {
    text = await readErrorResponseText(response, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return response.statusText || "Request failed";
  }
  const normalized = text.trim();
  if (normalized.startsWith("{") || normalized.startsWith("[")) {
    try {
      const data: unknown = JSON.parse(normalized);
      if (isRecord(data)) {
        const error = data.error;
        const message =
          isRecord(error) && typeof error.message === "string"
            ? error.message
            : typeof data.message === "string"
              ? data.message
              : typeof error === "string"
                ? error
                : typeof data.detail === "string"
                  ? data.detail
                  : null;
        if (message?.trim()) return message.trim().slice(0, 800);
      }
      return JSON.stringify(data).slice(0, 800);
    } catch {
      // An oversized diagnostic may end mid-JSON; retain only its bounded prefix.
    }
  }
  return (text || response.statusText || "Request failed").slice(0, 800);
}

type ResponseTimeout = { signal: AbortSignal; cleanup: () => void };
class ProviderResponseError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(formatProviderApiError(status, detail));
  }
}

async function rejectProviderResponse(
  response: Response,
  timeout: ResponseTimeout,
): Promise<never> {
  try {
    timeout.signal.throwIfAborted();
    throw new ProviderResponseError(
      response.status,
      await readErrorDetail(response, timeout.signal),
    );
  } catch (error) {
    rethrowAbortReason(timeout.signal, error);
  } finally {
    timeout.cleanup();
  }
}

async function consumeJsonResponse(response: Response, timeout: ResponseTimeout): Promise<unknown> {
  try {
    timeout.signal.throwIfAborted();
    if (!response.ok) await rejectProviderResponse(response, timeout);
    return JSON.parse(await readResponseText(response, timeout.signal));
  } catch (error) {
    rethrowAbortReason(timeout.signal, error);
  } finally {
    timeout.cleanup();
  }
}

function formatProviderApiError(status: number | undefined, detail: string) {
  const suffix = status ? ` (${status})` : "";
  return `Provider API error${suffix}: ${detail}`;
}

function shouldRetryWithoutForcedToolChoice(detail: string) {
  const normalized = detail.toLowerCase();
  return (
    normalized.includes("tool_choice") &&
    (normalized.includes("does not support being set to required") ||
      normalized.includes("does not support being set to required or object") ||
      normalized.includes("thinking mode"))
  );
}

function asTextContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function isNonSystemMessage(message: ChatMessage): message is NonSystemChatMessage {
  return message.role !== "system";
}

function splitSystem(messages: ChatMessage[]) {
  const systemParts: string[] = [];
  const rest: NonSystemChatMessage[] = [];

  for (const m of messages) {
    if (m.role === "system") {
      const text = asTextContent(m.content).trim();
      if (text) systemParts.push(text);
      continue;
    }
    if (isNonSystemMessage(m)) {
      rest.push(m);
    }
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: rest,
  };
}

function extractOpenAITextContent(rawContent: unknown): string {
  if (typeof rawContent === "string") {
    return rawContent;
  }

  if (!Array.isArray(rawContent)) {
    return "";
  }

  return rawContent
    .filter(
      (item): item is { type?: string; text?: string } =>
        isRecord(item) && typeof item.text === "string",
    )
    .map((item) => item.text ?? "")
    .join("");
}

function normalizeToolNameKey(name: string) {
  let key = (name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  key = key.replace(/^tool/, "");
  key = key.replace(/tool$/, "");
  return key;
}

function canonicalizeToolName(name: string, tools?: GenericToolDefinition[]) {
  const trimmed = name.trim();
  if (!trimmed || !tools || tools.length === 0) {
    return trimmed;
  }

  const directMatch = tools.find((tool) => tool.name === trimmed);
  if (directMatch) {
    return directMatch.name;
  }

  const normalized = normalizeToolNameKey(trimmed);
  if (!normalized) {
    return trimmed;
  }

  const looseMatch = tools.find((tool) => normalizeToolNameKey(tool.name) === normalized);
  return looseMatch?.name ?? trimmed;
}

// Parse tool-call arguments, distinguishing a legitimately-empty argument
// object from a truncated/corrupted one. Silently defaulting unparseable JSON
// to `{}` would run the tool with empty args as if valid — especially harmful
// when the response was cut off (`finish_reason: "length"`).
function parseToolCallArguments(
  argumentsText: string,
  toolName: string,
  finishReason: string | null,
): Record<string, unknown> {
  const trimmed = (argumentsText || "").trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    const truncated = finishReason === "length" ? " (finish_reason=length)" : "";
    throw new Error(
      `Provider API error: tool call arguments truncated${truncated} for "${toolName}"`,
    );
  }
}

function parseOpenAIToolCalls(
  rawToolCalls: unknown,
  tools?: GenericToolDefinition[],
  finishReason: string | null = null,
): GenericAgentTurnResult["toolCalls"] {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }

  return rawToolCalls
    .map((toolCall) => {
      if (!isRecord(toolCall) || !isRecord(toolCall.function)) {
        return null;
      }
      const id = typeof toolCall.id === "string" ? toolCall.id : crypto.randomUUID();
      const name =
        typeof toolCall.function.name === "string"
          ? canonicalizeToolName(toolCall.function.name, tools)
          : "";
      if (!name) return null;
      const argsRaw =
        typeof toolCall.function.arguments === "string" ? toolCall.function.arguments : "";
      const input = parseToolCallArguments(argsRaw, name, finishReason);
      return { id, name, input };
    })
    .filter((toolCall): toolCall is GenericAgentTurnResult["toolCalls"][number] =>
      Boolean(toolCall),
    );
}

function parseOpenAIToolCallingResult(
  data: unknown,
  tools?: GenericToolDefinition[],
): GenericAgentTurnResult {
  if (!isRecord(data)) {
    throw new Error(formatProviderApiError(undefined, "Invalid JSON response"));
  }

  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0];
  const message = isRecord(first) ? first.message : null;
  if (!isRecord(message)) {
    throw new Error(formatProviderApiError(undefined, "Missing response message"));
  }

  const finishReason =
    isRecord(first) && typeof first.finish_reason === "string" ? first.finish_reason : null;

  return {
    text: extractOpenAITextContent(message.content),
    toolCalls: parseOpenAIToolCalls(message.tool_calls, tools, finishReason),
    finishReason,
  };
}

function normalizeBaseUrl(url: string): string {
  let u = url.replace(/\/+$/, "");
  if (u.endsWith("/v1")) u = u.slice(0, -3);
  return u;
}

export class OpenAIAdapter implements ProviderAdapter {
  private apiKey: string;
  private baseUrl: string;

  constructor(apiKey: string, baseUrl?: string) {
    this.apiKey = apiKey;
    const raw = baseUrl || "https://api.openai.com/v1";
    this.baseUrl = `${normalizeBaseUrl(raw)}/v1`;
  }

  private chatMessages(options: ChatOptions) {
    const identity = deepseekNativeWebIdentity(this.baseUrl, options.model);
    return options.messages.map((m) => {
      const state =
        identity && m.role === "assistant"
          ? validateProviderChatState(m.providerState, identity)
          : null;
      return {
        role: m.role,
        content:
          typeof m.content === "string"
            ? m.content
            : m.content.map((p) =>
                p.type === "text"
                  ? { type: "text", text: p.text }
                  : {
                      type: "image_url",
                      image_url: { url: `data:${p.mediaType};base64,${p.dataBase64}` },
                    },
              ),
        ...(state?.serverToolCalls.length ? { server_tool_calls: state.serverToolCalls } : {}),
      };
    });
  }

  private nativeParameters(options: ChatOptions) {
    if (!options.nativeWeb || !deepseekNativeWebIdentity(this.baseUrl, options.model)) return {};
    return {
      tools: [
        ...(options.nativeWeb.search ? [{ type: "deepseek_web_search" }] : []),
        ...(options.nativeWeb.readUrls ? [{ type: "deepseek_read_url" }] : []),
      ],
      thinking: { type: options.nativeWeb.thinking ? "enabled" : "disabled" },
    };
  }

  private metadataCollector(options: ChatOptions) {
    const identity = deepseekNativeWebIdentity(this.baseUrl, options.model);
    return identity ? new DeepSeekChatMetadata(identity, options.onMetadata, options.signal) : null;
  }

  async chat(options: ChatOptions): Promise<ChatResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: options.model,
      messages: this.chatMessages(options),
      ...this.nativeParameters(options),
      temperature: options.temperature,
      max_tokens: options.maxTokens,
    });

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await (this.nativeParameters(options).tools ? fetch : fetchWithRetry)(
        url,
        {
          method: "POST",
          signal: timeout.signal,
          ...(this.nativeParameters(options).tools ? { redirect: "error" as const } : {}),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    const data = await consumeJsonResponse(response, timeout);
    if (!isRecord(data)) {
      throw new Error(formatProviderApiError(undefined, "Invalid JSON response"));
    }
    const metadata = this.metadataCollector(options);
    const rawChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    metadata?.consume(rawChoice, data.usage);
    if (
      isRecord(rawChoice) &&
      rawChoice.finish_reason === "content_filter" &&
      !options.signal?.aborted
    ) {
      throw new ChatResponseRefusedError();
    }
    const id = typeof data.id === "string" ? data.id : "";
    const model = typeof data.model === "string" ? data.model : options.model;
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = choices[0];
    const message = isRecord(first) ? first.message : null;
    const content =
      isRecord(message) && typeof message.content === "string" ? message.content : null;
    if (!content) {
      throw new Error(formatProviderApiError(undefined, "Missing response content"));
    }
    const usageRaw = isRecord(data.usage) ? data.usage : null;
    const promptTokens = usageRaw ? toFiniteNumber(usageRaw.prompt_tokens) : null;
    const completionTokens = usageRaw ? toFiniteNumber(usageRaw.completion_tokens) : null;
    const totalTokens = usageRaw ? toFiniteNumber(usageRaw.total_tokens) : null;
    return {
      id,
      model,
      content,
      usage:
        promptTokens !== null && completionTokens !== null && totalTokens !== null
          ? { promptTokens, completionTokens, totalTokens }
          : undefined,
    };
  }

  async *chatStream(options: ChatOptions): AsyncGenerator<string, ChatUsage | undefined> {
    const metadata = this.metadataCollector(options);
    let streamUsage: ChatUsage | undefined;
    let finishReason: string | undefined;
    const finish = () => {
      if (
        options.nativeWeb &&
        deepseekNativeWebIdentity(this.baseUrl, options.model) &&
        !finishReason &&
        !options.signal?.aborted
      ) {
        throw new Error("Native web response ended before completion");
      }
      return finishOpenAIChatStream(finishReason, streamUsage, options.signal);
    };
    const url = `${this.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: options.model,
      messages: this.chatMessages(options),
      ...this.nativeParameters(options),
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: true,
      // Ask for a final usage-only chunk. Gateways that don't understand this
      // field ignore it, so we simply get no usage rather than an error.
      stream_options: { include_usage: true },
    });

    const timeout = createStreamTimeoutSignal({
      signal: options.signal,
      firstTokenTimeoutMs: options.streamFirstTokenTimeoutMs,
      idleTimeoutMs: options.streamIdleTimeoutMs,
      totalTimeoutMs: options.streamTotalTimeoutMs,
    });
    let response: Response;
    try {
      response = await (this.nativeParameters(options).tools ? fetch : fetchWithRetry)(
        url,
        {
          method: "POST",
          signal: timeout.signal,
          ...(this.nativeParameters(options).tools ? { redirect: "error" as const } : {}),
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }

    if (timeout.signal.aborted && timeout.signal.reason instanceof Error) {
      timeout.cleanup();
      throw timeout.signal.reason;
    }

    if (!response.ok) {
      await rejectProviderResponse(response, timeout);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      timeout.cleanup();
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    const consumeSseBuffer = (flush = false) => {
      const working = flush && buffer.length > 0 ? `${buffer}\n` : buffer;
      const lines = working.split("\n");
      buffer = flush ? "" : lines.pop() || "";

      const payloads: string[] = [];
      let done = false;

      for (const rawLine of lines) {
        const data = parseSseDataLine(rawLine);
        if (data === null) continue;
        if (data === "[DONE]") {
          done = true;
          break;
        }
        payloads.push(data);
      }

      return { payloads, done };
    };

    // Some proxies incorrectly label streaming responses as application/json.
    // Sniff the first chunk: if it looks like SSE ("data:" lines), parse as stream.
    try {
      const initial = await sniffOpenAIStream(reader, decoder, timeout.signal, timeout.markChunk);
      buffer = initial.buffer;
      if (!initial.sse) {
        while (true) {
          const { done, value } = await readResponseChunk(reader, timeout.signal);
          if (done) break;
          timeout.markChunk();
          buffer += decoder.decode(value, { stream: true });
        }
        buffer += decoder.decode();
        const raw = buffer.trim();
        if (!raw) return streamUsage;
        let data: unknown;
        try {
          data = JSON.parse(raw);
        } catch {
          yield raw;
          return streamUsage;
        }
        const streamError = extractStreamErrorMessage(data);
        if (streamError) {
          throw new Error(formatProviderApiError(response.status, streamError));
        }
        const choice =
          isRecord(data) && Array.isArray(data.choices) && isRecord(data.choices[0])
            ? data.choices[0]
            : null;
        const message = choice && isRecord(choice.message) ? choice.message : null;
        const delta = choice && isRecord(choice.delta) ? choice.delta : null;
        metadata?.consume(choice, isRecord(data) ? data.usage : undefined);
        const content = message?.content ?? delta?.content ?? "";
        finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
        const u = isRecord(data) && isRecord(data.usage) ? data.usage : null;
        streamUsage = u
          ? (buildChatUsage(
              toFiniteNumber(u.prompt_tokens),
              toFiniteNumber(u.completion_tokens),
              toFiniteNumber(u.total_tokens),
            ) ?? streamUsage)
          : streamUsage;
        if (finishReason !== "content_filter" && typeof content === "string" && content.length > 0)
          yield content;
        return finish();
      }

      const emitPayload = function* (data: string): Generator<string> {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return; // Skip invalid JSON
        }
        // The include_usage chunk arrives last and carries an empty choices
        // array, so record it before the delta handling below skips it.
        if (isRecord(parsed) && isRecord(parsed.usage)) {
          const u = parsed.usage;
          streamUsage =
            buildChatUsage(
              toFiniteNumber(u.prompt_tokens),
              toFiniteNumber(u.completion_tokens),
              toFiniteNumber(u.total_tokens),
            ) ?? streamUsage;
        }
        // A gateway that rate-limits or fails mid-response emits an error
        // payload here. Skipping it (the old behaviour) made the answer look
        // like it just stopped mid-sentence.
        const errorMessage = extractStreamErrorMessage(parsed);
        if (errorMessage) {
          throw new Error(formatProviderApiError(undefined, errorMessage));
        }
        if (!isRecord(parsed)) return;
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const first = isRecord(choices[0]) ? (choices[0] as Record<string, unknown>) : null;
        if (typeof first?.finish_reason === "string") finishReason = first.finish_reason;
        const delta = first && isRecord(first.delta) ? first.delta : null;
        options.signal?.throwIfAborted();
        metadata?.consume(first, parsed.usage);
        const content = delta?.content;
        if (
          finishReason !== "content_filter" &&
          typeof content === "string" &&
          content.length > 0
        ) {
          yield content;
        }
      };

      while (true) {
        const { payloads, done: sseDone } = consumeSseBuffer();
        for (const data of payloads) {
          yield* emitPayload(data);
        }
        if (sseDone) return finish();

        const { done: streamDone, value } = await readResponseChunk(reader, timeout.signal);
        if (streamDone) {
          buffer += decoder.decode();
          const remaining = consumeSseBuffer(true);
          for (const data of remaining.payloads) {
            yield* emitPayload(data);
          }
          if (remaining.done) return finish();
          break;
        }
        timeout.markChunk();
        buffer += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      // A verdict already received cannot be downgraded by a lost usage trailer.
      if (!options.signal?.aborted && finishReason === "content_filter")
        throw new ChatResponseRefusedError(streamUsage);
      rethrowAbortReason(timeout.signal, error);
    } finally {
      disposeResponseReader(reader);
      timeout.cleanup();
    }
    return finish();
  }

  async runToolCallingTurn(options: ToolCallingOptions): Promise<GenericAgentTurnResult> {
    const url = `${this.baseUrl}/chat/completions`;
    const payload: Record<string, unknown> = {
      model: options.model,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      messages: options.messages.map((message) => {
        if (message.role === "system" || message.role === "user") {
          return {
            role: message.role,
            content: message.content,
          };
        }
        if (message.role === "assistant") {
          return {
            role: "assistant",
            content: message.content || "",
            ...(message.toolCalls && message.toolCalls.length > 0
              ? {
                  tool_calls: message.toolCalls.map((toolCall) => ({
                    id: toolCall.id,
                    type: "function",
                    function: {
                      name: toolCall.name,
                      arguments: JSON.stringify(toolCall.input),
                    },
                  })),
                }
              : {}),
          };
        }
        if (message.role !== "tool") {
          return {
            role: "user",
            content: message.content,
          };
        }
        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content: message.content,
        };
      }),
      tools: options.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      })),
      tool_choice:
        options.toolChoice && options.toolChoice !== "auto"
          ? {
              type: "function",
              function: { name: options.toolChoice.name },
            }
          : "auto",
    };
    if (!options.tools.length) {
      delete payload.tools;
      delete payload.tool_choice;
      delete payload.toolConfig;
    }
    const body = JSON.stringify(payload);

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
        },
        timeout.signal,
        options.noRetry !== true,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    const data = await consumeJsonResponse(response, timeout);
    return parseOpenAIToolCallingResult(data, options.tools);
  }

  async *runToolCallingTurnStream(
    options: ToolCallingOptions,
  ): AsyncGenerator<ToolCallingStreamEvent> {
    const url = `${this.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: options.model,
      messages: options.messages.map((message) => {
        if (message.role === "system" || message.role === "user") {
          return {
            role: message.role,
            content: message.content,
          };
        }
        if (message.role === "assistant") {
          return {
            role: "assistant",
            content: message.content || "",
            ...(message.toolCalls && message.toolCalls.length > 0
              ? {
                  tool_calls: message.toolCalls.map((toolCall) => ({
                    id: toolCall.id,
                    type: "function",
                    function: {
                      name: toolCall.name,
                      arguments: JSON.stringify(toolCall.input),
                    },
                  })),
                }
              : {}),
          };
        }
        if (message.role !== "tool") {
          return {
            role: "user",
            content: message.content,
          };
        }
        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content: message.content,
        };
      }),
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      ...(options.tools.length > 0
        ? {
            tools: options.tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              },
            })),
            tool_choice:
              options.toolChoice && options.toolChoice !== "auto"
                ? {
                    type: "function",
                    function: { name: options.toolChoice.name },
                  }
                : "auto",
          }
        : {}),
      stream: true,
    });

    const timeout = createStreamTimeoutSignal({
      signal: options.signal,
      totalTimeoutMs: options.requestTimeoutMs ?? DEFAULT_STREAM_TOTAL_TIMEOUT_MS,
      firstTokenTimeoutMs: resolveToolCallingStreamFirstTokenTimeoutMs(options.requestTimeoutMs),
    });
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
        },
        timeout.signal,
        options.noRetry !== true,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }

    if (timeout.signal.aborted && timeout.signal.reason instanceof Error) {
      timeout.cleanup();
      throw timeout.signal.reason;
    }

    if (!response.ok) {
      await rejectProviderResponse(response, timeout);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      timeout.cleanup();
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let sawToolCallDelta = false;
    let text = "";
    let finishReason: string | null = null;
    const toolCallsByIndex = new Map<
      number,
      { id?: string; name: string; argumentsText: string }
    >();
    // Some gateways (DeepSeek/Qwen/proxies) omit `index` on streamed tool-call
    // fragments. Without a fallback slot, distinct parallel calls collapse into
    // one corrupted entry. Track a synthetic slot: a fragment carrying a new
    // tool-call `id` starts a new slot, otherwise it appends to the current one.
    let lastToolCallKey: number | null = null;
    let nextSyntheticToolCallKey = 0;

    const emitParsedPayload = function* (payload: string): Generator<ToolCallingStreamEvent> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const streamError = extractStreamErrorMessage(parsed);
      if (streamError) {
        throw new Error(formatProviderApiError(response.status, streamError));
      }
      const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
      if (!isRecord(choice)) return;

      if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) {
        finishReason = choice.finish_reason;
      }

      const delta = isRecord(choice.delta) ? choice.delta : null;
      if (!delta) return;

      const content = delta.content;
      if (typeof content === "string" && content.length > 0) {
        text += content;
        yield { type: "text_delta", content };
      }

      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (const toolCall of toolCalls) {
        if (!isRecord(toolCall)) continue;
        const hasNewId = typeof toolCall.id === "string" && toolCall.id.trim().length > 0;
        let index: number;
        if (typeof toolCall.index === "number") {
          index = toolCall.index;
          // Keep the synthetic counter past every explicit index so a later
          // index-less fragment can't be handed a slot that collides with a
          // real `index:0` entry and merge two distinct calls.
          if (index >= nextSyntheticToolCallKey) {
            nextSyntheticToolCallKey = index + 1;
          }
        } else if (hasNewId || lastToolCallKey === null) {
          index = nextSyntheticToolCallKey++;
        } else {
          index = lastToolCallKey;
        }
        lastToolCallKey = index;
        const current = toolCallsByIndex.get(index) || {
          id: undefined,
          name: "",
          argumentsText: "",
        };
        if (typeof toolCall.id === "string" && toolCall.id.trim()) {
          current.id = toolCall.id;
        }
        const toolFunction = isRecord(toolCall.function) ? toolCall.function : null;
        if (toolFunction) {
          // Some OpenAI-compat gateways repeat the full `function.name` on every
          // tool-call delta; assign it once instead of concatenating so it isn't
          // doubled ("bashbash…") and then failing canonicalizeToolName.
          if (typeof toolFunction.name === "string" && toolFunction.name.trim() && !current.name) {
            current.name = toolFunction.name;
          }
          if (typeof toolFunction.arguments === "string" && toolFunction.arguments.length > 0) {
            current.argumentsText += toolFunction.arguments;
          }
        }
        toolCallsByIndex.set(index, current);
        if (!sawToolCallDelta) {
          sawToolCallDelta = true;
          yield { type: "tool_call_delta" };
        }
      }
    };

    const buildResult = (): GenericAgentTurnResult => {
      const toolCalls = [...toolCallsByIndex.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([, toolCall]) => {
          const id = toolCall.id || crypto.randomUUID();
          const name = canonicalizeToolName(toolCall.name, options.tools);
          if (!name) return null;
          const input = parseToolCallArguments(toolCall.argumentsText, name, finishReason);
          return { id, name, input };
        })
        .filter((toolCall): toolCall is GenericAgentTurnResult["toolCalls"][number] =>
          Boolean(toolCall),
        );

      return { text, toolCalls, finishReason };
    };

    const consumeSseBuffer = (flush = false) => {
      const working = flush && buffer.length > 0 ? `${buffer}\n` : buffer;
      const lines = working.split("\n");
      buffer = flush ? "" : lines.pop() || "";

      const payloads: string[] = [];
      let done = false;
      for (const rawLine of lines) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trimStart();
        if (data === "[DONE]") {
          done = true;
          break;
        }
        payloads.push(data);
      }
      return { payloads, done };
    };

    try {
      const initial = await sniffOpenAIStream(reader, decoder, timeout.signal, timeout.markChunk);
      buffer = initial.buffer;
      if (!initial.sse) {
        while (true) {
          const { done, value } = await readResponseChunk(reader, timeout.signal);
          if (done) break;
          timeout.markChunk();
          buffer += decoder.decode(value, { stream: true });
        }
        buffer += decoder.decode();
        const raw = buffer.trim();
        if (!raw) {
          yield { type: "done", result: buildResult() };
          return;
        }
        yield {
          type: "done",
          result: parseOpenAIToolCallingResult(JSON.parse(raw), options.tools),
        };
        return;
      }

      while (true) {
        const { payloads, done } = consumeSseBuffer();
        for (const payload of payloads) {
          for (const event of emitParsedPayload(payload)) {
            yield event;
          }
        }
        if (done) {
          yield { type: "done", result: buildResult() };
          return;
        }

        const next = await readResponseChunk(reader, timeout.signal);
        if (next.done) {
          buffer += decoder.decode();
          const remaining = consumeSseBuffer(true);
          for (const payload of remaining.payloads) {
            for (const event of emitParsedPayload(payload)) {
              yield event;
            }
          }
          yield { type: "done", result: buildResult() };
          return;
        }
        timeout.markChunk();
        buffer += decoder.decode(next.value, { stream: true });
      }
    } catch (error) {
      rethrowAbortReason(timeout.signal, error);
    } finally {
      disposeResponseReader(reader);
      timeout.cleanup();
    }
  }
}

export class AnthropicAdapter implements ProviderAdapter {
  private baseUrl: string;
  // The key is never kept as a field: everything downstream reads `authHeader`,
  // which the constructor derives once. Storing it too meant a second copy of a
  // secret living on the instance for no reader.
  private authHeader: Record<string, string>;
  // Non-null only for Claude Code OAuth tokens: the billing marker that must go
  // out as its own `system[0]` block (see anthropic-oauth.ts).
  private billingMarker: string | null;

  constructor(apiKey: string, baseUrl?: string, options?: AnthropicAdapterOptions) {
    const raw = baseUrl || "https://api.anthropic.com";
    this.baseUrl = raw.replace(/\/+$/, "").replace(/\/v1$/, "");
    this.authHeader = anthropicAuthHeaders(apiKey);
    this.billingMarker = isAnthropicOAuthToken(apiKey)
      ? (options?.billingMarker ?? buildAnthropicBillingMarker())
      : null;
  }

  /** Applies the OAuth model-id rule; API-key requests pass the model through. */
  private requestModel(model: string): string {
    return normalizeAnthropicModelId(model, this.billingMarker !== null);
  }

  /**
   * The `system` field of the request body. API keys keep the plain-string form
   * (some Anthropic-compatible gateways only accept that); OAuth tokens send the
   * billing marker as its own first block, even when there is no prompt.
   */
  private systemField(system: string | undefined): Record<string, unknown> {
    if (this.billingMarker === null) return system ? { system } : {};
    return { system: buildAnthropicSystem(this.billingMarker, [system]) };
  }

  async chat(options: ChatOptions): Promise<ChatResponse> {
    const split = splitSystem(options.messages);
    const url = `${this.baseUrl}/v1/messages`;
    const body = JSON.stringify({
      model: this.requestModel(options.model),
      ...this.systemField(split.system),
      messages: split.messages.map((m) => {
        if (typeof m.content === "string") {
          return { role: m.role, content: [{ type: "text", text: m.content || " " }] };
        }
        const blocks = m.content.map((p) => {
          if (p.type === "text") return { type: "text", text: p.text || " " };
          return {
            type: "image",
            source: { type: "base64", media_type: p.mediaType, data: p.dataBase64 },
          };
        });
        return {
          role: m.role,
          content: blocks.length > 0 ? blocks : [{ type: "text", text: " " }],
        };
      }),
      temperature: options.temperature,
      max_tokens: options.maxTokens || 4096,
    });

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.authHeader,
            "anthropic-version": "2023-06-01",
          },
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    const data = await consumeJsonResponse(response, timeout);
    if (!isRecord(data)) {
      throw new Error("Provider API error: Invalid JSON response");
    }
    const id = typeof data.id === "string" ? data.id : "";
    const model = typeof data.model === "string" ? data.model : options.model;
    const blocks = Array.isArray(data.content) ? data.content : [];
    // content[0] may be a non-text block (e.g. a thinking block); collect every
    // text block so a valid answer after such a block is not dropped.
    const content = blocks
      .filter(
        (block): block is { type?: string; text?: string } =>
          isRecord(block) && block.type === "text" && typeof block.text === "string",
      )
      .map((block) => block.text ?? "")
      .join("");
    if (!content) {
      throw new Error("Provider API error: Missing response content");
    }
    const usageRaw = isRecord(data.usage) ? data.usage : null;
    const promptTokens = usageRaw ? toFiniteNumber(usageRaw.input_tokens) : null;
    const completionTokens = usageRaw ? toFiniteNumber(usageRaw.output_tokens) : null;
    return {
      id,
      model,
      content,
      usage:
        promptTokens !== null && completionTokens !== null
          ? {
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
            }
          : undefined,
    };
  }

  async *chatStream(options: ChatOptions): AsyncGenerator<string, ChatUsage | undefined> {
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let finishReason: string | undefined;
    const split = splitSystem(options.messages);
    const url = `${this.baseUrl}/v1/messages`;
    const body = JSON.stringify({
      model: this.requestModel(options.model),
      ...this.systemField(split.system),
      messages: split.messages.map((m) => {
        if (typeof m.content === "string") {
          return { role: m.role, content: [{ type: "text", text: m.content || " " }] };
        }
        const blocks = m.content.map((p) => {
          if (p.type === "text") return { type: "text", text: p.text || " " };
          return {
            type: "image",
            source: { type: "base64", media_type: p.mediaType, data: p.dataBase64 },
          };
        });
        return {
          role: m.role,
          content: blocks.length > 0 ? blocks : [{ type: "text", text: " " }],
        };
      }),
      temperature: options.temperature,
      max_tokens: options.maxTokens || 4096,
      stream: true,
    });

    const timeout = createStreamTimeoutSignal({
      signal: options.signal,
      firstTokenTimeoutMs: options.streamFirstTokenTimeoutMs,
      idleTimeoutMs: options.streamIdleTimeoutMs,
      totalTimeoutMs: options.streamTotalTimeoutMs,
    });
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.authHeader,
            "anthropic-version": "2023-06-01",
          },
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }

    if (timeout.signal.aborted && timeout.signal.reason instanceof Error) {
      timeout.cleanup();
      throw timeout.signal.reason;
    }

    if (!response.ok) {
      await rejectProviderResponse(response, timeout);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      timeout.cleanup();
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    const emitLine = function* (line: string): Generator<string> {
      const data = parseSseDataLine(line);
      if (data === null || data === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        // Skip invalid JSON
        return;
      }
      if (!isRecord(parsed)) return;
      // Anthropic emits mid-stream error events (overloaded/rate-limit);
      // surface them instead of silently truncating the stream.
      const errorMessage = extractStreamErrorMessage(parsed);
      if (errorMessage) {
        throw new Error(formatProviderApiError(undefined, errorMessage));
      }
      // Usage arrives in two places: message_start carries input_tokens, and
      // the closing message_delta carries the final output_tokens. Merge them.
      if (parsed.type === "message_start" && isRecord(parsed.message)) {
        const u = isRecord(parsed.message.usage) ? parsed.message.usage : null;
        if (u) {
          promptTokens = toFiniteNumber(u.input_tokens) ?? promptTokens;
          completionTokens = toFiniteNumber(u.output_tokens) ?? completionTokens;
        }
      }
      if (parsed.type === "message_delta" && isRecord(parsed.delta)) {
        const reason = parsed.delta.stop_reason;
        if (typeof reason === "string") finishReason = reason;
      }
      if (parsed.type === "message_delta" && isRecord(parsed.usage)) {
        const u = parsed.usage;
        promptTokens = toFiniteNumber(u.input_tokens) ?? promptTokens;
        completionTokens = toFiniteNumber(u.output_tokens) ?? completionTokens;
      }
      if (parsed.type === "content_block_delta") {
        const delta = isRecord(parsed.delta) ? parsed.delta : null;
        const text = delta?.text;
        if (typeof text === "string" && text.length > 0) {
          yield text;
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await readResponseChunk(reader, timeout.signal);
        if (done) break;

        timeout.markChunk();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          yield* emitLine(line);
        }
      }
      // Flush the decoder (a multi-byte char may straddle the final chunk) and
      // process any trailing line the body left without a closing newline, so
      // the last delta is not dropped.
      buffer += decoder.decode();
      if (buffer.length > 0) {
        yield* emitLine(buffer);
      }
    } catch (error) {
      rethrowAbortReason(timeout.signal, error);
    } finally {
      disposeResponseReader(reader);
      timeout.cleanup();
    }
    return finishChatStream(
      finishReason,
      buildChatUsage(promptTokens, completionTokens, null) ?? undefined,
      options.signal,
    );
  }

  async runToolCallingTurn(options: ToolCallingOptions): Promise<GenericAgentTurnResult> {
    const url = `${this.baseUrl}/v1/messages`;
    const systemMessages = options.messages.filter((message) => message.role === "system");
    const system =
      systemMessages.length > 0
        ? systemMessages.map((message) => message.content).join("\n\n")
        : undefined;

    // Coalesce a run of adjacent tool-result messages into a SINGLE user message
    // holding multiple tool_result blocks. Parallel tool calls (assistant + tool +
    // tool) would otherwise map to two consecutive user messages, which Anthropic
    // rejects with "messages: roles must alternate".
    const mappedMessages: Array<Record<string, unknown>> = [];
    for (const message of options.messages) {
      if (message.role === "system") continue;
      if (message.role === "user") {
        mappedMessages.push({
          role: "user",
          content: [{ type: "text", text: message.content || " " }],
        });
        continue;
      }
      if (message.role === "assistant") {
        const contentBlocks: Array<Record<string, unknown>> = [];
        if (message.content) {
          contentBlocks.push({ type: "text", text: message.content });
        }
        for (const toolCall of message.toolCalls || []) {
          contentBlocks.push({
            type: "tool_use",
            id: toolCall.id,
            name: toolCall.name,
            input: toolCall.input,
          });
        }
        mappedMessages.push({
          role: "assistant",
          content: contentBlocks.length > 0 ? contentBlocks : [{ type: "text", text: " " }],
        });
        continue;
      }
      if (message.role !== "tool") {
        mappedMessages.push({
          role: "user",
          content: [{ type: "text", text: message.content || " " }],
        });
        continue;
      }
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content || " ",
        ...(message.isError ? { is_error: true } : {}),
      };
      const last = mappedMessages[mappedMessages.length - 1];
      const lastContent = last && Array.isArray(last.content) ? last.content : null;
      if (last && last.role === "user" && lastContent && lastContent[0]?.type === "tool_result") {
        lastContent.push(toolResultBlock);
      } else {
        mappedMessages.push({ role: "user", content: [toolResultBlock] });
      }
    }

    const payload: Record<string, unknown> = {
      model: this.requestModel(options.model),
      ...this.systemField(system),
      messages: mappedMessages,
      tools: options.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      })),
      tool_choice:
        options.toolChoice && options.toolChoice !== "auto"
          ? { type: "tool", name: options.toolChoice.name }
          : { type: "auto" },
      max_tokens: options.maxTokens || 8192,
    };
    if (!options.tools.length) {
      delete payload.tools;
      delete payload.tool_choice;
      delete payload.toolConfig;
    }
    const body = JSON.stringify(payload);

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.authHeader,
            "anthropic-version": "2023-06-01",
          },
          body,
        },
        timeout.signal,
        options.noRetry !== true,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    let data: unknown;
    try {
      data = await consumeJsonResponse(response, timeout);
    } catch (error) {
      if (
        error instanceof ProviderResponseError &&
        !options.noRetry &&
        options.toolChoice &&
        options.toolChoice !== "auto" &&
        shouldRetryWithoutForcedToolChoice(error.detail)
      ) {
        return this.runToolCallingTurn({ ...options, toolChoice: "auto" });
      }
      throw error;
    }
    if (!isRecord(data)) {
      throw new Error("Provider API error: Invalid JSON response");
    }

    const contentBlocks = Array.isArray(data.content) ? data.content : [];
    const text = contentBlocks
      .filter(
        (block): block is { type?: string; text?: string } =>
          isRecord(block) && block.type === "text" && typeof block.text === "string",
      )
      .map((block) => block.text ?? "")
      .join("");

    const toolCalls = contentBlocks
      .map((block) => {
        if (!isRecord(block) || block.type !== "tool_use") {
          return null;
        }
        const id = typeof block.id === "string" ? block.id : crypto.randomUUID();
        const name =
          typeof block.name === "string" ? canonicalizeToolName(block.name, options.tools) : "";
        if (!name) return null;
        const input = isRecord(block.input) ? block.input : {};
        return { id, name, input };
      })
      .filter((toolCall): toolCall is GenericAgentTurnResult["toolCalls"][number] =>
        Boolean(toolCall),
      );

    return {
      text,
      toolCalls,
      finishReason: typeof data.stop_reason === "string" ? data.stop_reason : null,
    };
  }
}

// ---------------------------------------------------------------------------
// Google Gemini Adapter
// ---------------------------------------------------------------------------

function buildGeminiContents(messages: ChatMessage[]) {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "model" : "user";
    const parts: Array<Record<string, unknown>> = [];
    if (typeof m.content === "string") {
      parts.push({ text: m.content || " " });
    } else {
      for (const p of m.content) {
        if (p.type === "text") {
          parts.push({ text: p.text || " " });
        } else {
          parts.push({
            inlineData: { mimeType: p.mediaType, data: p.dataBase64 },
          });
        }
      }
    }
    if (parts.length === 0) parts.push({ text: " " });
    contents.push({ role, parts });
  }
  return contents;
}

function buildGeminiToolCallingContents(messages: GenericAgentConversationMessage[]) {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content || " " }] });
    } else if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls || []) {
        parts.push({ functionCall: { name: tc.name, args: tc.input } });
      }
      if (parts.length === 0) parts.push({ text: " " });
      contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      // Coalesce a run of adjacent tool results into a single entry with multiple
      // functionResponse parts, so parallel tool calls stay paired with the model
      // turn instead of splitting into consecutive user entries that mis-pair.
      const functionResponsePart = {
        functionResponse: {
          name: m.name,
          response: { content: m.content },
        },
      };
      const last = contents[contents.length - 1];
      if (
        last &&
        last.role === "user" &&
        last.parts.length > 0 &&
        "functionResponse" in last.parts[0]
      ) {
        last.parts.push(functionResponsePart);
      } else {
        contents.push({ role: "user", parts: [functionResponsePart] });
      }
    }
  }
  return contents;
}

function extractGeminiSystemInstruction(
  messages: ChatMessage[] | GenericAgentConversationMessage[],
) {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      const text = typeof m.content === "string" ? m.content : "";
      if (text.trim()) parts.push(text.trim());
    }
  }
  return parts.length > 0 ? { parts: parts.map((t) => ({ text: t })) } : undefined;
}

// Gemini finish reasons that mean the generation was stopped/blocked rather than
// completing normally (STOP / MAX_TOKENS are the healthy ones).
// See https://ai.google.dev/api/generate-content#FinishReason
const GEMINI_BLOCKING_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "OTHER",
]);

function extractGeminiBlock(data: Record<string, unknown>): {
  blockReason: string | null;
  finishReason: string | null;
  hasCandidates: boolean;
} {
  const promptFeedback = isRecord(data.promptFeedback) ? data.promptFeedback : null;
  const blockReason =
    promptFeedback && typeof promptFeedback.blockReason === "string"
      ? promptFeedback.blockReason
      : null;
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const first = candidates[0];
  const finishReason =
    isRecord(first) && typeof first.finishReason === "string" ? first.finishReason : null;
  return { blockReason, finishReason, hasCandidates: candidates.length > 0 };
}

// Returns a specific detail string when a Gemini generation was blocked (prompt
// blocked or a safety/recitation finish reason), or null when it stopped for a
// benign reason. Lets callers distinguish a block from a genuinely empty reply.
function geminiBlockDetail(blockReason: string | null, finishReason: string | null): string | null {
  if (blockReason) {
    return `Prompt blocked by Gemini safety filters (blockReason: ${blockReason})`;
  }
  if (finishReason && GEMINI_BLOCKING_FINISH_REASONS.has(finishReason)) {
    return `Generation stopped by Gemini (finishReason: ${finishReason})`;
  }
  return null;
}

export class GoogleAdapter implements ToolCallingAdapter {
  private apiKey: string;
  private baseUrl: string;

  constructor(apiKey: string, baseUrl?: string) {
    this.apiKey = apiKey;
    const raw = baseUrl || "https://generativelanguage.googleapis.com";
    this.baseUrl = raw.replace(/\/+$/, "").replace(/\/v1beta$/, "");
  }

  private modelUrl(model: string, method: string) {
    const normalizedModel = model.replace(/^models\//, "");
    return `${this.baseUrl}/v1beta/models/${encodeURIComponent(normalizedModel)}:${method}`;
  }

  // Send OAuth access tokens via Bearer and API keys via `x-goog-api-key`
  // header instead of the URL query string so credentials never leak to logs.
  private authHeaders(): Record<string, string> {
    if (this.apiKey.startsWith("ya29.")) {
      return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      };
    }
    return { "Content-Type": "application/json", "x-goog-api-key": this.apiKey };
  }

  async chat(options: ChatOptions): Promise<ChatResponse> {
    const url = this.modelUrl(options.model, "generateContent");
    const systemInstruction = extractGeminiSystemInstruction(options.messages);
    const body = JSON.stringify({
      ...(systemInstruction ? { systemInstruction } : {}),
      contents: buildGeminiContents(options.messages),
      generationConfig: {
        ...(options.temperature != null ? { temperature: options.temperature } : {}),
        ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
      },
    });

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: this.authHeaders(),
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    const data = await consumeJsonResponse(response, timeout);
    if (!isRecord(data)) {
      throw new Error("Gemini API error: Invalid JSON response");
    }

    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const first = candidates[0];
    const content =
      isRecord(first) && isRecord(first.content) && Array.isArray(first.content.parts)
        ? (first.content.parts as Array<Record<string, unknown>>)
            .filter((p) => typeof p.text === "string" && p.thought !== true)
            .map((p) => p.text as string)
            .join("")
        : "";

    if (!content) {
      const { blockReason, finishReason, hasCandidates } = extractGeminiBlock(data);
      const detail =
        geminiBlockDetail(blockReason, finishReason) ??
        (hasCandidates ? "Empty response content from Gemini" : "Gemini returned no candidates");
      throw new Error(formatProviderApiError(response.status, detail));
    }

    const usageRaw = isRecord(data.usageMetadata) ? data.usageMetadata : null;
    const promptTokens = usageRaw ? toFiniteNumber(usageRaw.promptTokenCount) : null;
    const completionTokens = usageRaw ? toFiniteNumber(usageRaw.candidatesTokenCount) : null;
    const totalTokens = usageRaw ? toFiniteNumber(usageRaw.totalTokenCount) : null;

    return {
      id: "",
      model: options.model,
      content,
      // Report whatever token counts are present (partial usage) rather than
      // dropping usage entirely when only one count is available.
      usage:
        promptTokens !== null || completionTokens !== null || totalTokens !== null
          ? {
              promptTokens: promptTokens ?? 0,
              completionTokens: completionTokens ?? 0,
              totalTokens: totalTokens ?? (promptTokens ?? 0) + (completionTokens ?? 0),
            }
          : undefined,
    };
  }

  async *chatStream(options: ChatOptions): AsyncGenerator<string, ChatUsage | undefined> {
    let streamUsage: ChatUsage | undefined;
    const url = `${this.modelUrl(options.model, "streamGenerateContent")}?alt=sse`;
    const systemInstruction = extractGeminiSystemInstruction(options.messages);
    const body = JSON.stringify({
      ...(systemInstruction ? { systemInstruction } : {}),
      contents: buildGeminiContents(options.messages),
      generationConfig: {
        ...(options.temperature != null ? { temperature: options.temperature } : {}),
        ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
      },
    });

    const timeout = createStreamTimeoutSignal({
      signal: options.signal,
      firstTokenTimeoutMs: options.streamFirstTokenTimeoutMs,
      idleTimeoutMs: options.streamIdleTimeoutMs,
      totalTimeoutMs: options.streamTotalTimeoutMs,
    });
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: this.authHeaders(),
          body,
        },
        timeout.signal,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }

    if (!response.ok) {
      await rejectProviderResponse(response, timeout);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      timeout.cleanup();
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    // Track block signals so a stream that yields no text because it was blocked
    // (SAFETY / RECITATION / prompt blocked) surfaces an error instead of a
    // silent blank assistant turn.
    let sawText = false;
    let blockReason: string | null = null;
    let finishReason: string | null = null;

    const emitLine = function* (line: string): Generator<string> {
      const raw = parseSseDataLine(line);
      if (raw === null || raw === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return; // Skip invalid JSON
      }
      // Surface mid-stream errors rather than ending the turn silently.
      const errorMessage = extractStreamErrorMessage(parsed);
      if (errorMessage) {
        throw new Error(formatProviderApiError(undefined, errorMessage));
      }
      if (isRecord(parsed)) {
        // Gemini repeats usageMetadata on every chunk with running totals;
        // the last one wins.
        if (isRecord(parsed.usageMetadata)) {
          const u = parsed.usageMetadata;
          streamUsage =
            buildChatUsage(
              toFiniteNumber(u.promptTokenCount),
              toFiniteNumber(u.candidatesTokenCount),
              toFiniteNumber(u.totalTokenCount),
            ) ?? streamUsage;
        }
        const block = extractGeminiBlock(parsed);
        if (block.blockReason) blockReason = block.blockReason;
        if (block.finishReason) finishReason = block.finishReason;
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        const first = candidates[0];
        if (isRecord(first) && isRecord(first.content) && Array.isArray(first.content.parts)) {
          for (const part of first.content.parts as Array<Record<string, unknown>>) {
            if (typeof part.text === "string" && part.text.length > 0 && part.thought !== true) {
              sawText = true;
              yield part.text;
            }
          }
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await readResponseChunk(reader, timeout.signal);
        if (done) break;

        timeout.markChunk();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          yield* emitLine(line);
        }
      }
      // Flush the decoder (a multi-byte char may straddle the final chunk) and
      // process any trailing line the body left without a closing newline, so
      // the last delta is not dropped.
      buffer += decoder.decode();
      if (buffer.length > 0) {
        yield* emitLine(buffer);
      }
    } catch (error) {
      rethrowAbortReason(timeout.signal, error);
    } finally {
      disposeResponseReader(reader);
      timeout.cleanup();
    }

    if (!sawText) {
      const detail = geminiBlockDetail(blockReason, finishReason);
      if (detail) {
        throw new Error(formatProviderApiError(response.status, detail));
      }
    }
    return finishChatStream(finishReason, streamUsage, options.signal);
  }

  async runToolCallingTurn(options: ToolCallingOptions): Promise<GenericAgentTurnResult> {
    const url = this.modelUrl(options.model, "generateContent");
    const systemInstruction = extractGeminiSystemInstruction(options.messages);
    const tools = [
      {
        functionDeclarations: options.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        })),
      },
    ];

    const payload: Record<string, unknown> = {
      ...(systemInstruction ? { systemInstruction } : {}),
      contents: buildGeminiToolCallingContents(options.messages),
      tools,
      toolConfig:
        options.toolChoice && options.toolChoice !== "auto"
          ? {
              functionCallingConfig: {
                mode: "ANY",
                allowedFunctionNames: [options.toolChoice.name],
              },
            }
          : { functionCallingConfig: { mode: "AUTO" } },
    };
    if (!options.tools.length) {
      delete payload.tools;
      delete payload.tool_choice;
      delete payload.toolConfig;
    }
    if (options.maxTokens) payload.generationConfig = { maxOutputTokens: options.maxTokens };
    const body = JSON.stringify(payload);

    const timeout = createRequestTimeoutSignal(
      options.signal,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: this.authHeaders(),
          body,
        },
        timeout.signal,
        options.noRetry !== true,
      );
    } catch (error) {
      timeout.cleanup();
      rethrowAbortReason(timeout.signal, error);
    }
    const data = await consumeJsonResponse(response, timeout);
    if (!isRecord(data)) {
      throw new Error("Gemini API error: Invalid JSON response");
    }

    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const first = candidates[0];
    const parts =
      isRecord(first) && isRecord(first.content) && Array.isArray(first.content.parts)
        ? (first.content.parts as Array<Record<string, unknown>>)
        : [];

    const text = parts
      .filter((p) => typeof p.text === "string" && p.thought !== true)
      .map((p) => p.text as string)
      .join("");

    const toolCalls: GenericAgentTurnResult["toolCalls"] = [];
    for (const p of parts) {
      if (!isRecord(p.functionCall)) continue;
      const fc = p.functionCall as Record<string, unknown>;
      const name = typeof fc.name === "string" ? canonicalizeToolName(fc.name, options.tools) : "";
      if (!name) continue;
      const input = isRecord(fc.args) ? (fc.args as Record<string, unknown>) : {};
      toolCalls.push({ id: crypto.randomUUID(), name, input });
    }

    const finishReason =
      isRecord(first) && typeof first.finishReason === "string" ? first.finishReason : null;

    // A blocked prompt yields no candidates (or a safety/recitation finish
    // reason) with no text and no tool calls; throw so the agent loop can tell
    // "blocked" apart from "model deliberately emitted nothing".
    if (!text && toolCalls.length === 0) {
      const { blockReason, hasCandidates } = extractGeminiBlock(data);
      const detail = geminiBlockDetail(blockReason, finishReason);
      if (detail || !hasCandidates) {
        throw new Error(
          formatProviderApiError(response.status, detail ?? "Gemini returned no candidates"),
        );
      }
    }

    return { text, toolCalls, finishReason };
  }
}

export type AnthropicAdapterOptions = {
  /**
   * Billing marker for Claude Code OAuth tokens. The sidecar injects one built
   * from the locally installed CLI version; when omitted the verified default
   * from `buildAnthropicBillingMarker()` is used. Ignored for API keys.
   */
  billingMarker?: string;
};

export type CreateAdapterOptions = {
  anthropic?: AnthropicAdapterOptions;
};

export function createAdapter(
  protocol: string,
  apiKey: string,
  baseUrl?: string,
  options?: CreateAdapterOptions,
): ProviderAdapter {
  const normalized = (protocol || "").trim().toLowerCase() as AdapterProtocol | string;
  if (normalized === "acp") {
    // An ACP channel stores a local agent launch config, not provider
    // credentials — falling through to the OpenAI adapter would send that
    // config as a bearer token. Fail loudly at the single chokepoint instead.
    throw new Error("ACP 渠道仅支持桌面端 Agent 模式，不支持对话补全接口");
  }
  if (normalized === "anthropic") {
    return new AnthropicAdapter(apiKey, baseUrl, options?.anthropic);
  }
  if (normalized === "google") {
    return new GoogleAdapter(apiKey, baseUrl);
  }
  // Default to OpenAI-compatible (e.g. openai/deepseek/qwen/doubao/others with OpenAI-compatible baseUrl).
  return new OpenAIAdapter(apiKey, baseUrl);
}

export function supportsToolCalling(adapter: ProviderAdapter): adapter is ToolCallingAdapter {
  return typeof (adapter as Partial<ToolCallingAdapter>).runToolCallingTurn === "function";
}

export function supportsStreamingToolCalling(
  adapter: ProviderAdapter,
): adapter is StreamingToolCallingAdapter {
  return (
    typeof (adapter as Partial<StreamingToolCallingAdapter>).runToolCallingTurnStream === "function"
  );
}
