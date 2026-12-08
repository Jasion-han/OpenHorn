import {
  ChatResponseRefusedError,
  ChatStreamTruncatedError,
  type ChatUsage,
  deepseekNativeWebIdentity,
  filterChatProviderState,
  safeCitationUrl,
  supportsDeepSeekNativeWeb,
  validateChatCitations,
  validateProviderChatState,
} from "adapters";
import { attachments, conversations, messages, sidecarSyncReceipts } from "db";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { answerModelMetadata } from "shared/answer-metadata";
import {
  boundChatContext,
  CHAT_MAX_CONTEXT_MESSAGES,
  CHAT_MAX_CONTEXT_TOKENS,
  ChatContextBudgetError,
  estimateContextMessageTokens,
} from "shared/context-budget";
import { resolveContextPolicy } from "shared/context-policy";
import { isDataOnlyPrompt } from "shared/data-only";
import { LIBRARY_SYSTEM_TAG, readLibraryChatQuestion } from "shared/library";
import {
  assistantFinishReason,
  assistantMessageContent,
  chatFailureFinishReason,
} from "shared/message-text";
import type {
  ChatPreparationRequest,
  ModelContextMetadata,
  NativeWebOptions,
  ProviderChatMetadata,
  ProviderChatState,
  SidecarSavePreconditions,
  SidecarSaveResult,
} from "shared/types";
import { type ChatContentPart, type ChatMessage, createAdapter } from "../agent-adapters";
import { client, db } from "../db";
import { generateId } from "../utils";
import { createSseStream, type SseContext, type SseEvent } from "../utils/sse";
import { withAppendedSystemPrompt } from "./appendSystemPrompt";
import {
  buildAttachmentPayloadFromIds,
  getEmbeddingApiKey,
  LOCAL_ATTACHMENT_PATH_PREFIX,
  linkAttachmentsToMessage,
  removeAttachmentFiles,
} from "./attachmentService";
import { getResolvedChannelForConversation } from "./channelService";
import {
  beginChatMutation,
  bindChatMutation,
  type ChatMutationOwner,
  invalidateChatMutation,
  ownsChatMutation,
  releaseChatMutation,
} from "./chatMutationOwnership";
import {
  beginChatPreparation,
  cancelChatPreparation as cancelOwnedPreparation,
} from "./chatPreparationCancellation";
import { recordChannelFailure, recordChannelSuccess } from "./circuitBreaker";
import { buildLiveContext, type LiveContextResult, toStoredLiveMetadata } from "./liveCapabilities";
import { classifyLiveRouteWithModel } from "./liveRouteClassifier";
import { messageSaveToken, SidecarSaveConflictError } from "./messageSaveToken";
import { classifyProviderError } from "./providerErrorSummary";
import { deleteChunksByAttachment, retrieveContext } from "./ragService";
import { mergeSystemPromptParts, RESPONSE_STYLE_GUARDRAILS } from "./responseStyle";
import { buildLinkContext, SEARCH_SETTINGS_KEYS, type SearchCitation } from "./searchService";
import { getSettingValues } from "./settingsService";
import { completeSidecarChannelProbe, prepareWithSidecarChannelProbe } from "./sidecarChannelProbe";
import { getRecentSummaries, maybeSummarize } from "./summaryService";

const GLOBAL_SYSTEM_PROMPT_KEY = "chat.systemPrompt";

type ChatLiveContext = LiveContextResult & {
  native?: ProviderChatMetadata;
  providerState?: ProviderChatState;
};
async function buildExternalChatContext(
  input: Parameters<typeof buildLiveContext>[0],
): Promise<LiveContextResult> {
  input.signal?.throwIfAborted();
  const live = await buildLiveContext(input);
  input.signal?.throwIfAborted();
  if (input.dataOnly || !input.forceWebSearch) return live;
  const urls = [
    ...new Set(
      (input.prompt.match(/https?:\/\/[^\s<>"'`]+/g) ?? [])
        .slice(0, 10)
        .map((url) => url.replace(/[)>\]）】。，、；：！？,.;!?]+$/, "")),
    ),
  ].slice(0, 3);
  if (!urls.length) return live;
  const links = await buildLinkContext({
    urls,
    webSearchEnabled: true,
    userSettings: input.userSettings,
    signal: input.signal,
    fetchImpl: input.fetchImpl,
  });
  if (links.status !== "live")
    return {
      ...live,
      systemContext: [live.systemContext, links.systemContext].filter(Boolean).join("\n\n"),
    };
  return {
    ...live,
    status: "live",
    source: { type: "web_search", provider: links.provider },
    systemContext: [live.systemContext, links.systemContext].filter(Boolean).join("\n\n"),
    citations:
      validateChatCitations([...(live.citations ?? []), ...links.citations]) ?? live.citations,
  };
}

function updateNativeMetadata(
  liveContext: ChatLiveContext,
  send?: (event: { type: string; [key: string]: unknown }) => void,
) {
  return (metadata: ProviderChatMetadata) => {
    const filtered = answerModelMetadata(metadata);
    const { providerState, ...display } = filtered;
    liveContext.native = display;
    if (providerState) liveContext.providerState = providerState;
    if (filtered.refused) liveContext.citations = [];
    send?.({ type: "chat_metadata", metadata: display });
    if (filtered.refused) send?.({ type: "citations", citations: [] });
  };
}
function serializeProviderState(liveContext: ChatLiveContext) {
  return liveContext.providerState ? JSON.stringify(liveContext.providerState) : null;
}

class ChatMutationSupersededError extends Error {}

function requireChatMutation(owner: ChatMutationOwner) {
  if (!ownsChatMutation(owner)) throw new ChatMutationSupersededError();
}

async function hasMutationQuestion(
  owner: ChatMutationOwner,
  writer: Pick<typeof db, "select"> = db,
) {
  if (!ownsChatMutation(owner) || !owner.userMessageId || !owner.conversationId) return false;
  const [question] = await writer
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, owner.userMessageId),
        eq(messages.conversationId, owner.conversationId),
        eq(messages.role, "user"),
      ),
    )
    .limit(1);
  return Boolean(question) && ownsChatMutation(owner);
}

async function persistMutationReply(
  owner: ChatMutationOwner,
  assistantMessageId: string,
  values: Partial<typeof messages.$inferInsert> & { content: string },
) {
  let applied = false;
  await db.transaction(async (tx) => {
    if (!(await hasMutationQuestion(owner, tx))) return;
    const result = await tx
      .update(messages)
      .set(values)
      .where(
        and(
          eq(messages.id, assistantMessageId),
          eq(messages.conversationId, owner.conversationId ?? ""),
          eq(messages.role, "assistant"),
          or(eq(messages.mode, "chat"), isNull(messages.mode)),
          or(isNull(messages.agentRun), eq(messages.agentRun, "")),
        ),
      );
    if (Number(result.rowsAffected) !== 1) return;
    await ftsUpsert(assistantMessageId, owner.conversationId ?? "", values.content, tx);
    requireChatMutation(owner);
    applied = true;
  });
  return applied;
}
// ---------------------------------------------------------------------------
// FTS5 sync helpers — best-effort; the virtual table may not exist in test
// environments that skip bootstrapDatabase().
// ---------------------------------------------------------------------------

async function ftsUpsert(
  messageId: string,
  conversationId: string,
  content: string,
  writer: Pick<typeof db, "run"> = db,
): Promise<void> {
  try {
    await writer.run(sql`DELETE FROM messages_fts WHERE message_id = ${messageId}`);
    if (!content) return;
    const truncated = content.substring(0, 5000);
    await writer.run(
      sql`INSERT INTO messages_fts(message_id, conversation_id, content) VALUES (${messageId}, ${conversationId}, ${truncated})`,
    );
  } catch {
    // FTS table may not exist yet (tests, pre-migration DBs)
  }
}

async function ftsDeleteMessage(messageId: string): Promise<void> {
  try {
    await client.execute({
      sql: `DELETE FROM messages_fts WHERE message_id = ?`,
      args: [messageId],
    });
  } catch {
    // best-effort
  }
}

export async function ftsDeleteConversation(conversationId: string): Promise<void> {
  try {
    await client.execute({
      sql: `DELETE FROM messages_fts WHERE conversation_id = ?`,
      args: [conversationId],
    });
  } catch {
    // best-effort
  }
}

/**
 * Agent turns run only in the desktop sidecar. The server once planned
 * "task-backed" agent turns itself, but nothing executes or approves those any
 * more — a request for one would only produce a reply that never arrives. Every
 * entry point that would have started one rejects with this error instead.
 */
export class AgentModeUnsupportedError extends Error {
  readonly code = "agent_mode_unsupported";
  constructor() {
    super(
      "Agent mode runs in the desktop app's local runtime; the server does not execute agent turns.",
    );
    this.name = "AgentModeUnsupportedError";
  }
}

/** Preparation failed after creating a turn; retain its identity and safe end state. */
export class ChatTurnPreparationError extends Error {
  readonly finishReason: "context_budget_exceeded" | "error";
  readonly code: "chat_context_budget_exceeded" | "chat_preparation_failed";
  constructor(
    error: unknown,
    readonly userMessageId: string,
    readonly assistantMessageId: string,
  ) {
    super(error instanceof Error ? error.message : "Failed to prepare chat");
    this.name = "ChatTurnPreparationError";
    const budget = error instanceof ChatContextBudgetError;
    this.finishReason = budget ? "context_budget_exceeded" : "error";
    this.code = budget ? "chat_context_budget_exceeded" : "chat_preparation_failed";
  }
}

async function buildChatMessagesForTurn(
  userId: string,
  context: Parameters<typeof buildChatMessages>[1],
  systemPrompt: string | null,
  conversationId: string,
  turn: {
    userMessageId: string;
    assistantMessageId: string;
    model: string | null;
    createdAt?: Date;
    keepPrevious?: boolean;
    contextWindow?: number | null;
    contextMetadata?: ModelContextMetadata | null;
    protocol?: string;
    baseUrl?: string | null;
    mutation?: ChatMutationOwner;
  },
) {
  try {
    const policy = resolveContextPolicy({
      model: turn.model ?? "",
      protocol: turn.protocol,
      contextWindow: turn.contextWindow,
      contextMetadata: turn.contextMetadata,
      mode: "chat",
    });
    return await buildChatMessages(userId, context, systemPrompt, conversationId, {
      maxTokens: policy.maxInputTokens,
      maxMessages: policy.maxMessages,
      replaySource: turn.protocol
        ? { protocol: turn.protocol, baseUrl: turn.baseUrl, model: turn.model ?? "" }
        : undefined,
    });
  } catch (error) {
    if (turn.mutation) requireChatMutation(turn.mutation);
    const failure = new ChatTurnPreparationError(
      error,
      turn.userMessageId,
      turn.assistantMessageId,
    );
    // A failed zero-output retry keeps the previous answer and all its metadata.
    if (!turn.keepPrevious) {
      const persistFailure = async (writer: Pick<typeof db, "select" | "insert" | "run">) => {
        if (turn.mutation) {
          if (!(await hasMutationQuestion(turn.mutation, writer))) {
            invalidateChatMutation(turn.mutation.userId, turn.userMessageId);
            requireChatMutation(turn.mutation);
          }
          const [previous] = await writer
            .select()
            .from(messages)
            .where(eq(messages.id, turn.assistantMessageId))
            .limit(1);
          if (
            previous &&
            (previous.conversationId !== conversationId ||
              previous.role !== "assistant" ||
              previous.mode === "agent" ||
              previous.agentRun)
          ) {
            invalidateChatMutation(turn.mutation.userId, turn.userMessageId);
            requireChatMutation(turn.mutation);
          }
        }
        await writer
          .insert(messages)
          .values({
            id: turn.assistantMessageId,
            conversationId,
            role: "assistant",
            content: "",
            model: turn.model,
            mode: "chat",
            finishReason: failure.finishReason,
            createdAt: turn.createdAt ?? new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: messages.id,
            set: {
              content: "",
              model: turn.model,
              finishReason: failure.finishReason,
              usage: null,
              liveMetadata: null,
              citations: null,
              updatedAt: new Date(),
            },
          });
        await ftsUpsert(turn.assistantMessageId, conversationId, "", writer);
        if (turn.mutation) requireChatMutation(turn.mutation);
      };
      if (turn.mutation) await db.transaction(persistFailure);
      else await persistFailure(db);
    }
    throw failure;
  }
}

function createChatSseStream(
  handler: (send: (event: SseEvent) => void, ctx: SseContext) => Promise<void>,
  mutation?: ChatMutationOwner,
) {
  return createSseStream(async (send, ctx) => {
    const forwardAbort = () => mutation?.abortController.abort(ctx.signal.reason);
    if (ctx.signal.aborted) forwardAbort();
    else if (mutation) ctx.signal.addEventListener("abort", forwardAbort, { once: true });
    const ownedSend = (event: SseEvent) => {
      if (!mutation || ownsChatMutation(mutation)) send(event);
    };
    try {
      if (mutation) requireChatMutation(mutation);
      await handler(
        ownedSend,
        mutation
          ? { abortController: mutation.abortController, signal: mutation.abortController.signal }
          : ctx,
      );
    } catch (error) {
      if (mutation && !ownsChatMutation(mutation)) return;
      if (!(error instanceof ChatTurnPreparationError)) throw error;
      ownedSend({
        type: "error",
        message: error.message,
        content: "",
        messageId: error.assistantMessageId,
        ...(error.code === "chat_context_budget_exceeded" ? { errorCode: error.code } : {}),
      });
    } finally {
      if (mutation) {
        ctx.signal.removeEventListener("abort", forwardAbort);
        releaseChatMutation(mutation);
      }
    }
  });
}

export class ChatModeUnsupportedError extends Error {
  readonly code = "chat_mode_unsupported";
  constructor() {
    super("ACP 渠道仅支持桌面端 Agent 模式，请切换到 Agent 模式后重试。");
    this.name = "ChatModeUnsupportedError";
  }
}

async function resolveChatChannelForConversation(
  userId: string,
  conversation: Parameters<typeof getResolvedChannelForConversation>[1],
) {
  const resolved = await getResolvedChannelForConversation(userId, conversation);
  if (resolved?.channel.protocol === "acp") throw new ChatModeUnsupportedError();
  return resolved;
}

export interface SendMessageInput {
  conversationId: string;
  content: string;
  attachments?: string[];
  mode?: "chat" | "agent";
}

export interface StreamMessageInput {
  conversationId: string;
  content: string;
  attachments?: string[];
  /** Only "chat" is served; anything else is an agent request and is rejected. */
  mode?: "chat" | "agent";
}

type LiveStatusPayload = {
  type: "live_status";
  status: "live" | "offline";
  route: "local" | "structured_live" | "web_search" | "research" | "direct_model";
  label?: string;
};

type CitationsPayload = {
  type: "citations";
  citations: SearchCitation[];
};

function normalizeChatContent(
  content: string | ChatContentPart[],
): string | ChatContentPart[] | null {
  if (typeof content === "string") {
    const text = content.trim();
    return text ? text : null;
  }

  const parts = content
    .filter((part) => {
      if (part.type === "image") return true;
      return Boolean(part.text?.trim());
    })
    .map((part) => {
      if (part.type === "image") return part;
      return { ...part, text: part.text.trim() };
    });

  return parts.length > 0 ? parts : null;
}

function mergeChatContent(
  left: string | ChatContentPart[],
  right: string | ChatContentPart[],
): string | ChatContentPart[] {
  if (typeof left === "string" && typeof right === "string") {
    return `${left}\n\n${right}`;
  }

  const asParts = (value: string | ChatContentPart[]): ChatContentPart[] => {
    if (typeof value === "string") {
      return [{ type: "text", text: value }];
    }
    return value;
  };

  return [...asParts(left), { type: "text", text: "\n\n" }, ...asParts(right)];
}

function appendChatMessage(
  chatMessages: ChatMessage[],
  role: ChatMessage["role"],
  content: string | ChatContentPart[],
  providerState?: ProviderChatState,
) {
  if (providerState && role === "assistant") {
    chatMessages.push({ role, content, providerState });
    return;
  }
  const normalized = normalizeChatContent(content);
  if (!normalized) return;

  const last = chatMessages[chatMessages.length - 1];
  if (last && last.role === role && !last.providerState) {
    last.content = mergeChatContent(last.content, normalized);
    return;
  }

  chatMessages.push({ role, content: normalized });
}

function buildEffectiveSystemPrompt(
  systemPrompt: string | null | undefined,
  liveContext: LiveContextResult,
) {
  return mergeSystemPromptParts(systemPrompt, RESPONSE_STYLE_GUARDRAILS, liveContext.systemContext);
}

function buildLiveStatusPayload(liveContext: LiveContextResult): LiveStatusPayload {
  return {
    type: "live_status",
    status: liveContext.status,
    route: liveContext.route,
    label: liveContext.userLabel,
  };
}

function serializeLiveMetadata(liveContext: ChatLiveContext) {
  return JSON.stringify({
    ...toStoredLiveMetadata(liveContext),
    ...(liveContext.native ? { native: liveContext.native } : {}),
  });
}

function serializeCitations(citations?: SearchCitation[]) {
  return citations && citations.length > 0 ? JSON.stringify(citations) : null;
}

function buildCitationsPayload(citations?: SearchCitation[]): CitationsPayload | null {
  if (!citations || citations.length === 0) return null;
  return {
    type: "citations",
    citations,
  };
}

async function buildUserContentWithAttachments(
  userId: string,
  content: string,
  attachmentIds?: string[],
) {
  if (!attachmentIds || attachmentIds.length === 0) {
    return content;
  }

  const payload = await buildAttachmentPayloadFromIds(attachmentIds, userId);
  const images = payload.images || [];
  const ctx = payload.textContext || "";

  let text = content || "";
  if (ctx) {
    text = text.trim() ? `${text}\n\n${ctx}` : ctx;
  }
  if (!text.trim() && images.length > 0) {
    text = "Please analyze the attached image(s).";
  }

  if (images.length === 0) {
    return text;
  }

  const parts: ChatContentPart[] = [{ type: "text", text }];
  for (const img of images) {
    if (/\[page \d+\]\.jpg$/i.test(img.fileName))
      parts.push({ type: "text", text: `PDF page image: ${JSON.stringify(img.fileName)}` });
    parts.push({
      type: "image",
      mediaType: img.fileType,
      dataBase64: img.dataBase64,
      fileName: img.fileName,
    });
  }
  return parts;
}

export async function buildChatMessages(
  userId: string,
  conversationMessages: Array<{
    role: string;
    content: string;
    attachments?: string | null;
    providerState?: unknown;
  }>,
  systemPrompt?: string | null,
  conversationId?: string | null,
  limits: {
    maxTokens?: number;
    maxMessages?: number;
    replaySource?: { protocol: string; baseUrl?: string | null; model: string };
  } = {},
): Promise<ChatMessage[]> {
  const chatMessages: ChatMessage[] = [];

  let effectiveSystemPrompt = systemPrompt || "";
  const dataOnly = isDataOnlyPrompt(effectiveSystemPrompt);

  // For new conversations (< 3 messages), inject historical summaries as memory
  if (!dataOnly && conversationId && conversationMessages.length < 3) {
    try {
      const summaries = await getRecentSummaries(userId, conversationId);
      if (summaries.length > 0) {
        const memoryBlock = summaries
          .map((s) => `### ${s.title || "未命名会话"}\n${s.summary}`)
          .join("\n\n");
        const memoryPrompt = `\n\n## 历史对话记忆\n以下是用户近期对话的摘要，可供参考（不必主动提及，仅在相关时引用）：\n\n${memoryBlock}`;
        effectiveSystemPrompt = effectiveSystemPrompt
          ? effectiveSystemPrompt + memoryPrompt
          : memoryPrompt.trim();
      }
    } catch {
      // Best-effort: do not block the conversation
    }
  }

  // RAG context injection — retrieve relevant document chunks for the user's
  // latest query and append them to the system prompt so the model can reference
  // uploaded documents during the conversation.
  const lastUserMsg = conversationMessages.filter((m) => m.role === "user").pop();
  const currentLibrarySources =
    effectiveSystemPrompt.trimStart().startsWith(LIBRARY_SYSTEM_TAG) &&
    !!lastUserMsg &&
    !!readLibraryChatQuestion(lastUserMsg.content);
  if (currentLibrarySources) {
    effectiveSystemPrompt +=
      "\nUse only the sources in the latest question as evidence and use that question's source numbering. Earlier questions and answers are context for understanding the follow-up.";
  }
  if (lastUserMsg && !dataOnly) {
    try {
      const embeddingCreds = await getEmbeddingApiKey(userId);
      if (embeddingCreds) {
        const ragContext = await retrieveContext(
          lastUserMsg.content,
          userId,
          embeddingCreds.apiKey,
          embeddingCreds.baseUrl,
        );
        if (ragContext) {
          effectiveSystemPrompt = `${effectiveSystemPrompt || ""}\n\n## 相关文档上下文\n\n${ragContext}`;
        }
      }
    } catch {
      // RAG retrieval failure must not block normal conversation
    }
  }

  if (effectiveSystemPrompt) {
    appendChatMessage(chatMessages, "system", effectiveSystemPrompt);
  }

  // Bound attachment expansion work before fetching old files. Retain the
  // current request even when pathological trailing rows exceed the coarse
  // cap; the final budget below always validates the actual expanded payload.
  let currentUserIndex = conversationMessages.length - 1;
  while (currentUserIndex >= 0 && conversationMessages[currentUserIndex]?.role !== "user") {
    currentUserIndex--;
  }
  const startIndex = Math.min(
    Math.max(0, conversationMessages.length - (limits.maxMessages ?? CHAT_MAX_CONTEXT_MESSAGES)),
    Math.max(0, currentUserIndex),
  );
  const coarseMessages = conversationMessages.filter(
    (message, index) => index >= startIndex || message.role === "system",
  );
  type StoredMessage = (typeof coarseMessages)[number];
  const expandMessage = async (
    message: StoredMessage,
    historical = false,
  ): Promise<ChatMessage | null> => {
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "system") {
      return null;
    }
    const earlierLibraryTurn = historical && currentLibrarySources;
    const contentText =
      earlierLibraryTurn && message.role === "user"
        ? (readLibraryChatQuestion(message.content)?.question ?? message.content)
        : message.content;
    if (message.role === "user" && message.attachments) {
      let attachmentIds: string[] = [];
      try {
        attachmentIds = JSON.parse(message.attachments) as string[];
      } catch {
        attachmentIds = [];
      }
      const content = await buildUserContentWithAttachments(userId, contentText, attachmentIds);
      const normalized = normalizeChatContent(content);
      return normalized ? { role: "user", content: normalized } : null;
    }
    const state =
      message.role === "assistant" && !earlierLibraryTurn
        ? validateProviderChatState(message.providerState)
        : null;
    // Empty tool-bearing assistant messages still carry the signed URL context.
    if (state) {
      const candidate: ChatMessage = {
        role: "assistant",
        content: message.content,
        providerState: state,
      };
      const source = limits.replaySource;
      const filtered = source
        ? filterChatProviderState([candidate], source.protocol, source.baseUrl, source.model)[0]
        : candidate;
      if (filtered.providerState) return filtered;
    }
    const normalized = normalizeChatContent(contentText);
    return normalized ? { role: message.role, content: normalized } : null;
  };

  // Instructions and the current turn are protected before old attachments are
  // fetched. Expand older question/answer groups newest-first; once a group no
  // longer fits, no earlier attachment can belong to the contiguous suffix.
  for (const message of coarseMessages.filter((message) => message.role === "system")) {
    const expanded = await expandMessage(message);
    if (expanded) chatMessages.push(expanded);
  }
  const turns = coarseMessages.filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
  let currentTurnIndex = turns.length - 1;
  while (currentTurnIndex >= 0 && turns[currentTurnIndex]?.role !== "user") currentTurnIndex--;
  const current: ChatMessage[] = [];
  for (const message of turns.slice(Math.max(0, currentTurnIndex))) {
    const expanded = await expandMessage(message);
    if (expanded) current.push(expanded);
  }
  const protectedMessages = [...chatMessages, ...current];
  boundChatContext(protectedMessages, limits);
  let tokenCount = protectedMessages.reduce(
    (sum, message) => sum + estimateContextMessageTokens(message),
    0,
  );
  let messageCount = protectedMessages.length;
  const historicalRows = turns.slice(0, Math.max(0, currentTurnIndex));
  const groups: StoredMessage[][] = [];
  for (const message of historicalRows) {
    if (message.role === "user") groups.push([message]);
    else groups.at(-1)?.push(message);
  }
  const expandedGroups: ChatMessage[][] = [];
  let expandedHistoryRows = 0;
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    if (!group) continue;
    const expanded: ChatMessage[] = [];
    for (const message of group) {
      const normalized = await expandMessage(message, true);
      if (normalized) expanded.push(normalized);
    }
    expandedHistoryRows += group.length;
    expandedGroups.push(expanded);
    tokenCount += expanded.reduce((sum, message) => sum + estimateContextMessageTokens(message), 0);
    messageCount += expanded.length;
    if (
      tokenCount > (limits.maxTokens ?? CHAT_MAX_CONTEXT_TOKENS) ||
      messageCount > (limits.maxMessages ?? CHAT_MAX_CONTEXT_MESSAGES)
    ) {
      break;
    }
  }
  const expandedMessages = [...chatMessages, ...expandedGroups.reverse().flat(), ...current];
  const bounded: ChatMessage[] = [];
  for (const message of boundChatContext(expandedMessages, {
    ...limits,
    omittedMessages:
      conversationMessages.length -
      coarseMessages.length +
      historicalRows.length -
      expandedHistoryRows,
  })) {
    // Preserve signed transcripts atomically while retaining system coalescing.
    appendChatMessage(
      bounded,
      message.role,
      message.content,
      "providerState" in message ? message.providerState : undefined,
    );
  }
  return bounded;
}

async function getConversationForUser(userId: string, conversationId: string) {
  const result = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
    .limit(1);

  if (result.length === 0) {
    throw new Error("Conversation not found");
  }

  return result[0];
}

export async function getMessages(conversationId: string) {
  const result = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt));

  return result;
}

export async function getMessagesForUser(userId: string, conversationId: string) {
  // Ownership guard: prevent cross-user reads of messages by guessing conversationId.
  await getConversationForUser(userId, conversationId);
  return (await getMessages(conversationId)).map((row) => ({
    ...row,
    saveToken: messageSaveToken(row),
  }));
}

export async function getMessagesForUserWithAttachments(userId: string, conversationId: string) {
  // Ownership guard
  await getConversationForUser(userId, conversationId);
  // Stored rows are final: agent turns are persisted by the sidecar once they
  // end, and the legacy server-run (task-backed) turns were settled by a
  // one-time bootstrap migration — nothing on the read path needs re-syncing.
  const result = (await getMessages(conversationId)).map((row) => ({
    ...row,
    saveToken: messageSaveToken(row),
  }));

  const messageIds = result.map((m) => m.id);
  if (messageIds.length === 0) return result;

  const rows = await db
    .select({
      id: attachments.id,
      messageId: attachments.messageId,
      fileName: attachments.fileName,
      fileType: attachments.fileType,
      fileSize: attachments.fileSize,
    })
    .from(attachments)
    .where(inArray(attachments.messageId, messageIds));

  const byMessage = new Map<
    string,
    Array<{ id: string; fileName: string; fileType: string; fileSize: number }>
  >();
  for (const row of rows) {
    const mid = row.messageId;
    if (!mid) continue;
    const list = byMessage.get(mid) || [];
    list.push({
      id: row.id,
      fileName: row.fileName,
      fileType: row.fileType,
      fileSize: row.fileSize,
    });
    byMessage.set(mid, list);
  }

  return result.map((m) => ({
    ...m,
    attachmentsMeta: byMessage.get(m.id) || [],
  }));
}

export async function sendMessage(userId: string, input: SendMessageInput) {
  if (input.mode !== undefined && input.mode !== "chat") {
    throw new AgentModeUnsupportedError();
  }
  const conversation = await getConversationForUser(userId, input.conversationId);
  const resolvedChannel = await resolveChatChannelForConversation(userId, conversation);

  const userMessageId = generateId();
  const now = new Date();

  await db.insert(messages).values({
    id: userMessageId,
    conversationId: input.conversationId,
    role: "user",
    content: input.content,
    mode: "chat",
    attachments: input.attachments ? JSON.stringify(input.attachments) : null,
    agentRun: null,
    createdAt: now,
  });
  await ftsUpsert(userMessageId, input.conversationId, input.content);

  if (input.attachments?.length) {
    await linkAttachmentsToMessage(input.attachments, userMessageId, userId);
  }

  await db
    .update(conversations)
    .set({
      updatedAt: now,
      lastMode: modeForLatestUserRequest(input.conversationId, userMessageId, "chat"),
    })
    .where(eq(conversations.id, input.conversationId));

  const settings = await getSettingValues(userId, [
    GLOBAL_SYSTEM_PROMPT_KEY,
    ...SEARCH_SETTINGS_KEYS,
  ]);
  const baseSystemPrompt = conversation.systemPrompt || settings[GLOBAL_SYSTEM_PROMPT_KEY] || null;
  const classifier = resolvedChannel
    ? (prompt: string) =>
        classifyLiveRouteWithModel({
          protocol: resolvedChannel.channel.protocol,
          apiKey: resolvedChannel.apiKey,
          baseUrl: resolvedChannel.channel.baseUrl,
          modelId: resolvedChannel.modelId,
          prompt,
        })
    : undefined;

  const conversationMessages = await getMessages(input.conversationId);

  const liveContext: ChatLiveContext = await buildExternalChatContext({
    userId,
    prompt: input.content,
    userSettings: settings,
    tavilyEnvKey: process.env.TAVILY_API_KEY ?? null,
    forceWebSearch: Boolean(conversation.forceWebSearch),
    dataOnly: isDataOnlyPrompt(baseSystemPrompt),
    classifier,
  });
  const assistantMessageId = generateId();
  const chatMessages = await buildChatMessagesForTurn(
    userId,
    conversationMessages,
    buildEffectiveSystemPrompt(baseSystemPrompt, liveContext),
    input.conversationId,
    {
      userMessageId,
      assistantMessageId,
      model: resolvedChannel?.modelId ?? null,
      contextWindow: resolvedChannel?.contextWindow,
      contextMetadata: resolvedChannel?.contextMetadata,
      protocol: resolvedChannel?.channel.protocol,
      baseUrl: resolvedChannel?.channel.baseUrl,
    },
  );

  let responseContent = "";
  let responseUsage: ChatUsage | undefined;
  let responseErrorCode: "response_truncated" | "response_refused" | undefined;
  let responseFailed = false;
  let responseModel: string | null = null;

  if (resolvedChannel) {
    const channelId = resolvedChannel.channel.id;
    const adapter = createAdapter(
      resolvedChannel.channel.protocol,
      resolvedChannel.apiKey,
      resolvedChannel.channel.baseUrl || undefined,
    );
    responseModel = resolvedChannel.modelId;

    // Failure metadata stays separate from exact accumulated model text,
    // including empty output and unfinished UI programs.
    try {
      const stream = await adapter.chatStream({
        model: resolvedChannel.modelId,
        messages: chatMessages,
        nativeWeb: undefined,
        onMetadata: (metadata) => {
          updateNativeMetadata(liveContext)(metadata);
          if (metadata.refused) responseContent = "";
        },
        maxTokens: resolveContextPolicy({
          model: resolvedChannel.modelId,
          protocol: resolvedChannel.channel.protocol,
          contextWindow: resolvedChannel.contextWindow,
          contextMetadata: resolvedChannel.contextMetadata,
          mode: "chat",
        }).maxOutputTokens,
      });

      while (true) {
        const next = await stream.next();
        if (next.done) {
          responseUsage = next.value;
          break;
        }
        const chunk = next.value;
        if (typeof chunk !== "string" || chunk.length === 0) {
          continue;
        }
        responseContent += chunk;
      }
      recordChannelSuccess(channelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stream error";
      if (error instanceof ChatStreamTruncatedError) {
        responseErrorCode = error.code;
        responseUsage = error.usage;
      } else if (error instanceof ChatResponseRefusedError) {
        responseContent = "";
        responseErrorCode = error.code;
        responseUsage = error.usage;
      } else {
        responseFailed = true;
      }
      const classified = classifyProviderError(message);
      if (classified.retryable) {
        recordChannelFailure(channelId);
      }
    }
  } else {
    responseContent = conversation.channelId
      ? "该对话选择的渠道/模型不可用（可能已被禁用或已删除）。请在对话中重新选择模型。"
      : "未配置可用的默认渠道/默认模型。请先在设置中完成配置后再开始对话。";
  }

  await db.insert(messages).values({
    id: assistantMessageId,
    conversationId: input.conversationId,
    role: "assistant",
    content: responseContent,
    usage: responseUsage ? JSON.stringify(responseUsage) : null,
    finishReason: responseErrorCode
      ? chatFailureFinishReason(responseErrorCode)
      : responseFailed
        ? "error"
        : null,
    model: responseModel,
    mode: "chat",
    agentRun: null,
    liveMetadata: serializeLiveMetadata(liveContext),
    citations: serializeCitations(liveContext.citations),
    providerState: serializeProviderState(liveContext),
    createdAt: new Date(),
  });
  await ftsUpsert(assistantMessageId, input.conversationId, responseContent);

  // Fire-and-forget: generate summary if the conversation is long enough
  void maybeSummarize(userId, input.conversationId).catch(() => {});

  return {
    ...(responseErrorCode ? { errorCode: responseErrorCode } : {}),
    userMessage: {
      id: userMessageId,
      role: "user",
      content: input.content,
      createdAt: now,
    },
    assistantMessage: {
      id: assistantMessageId,
      role: "assistant",
      content: responseContent,
      finishReason: responseErrorCode
        ? chatFailureFinishReason(responseErrorCode)
        : responseFailed
          ? ("error" as const)
          : null,
      ...(responseUsage ? { usage: responseUsage } : {}),
      createdAt: new Date(),
    },
  };
}

export async function deleteMessage(userId: string, messageId: string) {
  const message = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);

  if (message.length === 0) {
    // DELETE is idempotent, including a local result whose first save failed.
    return { success: true };
  }

  const conversation = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, message[0].conversationId), eq(conversations.userId, userId)))
    .limit(1);

  if (conversation.length === 0) {
    throw new Error("Conversation not found");
  }

  // Capture the actual rows under the delete transaction; unlink after commit.
  let attachmentFileRows: Array<{ id: string; filePath: string }> = [];
  const mutation = invalidateChatMutation(userId, messageId);
  await db.transaction(async (tx) => {
    attachmentFileRows = await tx
      .select({ id: attachments.id, filePath: attachments.filePath })
      .from(attachments)
      .where(eq(attachments.messageId, messageId));
    await tx.delete(attachments).where(eq(attachments.messageId, messageId));
    await tx.delete(messages).where(eq(messages.id, messageId));
    // A tail edit reserves an empty reply before contacting the provider. It
    // belongs to that still-active question, not to a completed historical pair.
    if (mutation?.userMessageId === messageId && mutation.reservedAssistantId) {
      const removed = await tx
        .delete(messages)
        .where(
          and(
            eq(messages.id, mutation.reservedAssistantId),
            eq(messages.conversationId, message[0].conversationId),
            eq(messages.role, "assistant"),
            eq(messages.content, ""),
            or(eq(messages.mode, "chat"), isNull(messages.mode)),
            or(isNull(messages.agentRun), eq(messages.agentRun, "")),
          ),
        );
      if (Number(removed.rowsAffected) > 0)
        await ftsUpsert(mutation.reservedAssistantId, message[0].conversationId, "", tx);
    }
  });

  await ftsDeleteMessage(messageId);
  await removeAttachmentFiles(attachmentFileRows.map((row) => row.filePath).filter(Boolean));
  await Promise.all(
    attachmentFileRows.map((row) => deleteChunksByAttachment(row.id).catch(() => {})),
  );

  return { success: true };
}

export async function streamMessage(
  userId: string,
  input: StreamMessageInput,
): Promise<ReadableStream> {
  // An omitted mode used to mean "agent" here, so only an explicit "chat" is
  // served — rejected before the stream opens, so the caller gets a 4xx.
  if (input.mode !== "chat") {
    throw new AgentModeUnsupportedError();
  }
  const conversation = await getConversationForUser(userId, input.conversationId);
  const resolvedChannel = await resolveChatChannelForConversation(userId, conversation);
  return createChatSseStream(async (send, ctx) => {
    const userMessageId = generateId();
    const now = new Date();
    await db.insert(messages).values({
      id: userMessageId,
      conversationId: input.conversationId,
      role: "user",
      content: input.content,
      mode: "chat",
      attachments: input.attachments ? JSON.stringify(input.attachments) : null,
      agentRun: null,
      createdAt: now,
    });
    await ftsUpsert(userMessageId, input.conversationId, input.content);

    if (input.attachments?.length) {
      await linkAttachmentsToMessage(input.attachments, userMessageId, userId);
    }

    const assistantMessageId = generateId();
    const assistantCreatedAt = new Date(now.getTime() + 1);

    await db
      .update(conversations)
      .set({
        updatedAt: now,
        lastMode: modeForLatestUserRequest(input.conversationId, userMessageId, "chat"),
        runStatus: null,
      })
      .where(eq(conversations.id, input.conversationId));

    const settings = await getSettingValues(userId, [
      GLOBAL_SYSTEM_PROMPT_KEY,

      ...SEARCH_SETTINGS_KEYS,
    ]);
    const baseSystemPrompt =
      conversation.systemPrompt || settings[GLOBAL_SYSTEM_PROMPT_KEY] || null;
    const classifier = resolvedChannel
      ? (prompt: string) =>
          classifyLiveRouteWithModel({
            protocol: resolvedChannel.channel.protocol,
            apiKey: resolvedChannel.apiKey,
            baseUrl: resolvedChannel.channel.baseUrl,
            modelId: resolvedChannel.modelId,
            prompt,
            signal: ctx.signal,
          })
      : undefined;

    const liveContext: ChatLiveContext = await buildExternalChatContext({
      userId,
      prompt: input.content,
      userSettings: settings,
      tavilyEnvKey: process.env.TAVILY_API_KEY ?? null,
      forceWebSearch: Boolean(conversation.forceWebSearch),
      dataOnly: isDataOnlyPrompt(baseSystemPrompt),
      classifier,
      signal: ctx.signal,
    });
    const effectiveSystemPrompt = buildEffectiveSystemPrompt(baseSystemPrompt, liveContext);
    send(buildLiveStatusPayload(liveContext));
    const citationsPayload = buildCitationsPayload(liveContext.citations);
    if (citationsPayload) {
      send(citationsPayload);
    }

    const conversationMessages = await getMessages(input.conversationId);
    const chatMessages = await buildChatMessagesForTurn(
      userId,
      conversationMessages,
      effectiveSystemPrompt,
      input.conversationId,
      {
        userMessageId,
        assistantMessageId,
        model: resolvedChannel?.modelId ?? null,
        contextWindow: resolvedChannel?.contextWindow,
        contextMetadata: resolvedChannel?.contextMetadata,
        protocol: resolvedChannel?.channel.protocol,
        baseUrl: resolvedChannel?.channel.baseUrl,
        createdAt: assistantCreatedAt,
      },
    );

    if (!resolvedChannel) {
      const message = conversation.channelId
        ? "该对话选择的渠道/模型不可用（可能已被禁用或已删除）。请在对话中重新选择模型。"
        : "未配置可用的默认渠道/默认模型。请先在设置中完成配置后再开始对话。";

      await db.insert(messages).values({
        id: assistantMessageId,
        conversationId: input.conversationId,
        role: "assistant",
        content: message,
        model: conversation.modelId || null,
        mode: "chat",
        attachments: null,
        agentRun: null,
        liveMetadata: serializeLiveMetadata(liveContext),
        citations: serializeCitations(liveContext.citations),
        providerState: serializeProviderState(liveContext),
        createdAt: assistantCreatedAt,
      });
      await ftsUpsert(assistantMessageId, input.conversationId, message);

      await db
        .update(conversations)
        .set({
          updatedAt: new Date(),
          runStatus: null,
        })
        .where(eq(conversations.id, input.conversationId));

      send({ type: "done", messageId: assistantMessageId });
      return;
    }

    const streamChannelId = resolvedChannel.channel.id;

    await db.insert(messages).values({
      id: assistantMessageId,
      conversationId: input.conversationId,
      role: "assistant",
      content: "",
      model: resolvedChannel.modelId,
      mode: "chat",
      attachments: null,
      agentRun: null,
      liveMetadata: null,
      citations: null,
      createdAt: assistantCreatedAt,
    });

    const adapter = createAdapter(
      resolvedChannel.channel.protocol,
      resolvedChannel.apiKey,
      resolvedChannel.channel.baseUrl || undefined,
    );

    const {
      content: responseContent,
      stopped,
      error: streamError,
      errorCode,
      usage,
    } = await streamReplyUntilStopped(
      adapter,
      {
        model: resolvedChannel.modelId,
        messages: chatMessages,
        signal: ctx.signal,
        nativeWeb: undefined,
        onMetadata: updateNativeMetadata(liveContext, send),
        contextWindow: resolvedChannel.contextWindow,
        contextMetadata: resolvedChannel.contextMetadata,
        protocol: resolvedChannel.channel.protocol,
      },
      send,
    );
    if (streamError) {
      const classified = classifyProviderError(streamError);
      if (classified.retryable) recordChannelFailure(streamChannelId);
    } else if (!stopped) recordChannelSuccess(streamChannelId);

    await db
      .update(messages)
      .set({
        content: responseContent,
        model: resolvedChannel.modelId,
        liveMetadata: serializeLiveMetadata(liveContext),
        citations: serializeCitations(liveContext.citations),
        providerState: serializeProviderState(liveContext),
        finishReason: assistantFinishReason(
          stopped ? "stopped" : streamError ? chatFailureFinishReason(errorCode) : null,
          null,
        ),
        usage: usage ? JSON.stringify(usage) : null,
        updatedAt: new Date(),
      })
      .where(eq(messages.id, assistantMessageId));
    await ftsUpsert(assistantMessageId, input.conversationId, responseContent);

    await db
      .update(conversations)
      .set({
        updatedAt: new Date(),
        runStatus: null,
      })
      .where(eq(conversations.id, input.conversationId));

    // Fire-and-forget: generate summary if the conversation is long enough
    void maybeSummarize(userId, input.conversationId).catch(() => {});

    send(
      streamError
        ? {
            type: "error",
            message: streamError,
            content: responseContent,
            ...(errorCode ? { errorCode } : {}),
            ...(usage ? { usage } : {}),
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
          }
        : {
            type: "done",
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
            ...(usage ? { usage } : {}),
          },
    );
  });
}

/**
 * Streams a chat reply to the client and returns its text. A client stop (the
 * request is aborted, which aborts `signal`) is "stop generating", not a
 * failure: the text streamed so far is returned — with `stopped` set, so the
 * caller stores the reply as stopped — and persisted like any finished reply.
 * Provider failures retain the accumulated text and report their error separately,
 * so every caller can persist the partial reply before emitting its terminal event.
 */
async function streamReplyUntilStopped(
  adapter: ReturnType<typeof createAdapter>,
  input: {
    model: string;
    messages: ChatMessage[];
    signal: AbortSignal;
    nativeWeb?: NativeWebOptions;
    onMetadata?: (metadata: ProviderChatMetadata) => void;
    contextWindow?: number | null;
    contextMetadata?: ModelContextMetadata | null;
    protocol?: string;
  },
  send: (event: { type: string; [key: string]: unknown }) => void,
): Promise<{
  content: string;
  stopped: boolean;
  error?: string;
  errorCode?: "response_truncated" | "response_refused";
  usage?: ChatUsage;
}> {
  let responseContent = "";
  let streamError: string | undefined;
  let errorCode: "response_truncated" | "response_refused" | undefined;
  let usage: ChatUsage | undefined;
  try {
    const stream = await adapter.chatStream({
      model: input.model,
      messages: input.messages,
      maxTokens: resolveContextPolicy({
        model: input.model,
        protocol: input.protocol,
        contextWindow: input.contextWindow,
        contextMetadata: input.contextMetadata,
        mode: "chat",
      }).maxOutputTokens,
      signal: input.signal,
      nativeWeb: input.nativeWeb,
      onMetadata: (metadata) => {
        if (input.signal.aborted) return;
        if (metadata.refused) responseContent = "";
        input.onMetadata?.(metadata);
      },
    });
    while (true) {
      const step = await stream.next();
      if (step.done) {
        usage = step.value;
        break;
      }
      const chunk = step.value;
      if (typeof chunk !== "string" || chunk.length === 0) continue;
      responseContent += chunk;
      send({ type: "delta", content: chunk });
    }
  } catch (error) {
    if (!input.signal.aborted) {
      streamError = error instanceof Error ? error.message : "Stream error";
      if (error instanceof ChatResponseRefusedError) {
        responseContent = "";
        errorCode = error.code;
        usage = error.usage;
      }
      if (error instanceof ChatStreamTruncatedError) {
        errorCode = error.code;
        usage = error.usage;
      }
    }
  }
  // Read once the stream has ended, however it ended: some adapters end the
  // iteration quietly on abort instead of throwing.
  return {
    content: responseContent,
    stopped: input.signal.aborted,
    error: streamError,
    errorCode,
    usage,
  };
}

/**
 * Edit-and-resend replays the round as the mode of its reply (or, when the user
 * message is the conversation tail, of the user message). An agent round is
 * re-run by the sidecar, never here — reject it before the stream opens so the
 * caller gets a 4xx instead of an SSE error. Resolve capability only after
 * ownership, before any edit. Missing messages keep their existing SSE error.
 */
async function prepareEditedChatTurn(
  userId: string,
  userMessageId: string,
  mutation: ChatMutationOwner,
) {
  const [userMsg] = await db.select().from(messages).where(eq(messages.id, userMessageId));
  if (!userMsg || userMsg.role !== "user") return;
  const conversation = await getConversationForUser(userId, userMsg.conversationId);
  const allMsgs = await getMessages(userMsg.conversationId);
  const idx = allMsgs.findIndex((m) => m.id === userMessageId);
  if (idx < 0) return;
  const nextMsg = allMsgs[idx + 1];
  if ((nextMsg?.mode ?? userMsg.mode) === "agent") {
    throw new AgentModeUnsupportedError();
  }
  mutation.conversationId = conversation.id;
  mutation.userMessageId = userMessageId;
  mutation.assistantMessageId = nextMsg?.role === "assistant" ? nextMsg.id : undefined;
  bindChatMutation(
    mutation,
    userMessageId,
    ...(mutation.assistantMessageId ? [mutation.assistantMessageId] : []),
  );
  requireChatMutation(mutation);
  const resolvedChannel = await resolveChatChannelForConversation(userId, conversation);
  requireChatMutation(mutation);
  return { userMsg, conversation, allMsgs, idx, resolvedChannel };
}

export async function editUserMessage(
  userId: string,
  userMessageId: string,
  newContent: string,
  options?: {
    /** Per-call system-prompt addendum; used for this LLM call only, never persisted. */
    appendSystemPrompt?: string;
  },
): Promise<ReadableStream> {
  return editUserMessageWithMutation(
    userId,
    userMessageId,
    newContent,
    options,
    beginChatMutation(userId, userMessageId),
  );
}

async function editUserMessageWithMutation(
  userId: string,
  userMessageId: string,
  newContent: string,
  options: { appendSystemPrompt?: string } | undefined,
  mutation: ChatMutationOwner,
): Promise<ReadableStream> {
  let prepared: Awaited<ReturnType<typeof prepareEditedChatTurn>>;
  try {
    bindChatMutation(mutation, userMessageId);
    requireChatMutation(mutation);
    prepared = await prepareEditedChatTurn(userId, userMessageId, mutation);
  } catch (error) {
    releaseChatMutation(mutation);
    if (error instanceof ChatMutationSupersededError) return createChatSseStream(async () => {});
    throw error;
  }
  return createChatSseStream(async (send, ctx) => {
    if (!prepared) {
      send({ type: "error", message: "Message not found" });
      return;
    }
    const { userMsg, conversation, allMsgs, idx, resolvedChannel } = prepared;

    const nextMsg = idx >= 0 ? allMsgs[idx + 1] : null;
    const shouldCreateAssistantReply = !nextMsg;
    if (nextMsg && nextMsg.role !== "assistant") {
      send({ type: "error", message: "找不到对应的 AI 回复消息" });
      return;
    }
    const assistantMessageId = nextMsg?.id ?? generateId();
    mutation.assistantMessageId = assistantMessageId;
    bindChatMutation(mutation, assistantMessageId);
    requireChatMutation(mutation);

    let questionUpdated = false;
    await db.transaction(async (tx) => {
      if (!(await hasMutationQuestion(mutation, tx))) return;
      const updated = await tx
        .update(messages)
        .set({ content: newContent.trim() })
        .where(
          and(
            eq(messages.id, userMessageId),
            eq(messages.conversationId, userMsg.conversationId),
            eq(messages.role, "user"),
          ),
        );
      if (Number(updated.rowsAffected) !== 1) return;
      if (nextMsg?.role === "assistant") {
        await tx
          .update(messages)
          .set({ completionVersion: generateId() })
          .where(eq(messages.id, nextMsg.id));
      }
      await ftsUpsert(userMessageId, userMsg.conversationId, newContent.trim(), tx);
      requireChatMutation(mutation);
      questionUpdated = true;
    });
    if (!questionUpdated || ctx.signal.aborted) return;

    // Build context up to (not including) the assistant message, with updated user content
    const contextMsgs = allMsgs
      .slice(0, idx + 1)
      .map((m) => (m.id === userMessageId ? { ...m, content: newContent.trim() } : m));
    const settings = await getSettingValues(userId, [
      GLOBAL_SYSTEM_PROMPT_KEY,

      ...SEARCH_SETTINGS_KEYS,
    ]);
    requireChatMutation(mutation);
    if (ctx.signal.aborted) return;
    const baseSystemPrompt =
      conversation.systemPrompt || settings[GLOBAL_SYSTEM_PROMPT_KEY] || null;
    const classifier = resolvedChannel
      ? (prompt: string) =>
          classifyLiveRouteWithModel({
            protocol: resolvedChannel.channel.protocol,
            apiKey: resolvedChannel.apiKey,
            baseUrl: resolvedChannel.channel.baseUrl,
            modelId: resolvedChannel.modelId,
            prompt,
            signal: ctx.signal,
          })
      : undefined;

    const liveContext: ChatLiveContext = await buildExternalChatContext({
      userId,
      prompt: newContent.trim(),
      userSettings: settings,
      tavilyEnvKey: process.env.TAVILY_API_KEY ?? null,
      forceWebSearch: Boolean(conversation.forceWebSearch),
      dataOnly: isDataOnlyPrompt(baseSystemPrompt),
      classifier,
      signal: ctx.signal,
    });
    requireChatMutation(mutation);
    if (ctx.signal.aborted) return;
    const effectiveSystemPrompt = withAppendedSystemPrompt(
      buildEffectiveSystemPrompt(baseSystemPrompt, liveContext),
      options?.appendSystemPrompt,
    );
    send(buildLiveStatusPayload(liveContext));
    const citationsPayload = buildCitationsPayload(liveContext.citations);
    if (citationsPayload) {
      send(citationsPayload);
    }

    const chatMessages = await buildChatMessagesForTurn(
      userId,
      contextMsgs,
      effectiveSystemPrompt,
      userMsg.conversationId,
      {
        userMessageId,
        assistantMessageId,
        model: resolvedChannel?.modelId ?? null,
        contextWindow: resolvedChannel?.contextWindow,
        contextMetadata: resolvedChannel?.contextMetadata,
        protocol: resolvedChannel?.channel.protocol,
        baseUrl: resolvedChannel?.channel.baseUrl,
        mutation,
      },
    );
    requireChatMutation(mutation);
    if (ctx.signal.aborted) return;

    if (!resolvedChannel) {
      send({ type: "error", message: "未配置可用的默认渠道/默认模型。" });
      return;
    }

    if (shouldCreateAssistantReply) {
      let reserved = false;
      await db.transaction(async (tx) => {
        if (!(await hasMutationQuestion(mutation, tx))) return;
        await tx.insert(messages).values({
          id: assistantMessageId,
          conversationId: userMsg.conversationId,
          role: "assistant",
          content: "",
          model: resolvedChannel.modelId,
          mode: "chat",
          attachments: null,
          agentRun: null,
          liveMetadata: null,
          citations: null,
          createdAt: new Date(),
        });
        mutation.reservedAssistantId = assistantMessageId;
        requireChatMutation(mutation);
        reserved = true;
      });
      if (!reserved) return;
    }
    if (ctx.signal.aborted || !(await hasMutationQuestion(mutation))) return;

    const adapter = createAdapter(
      resolvedChannel.channel.protocol,
      resolvedChannel.apiKey,
      resolvedChannel.channel.baseUrl || undefined,
    );

    const {
      content: responseContent,
      stopped,
      error: streamError,
      errorCode,
      usage,
    } = await streamReplyUntilStopped(
      adapter,
      {
        model: resolvedChannel.modelId,
        messages: chatMessages,
        signal: ctx.signal,
        nativeWeb: undefined,
        onMetadata: updateNativeMetadata(liveContext, send),
        contextWindow: resolvedChannel.contextWindow,
        contextMetadata: resolvedChannel.contextMetadata,
        protocol: resolvedChannel.channel.protocol,
      },
      send,
    );

    if (!ownsChatMutation(mutation)) return;
    const applied = await persistMutationReply(mutation, assistantMessageId, {
      content: responseContent,
      model: resolvedChannel.modelId,
      liveMetadata: serializeLiveMetadata(liveContext),
      citations: serializeCitations(liveContext.citations),
      providerState: serializeProviderState(liveContext),
      finishReason: assistantFinishReason(
        stopped ? "stopped" : streamError ? chatFailureFinishReason(errorCode) : null,
        null,
      ),
      usage: usage ? JSON.stringify(usage) : null,
      updatedAt: new Date(),
    });
    if (!applied) return;

    send(
      streamError
        ? {
            type: "error",
            message: streamError,
            content: responseContent,
            ...(errorCode ? { errorCode } : {}),
            ...(usage ? { usage } : {}),
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
          }
        : {
            type: "done",
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
            ...(usage ? { usage } : {}),
          },
    );
  }, mutation);
}

export async function regenerateMessage(
  userId: string,
  assistantMessageId: string,
  fallback?: {
    fallbackUserMessageId?: string;
    fallbackUserContent?: string;
    /** Per-call system-prompt addendum; used for this LLM call only, never persisted. */
    appendSystemPrompt?: string;
  },
): Promise<ReadableStream> {
  const mutation = beginChatMutation(userId, assistantMessageId);
  try {
    return await regenerateMessageWithMutation(userId, assistantMessageId, fallback, mutation);
  } catch (error) {
    releaseChatMutation(mutation);
    if (error instanceof ChatMutationSupersededError) return createChatSseStream(async () => {});
    throw error;
  }
}

async function regenerateMessageWithMutation(
  userId: string,
  assistantMessageId: string,
  fallback: Parameters<typeof regenerateMessage>[2],
  mutation: ChatMutationOwner,
): Promise<ReadableStream> {
  const [prefetchedAssistantMsg] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, assistantMessageId));

  if (
    (!prefetchedAssistantMsg || prefetchedAssistantMsg.role !== "assistant") &&
    fallback?.fallbackUserMessageId &&
    fallback.fallbackUserContent
  ) {
    return editUserMessageWithMutation(
      userId,
      fallback.fallbackUserMessageId,
      fallback.fallbackUserContent,
      {
        appendSystemPrompt: fallback.appendSystemPrompt,
      },
      mutation,
    );
  }

  if (!prefetchedAssistantMsg || prefetchedAssistantMsg.role !== "assistant") {
    return createChatSseStream(async (send) => {
      send({ type: "error", message: "Message not found" });
    }, mutation);
  }
  const assistantMsg = prefetchedAssistantMsg;
  const conversation = await getConversationForUser(userId, assistantMsg.conversationId);
  // An agent reply is regenerated by the sidecar, never here.
  if (assistantMsg.mode === "agent") {
    throw new AgentModeUnsupportedError();
  }
  mutation.conversationId = conversation.id;
  mutation.assistantMessageId = assistantMessageId;
  const resolvedChannel = await resolveChatChannelForConversation(userId, conversation);
  requireChatMutation(mutation);

  // Invalidate the sidecar preparation snapshot before asynchronous retry work.
  // Even a zero-output retry must fence a delayed completion of the old run.
  await db
    .update(messages)
    .set({ completionVersion: generateId() })
    .where(eq(messages.id, assistantMessageId));
  requireChatMutation(mutation);

  return createChatSseStream(async (send, ctx) => {
    const allMsgs = await getMessages(assistantMsg.conversationId);
    const idx = allMsgs.findIndex((m) => m.id === assistantMessageId);
    const contextMsgs = idx > 0 ? allMsgs.slice(0, idx) : allMsgs;
    const settings = await getSettingValues(userId, [
      GLOBAL_SYSTEM_PROMPT_KEY,

      ...SEARCH_SETTINGS_KEYS,
    ]);
    const baseSystemPrompt =
      conversation.systemPrompt || settings[GLOBAL_SYSTEM_PROMPT_KEY] || null;
    const lastUserMessage = [...contextMsgs].reverse().find((message) => message.role === "user");
    if (idx < 0 || !lastUserMessage) return;
    mutation.userMessageId = lastUserMessage.id;
    bindChatMutation(mutation, lastUserMessage.id, assistantMessageId);
    requireChatMutation(mutation);
    if (ctx.signal.aborted) return;
    const classifier = resolvedChannel
      ? (prompt: string) =>
          classifyLiveRouteWithModel({
            protocol: resolvedChannel.channel.protocol,
            apiKey: resolvedChannel.apiKey,
            baseUrl: resolvedChannel.channel.baseUrl,
            modelId: resolvedChannel.modelId,
            prompt,
            signal: ctx.signal,
          })
      : undefined;

    const liveContext: ChatLiveContext = await buildExternalChatContext({
      userId,
      prompt: lastUserMessage?.content || "",
      userSettings: settings,
      tavilyEnvKey: process.env.TAVILY_API_KEY ?? null,
      forceWebSearch: Boolean(conversation.forceWebSearch),
      dataOnly: isDataOnlyPrompt(baseSystemPrompt),
      classifier,
      signal: ctx.signal,
    });
    requireChatMutation(mutation);
    if (ctx.signal.aborted) return;
    const effectiveSystemPrompt = withAppendedSystemPrompt(
      buildEffectiveSystemPrompt(baseSystemPrompt, liveContext),
      fallback?.appendSystemPrompt,
    );
    send(buildLiveStatusPayload(liveContext));
    const citationsPayload = buildCitationsPayload(liveContext.citations);
    if (citationsPayload) {
      send(citationsPayload);
    }
    const chatMessages = await buildChatMessagesForTurn(
      userId,
      contextMsgs,
      effectiveSystemPrompt,
      assistantMsg.conversationId,
      {
        userMessageId: lastUserMessage?.id ?? "",
        assistantMessageId,
        model: resolvedChannel?.modelId ?? null,
        contextWindow: resolvedChannel?.contextWindow,
        contextMetadata: resolvedChannel?.contextMetadata,
        protocol: resolvedChannel?.channel.protocol,
        baseUrl: resolvedChannel?.channel.baseUrl,
        keepPrevious: true,
        mutation,
      },
    );
    requireChatMutation(mutation);
    if (ctx.signal.aborted || !(await hasMutationQuestion(mutation))) return;

    if (!resolvedChannel) {
      send({ type: "error", message: "未配置可用的默认渠道/默认模型。" });
      return;
    }

    const adapter = createAdapter(
      resolvedChannel.channel.protocol,
      resolvedChannel.apiKey,
      resolvedChannel.channel.baseUrl || undefined,
    );

    const {
      content: responseContent,
      stopped,
      error: streamError,
      errorCode,
      usage,
    } = await streamReplyUntilStopped(
      adapter,
      {
        model: resolvedChannel.modelId,
        messages: chatMessages,
        signal: ctx.signal,
        nativeWeb: undefined,
        onMetadata: updateNativeMetadata(liveContext, send),
        contextWindow: resolvedChannel.contextWindow,
        contextMetadata: resolvedChannel.contextMetadata,
        protocol: resolvedChannel.channel.protocol,
      },
      send,
    );
    // Stopped before anything was generated: nothing replaces the previous
    // reply, so it stays as it was (its own finish reason included).
    if ((stopped || streamError) && !responseContent && errorCode !== "response_refused") {
      if (streamError)
        send({
          type: "error",
          message: streamError,
          content: responseContent,
          ...(errorCode ? { errorCode } : {}),
          ...(usage ? { usage } : {}),
          messageId: assistantMessageId,
          model: resolvedChannel.modelId,
        });
      return;
    }

    if (!ownsChatMutation(mutation)) return;
    const applied = await persistMutationReply(mutation, assistantMessageId, {
      content: responseContent,
      model: resolvedChannel.modelId,
      liveMetadata: serializeLiveMetadata(liveContext),
      citations: serializeCitations(liveContext.citations),
      providerState: serializeProviderState(liveContext),
      finishReason: assistantFinishReason(
        stopped ? "stopped" : streamError ? chatFailureFinishReason(errorCode) : null,
        null,
      ),
      usage: usage ? JSON.stringify(usage) : null,
      updatedAt: new Date(),
    });
    if (!applied) return;

    send(
      streamError
        ? {
            type: "error",
            message: streamError,
            content: responseContent,
            ...(errorCode ? { errorCode } : {}),
            ...(usage ? { usage } : {}),
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
          }
        : {
            type: "done",
            messageId: assistantMessageId,
            model: resolvedChannel.modelId,
            ...(usage ? { usage } : {}),
          },
    );
  }, mutation);
}

// Sidecar (local) runs never upload attachment files to the server; only their
// metadata is synced so the user's bubble keeps its attachment chips across
// reloads. The rows reuse the attachments table with a `local:` filePath
// sentinel meaning "metadata only, no server-side file".
async function insertSidecarAttachmentMeta(
  conversationId: string,
  userMessageId: string,
  meta: Array<{ fileName: string; fileType?: string; fileSize?: number }>,
  createdAt: Date,
  writer: Pick<typeof db, "insert"> = db,
) {
  const rows = meta
    .filter((item) => typeof item?.fileName === "string" && item.fileName.length > 0)
    .map((item) => ({
      id: generateId(),
      conversationId,
      sessionId: null,
      messageId: userMessageId,
      fileName: item.fileName,
      filePath: `${LOCAL_ATTACHMENT_PATH_PREFIX}${item.fileName}`,
      fileType:
        typeof item.fileType === "string" && item.fileType.length > 0
          ? item.fileType
          : "application/octet-stream",
      fileSize:
        typeof item.fileSize === "number" && Number.isFinite(item.fileSize) ? item.fileSize : 0,
      createdAt,
    }));
  if (rows.length === 0) return;
  await writer.insert(attachments).values(rows);
}

function modeForLatestUserRequest(
  conversationId: string,
  userMessageId: string,
  mode: "chat" | "agent",
) {
  // Retrying an older round must not replace the mode of a later request.
  // Check at UPDATE time so a request accepted during persistence also wins.
  // SQLite timestamps have second precision; rowid preserves insertion order
  // even when two user requests have the same timestamp.
  return sql`CASE WHEN ${userMessageId} = (
    SELECT id FROM messages
    WHERE conversation_id = ${conversationId} AND role = 'user'
    ORDER BY rowid DESC LIMIT 1
  ) THEN ${mode} ELSE ${conversations.lastMode} END`;
}

const sidecarSyncOperations = new Map<string, Promise<void>>();

async function withSidecarSyncOperation<T>(key: string | null, save: () => Promise<T>): Promise<T> {
  if (key === null) return save();
  const previous = sidecarSyncOperations.get(key);
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  sidecarSyncOperations.set(key, pending);
  await previous;
  try {
    // Each retry still validates its own conversation and message identities.
    return await save();
  } finally {
    release();
    if (sidecarSyncOperations.get(key) === pending) sidecarSyncOperations.delete(key);
  }
}

export async function syncSidecarMessages(
  userId: string,
  input: {
    conversationId: string;
    userContent: string;
    assistantContent: string;
    model?: string;
    mode?: string;
    agentRun?: unknown;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
    finishReason?: unknown;
    attachmentsMeta?: Array<{ fileName: string; fileType?: string; fileSize?: number }>;
    userMessageId?: string;
    assistantMessageId?: string;
    /** Idempotent reply creation for a previously persisted, unanswered user. */
    newAssistantMessageId?: string;
    /** Durable idempotency identity; sequence orders one session, not a cross-client CAS. */
    syncRevision?: { sessionId: string; sequence: number };
  } & SidecarSavePreconditions,
): Promise<SidecarSaveResult> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const revision = input.syncRevision;
  if (
    revision !== undefined &&
    (!revision ||
      typeof revision !== "object" ||
      Array.isArray(revision) ||
      typeof revision.sessionId !== "string" ||
      !uuid.test(revision.sessionId) ||
      !Number.isSafeInteger(revision.sequence) ||
      revision.sequence < 1)
  ) {
    throw new Error("Invalid sidecar sync revision");
  }
  if (input.assistantMessageId && !input.userMessageId)
    throw new Error("Both message ids are required");
  if (input.newAssistantMessageId && (!input.userMessageId || input.assistantMessageId)) {
    throw new Error("New assistant id requires only an existing user id");
  }
  for (const id of [input.userMessageId, input.assistantMessageId, input.newAssistantMessageId]) {
    if (id !== undefined && (typeof id !== "string" || id.length === 0))
      throw new Error("Invalid message id");
  }
  const mode = input.mode === "chat" ? "chat" : "agent";
  const assistantContent = assistantMessageContent(input.assistantContent ?? "", input.agentRun);
  const finishReason = assistantFinishReason(
    mode === "agent" && input.finishReason !== "stopped" ? null : input.finishReason,
    input.agentRun,
  );
  if (
    revision &&
    (!input.agentRun || typeof input.agentRun !== "object" || Array.isArray(input.agentRun))
  ) {
    throw new Error("A sync revision requires an Agent run");
  }
  const storedRun = revision
    ? { ...(input.agentRun as object), _syncRevision: revision }
    : input.agentRun;
  const now = new Date();
  const requestedIdentity = input.assistantMessageId ?? input.newAssistantMessageId;
  const operationKey = revision
    ? requestedIdentity
      ? JSON.stringify([userId, input.conversationId, requestedIdentity])
      : JSON.stringify([userId, revision.sessionId, revision.sequence])
    : null;
  const result = await withSidecarSyncOperation(operationKey, () =>
    db.transaction(async (tx) => {
      const conversation = await tx.query.conversations.findFirst({
        where: and(eq(conversations.id, input.conversationId), eq(conversations.userId, userId)),
      });
      if (!conversation) throw new Error("Conversation not found");
      const requestedAssistant = input.assistantMessageId ?? input.newAssistantMessageId;
      const recordReceipt = async (userMessageId: string, assistantMessageId: string) => {
        if (!revision) return;
        await tx.insert(sidecarSyncReceipts).values({
          id: generateId(),
          userId,
          conversationId: conversation.id,
          sessionId: revision.sessionId,
          sequence: revision.sequence,
          userMessageId,
          assistantMessageId,
          createdAt: now,
        });
      };
      if (revision) {
        const receipt = await tx.query.sidecarSyncReceipts.findFirst({
          where: and(
            eq(sidecarSyncReceipts.userId, userId),
            eq(sidecarSyncReceipts.sessionId, revision.sessionId),
            eq(sidecarSyncReceipts.sequence, revision.sequence),
          ),
        });
        if (receipt) {
          if (
            receipt.conversationId !== conversation.id ||
            (input.userMessageId !== undefined && receipt.userMessageId !== input.userMessageId) ||
            (requestedAssistant !== undefined && receipt.assistantMessageId !== requestedAssistant)
          ) {
            throw new Error("Sidecar sync revision belongs to different message identities");
          }
          return {
            userMessageId: receipt.userMessageId,
            assistantMessageId: receipt.assistantMessageId,
            changed: false,
            inserted: false,
            replayed: true,
          };
        }
        if (input.userMessageId && requestedAssistant) {
          const newer = await tx.query.sidecarSyncReceipts.findFirst({
            where: and(
              eq(sidecarSyncReceipts.userId, userId),
              eq(sidecarSyncReceipts.conversationId, conversation.id),
              eq(sidecarSyncReceipts.sessionId, revision.sessionId),
              gt(sidecarSyncReceipts.sequence, revision.sequence),
              eq(sidecarSyncReceipts.userMessageId, input.userMessageId),
              eq(sidecarSyncReceipts.assistantMessageId, requestedAssistant),
            ),
          });
          if (newer) {
            await recordReceipt(newer.userMessageId, newer.assistantMessageId);
            return {
              userMessageId: newer.userMessageId,
              assistantMessageId: newer.assistantMessageId,
              changed: false,
              inserted: false,
              replayed: true,
            };
          }
        }
      }
      // Old disk records must not use the legacy undefined-token path. Known
      // receipts above are still safe to acknowledge without touching content.
      if (
        input.recovery === true &&
        (input.expectedUserToken === undefined || input.expectedAssistantToken === undefined)
      ) {
        throw new SidecarSaveConflictError();
      }
      for (const expected of [input.expectedUserToken, input.expectedAssistantToken]) {
        if (
          expected !== undefined &&
          expected !== null &&
          (typeof expected !== "string" || expected.length === 0)
        ) {
          throw new Error("Invalid expected message token");
        }
      }
      const existingUser = input.userMessageId
        ? await tx.query.messages.findFirst({ where: eq(messages.id, input.userMessageId) })
        : undefined;
      const existingAssistant = requestedAssistant
        ? await tx.query.messages.findFirst({ where: eq(messages.id, requestedAssistant) })
        : undefined;
      for (const [message, role] of [
        [existingUser, "user"],
        [existingAssistant, "assistant"],
      ] as const) {
        if (message && (message.conversationId !== input.conversationId || message.role !== role)) {
          throw new Error("Message identity does not belong to this conversation and role");
        }
      }
      let previous: { sessionId?: unknown; sequence?: unknown } | undefined;
      try {
        previous = existingAssistant?.agentRun
          ? JSON.parse(existingAssistant.agentRun)?._syncRevision
          : undefined;
      } catch {
        /* legacy run */
      }
      const sameSessionNewer =
        !!revision &&
        previous?.sessionId === revision.sessionId &&
        typeof previous.sequence === "number" &&
        previous.sequence < revision.sequence;
      if (!sameSessionNewer) {
        for (const [row, expected] of [
          [existingUser, input.expectedUserToken],
          [existingAssistant, input.expectedAssistantToken],
        ] as const) {
          if (expected === undefined) continue;
          if (expected === null ? !!row : !row || messageSaveToken(row) !== expected) {
            throw new SidecarSaveConflictError();
          }
        }
      }
      if (input.assistantMessageId && Boolean(existingUser) !== Boolean(existingAssistant)) {
        throw new Error("The message pair is incomplete");
      }
      if (input.newAssistantMessageId && !existingUser) throw new Error("User message not found");
      // Imported/legacy rows may have opaque TEXT identifiers. Only newly created
      // client-selected IDs need UUIDs; existing IDs are validated by role and owner.
      if (
        (!existingUser && input.assistantMessageId && !uuid.test(input.userMessageId ?? "")) ||
        (!existingAssistant && requestedAssistant && !uuid.test(requestedAssistant))
      ) {
        throw new Error("New message ids must be UUIDs");
      }
      const userMessageId =
        existingUser?.id ??
        (input.assistantMessageId ? input.userMessageId : undefined) ??
        generateId();
      const assistantMessageId = requestedAssistant ?? generateId();
      if (userMessageId === assistantMessageId) throw new Error("Message ids must be distinct");
      if (revision && existingAssistant?.agentRun) {
        if (
          previous &&
          typeof previous === "object" &&
          "sessionId" in previous &&
          "sequence" in previous &&
          previous.sessionId === revision.sessionId &&
          typeof previous.sequence === "number" &&
          previous.sequence >= revision.sequence
        ) {
          // ACK loss may repeat the same save; an older request cannot overwrite a newer run.
          // Acknowledged no-ops need receipts too: after a later session saves,
          // this older operation must still never become applicable again.
          await recordReceipt(userMessageId, assistantMessageId);
          return {
            userMessageId,
            assistantMessageId,
            changed: false,
            inserted: false,
            replayed: true,
          };
        }
      }
      if (existingUser) {
        await tx
          .update(messages)
          .set({ content: input.userContent })
          .where(eq(messages.id, userMessageId));
      } else {
        await tx.insert(messages).values({
          id: userMessageId,
          conversationId: input.conversationId,
          role: "user",
          content: input.userContent,
          mode,
          attachments: null,
          agentRun: null,
          createdAt: now,
        });
      }
      const values = {
        content: assistantContent,
        model: input.model || null,
        mode,
        agentRun: storedRun ? JSON.stringify(storedRun) : null,
        usage: input.usage ? JSON.stringify(input.usage) : null,
        finishReason,
        liveMetadata: null,
        citations: null,
      };
      if (existingAssistant) {
        await tx
          .update(messages)
          .set({ ...values, updatedAt: now })
          .where(eq(messages.id, assistantMessageId));
      } else {
        await tx.insert(messages).values({
          ...values,
          id: assistantMessageId,
          conversationId: input.conversationId,
          role: "assistant",
          attachments: null,
          createdAt: existingUser
            ? new Date(Math.max(now.getTime(), existingUser.createdAt.getTime() + 1000))
            : new Date(now.getTime() + 1),
        });
      }
      if (Array.isArray(input.attachmentsMeta)) {
        await tx.delete(attachments).where(eq(attachments.messageId, userMessageId));
        await insertSidecarAttachmentMeta(
          input.conversationId,
          userMessageId,
          input.attachmentsMeta,
          now,
          tx,
        );
      }
      await tx
        .update(conversations)
        .set({
          updatedAt: now,
          lastMode: modeForLatestUserRequest(input.conversationId, userMessageId, mode),
        })
        .where(and(eq(conversations.id, input.conversationId), eq(conversations.userId, userId)));
      // Keep search in the same save order as the primary rows. Post-commit FTS
      // writes from an older request could otherwise overtake a newer revision.
      try {
        for (const [id, content] of [
          [userMessageId, input.userContent],
          [assistantMessageId, assistantContent],
        ]) {
          await tx.run(sql`DELETE FROM messages_fts WHERE message_id = ${id}`);
          if (content)
            await tx.run(
              sql`INSERT INTO messages_fts(message_id, conversation_id, content) VALUES (${id}, ${input.conversationId}, ${content.substring(0, 5000)})`,
            );
        }
      } catch {
        // FTS is optional in databases that have not bootstrapped its virtual table.
      }
      await recordReceipt(userMessageId, assistantMessageId);
      const savedUser = await tx.query.messages.findFirst({
        where: eq(messages.id, userMessageId),
      });
      const savedAssistant = await tx.query.messages.findFirst({
        where: eq(messages.id, assistantMessageId),
      });
      if (!savedUser || !savedAssistant)
        throw new Error("Saved message identities are unavailable");
      return {
        userMessageId,
        assistantMessageId,
        saveTokens: {
          user: messageSaveToken(savedUser),
          assistant: messageSaveToken(savedAssistant),
        },
        changed: true,
        inserted: !existingAssistant,
        replayed: false,
      };
    }),
  );
  if (result.changed) {
    if (result.inserted) void maybeSummarize(userId, input.conversationId).catch(() => {});
  }
  return {
    userMessageId: result.userMessageId,
    assistantMessageId: result.assistantMessageId,
    ...(result.replayed
      ? { replayed: true }
      : "saveTokens" in result
        ? { saveTokens: result.saveTokens }
        : {}),
  };
}

export async function stopChatPreparation(
  userId: string,
  conversationId: string,
  token: string,
): Promise<void> {
  await getConversationForUser(userId, conversationId);
  cancelOwnedPreparation(userId, conversationId, token);
}

export interface PrepareChatInput extends ChatPreparationRequest {
  signal?: AbortSignal;
}

export interface PrepareChatResult {
  preparationStopped?: boolean;
  saveToken?: string;
  contextWindow: number | null;
  contextMetadata?: ModelContextMetadata | null;
  apiKey: string;
  baseUrl: string | null;
  protocol: string;
  model: string;
  messages: ChatMessage[];
  userMessageId: string;
  assistantMessageId: string;
  nativeWeb?: NativeWebOptions;
  citations?: SearchCitation[];
  liveMetadata?: ReturnType<typeof toStoredLiveMetadata> & { native?: ProviderChatMetadata };
}

export async function prepareChatForSidecar(
  userId: string,
  input: PrepareChatInput,
): Promise<PrepareChatResult> {
  const conversation = await getConversationForUser(userId, input.conversationId);
  if (
    input.stoppedAttachmentMeta &&
    (input.stoppedBeforeStart !== true ||
      !Array.isArray(input.stoppedAttachmentMeta) ||
      input.stoppedAttachmentMeta.length > 50 ||
      input.stoppedAttachmentMeta.some(
        (item) =>
          !item ||
          typeof item.fileName !== "string" ||
          !item.fileName.trim() ||
          item.fileName.length > 255 ||
          (item.fileType !== undefined &&
            (typeof item.fileType !== "string" || item.fileType.length > 255)) ||
          (item.fileSize !== undefined &&
            (!Number.isSafeInteger(item.fileSize) || item.fileSize < 0)),
      ))
  )
    throw new Error("invalid_stopped_attachment_metadata");
  const preparation = beginChatPreparation(userId, conversation.id, input.preparationToken);
  if (input.stoppedBeforeStart === true) preparation.stop();
  try {
    const preparationSignal = input.signal
      ? AbortSignal.any([input.signal, preparation.signal])
      : preparation.signal;
    const resolvedChannel = await resolveChatChannelForConversation(userId, conversation);
    if (!resolvedChannel) {
      const message = conversation.channelId
        ? "该对话选择的渠道/模型不可用（可能已被禁用或已删除）。请在对话中重新选择模型。"
        : "未配置可用的默认渠道/默认模型。请先在设置中完成配置后再开始对话。";
      throw new Error(message);
    }

    return await prepareWithSidecarChannelProbe(
      { userId, conversationId: conversation.id, channelId: resolvedChannel.channel.id },
      async () => {
        const settings = await getSettingValues(userId, [
          GLOBAL_SYSTEM_PROMPT_KEY,

          ...SEARCH_SETTINGS_KEYS,
        ]);
        const baseSystemPrompt =
          conversation.systemPrompt || settings[GLOBAL_SYSTEM_PROMPT_KEY] || null;

        let liveContext: ChatLiveContext;
        try {
          liveContext = await buildExternalChatContext({
            userId,
            signal: preparationSignal,
            prompt: input.content,
            userSettings: settings,
            tavilyEnvKey: process.env.TAVILY_API_KEY ?? null,
            forceWebSearch: Boolean(conversation.forceWebSearch),
            dataOnly: isDataOnlyPrompt(baseSystemPrompt),
          });
        } catch (error) {
          if (!preparation.signal.aborted || input.signal?.aborted) throw error;
          liveContext = { status: "offline", route: "direct_model", source: { type: "none" } };
        }
        input.signal?.throwIfAborted();
        // Freeze supported official identity even with tools off: a regular response
        // can still be refused, and its metadata must complete under the same source.
        const identity = supportsDeepSeekNativeWeb(
          resolvedChannel.channel.protocol,
          resolvedChannel.channel.baseUrl,
          resolvedChannel.modelId,
        )
          ? deepseekNativeWebIdentity(resolvedChannel.channel.baseUrl, resolvedChannel.modelId)
          : null;
        const now = new Date();
        const userMessageId = generateId();
        await db.insert(messages).values({
          id: userMessageId,
          conversationId: input.conversationId,
          role: "user",
          content: input.content,
          mode: "chat",
          attachments: input.attachments ? JSON.stringify(input.attachments) : null,
          agentRun: null,
          createdAt: now,
        });
        await ftsUpsert(userMessageId, input.conversationId, input.content);
        if (input.stoppedBeforeStart && input.stoppedAttachmentMeta?.length)
          await insertSidecarAttachmentMeta(
            input.conversationId,
            userMessageId,
            input.stoppedAttachmentMeta,
            now,
          );

        if (input.attachments?.length) {
          await linkAttachmentsToMessage(input.attachments, userMessageId, userId);
        }

        const assistantMessageId = generateId();
        const assistantCreatedAt = new Date(now.getTime() + 1);

        await db
          .update(conversations)
          .set({
            updatedAt: now,
            lastMode: modeForLatestUserRequest(input.conversationId, userMessageId, "chat"),
            runStatus: null,
          })
          .where(eq(conversations.id, input.conversationId));

        let [preparedAssistant] = await db
          .insert(messages)
          .values({
            id: assistantMessageId,
            conversationId: input.conversationId,
            role: "assistant",
            content: "",
            model: resolvedChannel.modelId,
            mode: "chat",
            attachments: null,
            agentRun: null,
            liveMetadata: serializeLiveMetadata(liveContext),
            citations: serializeCitations(liveContext.citations),
            providerState: identity
              ? JSON.stringify({ provider: "deepseek", ...identity, serverToolCalls: [] })
              : null,
            completionVersion: generateId(),
            finishReason: preparation.signal.aborted ? "stopped" : null,
            createdAt: assistantCreatedAt,
          })
          .returning();

        let chatMessages: ChatMessage[] = [];
        if (!preparation.signal.aborted) {
          try {
            const conversationMessages = await getMessages(input.conversationId);
            chatMessages = await buildChatMessagesForTurn(
              userId,
              conversationMessages,
              buildEffectiveSystemPrompt(baseSystemPrompt, liveContext),
              input.conversationId,
              {
                userMessageId,
                assistantMessageId,
                model: resolvedChannel.modelId,
                contextWindow: resolvedChannel.contextWindow,
                contextMetadata: resolvedChannel.contextMetadata,
                protocol: resolvedChannel.channel.protocol,
                baseUrl: resolvedChannel.channel.baseUrl,
                createdAt: assistantCreatedAt,
              },
            );
          } catch (error) {
            if (!preparation.signal.aborted || input.signal?.aborted) throw error;
          }
        }
        if (preparation.signal.aborted) {
          const [stopped] = await db
            .update(messages)
            .set({
              content: "",
              finishReason: "stopped",
              usage: null,
              liveMetadata: serializeLiveMetadata(liveContext),
              citations: serializeCitations(liveContext.citations),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(messages.id, preparedAssistant.id),
                eq(messages.conversationId, input.conversationId),
              ),
            )
            .returning();
          if (!stopped) throw new Error("chat_preparation_superseded");
          preparedAssistant = stopped;
          chatMessages = [];
        }

        return {
          preparationStopped: preparation.signal.aborted,
          saveToken: messageSaveToken(preparedAssistant),
          contextWindow: resolvedChannel.contextWindow ?? null,
          contextMetadata: resolvedChannel.contextMetadata ?? null,
          apiKey: resolvedChannel.apiKey,
          baseUrl: resolvedChannel.channel.baseUrl || null,
          protocol: resolvedChannel.channel.protocol,
          model: resolvedChannel.modelId,
          messages: chatMessages,
          ...(liveContext.citations?.length ? { citations: liveContext.citations } : {}),
          liveMetadata: JSON.parse(serializeLiveMetadata(liveContext)),
          userMessageId,
          assistantMessageId,
        };
      },
    );
  } finally {
    preparation.finish();
  }
}

export interface CompleteChatInput {
  saveToken?: string;
  nativeMetadata?: ProviderChatMetadata;
  providerState?: unknown;
  citations?: unknown;
  liveMetadata?: unknown;
  assistantMessageId: string;
  conversationId: string;
  content: string;
  model?: string;
  /** Token counts for the turn. Absent when the provider did not report them. */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** Chat accepts "stopped" or explicit output-limit "length"; otherwise null. */
  finishReason?: unknown;
}

function validatedLiveMetadata(
  value: unknown,
): ReturnType<typeof toStoredLiveMetadata> & { native?: ProviderChatMetadata } {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(value).length > 2 * 1024 * 1024
  )
    throw new Error("Invalid live metadata");
  const v = value as Record<string, unknown>;
  if (
    !["live", "offline"].includes(String(v.status)) ||
    !["local", "structured_live", "web_search", "research", "direct_model"].includes(
      String(v.route),
    ) ||
    !["local", "weather", "web_search", "none"].includes(String(v.sourceType))
  )
    throw new Error("Invalid live metadata");
  const result = {
    status: v.status,
    route: v.route,
    sourceType: v.sourceType,
    ...(typeof v.label === "string" ? { label: v.label.slice(0, 1000) } : {}),
  } as ReturnType<typeof toStoredLiveMetadata> & { native?: ProviderChatMetadata };
  if (v.native !== undefined) {
    if (!v.native || typeof v.native !== "object" || Array.isArray(v.native))
      throw new Error("Invalid native metadata");
    const n = v.native as ProviderChatMetadata;
    const native: ProviderChatMetadata = {};
    if (n.refused !== undefined) {
      if (typeof n.refused !== "boolean") throw new Error("Invalid refusal");
      native.refused = n.refused;
    }
    if (n.citations !== undefined) {
      const citations = validateChatCitations(n.citations);
      if (!citations) throw new Error("Invalid citations");
      native.citations = citations;
    }
    if (n.steps !== undefined) {
      if (!Array.isArray(n.steps) || n.steps.length > 80) throw new Error("Invalid native steps");
      native.steps = n.steps.map((step) => {
        if (
          !step ||
          typeof step.id !== "string" ||
          step.id.length > 256 ||
          !["search", "open_page", "find_in_page", "read_link"].includes(step.action) ||
          !["in_progress", "completed", "failed"].includes(step.status)
        )
          throw new Error("Invalid native step");
        const url = safeCitationUrl(step.url);
        return {
          id: step.id,
          action: step.action,
          status: step.status,
          ...(url ? { url } : {}),
          ...(typeof step.title === "string" ? { title: step.title.slice(0, 1000) } : {}),
          ...(typeof step.query === "string" ? { query: step.query.slice(0, 2000) } : {}),
        };
      });
    }
    if (n.toolUsage !== undefined) {
      const u = n.toolUsage;
      if (!u || ![u.search, u.fetch, u.imageSearch].every((v) => Number.isSafeInteger(v) && v >= 0))
        throw new Error("Invalid tool usage");
      native.toolUsage = { search: u.search, fetch: u.fetch, imageSearch: u.imageSearch };
    }
    result.native = native;
  }
  return result;
}

export async function completeChatFromSidecar(
  userId: string,
  input: CompleteChatInput,
): Promise<void> {
  const conversation = await getConversationForUser(userId, input.conversationId);

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, input.assistantMessageId),
          eq(messages.conversationId, conversation.id),
          eq(messages.role, "assistant"),
        ),
      )
      .limit(1);
    if (!existing) throw new Error("Assistant message not found");
    if (
      input.saveToken !== undefined &&
      (typeof input.saveToken !== "string" || input.saveToken !== messageSaveToken(existing))
    )
      throw new SidecarSaveConflictError();
    const frozen = validateProviderChatState(existing.providerState);
    let providerState: ProviderChatState | null = null;
    const stateInput =
      input.providerState !== undefined ? input.providerState : input.nativeMetadata?.providerState;
    if (frozen && input.model !== undefined && input.model !== frozen.model)
      throw new Error("Invalid prepared model");
    if (stateInput !== undefined) {
      if (!frozen || frozen.model !== existing.model)
        throw new Error("Provider state source was not prepared");
      providerState = validateProviderChatState(stateInput, frozen);
      if (!providerState || (input.model !== undefined && input.model !== frozen.model))
        throw new Error("Invalid provider state source");
    }
    const citationInput = input.citations ?? input.nativeMetadata?.citations;
    const citations =
      citationInput === undefined ? undefined : validateChatCitations(citationInput);
    if (citations === null) throw new Error("Invalid citations");
    let liveMetadata =
      input.liveMetadata === undefined ? undefined : validatedLiveMetadata(input.liveMetadata);
    if (input.nativeMetadata !== undefined) {
      if (!frozen) throw new Error("Native metadata source was not prepared");
      const stored = existing.liveMetadata
        ? JSON.parse(existing.liveMetadata)
        : { status: "offline", route: "web_search", sourceType: "web_search" };
      const { providerState: _continuation, ...displayMetadata } = input.nativeMetadata;
      liveMetadata = validatedLiveMetadata({
        ...(liveMetadata ?? stored),
        native: displayMetadata,
      });
    }
    if (liveMetadata?.native && !frozen) throw new Error("Native metadata source was not prepared");
    if (
      liveMetadata?.native &&
      input.nativeMetadata?.steps?.some((step) => step.status === "completed")
    )
      liveMetadata.status = "live";
    if (input.finishReason === "stopped" && liveMetadata?.native)
      liveMetadata.native.refused = false;
    const refused =
      input.finishReason !== "stopped" &&
      (input.finishReason === "refused" || liveMetadata?.native?.refused === true);
    const content = refused ? "" : input.content;
    // Validate and update the exact assistant identity atomically. An unmatched
    // completion must not delete or forge another message's search entry.
    const updated = await tx
      .update(messages)
      .set({
        content,
        completionVersion: generateId(),
        model: frozen ? existing.model : input.model || existing.model || null,
        ...(stateInput !== undefined ? { providerState: JSON.stringify(providerState) } : {}),
        ...(citations !== undefined || refused
          ? { citations: refused ? null : serializeCitations(citations) }
          : {}),
        ...(liveMetadata !== undefined ? { liveMetadata: JSON.stringify(liveMetadata) } : {}),
        usage: input.usage ? JSON.stringify(input.usage) : null,
        finishReason: assistantFinishReason(refused ? "refused" : input.finishReason, null),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(messages.id, input.assistantMessageId),
          eq(messages.conversationId, conversation.id),
          eq(messages.role, "assistant"),
          or(eq(messages.mode, "chat"), isNull(messages.mode)),
          or(isNull(messages.agentRun), eq(messages.agentRun, "")),
        ),
      );
    if (Number(updated.rowsAffected) !== 1) throw new Error("Assistant message not found");
    await ftsUpsert(input.assistantMessageId, conversation.id, content, tx);

    await tx
      .update(conversations)
      // Preparation saved the request's mode. Completion can arrive after a
      // newer Agent request and must not replace that later user choice.
      .set({ updatedAt: new Date(), runStatus: null })
      .where(eq(conversations.id, conversation.id));
  });

  const finishReason = assistantFinishReason(input.finishReason, null);
  completeSidecarChannelProbe(
    { userId, conversationId: conversation.id, assistantMessageId: input.assistantMessageId },
    finishReason === null || finishReason === "length" ? "success" : "abandoned",
  );

  // Fire-and-forget: generate summary if the conversation is long enough
  void maybeSummarize(userId, input.conversationId).catch(() => {});
}

// ---------------------------------------------------------------------------
// Full-text search over message content (FTS5)
// ---------------------------------------------------------------------------

function mapSearchRow(row: Record<string, unknown>) {
  return {
    messageId: String(row.message_id ?? ""),
    conversationId: String(row.conversation_id ?? ""),
    conversationTitle: String(row.conversation_title ?? ""),
    role: String(row.role ?? ""),
    snippet: String(row.snippet ?? ""),
    createdAt: Number(row.created_at ?? 0),
  };
}

export async function searchMessages(
  userId: string,
  query: string,
  limit = 50,
): Promise<
  Array<{
    messageId: string;
    conversationId: string;
    conversationTitle: string;
    role: string;
    snippet: string;
    createdAt: number;
  }>
> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  // trigram FTS requires >= 3 chars
  if (trimmed.length >= 3) {
    const escaped = trimmed.replace(/"/g, '""');
    const result = await client.execute({
      sql: `SELECT f.message_id, f.conversation_id, substr(f.content, 1, 200) as snippet,
                   c.title AS conversation_title, m.role, m.created_at
            FROM messages_fts f
            JOIN conversations c ON c.id = f.conversation_id AND c.user_id = ?
            JOIN messages m ON m.id = f.message_id AND m.conversation_id = f.conversation_id
            WHERE messages_fts MATCH ?
            ORDER BY rank
            LIMIT ?`,
      args: [userId, `"${escaped}"`, limit],
    });
    return (result.rows as Record<string, unknown>[]).map(mapSearchRow);
  }

  // < 3 chars: LIKE fallback (escape wildcard metacharacters)
  const escapedLike = trimmed.replace(/[\\%_]/g, "\\$&");
  const result = await client.execute({
    sql: `SELECT m.id as message_id, m.conversation_id, substr(m.content, 1, 200) as snippet,
                 c.title AS conversation_title, m.role, m.created_at
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id AND c.user_id = ?
          WHERE m.content LIKE ? ESCAPE '\\'
          ORDER BY m.created_at DESC
          LIMIT ?`,
    args: [userId, `%${escapedLike}%`, limit],
  });
  return (result.rows as Record<string, unknown>[]).map(mapSearchRow);
}
