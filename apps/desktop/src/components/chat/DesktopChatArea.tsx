import {
  defaultRangeExtractor,
  type Range,
  useVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual";
import { BookOpen } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { answerModelMetadata } from "shared/answer-metadata";
import { fileKey } from "shared/format";
import { LIBRARY_SYSTEM_TAG } from "shared/library";
import { chatFailureFinishReason } from "shared/message-text";
import {
  isResearchProtocol,
  researchInputIssue,
  researchQuestion,
  withoutResearchCommand,
  withResearchCommand,
} from "shared/research";
import type { ChatStreamErrorCode, ProviderChatMetadata, RecipeRequirements } from "shared/types";
import { modelSupportsVision } from "shared/vision";
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
} from "ui";
import { useChatPreviewScrollAnchor } from "../../hooks/useChatPreviewScrollAnchor";
import { useServerConnection } from "../../hooks/useServerConnection";
import { useSidecarAgentRun } from "../../hooks/useSidecarAgentRun";
import {
  chatModeUnavailableReason,
  type RerunRoute,
  resolveRerunRoute,
} from "../../lib/agentRerunRoute";
import { filesToAttachmentParts } from "../../lib/attachmentParts";
import { uploadAttachments } from "../../lib/attachments";
import { getDesktopBackendBase } from "../../lib/backendBase";
import {
  buildComposerHistory,
  caretOnFirstLine,
  caretOnLastLine,
  type HistoryNavState,
  navigateHistory,
  resetHistoryNav,
} from "../../lib/composerHistory";
import { COMPOSER_PLACEHOLDERS } from "../../lib/composerPlaceholder";
import { deriveComposerRunState } from "../../lib/composerRunState";
import { buildConversationHistory } from "../../lib/conversationHistory";
import { isDefaultConversationTitle } from "../../lib/conversationTitle";
import {
  alignDocumentMetadata,
  DocumentInputError,
  expandDocumentFiles,
  hasMissingPdfInput,
  isPdfDocument,
} from "../../lib/documentInput";
import { saveDocumentInput } from "../../lib/documentInputCache";
import { getEffectiveModelForConversation } from "../../lib/effectiveModel";
import { type ActiveTurn, activeTurnRef, beginTurn, endTurn } from "../../lib/foregroundTurn";
import { withGenUiMessages, withGenUiPrompt } from "../../lib/genui/promptMerge";
import { getChatLabel, getLibraryLabel, getSlashLabel } from "../../lib/i18n/agent";
import {
  libraryChatDraftSources,
  librarySourceKey,
  readLibraryChatQuestion,
  serializeLibraryChatQuestion,
} from "../../lib/libraryChatDraft";
import {
  findGroupIndexByMessageId,
  groupMessagesByRound,
  type MessageRoundGroup,
} from "../../lib/messageGroups";
import { notifyWarning } from "../../lib/notify";
import {
  ChatPreparationFailure,
  createServerApi,
  readErrorMessage,
  SidecarSaveConflict,
} from "../../lib/serverApi";
import { sidecarPersistence } from "../../lib/sidecarPersistence";
import { resolveRunSettings } from "../../lib/sidecarRunSupport";
import {
  findKnownSlashToken,
  findSlashTokenAtCursor,
  type SlashCommandType,
  stripSlashToken,
} from "../../lib/slashToken";
import { readSseStream } from "../../lib/sse";
import {
  replyHasOutput,
  resolveSidecarSyncIds,
  resolveStoppedAgentReply,
} from "../../lib/stopTurn";
import { discoverSkills, skillsDisabledList } from "../../lib/tauriBridge";
import { useAuthStore } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { mergeComposerHandoff, useConversationDraft } from "../../stores/conversationDraftStore";
import { useDesktopShellStore } from "../../stores/desktopShellStore";
import { useDocumentInputStore } from "../../stores/documentInputStore";
import { useGenUiStore } from "../../stores/genUiStore";
import { useImportStore } from "../../stores/importStore";
import { useSidecarStore } from "../../stores/sidecarStore";
import type { ChatStreamEvent, Message, MessageAttachmentMeta } from "../../types/chat";
import { LibraryComposerSources } from "../library/LibraryComposerSources";
import { DesktopChatHeader } from "./DesktopChatHeader";
import { DesktopCheckpointNotice } from "./DesktopCheckpointNotice";
import { DesktopComposer, type SlashHighlightRange, type SlashPanelItem } from "./DesktopComposer";
import { MessageBubble } from "./DesktopMessageBubble";
import { DesktopModelPickerModal } from "./DesktopModelPickerModal";
import { DesktopSidecarRuntimePanel } from "./DesktopSidecarRuntimePanel";
import { DesktopWelcomeScreen } from "./DesktopWelcomeScreen";
import { loadCurrentGenUiSection } from "./genui/lazy";

const PAGE_PAD = "16px";
const COMPOSER_PAD_BOTTOM = "env(safe-area-inset-bottom, 0px)";

type DesktopSearchStatus = {
  configured: boolean;
  source:
    | "user"
    | "server"
    | "none"
    | "disabled"
    | "deepseek"
    | "deepseek-native"
    | "openrouter"
    | "duckduckgo";
};

async function fetchDesktopSearchStatus(): Promise<DesktopSearchStatus> {
  const response = await fetch(`${getDesktopBackendBase()}/settings/search-status`, {
    credentials: "include",
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to read search status"));
  }

  return (await response.json()) as DesktopSearchStatus;
}

const chatAreaApi = createServerApi();
/** Collapse newlines / repeated whitespace into a single line for the slash panel. */
function collapseLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

class ChatStreamFailure extends Error {
  constructor(
    message: string,
    readonly messageId: string,
    readonly errorCode?: ChatStreamErrorCode,
  ) {
    super(message);
  }
}

/** Persist a Stop during caller-side preparation without taking over the run hook. */
async function persistStoppedAgentPreparation(input: {
  ownsTurn: () => boolean;
  conversationId: string;
  assistantMessageId: string;
  userContent: string;
  model: string;
  research?: boolean;
  documentInputKey?: string;
  documentInputRequired?: boolean;
  existingUserMessageId?: string;
  existingAssistantMessageId?: string;
  attachmentsMeta?: ReturnType<typeof toSyncAttachmentsMeta>;
}): Promise<void> {
  const store = useChatStore.getState();
  const outcome = resolveStoppedAgentReply({
    current: store.findMessageAnywhere(input.assistantMessageId),
  });
  if (outcome.kind !== "persist") return;
  if (input.research) outcome.agentRun.research = true;
  if (input.documentInputKey) outcome.agentRun.documentInputKey = input.documentInputKey;
  if (input.documentInputRequired) outcome.agentRun.documentInputRequired = true;
  store.updateMessage(input.assistantMessageId, {
    content: outcome.assistantContent,
    agentRun: outcome.agentRun,
    finishReason: "stopped",
  });
  const save = sidecarPersistence.save(
    input.assistantMessageId,
    {
      conversationId: input.conversationId,
      userContent: input.userContent,
      assistantContent: outcome.assistantContent,
      agentRun: outcome.agentRun,
      model: input.model,
      finishReason: "stopped",
      attachmentsMeta: input.attachmentsMeta,
      ...resolveSidecarSyncIds(input),
    },
    input.ownsTurn,
  );
  await save?.completion;
}

// Meta persisted with a local (sidecar) run's user message. Only durable fields
// go to the server — previewUrl is a session-scoped objectURL and must not leak.
function toSyncAttachmentsMeta(
  meta?: MessageAttachmentMeta[],
): Array<{ fileName: string; fileType?: string; fileSize?: number }> | undefined {
  if (!meta || meta.length === 0) return undefined;
  return meta.map(({ fileName, fileType, fileSize }) => ({ fileName, fileType, fileSize }));
}

export function DesktopChatArea() {
  const researchRuntimeReady = useSidecarStore(
    (state) => state.status === "ready" && state.client?.supportsResearch === true,
  );
  const ASSISTANT_BUBBLE_WIDTH = "92%";
  const USER_BUBBLE_MAX_WIDTH = "72%";
  const currentConversation = useChatStore((state) => state.currentConversation);
  const streamingMessageId = useChatStore((state) => state.streamingMessageId);
  const channels = useChatStore((state) => state.channels);
  const messages = useChatStore((state) => state.messages);
  const savingMessageIds = useChatStore((state) => state.savingMessageIds);
  const isLoading = useChatStore((state) => state.isLoading);
  const error = useChatStore((state) => state.error);
  const isStreaming = useChatStore((state) => state.isStreaming);
  const streamingConversationId = useChatStore((state) => state.streamingConversationId);
  const configuredComposerMode = useChatStore((state) => state.composerMode);
  const setComposerMode = useChatStore((state) => state.setComposerMode);
  const addMessage = useChatStore((state) => state.addMessage);
  const autoTitleConversation = useChatStore((state) => state.autoTitleConversation);
  const applyStreamEvent = useChatStore((state) => state.applyStreamEvent);
  const loadMessages = useChatStore((state) => state.loadMessages);
  const loadConversations = useChatStore((state) => state.loadConversations);
  const deleteMessage = useChatStore((state) => state.deleteMessage);
  const regenerateMessage = useChatStore((state) => state.regenerateMessage);
  const abortStreaming = useChatStore((state) => state.abortStreaming);
  const setLoading = useChatStore((state) => state.setLoading);
  const setStreaming = useChatStore((state) => state.setStreaming);
  const setError = useChatStore((state) => state.setError);
  const editUserMessage = useChatStore((state) => state.editUserMessage);
  const updateMessage = useChatStore((state) => state.updateMessage);
  const {
    draft: composerDraft,
    setText: setInput,
    setFiles: setPendingAttachments,
    setLibrarySources,
    setLibrarySourceSelection,
  } = useConversationDraft(currentConversation?.id ?? null);
  const libraryConversation =
    currentConversation?.systemPrompt?.trimStart().startsWith(LIBRARY_SYSTEM_TAG) ?? false;
  const currentConversationId = currentConversation?.id ?? null;
  const { librarySources, libraryOptions, canSelectSources } = useMemo(
    () =>
      libraryConversation && currentConversationId
        ? libraryChatDraftSources(messages, currentConversationId, composerDraft)
        : {},
    [composerDraft, currentConversationId, libraryConversation, messages],
  );
  const composerMode = librarySources ? "chat" : configuredComposerMode;
  const input = composerDraft.text;
  const libraryPayload = useMemo(
    () =>
      librarySources?.length && input.trim()
        ? serializeLibraryChatQuestion(input.trim(), librarySources)
        : null,
    [input, librarySources],
  );
  const libraryLengthIssue = Boolean(
    librarySources?.length && input.trim() && libraryPayload === null,
  );
  const pendingAttachments = composerDraft.files;
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [librarySourcePanel, setLibrarySourcePanel] = useState<string | null>(null);
  const librarySourcePanelOpen =
    currentConversationId !== null && librarySourcePanel === currentConversationId;

  const viewportRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // ↑/↓ recall of sent messages (shell-style). Reset on edit / send / switch.
  const historyNavRef = useRef<HistoryNavState>(resetHistoryNav());
  const pendingPreviewUrlsRef = useRef<Map<string, string[]>>(new Map());
  const pendingScrollTargetRef = useRef<
    { type: "bottom" } | { type: "message"; id: string } | null
  >(null);
  const [streamingAssistantId, setStreamingAssistantId] = useState<string | null>(null);
  const autoSendRef = useRef(false);
  const autoSendConversationRef = useRef<string | null>(null);
  const autoSendPayloadRef = useRef<{
    text: string;
    files: File[];
    requirements?: RecipeRequirements;
  } | null>(null);
  const messageJump = useDesktopShellStore((state) => state.messageJump);
  const pendingPrompt = useDesktopShellStore((state) => state.pendingPrompt);
  const setPendingPrompt = useDesktopShellStore((state) => state.setPendingPrompt);
  const fullAccessEnabled = useDesktopShellStore((state) => state.fullAccessEnabled);
  const toggleFullAccess = useDesktopShellStore((state) => state.toggleFullAccess);
  const openSettings = useDesktopShellStore((state) => state.openSettings);
  const setActiveView = useDesktopShellStore((state) => state.setActiveView);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  // The `/token` span (start = `/`, end = cursor) the panel is filtering on.
  // Captured on input so a later panel click (which does not move the caret)
  // still replaces the right slice.
  const slashTokenRangeRef = useRef<{ start: number; end: number } | null>(null);
  const [slashSkills, setSlashSkills] = useState<
    Array<{ id: string; name: string; description: string }>
  >([]);
  const [slashMcps, setSlashMcps] = useState<Array<{ id: string; name: string; type: string }>>([]);
  // Prompt templates imported from Codex/Claude Code (`prompts.templates`).
  // Panel-only: selecting one pastes its body, so they are deliberately NOT
  // part of `knownSlashCommands` (no chip, no highlight, no send-time rewrite).
  const promptTemplates = useImportStore((state) => state.promptTemplates);
  const loadPromptTemplates = useImportStore((state) => state.loadPromptTemplates);
  // Known skill/MCP command names with their type — drives the bubble chip and
  // send-time slash resolution. Built-in commands are added separately where
  // needed (highlight/send); they never persist into a stored message.
  const knownSlashCommands = useMemo(() => {
    const map = new Map<string, SlashCommandType>();
    for (const s of slashSkills) map.set(s.name.toLowerCase(), "skill");
    for (const m of slashMcps) map.set(m.name.toLowerCase(), "mcp");
    return map;
  }, [slashSkills, slashMcps]);
  const sidecarRun = useSidecarAgentRun();
  // React's loading/streaming snapshot can lag an event, and an accepted Agent
  // outlives handleSend's promise. Both owners must release before any entry
  // point (Send, Retry or edit Enter) may start another turn.
  const hasRunningTurn = () =>
    activeTurnRef.current !== null ||
    sidecarRun.hasActiveRun() ||
    useChatStore.getState().streamingMessageId !== null;
  const prevSidecarBusyRef = useRef(false);
  const lastBusyConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    const wasBusy = prevSidecarBusyRef.current;
    prevSidecarBusyRef.current = sidecarRun.isBusy;
    if (sidecarRun.activeRun?.conversationId) {
      lastBusyConversationIdRef.current = sidecarRun.activeRun.conversationId;
    }
    if (wasBusy && !sidecarRun.isBusy) {
      const targetConvId = lastBusyConversationIdRef.current;
      lastBusyConversationIdRef.current = null;
      const state = useChatStore.getState();
      const conv = targetConvId
        ? (state.conversations.find((c) => c.id === targetConvId) ??
          (state.currentConversation?.id === targetConvId ? state.currentConversation : null))
        : state.currentConversation;
      if (conv && isDefaultConversationTitle(conv.title)) {
        const firstUserMsg = state.messages.find(
          (m) => m.conversationId === conv.id && m.role === "user",
        );
        const seed = firstUserMsg?.content || "";
        if (seed) {
          void autoTitleConversation(conv.id, seed).catch(() => {});
        }
      }
      void loadConversations({ background: true }).catch(() => {});
    }
    // Streaming cleanup belongs to the run hook's message owner; this effect
    // only refreshes conversation metadata after an Agent finishes.
  }, [
    sidecarRun.isBusy,
    sidecarRun.activeRun?.conversationId,
    autoTitleConversation,
    loadConversations,
  ]);

  const effectiveModel = getEffectiveModelForConversation(channels, currentConversation);
  const selectedProtocol = effectiveModel.ok
    ? channels.find((channel) => channel.id === effectiveModel.channelId)?.protocol
    : undefined;
  const modeUnavailableReason = chatModeUnavailableReason(selectedProtocol, composerMode);
  const agentModeSupported = effectiveModel.ok;
  const agentModeDisabledReason = effectiveModel.ok
    ? null
    : getChatLabel("chat.agentUnavailableReason");
  const hasInput = Boolean(input.trim());
  const hasFiles = pendingAttachments.length > 0;
  const forceWebSearch = currentConversation?.forceWebSearch ?? true;
  const genUiComposerRequest = useGenUiStore((state) => state.composerRequest);
  // The sidecar runs one turn at a time: Stop must only target the turn that
  // belongs to this conversation, and sending from another conversation would
  // kill the running one — hence `!isStreaming` (global) stays in `canSend`.
  const { streamingHere, busyElsewhere } = deriveComposerRunState({
    isStreaming,
    streamingConversationId,
    currentConversationId: currentConversation?.id ?? null,
  });
  // Not loaded / unreachable: the channel list on screen is not real data and a
  // send would write to a server that is not there.
  const serverConnection = useServerConnection();
  const canSend =
    serverConnection.ready &&
    effectiveModel.ok &&
    !modeUnavailableReason &&
    Boolean(currentConversation) &&
    !isLoading &&
    !isStreaming &&
    !sidecarRun.isBusy &&
    !sidecarRun.isRollingBack &&
    !isUploading &&
    (librarySources ? libraryPayload !== null : hasInput || hasFiles);
  const researchIssue = librarySources
    ? null
    : researchInputIssue({
        text: input,
        webSearchEnabled: forceWebSearch,
        hasAttachments: hasFiles,
        protocol: selectedProtocol,
        runtimeAvailable: researchRuntimeReady,
      });
  const canSendWithResearch = canSend && !researchIssue;
  // Memoized: during streaming `messages` changes on every token, and without
  // this the whole round-grouping array would be rebuilt each token even though
  // the grouping only depends on the message list.
  const groupedMessages = useMemo(() => groupMessagesByRound(messages), [messages]);
  const composerHistory = useMemo(
    () =>
      currentConversationId
        ? buildComposerHistory(
            messages
              .filter((m) => m.conversationId === currentConversationId)
              .map((message) => {
                const source =
                  libraryConversation && message.role === "user"
                    ? readLibraryChatQuestion(message.content)
                    : null;
                return source ? { ...message, content: source.question } : message;
              }),
          )
        : [],
    [messages, currentConversationId, libraryConversation],
  );

  const previewVirtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const previewScrollAnchor = useChatPreviewScrollAnchor({
    viewportRef,
    virtualizerRef: previewVirtualizerRef,
    conversationId: currentConversationId,
    findRoundIndex: (key) => groupedMessages.findIndex((group) => group.key === key),
    onCapture: () => {
      pendingScrollTargetRef.current = null;
    },
    canRestore: () => pendingScrollTargetRef.current === null,
  });

  // Group indexes that MUST always stay mounted regardless of the scroll window:
  //  - the group carrying the currently streaming assistant (keeps the
  //    `DesktopStreamingMarkdownMessage` smoother alive so it never resets),
  //  - any group whose assistant run is still running/partial (survives a
  //    conversation switch and back),
  //  - the group being edited (keeps the inline <Textarea> + its focus mounted).
  // The pinned scroll target's user message lives in the same round group as the
  // streaming assistant, so forcing the streaming group also keeps the pin
  // target rendered for the re-pin layout effect below.
  const forcedGroupIndexes = useMemo(() => {
    const indexes: number[] = [];
    const previewIndex = groupedMessages.findIndex(
      (group) => group.key === previewScrollAnchor.pinnedRoundKey,
    );
    if (previewIndex >= 0) indexes.push(previewIndex);
    if (streamingAssistantId) {
      const idx = groupedMessages.findIndex(
        (g) =>
          g.assistant?.msg.id === streamingAssistantId || g.user?.msg.id === streamingAssistantId,
      );
      if (idx >= 0) indexes.push(idx);
    }
    const runningIdx = groupedMessages.findIndex((g) => {
      const status = g.assistant?.msg.agentRun?.status;
      return status === "running" || status === "partial";
    });
    if (runningIdx >= 0) indexes.push(runningIdx);
    if (editingMessageId) {
      const idx = findGroupIndexByMessageId(groupedMessages, editingMessageId);
      if (idx >= 0) indexes.push(idx);
    }
    if (messageJump && messageJump.conversationId === currentConversationId) {
      const idx = findGroupIndexByMessageId(groupedMessages, messageJump.messageId);
      if (idx >= 0) indexes.push(idx);
    }
    return indexes;
  }, [
    groupedMessages,
    streamingAssistantId,
    editingMessageId,
    previewScrollAnchor.pinnedRoundKey,
    messageJump,
    currentConversationId,
  ]);

  const getItemKey = useCallback(
    (index: number) => groupedMessages[index]?.key ?? index,
    [groupedMessages],
  );

  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = new Set(defaultRangeExtractor(range));
      for (const idx of forcedGroupIndexes) {
        if (idx >= 0 && idx < range.count) indexes.add(idx);
      }
      return Array.from(indexes).sort((a, b) => a - b);
    },
    [forcedGroupIndexes],
  );

  const virtualizer = useVirtualizer({
    count: groupedMessages.length,
    getScrollElement: () => viewportRef.current,
    // Rough initial guess; every row is dynamically re-measured via
    // `measureElement`'s ResizeObserver (handles deferred code highlighting,
    // AgentRunPanel expand/collapse, async images and streaming growth).
    estimateSize: () => 120,
    getItemKey,
    overscan: 6,
    // React 19: avoid the "flushSync was called from inside a lifecycle" warning.
    useFlushSync: false,
    rangeExtractor,
  });
  previewVirtualizerRef.current = virtualizer;
  // The default compensates any resize of a row whose *top* is above the
  // viewport by scrolling the same amount — so expanding a step group inside a
  // long round (its start off-screen, the chevron on-screen) shoved the content
  // up instead of opening downward. Only rows entirely above the viewport need
  // that compensation; a first measurement keeps the estimate→actual
  // correction so initial layout still settles. Instance field, not an option.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (previewScrollAnchor.restoringRef.current) return false;
    const offset = instance.scrollOffset ?? 0;
    if (!instance.itemSizeCache.has(item.key)) return item.start < offset;
    if (instance.scrollDirection === "backward") return false;
    return item.end <= offset;
  };

  // The id is a trigger, not an input: switching conversations must re-arm the
  // scroll and refocus the composer. Taking biome's fix and dropping it would
  // leave this running once at mount, so the second conversation you open never
  // scrolls to the bottom and never gets focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dep is a trigger, not read in body
  useEffect(() => {
    if (messageJump?.conversationId !== currentConversation?.id) {
      pendingScrollTargetRef.current = { type: "bottom" };
      queueMicrotask(() => inputRef.current?.focus());
    }
    historyNavRef.current = resetHistoryNav();
  }, [currentConversation?.id]);

  // A generative-UI answer asked to send a follow-up (@ToAssistant, or
  // openhorn.sendPrompt from a sandbox). It goes into the composer for the user
  // to review and send — appended, so a draft in progress is never lost.
  useEffect(() => {
    if (!genUiComposerRequest) return;
    const { text, nonce } = genUiComposerRequest;
    setInput((current) => (current.trim() ? `${current.trimEnd()}\n\n${text}` : text));
    historyNavRef.current = resetHistoryNav();
    useGenUiStore.getState().clearComposerRequest(nonce);
    queueMicrotask(() => inputRef.current?.focus());
  }, [genUiComposerRequest, setInput]);

  // `messages`, the conversation id and `editingMessageId` are triggers: they say
  // "the list just changed shape, re-run the pending scroll", which is why the
  // body reads refs instead of them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps are triggers, not read in body
  useLayoutEffect(() => {
    const viewportEl = viewportRef.current;
    if (messageJump) {
      const shell = useDesktopShellStore.getState();
      if (shell.messageJump !== messageJump) return;
      if (messageJump.conversationId !== currentConversation?.id) {
        shell.consumeMessageJump(messageJump);
        return;
      }
      if (!viewportEl) return;
      // A newly opened pane is measured by the virtualizer after layout.
      // Keep the matching round mounted until that measurement and the jump finish.
      const frame = requestAnimationFrame(() => {
        if (
          useDesktopShellStore.getState().messageJump !== messageJump ||
          useChatStore.getState().currentConversation?.id !== messageJump.conversationId
        )
          return;
        const target = viewportEl.querySelector<HTMLElement>(
          `[data-chat-message-id="${CSS.escape(messageJump.messageId)}"]`,
        );
        if (!target) return;
        previewScrollAnchor.cancel();
        pendingScrollTargetRef.current = null;
        virtualizer.scrollToOffset(
          viewportEl.scrollTop +
            target.getBoundingClientRect().top -
            viewportEl.getBoundingClientRect().top -
            8,
        );
        target.focus({ preventScroll: true });
        shell.consumeMessageJump(messageJump);
      });
      return () => cancelAnimationFrame(frame);
    }
    const pending = pendingScrollTargetRef.current;
    if (!viewportEl || !pending) return;
    // Explicit send/retry/navigation scrolls take ownership from an old preview.
    previewScrollAnchor.cancel();

    if (pending.type === "bottom") {
      const lastIndex = groupedMessages.length - 1;
      if (lastIndex < 0) {
        pendingScrollTargetRef.current = null;
        return;
      }
      // scrollToIndex keeps an internal reconcile loop and re-settles to the
      // real bottom as dynamic row heights are measured, replacing the old
      // `scrollTop = scrollHeight` one-shot.
      virtualizer.scrollToIndex(lastIndex, { align: "end" });
      pendingScrollTargetRef.current = null;
      return;
    }

    // Pin the target user message's group to the top of the viewport. While
    // streaming we keep retrying (the assistant answer grows below, so the
    // group can only reach the very top once enough content exists) — this
    // mirrors the old anchor-based re-pin behaviour exactly.
    const groupIndex = findGroupIndexByMessageId(groupedMessages, pending.id);
    if (groupIndex < 0) return; // group not present yet — retry on next run

    virtualizer.scrollToIndex(groupIndex, { align: "start" });

    const rowEl = viewportEl.querySelector<HTMLElement>(`[data-index="${groupIndex}"]`);
    if (!rowEl) return; // forced row not mounted yet — retry on next run

    const distanceFromTop =
      rowEl.getBoundingClientRect().top - viewportEl.getBoundingClientRect().top;

    if (Math.abs(distanceFromTop) <= 4 || !isStreaming) {
      pendingScrollTargetRef.current = null;
    }
  }, [
    messages,
    groupedMessages,
    currentConversation?.id,
    messageJump,
    editingMessageId,
    isStreaming,
    virtualizer,
  ]);

  // Do NOT take biome's fix here. It wants `sidecarRun.clearError` added, but
  // useSidecarAgentRun returns a bare object literal with an inline arrow — a new
  // identity every render. As a dependency it would run this effect on every
  // render, wiping `streamingAssistantId` mid-stream and killing the live output.
  // The id is a trigger: reset the run state when you switch conversations.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dep is a trigger; clearError is unstable by identity
  useEffect(() => {
    setStreamingAssistantId(null);
    sidecarRun.clearError();
  }, [currentConversation?.id]);

  // ACP preconnect: when the conversation uses an ACP channel, pre-connect to
  // the agent so the model list is available before the first message is sent.
  // The ref tracks which channelId we already preconnected for so we don't
  // re-spawn on every render or channels-load cycle.
  const acpPreconnectRef = useRef<string | null>(null);

  // Reset preconnect tracking when conversation changes — a different
  // conversation may warrant re-reading models even if it uses the same channel.
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationId is a trigger
  useEffect(() => {
    acpPreconnectRef.current = null;
  }, [currentConversation?.id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sidecarRun.preconnect is unstable by identity
  useEffect(() => {
    const channelId = currentConversation?.channelId;
    if (!channelId) return;
    if (acpPreconnectRef.current === channelId) return;
    const channel = channels.find((c) => c.id === channelId);
    if (!channel || channel.protocol !== "acp") return;
    acpPreconnectRef.current = channelId;
    void sidecarRun.preconnect(channelId);
  }, [currentConversation?.channelId, channels]);

  // App-level ACP preconnect: when channels are loaded and any ACP channel
  // exists, preconnect in the background so models are ready when the user
  // opens the model picker. Fires at most once per mount.
  const acpStartupPreconnectedRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sidecarRun.preconnect is unstable by identity
  useEffect(() => {
    if (acpStartupPreconnectedRef.current) return;
    const acpChannel = channels.find((c) => c.protocol === "acp" && c.enabled);
    if (!acpChannel) return;
    acpStartupPreconnectedRef.current = true;
    void sidecarRun.preconnect(acpChannel.id);
  }, [channels]);

  // Prefetch enabled skills + MCP servers for the slash (/) command panel with
  // a 30s TTL so switching conversations or closing `/` does not trigger
  // redundant Tauri disk scans + HTTP calls.
  const slashPrefetchAtRef = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps are triggers, not read in body
  useEffect(() => {
    const now = Date.now();
    if (!slashOpen && slashPrefetchAtRef.current > 0 && now - slashPrefetchAtRef.current < 30_000) {
      return;
    }
    if (slashOpen && now - slashPrefetchAtRef.current < 10_000) {
      return;
    }
    slashPrefetchAtRef.current = now;
    let cancelled = false;
    void (async () => {
      try {
        const [discovered, disabled, mcpRes] = await Promise.all([
          discoverSkills(),
          skillsDisabledList(),
          chatAreaApi.mcp.listServers(),
        ]);
        if (cancelled) return;
        const disabledSet = new Set(disabled.map((n) => n.trim().toLowerCase()));
        const servers = mcpRes.servers as Array<{
          id: string;
          name: string;
          type?: string;
          isEnabled: boolean;
        }>;
        setSlashSkills(
          (discovered ?? [])
            .filter((s) => !disabledSet.has(s.name.trim().toLowerCase()))
            .map((s) => ({
              id: s.path,
              name: s.name,
              description: collapseLine(s.description ?? ""),
            })),
        );
        setSlashMcps(
          servers
            .filter((m) => m.isEnabled)
            .map((m) => ({ id: m.id, name: m.name, type: m.type ?? "" })),
        );
      } catch {
        // ignore — the panel still works with built-in commands only
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentConversation?.id, slashOpen]);

  // Prompt templates change only via the import center (which refreshes the
  // store itself), so one read per conversation is enough.
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversation id is a trigger, not read in body
  useEffect(() => {
    void loadPromptTemplates();
  }, [currentConversation?.id, loadPromptTemplates]);

  // Cleanup-only: the id is what decides *when* to revoke, which is the whole
  // point — object URLs for a conversation you have left would otherwise leak
  // for as long as the window stays open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dep is a trigger, not read in body
  useEffect(() => {
    return () => {
      for (const urls of pendingPreviewUrlsRef.current.values()) {
        for (const url of urls) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // ignore
          }
        }
      }
      pendingPreviewUrlsRef.current.clear();
    };
  }, [currentConversation?.id]);

  // Precompute editability once per `messages` change. `renderMessageRow` runs
  // for every visible row on every streamed token, so calling the O(n)
  // `getEditableMessageRound` per row was O(visibleRows × messages) per token.
  // The set mirrors `getEditableMessageRound(...)` truthiness exactly: a
  // non-draft user message whose following message (if any) is a matching
  // non-draft assistant of the same mode.
  const editableMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 0; i < messages.length; i++) {
      const userMessage = messages[i];
      if (userMessage.role !== "user" || userMessage.id.startsWith("draft-")) continue;
      const assistantMessage = messages[i + 1];
      if (
        assistantMessage &&
        (assistantMessage.role !== "assistant" ||
          assistantMessage.mode !== userMessage.mode ||
          assistantMessage.id.startsWith("draft-"))
      ) {
        continue;
      }
      ids.add(userMessage.id);
    }
    return ids;
  }, [messages]);

  const getEditableMessageRound = (messageId: string) => {
    // Read from the store, not the render closure. MessageBubble's memo
    // comparator deliberately ignores onEdit/onRetry/onDelete, so a bubble whose
    // own message did not change keeps the callbacks from the render it first
    // appeared in — and those closed over the message list as it looked back
    // then. Judging editability against that stale snapshot silently misfires
    // once the conversation has moved on.
    const messages = useChatStore.getState().messages;
    const messageIndex = messages.findIndex((message) => message.id === messageId);
    if (messageIndex < 0) return null;

    const userMessage = messages[messageIndex];
    const assistantMessage = messages[messageIndex + 1];
    if (!userMessage || userMessage.role !== "user" || userMessage.id.startsWith("draft-")) {
      return null;
    }
    if (
      assistantMessage &&
      (assistantMessage.role !== "assistant" ||
        assistantMessage.mode !== userMessage.mode ||
        assistantMessage.id.startsWith("draft-"))
    ) {
      return null;
    }

    return { userMessage, assistantMessage };
  };

  const handleAddAttachments = (files: File[]) => {
    setPendingAttachments((currentFiles) => {
      const seen = new Set(currentFiles.map(fileKey));
      const nextFiles = [...currentFiles];

      for (const file of files) {
        const key = fileKey(file);
        if (seen.has(key)) continue;
        seen.add(key);
        nextFiles.push(file);
      }

      return nextFiles;
    });
  };

  const handleRemoveAttachment = (file: File) => {
    const targetKey = fileKey(file);
    setPendingAttachments((currentFiles) =>
      currentFiles.filter((item) => fileKey(item) !== targetKey),
    );
  };

  const consumeStreamingResponse = async (
    messageId: string,
    response: Response,
    turn: ActiveTurn,
  ) => {
    if (turn.stopped || activeTurnRef.current !== turn) {
      void response.body?.cancel().catch(() => {});
      throw new DOMException("The turn was stopped", "AbortError");
    }
    const received: { terminal: Extract<ChatStreamEvent, { type: "done" | "error" }> | null } = {
      terminal: null,
    };

    await readSseStream(response, (event) => {
      if (turn.stopped || activeTurnRef.current !== turn) return;
      if (event.type === "delta") {
        const chunk = event.content || "";
        if (!chunk) return;
        useChatStore.getState().appendMessageDelta(messageId, chunk);
        return;
      }

      if (event.type === "done" || event.type === "error") {
        received.terminal = event;
        return;
      }

      applyStreamEvent(messageId, event);
    });

    if (turn.stopped || activeTurnRef.current !== turn) {
      throw new DOMException("The turn was stopped", "AbortError");
    }
    const terminalEvent = received.terminal;
    if (terminalEvent) {
      if (terminalEvent.usage) {
        useChatStore.getState().updateMessage(messageId, { usage: terminalEvent.usage });
      }
      if (terminalEvent.type === "error") {
        const failedMessageId = terminalEvent.messageId || messageId;
        useChatStore.getState().updateMessage(messageId, {
          id: failedMessageId,
          ...(terminalEvent.model ? { model: terminalEvent.model } : {}),
          finishReason: chatFailureFinishReason(terminalEvent.errorCode),
        });
        // The caller owns the visible failure and previous-reply restoration.
        // A terminal error must not fall through into a stale snapshot reload.
        throw new ChatStreamFailure(
          terminalEvent.errorCode === "response_truncated"
            ? getChatLabel("chat.error.responseTruncated")
            : terminalEvent.errorCode === "response_refused"
              ? getChatLabel("chat.error.responseRefused")
              : terminalEvent.message || "Stream error",
          failedMessageId,
          terminalEvent.errorCode,
        );
      }
      applyStreamEvent(messageId, terminalEvent);
    }
  };

  const runNewConversation = useCallback(() => {
    // Deselects rather than creating: the welcome screen takes over and the row
    // is created by the first message actually sent.
    useChatStore.getState().startNewConversation();
    setActiveView("chat");
  }, [setActiveView]);

  // Memoized because `slashItems` and `slashHighlight` derive from this on every
  // keystroke; a fresh array here would defeat both of their caches.
  const builtinCommands: Array<{ id: string; name: string; subtitle: string; run: () => void }> =
    useMemo(
      () => [
        {
          id: "new-conversation",
          name: getSlashLabel("slash.command.newConversation"),
          subtitle: getSlashLabel("slash.command.newConversation.desc"),
          run: runNewConversation,
        },
        {
          id: "open-settings",
          name: getSlashLabel("slash.command.openSettings"),
          subtitle: getSlashLabel("slash.command.openSettings.desc"),
          run: () => openSettings(),
        },
      ],
      [runNewConversation, openSettings],
    );

  // Recomputed only when the panel state or its data sources change. This used
  // to run on every render — i.e. on every keystroke — walking the full skill
  // and MCP lists, and handing DesktopComposer a brand-new array each time.
  const slashItems: Array<SlashPanelItem & { run?: () => void }> = useMemo(() => {
    if (!slashOpen) return [];
    const q = slashQuery.toLowerCase();
    const items: Array<SlashPanelItem & { run?: () => void }> = [];
    const skillGroup = getSlashLabel("slash.group.skill");
    for (const s of slashSkills) {
      if (q && !s.name.toLowerCase().includes(q)) continue;
      items.push({
        type: "skill",
        id: s.id,
        name: s.name,
        subtitle: s.description,
        group: skillGroup,
      });
    }
    const mcpGroup = getSlashLabel("slash.group.mcp");
    for (const m of slashMcps) {
      if (q && !m.name.toLowerCase().includes(q)) continue;
      items.push({ type: "mcp", id: m.id, name: m.name, subtitle: m.type, group: mcpGroup });
    }
    const promptGroup = getSlashLabel("slash.group.prompt");
    for (const p of promptTemplates) {
      const display = p.namespace ? `${p.namespace}:${p.name}` : p.name;
      if (q && !display.toLowerCase().includes(q)) continue;
      items.push({
        type: "prompt",
        id: p.id,
        name: display,
        subtitle: collapseLine(p.description ?? p.argumentHint ?? ""),
        group: promptGroup,
      });
    }
    const cmdGroup = getSlashLabel("slash.group.command");
    for (const c of builtinCommands) {
      if (q && !c.name.toLowerCase().includes(q)) continue;
      items.push({
        type: "command",
        id: c.id,
        name: c.name,
        subtitle: c.subtitle,
        group: cmdGroup,
        run: c.run,
      });
    }
    return items;
  }, [slashOpen, slashQuery, slashSkills, slashMcps, promptTemplates, builtinCommands]);

  // The `/<name>` token span to paint blue, anywhere in the input, but only when
  // it matches a *recognized* command (enabled skill / enabled MCP server /
  // built-in command id or name). Unrecognized `/xxx` is not highlighted. Reuses
  // the slash data already fetched for the panel — no extra requests.
  const slashHighlight: SlashHighlightRange | null = useMemo(() => {
    const recognized = new Map(knownSlashCommands);
    for (const c of builtinCommands) {
      recognized.set(c.name.toLowerCase(), "command");
      recognized.set(c.id.toLowerCase(), "command");
    }
    const token = findKnownSlashToken(input, recognized);
    return token ? { start: token.start, len: token.end - token.start } : null;
  }, [input, knownSlashCommands, builtinCommands]);

  const handleInputChange = (value: string) => {
    setInput(value);
    // Any edit leaves history mode; the current text becomes the new draft.
    historyNavRef.current = resetHistoryNav();
    // The textarea's selection is already updated when change fires, so the
    // cursor position tells us which `/token` (if any) is being typed.
    const cursor = inputRef.current?.selectionStart ?? value.length;
    const token = findSlashTokenAtCursor(value, cursor);
    if (token) {
      slashTokenRangeRef.current = { start: token.start, end: cursor };
      setSlashQuery(token.query);
      setSlashIndex(0);
      setSlashOpen(true);
      return;
    }
    slashTokenRangeRef.current = null;
    setSlashOpen(false);
  };

  const handleSlashSelect = (index: number) => {
    const item = slashItems[index];
    if (!item) return;
    // Re-validate the captured `/token` span against the *current* input before
    // splicing — a stale or shifted range (e.g. IME composition edge cases) must
    // never eat user text. If invalid, re-derive from the caret; if that also
    // fails, close the panel and leave the input untouched.
    const stored = slashTokenRangeRef.current;
    slashTokenRangeRef.current = null;
    setSlashOpen(false);
    let range =
      stored &&
      stored.start >= 0 &&
      stored.end >= stored.start + 1 &&
      stored.end <= input.length &&
      input[stored.start] === "/" &&
      !/\s/.test(input.slice(stored.start + 1, stored.end))
        ? stored
        : null;
    if (!range) {
      const cursor = inputRef.current?.selectionStart ?? input.length;
      const token = findSlashTokenAtCursor(input, cursor);
      if (token) range = { start: token.start, end: Math.min(cursor, input.length) };
    }
    if (!range) return;
    if (item.type === "command") {
      // Built-ins run immediately; only the typed `/token` is cleaned up, any
      // other text the user already wrote stays.
      const remainder = input.slice(0, range.start) + input.slice(range.end).replace(/^[ \t]/, "");
      setInput(remainder.trim() ? remainder : "");
      item.run?.();
      return;
    }
    if (item.type === "prompt") {
      // Paste the template body over the typed `/token`; `$ARGUMENTS` and
      // `$1…$9` stay as-is for the user to fill in.
      const body = promptTemplates.find((p) => p.id === item.id)?.body ?? "";
      const next = input.slice(0, range.start) + body + input.slice(range.end);
      const caret = range.start + body.length;
      setInput(next);
      queueMicrotask(() => {
        const el = inputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(caret, caret);
        }
      });
      return;
    }
    // Replace the typed `/token` in place — never wipe the rest of the input.
    const insert = `/${item.name} `;
    const next = input.slice(0, range.start) + insert + input.slice(range.end);
    const caret = range.start + insert.length;
    setInput(next);
    queueMicrotask(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
      }
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvent = event.nativeEvent;
    const keyCode =
      "keyCode" in nativeEvent ? (nativeEvent.keyCode as number | undefined) : undefined;
    const composing = nativeEvent.isComposing || keyCode === 229;

    if (slashOpen && !composing && slashItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex((i) => (i + 1) % slashItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        handleSlashSelect(slashIndex);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashOpen(false);
        return;
      }
    }

    // Shell-style history: ↑ on the first line / ↓ on the last line walk the
    // sent messages of this conversation. Middle lines keep native caret moves.
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !composing &&
      !slashOpen &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      currentConversation
    ) {
      const el = event.currentTarget;
      const direction = event.key === "ArrowUp" ? "up" : "down";
      const onEdgeLine =
        direction === "up"
          ? caretOnFirstLine(el.value, el.selectionStart)
          : caretOnLastLine(el.value, el.selectionEnd);
      if (onEdgeLine) {
        const result = navigateHistory(historyNavRef.current, composerHistory, direction, input);
        historyNavRef.current = result.state;
        if (result.text !== null) {
          event.preventDefault();
          const text = result.text;
          setInput(text);
          setSlashOpen(false);
          queueMicrotask(() => {
            inputRef.current?.setSelectionRange(text.length, text.length);
          });
          return;
        }
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      if (composing) {
        return;
      }
      event.preventDefault();
      void handleSend();
    }
  };

  // Resolve the first token-boundary `/skill` or `/mcp` slash command (anywhere
  // in the text, one per message) into the model-facing instruction wrapper
  // (`sendContent`), the content shown/stored in the user bubble
  // (`displayContent`, keeps the `/token` in place for the chip), and a clean
  // title seed. Shared by the send and edit-resend paths so both behave the same.
  const resolveSkillMcpSlash = (
    text: string,
  ): {
    sendContent: string;
    displayContent: string;
    titleContent: string;
    // Canonical name of the invoked MCP server (undefined for skills/no token);
    // startRun uses it to connect that single server instead of the full roster.
    targetMcpServer?: string;
  } => {
    const token = findKnownSlashToken(text, knownSlashCommands);
    if (!token) {
      return { sendContent: text, displayContent: text, titleContent: text };
    }
    const canonicalName =
      token.type === "skill"
        ? (slashSkills.find((s) => s.name.toLowerCase() === token.name.toLowerCase())?.name ??
          token.name)
        : (slashMcps.find((m) => m.name.toLowerCase() === token.name.toLowerCase())?.name ??
          token.name);
    const rest = stripSlashToken(text, token);
    const instructionKey =
      token.type === "skill" ? "slash.instruction.skill" : "slash.instruction.mcp";
    const sendContent = getSlashLabel(instructionKey)
      .replace("{name}", canonicalName)
      .replace("{rest}", rest)
      .trimEnd();
    return {
      sendContent,
      displayContent: text,
      titleContent: rest || canonicalName,
      targetMcpServer: token.type === "mcp" ? canonicalName : undefined,
    };
  };

  const handleSend = async (recipeRequirements?: RecipeRequirements) => {
    if (!canSend || !currentConversation || hasRunningTurn()) return;

    if (composerMode === "agent" && !agentModeSupported) {
      notifyWarning(
        getChatLabel("chat.agentUnavailableTitle"),
        agentModeDisabledReason || getChatLabel("chat.agentUnavailableReason"),
      );
      return;
    }

    const conversationId = currentConversation.id;
    if (librarySources && useSidecarStore.getState().status !== "ready") {
      setError(getChatLabel("chat.error.sidecarNotReady"));
      return;
    }
    const question = librarySources ? null : researchQuestion(input);
    const research = question !== null;
    const mode = research ? "agent" : composerMode;
    const trimmed = input.trim();
    // Enter must honor the same prerequisite gate as the disabled Send button.
    // The composer already explains the issue; do not add a duplicate toast or
    // create an optimistic turn for an unsupported runtime.
    if (research && researchIssue) return;
    if (
      research &&
      (!question ||
        !isResearchProtocol(selectedProtocol ?? "openai") ||
        !forceWebSearch ||
        pendingAttachments.length)
    ) {
      notifyWarning(
        getChatLabel("chat.research.title"),
        getChatLabel(
          !question
            ? "chat.research.question"
            : !forceWebSearch
              ? "chat.research_network_required"
              : pendingAttachments.length
                ? "chat.research_attachments_unsupported"
                : "chat.research_unavailable",
        ),
      );
      return;
    }

    // Built-in slash commands (e.g. /新会话) run immediately and abort the send,
    // matching the same any-position token-boundary rule as skills/MCP.
    // Skill/MCP commands resolve into the instruction wrapper below.
    // Recognize both name and id, matching the highlight's `recognized` map — a
    // token painted blue in the input must also be acted on at send time.
    const builtinNames = new Map<string, SlashCommandType>();
    for (const c of builtinCommands) {
      builtinNames.set(c.name.toLowerCase(), "command");
      builtinNames.set(c.id.toLowerCase(), "command");
    }
    const builtinToken =
      research || librarySources ? null : findKnownSlashToken(trimmed, builtinNames);
    if (builtinToken) {
      const typed = builtinToken.name.toLowerCase();
      const cmd = builtinCommands.find(
        (c) => c.name.toLowerCase() === typed || c.id.toLowerCase() === typed,
      );
      if (cmd) {
        cmd.run();
        setInput("");
        historyNavRef.current = resetHistoryNav();
        setSlashOpen(false);
        return;
      }
    }
    // `sendContent` is what we transmit to the model (may carry a strong skill
    // instruction); `displayContent` is what the user's bubble shows/stores
    // (their request with the normalized `/token` preserved for the chip).
    const { sendContent, displayContent, titleContent, targetMcpServer } = libraryPayload
      ? {
          sendContent: libraryPayload,
          displayContent: libraryPayload,
          titleContent: trimmed,
          targetMcpServer: undefined,
        }
      : resolveSkillMcpSlash(research ? (question ?? "") : trimmed);
    if (research && targetMcpServer) {
      notifyWarning(getChatLabel("chat.research.title"), getChatLabel("chat.research_unavailable"));
      return;
    }
    const sourceFiles = pendingAttachments;
    const documentInputRequired = sourceFiles.some(
      (file) => isPdfDocument(file) && useDocumentInputStore.getState().options.get(file)?.layout,
    );
    let files = [...sourceFiles];
    const autoTitleSeed =
      titleContent.length > 0
        ? titleContent
        : files.length > 0
          ? `Attachments: ${files.map((file) => file.name).join(", ")}`
          : "";
    const previewUrls: string[] = [];
    const localAttachmentMeta: MessageAttachmentMeta[] = files.map((file) => {
      const previewUrl = URL.createObjectURL(file);
      if (previewUrl) {
        previewUrls.push(previewUrl);
      }
      return {
        fileName: file.name,
        fileType: file.type || undefined,
        fileSize: file.size,
        previewUrl,
      };
    });
    const userMessageId = `temp-${Date.now()}`;
    const assistantMessageId = `temp-assistant-${Date.now()}`;
    let liveAssistantMessageId = assistantMessageId;
    if (previewUrls.length > 0) {
      pendingPreviewUrlsRef.current.set(userMessageId, previewUrls);
    }

    let attachmentIds: string[] | undefined;
    let libraryTurnAccepted = false;
    const turn = beginTurn();
    const documentController = new AbortController();
    let documentInputKey: string | undefined;
    const prepareDocumentPages = async () => {
      const expanded = await expandDocumentFiles(
        sourceFiles,
        (file) => useDocumentInputStore.getState().options.get(file),
        effectiveModel.ok &&
          modelSupportsVision(effectiveModel.modelId) &&
          isResearchProtocol(selectedProtocol ?? "openai"),
        documentController.signal,
      );
      if (turn.stopped || activeTurnRef.current !== turn) return;
      const aligned = alignDocumentMetadata(expanded, sourceFiles, localAttachmentMeta, (file) => {
        const previewUrl = URL.createObjectURL(file);
        previewUrls.push(previewUrl);
        return { fileName: file.name, fileType: file.type, fileSize: file.size, previewUrl };
      });
      localAttachmentMeta.splice(0, localAttachmentMeta.length, ...aligned);
      files = expanded;
      updateMessage(userMessageId, { attachmentsMeta: [...localAttachmentMeta] });
    };

    try {
      addMessage({
        id: userMessageId,
        conversationId,
        role: "user",
        content: displayContent,
        mode,
        attachmentsMeta: localAttachmentMeta.length > 0 ? localAttachmentMeta : undefined,
        createdAt: new Date(),
      });
      addMessage({
        id: assistantMessageId,
        conversationId,
        role: "assistant",
        content: "",
        mode,
        agentRun:
          mode === "agent"
            ? {
                status: "partial",
                summary: "Thinking",
                steps: [],
                recipeRequirements,
                ...(research ? { research: true } : {}),
                ...(documentInputRequired ? { documentInputRequired: true } : {}),
              }
            : undefined,
        createdAt: new Date(),
      });
      pendingScrollTargetRef.current = { type: "message", id: userMessageId };
      setInput("");
      if (librarySources) {
        setLibrarySourcePanel(null);
        setLibrarySources(undefined);
        setLibrarySourceSelection(undefined);
      }
      historyNavRef.current = resetHistoryNav();
      setSlashOpen(false);
      setLoading(true);
      setStreaming(true, conversationId, assistantMessageId);
      setStreamingAssistantId(assistantMessageId);
      setError(null);
      queueMicrotask(() => inputRef.current?.focus());

      const sidecar = useSidecarStore.getState();
      if (sidecar.status !== "ready") {
        throw new Error(getChatLabel("chat.error.sidecarNotReady"));
      }

      if (mode === "agent") {
        turn.abort = () => {
          documentController.abort();
          return persistStoppedAgentPreparation({
            ownsTurn: () => activeTurnRef.current === turn,
            conversationId,
            assistantMessageId,
            userContent: displayContent,
            model: effectiveModel.ok ? effectiveModel.modelId : "",
            attachmentsMeta: toSyncAttachmentsMeta(localAttachmentMeta),
          });
        };
        await prepareDocumentPages();
        if (turn.stopped || activeTurnRef.current !== turn) {
          await turn.stopping;
          return;
        }
        // Local (sidecar) runs read attachments client-side and inject them as
        // normalized parts: image base64 + extracted file/PDF text.
        const attachmentParts =
          files.length > 0
            ? await filesToAttachmentParts(files, documentController.signal)
            : undefined;
        if (files.length > sourceFiles.length && attachmentParts) {
          const owner = useAuthStore.getState().user?.id;
          if (!owner) throw new DocumentInputError("document_cache");
          documentInputKey = await saveDocumentInput(
            JSON.stringify([getDesktopBackendBase(), owner]),
            attachmentParts,
          );
          if (turn.stopped || activeTurnRef.current !== turn) {
            await turn.stopping;
            return;
          }
          const message = useChatStore.getState().findMessageAnywhere(assistantMessageId);
          if (message?.agentRun)
            updateMessage(assistantMessageId, {
              agentRun: { ...message.agentRun, documentInputKey },
            });
        }
        if (files.length > 0) {
          setPendingAttachments((current) => current.filter((file) => !files.includes(file)));
        }
        if (!currentConversation.channelId) {
          throw new Error(getChatLabel("chat.error.noChannel"));
        }
        if (!effectiveModel.ok) {
          throw new Error(getChatLabel("chat.error.noModel"));
        }
        const historyMsgs = useChatStore
          .getState()
          .messages.filter((m) => m.conversationId === conversationId && !m.id.startsWith("draft-"))
          .filter((m) => m.id !== userMessageId && m.id !== assistantMessageId);
        const conversationHistory = buildConversationHistory(historyMsgs);
        const {
          systemPrompt: globalSystemPrompt,
          tavilyApiKey,
          deepseekApiKey,
          toolConnection,
          nativeSearchConnection,
          openRouterSearchConnection,
          searchProvider,
        } = await resolveRunSettings(chatAreaApi, forceWebSearch);
        const sendGenUiSection = await loadCurrentGenUiSection();
        if (turn.stopped || activeTurnRef.current !== turn) {
          await turn.stopping;
          return;
        }
        turn.abort = undefined;
        await sidecarRun.startRun({
          conversationId,
          channelId: currentConversation.channelId,
          modelId: effectiveModel.modelId,
          assistantMessageId,
          prompt: sendContent,
          research,
          documentInputKey,
          documentInputRequired,
          recipeRequirements,
          displayContent,
          stoppedBeforeStart: turn.stopped,
          permissionMode: fullAccessEnabled ? "full-access" : "default",
          systemPrompt: withGenUiPrompt(globalSystemPrompt, sendGenUiSection),
          webSearchEnabled: forceWebSearch,
          tavilyApiKey,
          deepseekApiKey,
          toolConnection,
          nativeSearchConnection,
          openRouterSearchConnection,
          searchProvider,
          targetMcpServer,
          conversationHistory: conversationHistory.length > 0 ? conversationHistory : undefined,
          attachments: attachmentParts,
          attachmentsMeta: toSyncAttachmentsMeta(localAttachmentMeta),
        });

        if (activeTurnRef.current === turn) {
          setLoading(false);
          setIsUploading(false);
          queueMicrotask(() => inputRef.current?.focus());
        }
        return;
      }

      const preparationToken = crypto.randomUUID();
      let finishPreparation = () => {};
      const preparationDone = new Promise<void>((resolve) => {
        finishPreparation = resolve;
      });
      let cancellation: Promise<void> | undefined;
      let cancellationFailed = false;
      let stoppedUploadFailed = false;
      const cancelPreparation = () =>
        (cancellation ??= chatAreaApi.messages
          .cancelChatPreparation({ conversationId, preparationToken })
          .then(() => {})
          .catch(() => {
            cancellationFailed = true;
          }));
      // Keep ownership until the stopped question has a persisted identity. A newer send
      // must not be overtaken by a late preparation inserting the older question afterward.
      turn.abort = () => {
        documentController.abort();
        return Promise.all([cancelPreparation(), preparationDone]).then(() => {});
      };
      if (turn.stopped) await cancelPreparation();
      let prepared: Awaited<ReturnType<typeof chatAreaApi.messages.chatPrepare>>;
      try {
        try {
          if (!turn.stopped) await prepareDocumentPages();
        } catch (error) {
          if (!turn.stopped) throw error;
          stoppedUploadFailed = true;
        }
        if (files.length > 0 && !stoppedUploadFailed) {
          setIsUploading(true);
          try {
            const upload = await uploadAttachments({
              conversationId,
              files,
            });
            attachmentIds = upload.attachments.map((attachment) => attachment.id);
            updateMessage(userMessageId, {
              attachments: attachmentIds,
              attachmentsMeta: localAttachmentMeta.map((local, index) => {
                const server = upload.attachments[index];
                return {
                  ...local,
                  id: server?.id ?? local.id,
                  fileName: server?.fileName ?? local.fileName,
                  fileType: server?.fileType ?? local.fileType,
                  fileSize: server?.fileSize ?? local.fileSize,
                };
              }),
            });
            setPendingAttachments((current) => current.filter((file) => !files.includes(file)));
          } catch (error) {
            if (!turn.stopped) throw error;
            stoppedUploadFailed = true;
          }
        }

        prepared = await chatAreaApi.messages.chatPrepare({
          preparationToken,
          conversationId,
          stoppedBeforeStart: turn.stopped,
          stoppedAttachmentMeta: stoppedUploadFailed
            ? toSyncAttachmentsMeta(localAttachmentMeta)
            : undefined,
          content: sendContent,
          attachments: attachmentIds,
        });
        libraryTurnAccepted = true;
      } finally {
        finishPreparation();
      }

      if (prepared.preparationStopped) {
        turn.stopped = true;
        if (activeTurnRef.current === turn) {
          setStreaming(false);
          setStreamingAssistantId(null);
        }
      }
      if (stoppedUploadFailed)
        notifyWarning(
          getChatLabel("chat.attachments.stoppedUploadTitle"),
          getChatLabel("chat.attachments.stoppedUploadBody"),
        );
      if (turn.stopped && !prepared.preparationStopped && cancellation) await cancellation;
      if (cancellationFailed && turn.stopped && !prepared.preparationStopped)
        notifyWarning(
          getChatLabel("chat.search.stopUnconfirmedTitle"),
          getChatLabel("chat.search.stopUnconfirmedBody"),
        );
      updateMessage(userMessageId, { id: prepared.userMessageId });
      updateMessage(assistantMessageId, { id: prepared.assistantMessageId });
      if (prepared.citations || prepared.liveMetadata) {
        updateMessage(prepared.assistantMessageId, {
          citations: prepared.citations,
          liveStatus: prepared.liveMetadata?.status,
          liveRoute: prepared.liveMetadata?.route,
          liveLabel: prepared.liveMetadata?.label,
        });
      }
      liveAssistantMessageId = prepared.assistantMessageId;
      if (!turn.stopped && activeTurnRef.current === turn)
        setStreamingAssistantId(prepared.assistantMessageId);

      const sidecarClient = useSidecarStore.getState().client;
      if (!sidecarClient) {
        throw new Error(getChatLabel("chat.error.sidecarDisconnected"));
      }

      let chatContent = "";
      let chatMetadata: ProviderChatMetadata | undefined;
      let streamFailure: Error | null = null;
      let chatErrorCode: ChatStreamErrorCode | undefined;
      let chatTruncated = false;
      let chatUsage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      } | null = null;
      const genUiSection = await loadCurrentGenUiSection();
      // Stopped while the turn was being prepared: the question is already
      // persisted (chatPrepare), so the turn just ends with an empty reply.
      if (!turn.stopped) {
        await new Promise<void>((resolve) => {
          let chatRunId: string | null = null;
          let settled = false;
          const settle = (failure?: unknown) => {
            if (settled) return;
            settled = true;
            if (failure) {
              streamFailure = failure instanceof Error ? failure : new Error(String(failure));
              if (chatRunId) void sidecarClient.cancelRun(chatRunId).catch(() => {});
            }
            resolve();
          };
          // Stop = stop generating and keep what streamed: abort the sidecar
          // stream and let the turn persist its partial reply right away,
          // instead of waiting for the provider to notice the abort.
          turn.abort = () => {
            if (chatRunId) void sidecarClient.cancelRun(chatRunId).catch(() => {});
            settle();
          };
          sidecarClient
            .chatStream({
              apiKey: prepared.apiKey,
              baseUrl: prepared.baseUrl || undefined,
              protocol: prepared.protocol,
              model: prepared.model,
              contextWindow: prepared.contextWindow,
              contextMetadata: prepared.contextMetadata,
              nativeWeb: prepared.nativeWeb,
              messages: withGenUiMessages(prepared.messages, genUiSection),
              onEvent: (event) => {
                // Late chunks after Stop are dropped: the reply is what was on
                // screen when the user stopped it.
                if (turn.stopped || settled) return;
                if (
                  event.type === "execution_event" &&
                  event.eventType === "clear_streaming_text"
                ) {
                  chatContent = "";
                  applyStreamEvent(prepared.assistantMessageId, { type: "clear_streaming_text" });
                  return;
                }
                if (event.type === "execution_event" && event.eventType === "chat_metadata") {
                  chatMetadata = prepared.nativeWeb
                    ? (event.metadata as ProviderChatMetadata)
                    : answerModelMetadata(event.metadata as ProviderChatMetadata);
                  if (chatMetadata.refused) chatContent = "";
                  applyStreamEvent(prepared.assistantMessageId, {
                    type: "chat_metadata",
                    metadata: chatMetadata,
                  });
                  return;
                }
                if (event.type === "execution_event" && event.eventType === "text") {
                  chatContent += event.content || "";
                  useChatStore
                    .getState()
                    .appendMessageDelta(prepared.assistantMessageId, event.content || "");
                  return;
                }
                // Token counts arrive once, right before done. Not every provider
                // (or gateway) reports them, so this stays optional throughout.
                if (event.type === "execution_event" && event.eventType === "usage") {
                  const meta = event.metadata as Record<string, unknown> | undefined;
                  if (meta) {
                    chatUsage = {
                      promptTokens: Number(meta.promptTokens) || 0,
                      completionTokens: Number(meta.completionTokens) || 0,
                      totalTokens: Number(meta.totalTokens) || 0,
                    };
                  }
                }
              },
              onError: (message, errorCode) => {
                if (turn.stopped || settled) return;
                if (errorCode === "response_refused") {
                  chatContent = "";
                  updateMessage(prepared.assistantMessageId, {
                    content: "",
                    streamTail: undefined,
                    citations: [],
                    finishReason: "refused",
                  });
                }
                // An error ends generation, not ownership of the reply. Keep
                // its exact Markdown and persist it before surfacing failure.
                chatErrorCode = errorCode;
                chatTruncated = errorCode === "response_truncated";
                settle(
                  new ChatStreamFailure(
                    errorCode === "response_refused"
                      ? getChatLabel("chat.error.responseRefused")
                      : chatTruncated
                        ? getChatLabel("chat.error.responseTruncated")
                        : message,
                    prepared.assistantMessageId,
                    errorCode,
                  ),
                );
              },
              onDone: () => settle(),
            })
            .then((runId) => {
              chatRunId = runId;
              // Stop landed while the sidecar was accepting the stream.
              if (turn.stopped || streamFailure)
                void sidecarClient.cancelRun(runId).catch(() => {});
            })
            .catch(settle);
        });
      }

      const { providerState: continuation, ...displayMetadata } = chatMetadata ?? {};
      await chatAreaApi.messages.chatComplete({
        saveToken: prepared.saveToken,
        assistantMessageId: prepared.assistantMessageId,
        conversationId,
        content: chatContent,
        model: prepared.model,
        usage: chatUsage ?? undefined,
        providerState: continuation,
        citations: chatMetadata?.refused ? [] : (chatMetadata?.citations ?? prepared.citations),
        liveMetadata: prepared.liveMetadata,
        nativeMetadata: chatMetadata ? displayMetadata : undefined,
        // Chat keeps its terminal state here because it has no Agent run.
        finishReason: turn.stopped
          ? "stopped"
          : streamFailure
            ? chatFailureFinishReason(chatErrorCode)
            : undefined,
      });

      if (streamFailure && !turn.stopped) {
        updateMessage(prepared.assistantMessageId, {
          finishReason: chatFailureFinishReason(chatErrorCode),
          ...(chatUsage ? { usage: chatUsage } : {}),
        });
      }
      if (streamFailure) throw streamFailure;

      if (turn.stopped) {
        // Stop already reset the streaming state, and the user may have started
        // a new turn since — reloading now would wipe its optimistic messages.
        // The on-screen copy is what was just persisted; only stamp it.
        updateMessage(prepared.assistantMessageId, {
          updatedAt: new Date(),
          finishReason: "stopped",
          ...(chatUsage ? { usage: chatUsage } : {}),
        });
      } else if (activeTurnRef.current === turn) {
        setStreaming(false);
        setStreamingAssistantId(null);
        await Promise.all([loadMessages(conversationId), loadConversations()]);
      }
      const nextConversation = useChatStore.getState().currentConversation;
      if (
        nextConversation &&
        nextConversation.id === conversationId &&
        isDefaultConversationTitle(nextConversation.title) &&
        autoTitleSeed
      ) {
        void autoTitleConversation(conversationId, autoTitleSeed).catch(() => {});
      }

      // Keep local originals available until conversation cleanup revokes their URLs.
    } catch (error) {
      // A stopped turn may finish saving after another send has taken over.
      // Its reply remains owned by its message, but global UI belongs to the
      // newer turn (including loading, streaming and the visible error).
      if (activeTurnRef.current !== turn) return;
      if (turn.stopped) {
        await turn.stopping;
        return;
      }
      setLoading(false);
      setStreaming(false);
      setStreamingAssistantId(null);
      if (librarySources && !libraryTurnAccepted && !(error instanceof ChatPreparationFailure)) {
        setInput((current) => current || trimmed);
        setLibrarySources((current) => current ?? librarySources);
        setLibrarySourceSelection((current) => current ?? composerDraft.librarySourceSelection);
        const store = useChatStore.getState();
        store.replaceMessages(
          store.messages.filter(
            (message) => message.id !== userMessageId && message.id !== assistantMessageId,
          ),
        );
      }
      if (isAbortError(error)) {
        return;
      }
      if (error instanceof ChatPreparationFailure) {
        updateMessage(userMessageId, { id: error.userMessageId });
        updateMessage(assistantMessageId, {
          id: error.assistantMessageId,
          finishReason: chatFailureFinishReason(error.code),
        });
        liveAssistantMessageId = error.assistantMessageId;
      }
      if (error instanceof DocumentInputError) {
        setInput((current) => current || trimmed);
        setPendingAttachments((current) => [...new Set([...sourceFiles, ...current])]);
        const store = useChatStore.getState();
        store.replaceMessages(
          store.messages.filter(
            (message) => message.id !== userMessageId && message.id !== assistantMessageId,
          ),
        );
        for (const url of previewUrls) URL.revokeObjectURL(url);
        pendingPreviewUrlsRef.current.delete(userMessageId);
        setError(getChatLabel(`chat.document.${error.code}`));
        return;
      }
      const message =
        error instanceof DocumentInputError
          ? getChatLabel(`chat.document.${error.code}`)
          : error instanceof SidecarSaveConflict
            ? getChatLabel("chat.save.conflictBody")
            : error instanceof ChatPreparationFailure &&
                error.code === "chat_context_budget_exceeded"
              ? getChatLabel("chat.reply.contextBudgetExceeded")
              : error instanceof Error
                ? error.message
                : "Stream error";
      useChatStore.getState().failStreamingMessage(liveAssistantMessageId, message);
      setError(message);
    } finally {
      if (activeTurnRef.current === turn) {
        setLoading(false);
        setIsUploading(false);
        queueMicrotask(() => inputRef.current?.focus());
      }
      endTurn(turn);
    }
  };

  // Draft handed over by the welcome screen: it created the conversation, we own
  // the send. Two steps because `handleSend` reads `input` from state — the value
  // has to be committed and re-rendered before the send can pick it up.
  useEffect(() => {
    if (!pendingPrompt || !currentConversation) return;
    setPendingPrompt(null);
    if (!pendingPrompt.conversationId || pendingPrompt.conversationId !== currentConversation.id)
      return;
    const merged = mergeComposerHandoff(composerDraft, {
      text: pendingPrompt.text,
      files: pendingPrompt.files,
      autoSend: pendingPrompt.autoSend,
      librarySources: libraryConversation ? pendingPrompt.librarySources : undefined,
    });
    const nextText = merged.text;
    setInput(nextText);
    setPendingAttachments(merged.files);
    setLibrarySources(merged.librarySources);
    autoSendRef.current = merged.autoSend;
    if (merged.needsReview)
      notifyWarning(
        getChatLabel("chat.draft.preservedTitle"),
        getChatLabel("chat.draft.preservedBody"),
      );
    autoSendConversationRef.current = currentConversation.id;
    autoSendPayloadRef.current = { ...pendingPrompt, text: merged.text, files: merged.files };
    if (!merged.autoSend) {
      const targetId = currentConversation.id;
      requestAnimationFrame(() => {
        const field = inputRef.current;
        if (
          useChatStore.getState().currentConversation?.id !== targetId ||
          field?.value !== nextText
        )
          return;
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
        field.scrollTop = field.scrollHeight;
      });
    }
  }, [
    pendingPrompt,
    currentConversation,
    setPendingPrompt,
    composerDraft,
    setInput,
    setPendingAttachments,
    setLibrarySources,
    libraryConversation,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: handleSend is re-created every render; adding it would re-run this on every render
  useEffect(() => {
    if (!autoSendRef.current) return;
    if (autoSendConversationRef.current !== currentConversation?.id) {
      autoSendRef.current = false;
      autoSendConversationRef.current = null;
      return;
    }
    if (!input.trim() && pendingAttachments.length === 0) return;
    const handoff = autoSendPayloadRef.current;
    if (
      handoff &&
      (input !== handoff.text ||
        pendingAttachments.length !== handoff.files.length ||
        pendingAttachments.some((file, index) => file !== handoff.files[index]))
    )
      return;
    if (canSend) {
      autoSendRef.current = false;
      autoSendPayloadRef.current = null;
      void handleSend(handoff?.requirements);
      return;
    }
    // No usable model — leave the draft in the composer rather than dropping it,
    // and stop waiting so it never fires later on its own.
    if (!effectiveModel.ok) autoSendRef.current = false;
    // Another conversation's turn is still running: auto-sending now would
    // cancel it (startRun aborts any in-flight run). Keep the draft in the
    // input, drop the auto-send so it never fires later on its own once the
    // other turn ends, and let the composer's busy hint explain why.
    if (busyElsewhere) autoSendRef.current = false;
  }, [
    canSend,
    input,
    pendingAttachments,
    effectiveModel.ok,
    busyElsewhere,
    currentConversation?.id,
  ]);

  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleteInFlight, setDeleteInFlight] = useState(false);

  const confirmDeleteMessage = async () => {
    // Guard against a second click while the first delete is still in flight —
    // pendingDeleteId isn't cleared until `finally`, so the button stays live.
    if (!pendingDeleteId || deleteInFlight) return;
    setDeleteInFlight(true);
    try {
      await deleteMessage(pendingDeleteId);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Delete message failed");
    } finally {
      setDeleteInFlight(false);
      setPendingDeleteId(null);
    }
  };

  // Regenerate / edit-and-resend of an agent round runs in the sidecar, exactly
  // like a fresh agent send: without a channel or a usable model it reports the
  // send path's error instead of handing the round to the server (which no
  // longer runs agent turns). Checked before the bubble is touched, so a refused
  // rerun leaves the existing answer on screen.
  const routeRerun = (mode: Message["mode"]): RerunRoute | null => {
    // MessageBubble retains its callbacks while a channel/model changes. Read
    // routing from the live store so a historical reply cannot bypass today's
    // channel capabilities through a callback from an earlier render.
    const state = useChatStore.getState();
    const effectiveModel = getEffectiveModelForConversation(
      state.channels,
      state.currentConversation,
    );
    const protocol = effectiveModel.ok
      ? state.channels.find((channel) => channel.id === effectiveModel.channelId)?.protocol
      : undefined;
    const reason = chatModeUnavailableReason(protocol, mode ?? "chat");
    if (reason) {
      setError(reason);
      return null;
    }
    const route = resolveRerunRoute({
      mode,
      channelId: state.currentConversation?.channelId,
      effectiveModel,
    });
    if (route.kind !== "unavailable") return route;
    const message = getChatLabel(
      route.reason === "noChannel" ? "chat.error.noChannel" : "chat.error.noModel",
    );
    notifyWarning(getChatLabel("chat.agentUnavailableTitle"), message);
    setError(message);
    return null;
  };

  const handleRetryMessage = async (messageId: string) => {
    // MessageBubble memoizes callbacks. Read mutable run preferences at action
    // time so changing Web Search/Full Access cannot reuse an older policy.
    const currentConversation = useChatStore.getState().currentConversation;
    const forceWebSearch = currentConversation?.forceWebSearch ?? true;
    const fullAccessEnabled = useDesktopShellStore.getState().fullAccessEnabled;
    if (!currentConversation || hasRunningTurn()) return;

    // Same stale-closure hazard as getEditableMessageRound: read live state.
    const messages = useChatStore.getState().messages;
    const messageIndex = messages.findIndex((message) => message.id === messageId);
    const assistantMessage = messageIndex >= 0 ? messages[messageIndex] : null;
    if (!assistantMessage || assistantMessage.role !== "assistant") return;

    let userMessage: Message | null = null;
    for (let index = messageIndex - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (candidate?.role === "user") {
        userMessage = candidate;
        break;
      }
    }

    const route = routeRerun(assistantMessage.mode);
    if (!route) return;
    if (route.kind === "server" && userMessage && hasMissingPdfInput(userMessage)) {
      setError(getChatLabel("chat.document.document_missing"));
      return;
    }
    // An agent reply is re-run from its prompt; without one there is nothing to run.
    if (route.kind === "sidecar" && !userMessage) return;
    // The reply this attempt replaces. A regenerate stopped before it produced
    // anything puts it back — stopping the new attempt must not lose the old one.
    const previousReply = assistantMessage;
    const turn = beginTurn();
    // Stop owns this synchronous snapshot. A delayed request may settle only
    // after another turn starts, when it can no longer change this reply.
    turn.abort = () => {
      const current = useChatStore.getState().findMessageAnywhere(messageId);
      if (current && !replyHasOutput(current)) {
        const { id: _id, conversationId: _conversationId, ...previous } = previousReply;
        useChatStore.getState().updateMessage(messageId, previous);
      } else if (current) {
        useChatStore.getState().updateMessage(messageId, { finishReason: "stopped" });
      }
    };

    if (userMessage) {
      pendingScrollTargetRef.current = { type: "message", id: userMessage.id };
    }
    setLoading(true);
    setStreaming(true, currentConversation.id, messageId);
    setStreamingAssistantId(messageId);
    setError(null);
    useChatStore.getState().updateMessage(messageId, {
      content: "",
      streamTail: undefined,
      streamPulseKey: 0,
      citations: undefined,
      nativeMetadata: undefined,
      liveStatus: undefined,
      liveRoute: undefined,
      liveLabel: undefined,
      finishReason: undefined,
      agentRun:
        assistantMessage.mode === "agent"
          ? {
              status: "partial",
              summary: "Thinking",
              steps: [],
              research: assistantMessage.agentRun?.research,
            }
          : undefined,
    });

    try {
      if (route.kind === "sidecar" && userMessage) {
        const historyMsgs = useChatStore
          .getState()
          .messages.filter(
            (m) => m.conversationId === currentConversation.id && !m.id.startsWith("draft-"),
          )
          .filter((m) => m.id !== userMessage.id && m.id !== messageId);
        const conversationHistory = buildConversationHistory(historyMsgs);
        const {
          systemPrompt: retrySystemPrompt,
          tavilyApiKey: retryTavilyApiKey,
          deepseekApiKey: retryDeepseekApiKey,
          toolConnection: retryToolConnection,
          nativeSearchConnection: retryNativeSearchConnection,
          openRouterSearchConnection: retryOpenRouterSearchConnection,
          searchProvider: retrySearchProvider,
        } = await resolveRunSettings(chatAreaApi, forceWebSearch);
        // Re-parse the original message so a retried `/server` (or `/skill`)
        // invocation behaves exactly like the original send: the model gets the
        // instruction wrapper, the run targets that single MCP server, and the
        // bubble/persisted content keeps the raw `/token` text.
        const { sendContent: retrySendContent, targetMcpServer: retryTargetMcpServer } =
          resolveSkillMcpSlash(userMessage.content);
        const retryGenUiSection = await loadCurrentGenUiSection();
        if (turn.stopped || activeTurnRef.current !== turn) {
          await turn.stopping;
          return;
        }
        turn.abort = undefined;
        // startRun stops a run still in flight (one turn at a time) — that run
        // keeps whatever it produced.
        await sidecarRun.startRun({
          conversationId: currentConversation.id,
          channelId: route.channelId,
          modelId: route.modelId,
          assistantMessageId: messageId,
          // Regenerating REPLACES this round. Without these ids the sidecar's
          // persist step falls back to inserting a fresh user+assistant pair, so
          // every retry duplicated the question in the thread. (The edit-and-resend
          // path below already passed them; retry was the odd one out.)
          existingUserMessageId: userMessage.id,
          existingAssistantMessageId: messageId,
          previousReply,
          research: previousReply?.agentRun?.research,
          documentInputKey: previousReply?.agentRun?.documentInputKey,
          documentInputRequired: previousReply?.agentRun?.documentInputRequired,
          previousUserContent: userMessage.content,
          previousAssistantContent: previousReply?.content,
          stoppedBeforeStart: turn.stopped,
          prompt: retrySendContent,
          displayContent: userMessage.content,
          permissionMode: fullAccessEnabled ? "full-access" : "default",
          systemPrompt: withGenUiPrompt(retrySystemPrompt, retryGenUiSection),
          webSearchEnabled: forceWebSearch,
          tavilyApiKey: retryTavilyApiKey,
          deepseekApiKey: retryDeepseekApiKey,
          toolConnection: retryToolConnection,
          nativeSearchConnection: retryNativeSearchConnection,
          openRouterSearchConnection: retryOpenRouterSearchConnection,
          searchProvider: retrySearchProvider,
          targetMcpServer: retryTargetMcpServer,
          conversationHistory: conversationHistory.length > 0 ? conversationHistory : undefined,
          attachmentsMeta: toSyncAttachmentsMeta(userMessage.attachmentsMeta),
        });
        if (activeTurnRef.current === turn) setLoading(false);
      } else {
        // Chat-mode retry runs the LLM call on the server, so the generative-UI
        // section travels as a per-request addendum (never persisted server-side).
        const genUiSection = await loadCurrentGenUiSection();
        if (activeTurnRef.current !== turn) return;
        const response = await regenerateMessage(messageId, {
          ...(userMessage && !userMessage.id.startsWith("draft-")
            ? {
                userMessageId: userMessage.id,
                userContent: userMessage.content,
              }
            : {}),
          appendSystemPrompt: genUiSection ?? undefined,
        });

        if (!response.ok) {
          throw new Error(await readErrorMessage(response, "Failed to regenerate message"));
        }
        // Stopped while the request was going out: there was no stream to abort
        // yet. Abort it now — the server keeps the previous reply when nothing
        // was generated, and the abort branch below restores it on screen.
        if (turn.stopped && activeTurnRef.current === turn) abortStreaming();

        await consumeStreamingResponse(messageId, response, turn);
        if (activeTurnRef.current !== turn) return;
        setStreaming(false);
        setStreamingAssistantId(null);
        await Promise.all([loadMessages(currentConversation.id), loadConversations()]);
      }
    } catch (error) {
      if (activeTurnRef.current !== turn) return;
      if (turn.stopped) {
        await turn.stopping;
        return;
      }
      setLoading(false);
      setStreaming(false);
      setStreamingAssistantId(null);
      if (isAbortError(error)) {
        // Stopped: the server persisted what streamed. If nothing did, it kept
        // the previous reply — show that again rather than an empty bubble.
        // Otherwise the partial reply stays, marked stopped like the server row.
        turn.abort?.();
        return;
      }
      setError(error instanceof Error ? error.message : "Retry message failed");
      const failedMessageId = error instanceof ChatStreamFailure ? error.messageId : messageId;
      const failedReply = useChatStore.getState().findMessageAnywhere(failedMessageId);
      if (failedReply && !replyHasOutput(failedReply)) {
        const { id: _id, conversationId: _conversationId, ...previous } = previousReply;
        useChatStore.getState().updateMessage(failedMessageId, {
          ...previous,
          finishReason: previousReply.finishReason,
        });
        return;
      }
      useChatStore
        .getState()
        .failStreamingMessage(
          failedMessageId,
          error instanceof Error ? error.message : "Retry message failed",
        );
    } finally {
      if (activeTurnRef.current === turn) setLoading(false);
      endTurn(turn);
    }
  };

  const handleStartEdit = (message: Message) => {
    const editable = getEditableMessageRound(message.id);
    if (!editable) return;
    setEditingMessageId(message.id);
    setEditingContent(
      (libraryConversation && readLibraryChatQuestion(message.content)?.question) ||
        message.content,
    );
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditingContent("");
  };

  const handleSaveEdit = async (messageId: string) => {
    const currentConversation = useChatStore.getState().currentConversation;
    const forceWebSearch = currentConversation?.forceWebSearch ?? true;
    const fullAccessEnabled = useDesktopShellStore.getState().fullAccessEnabled;
    const nextContent = editingContent.trim();
    if (!currentConversation || !nextContent || hasRunningTurn()) return;

    const editable = getEditableMessageRound(messageId);
    if (!editable) {
      notifyWarning(getChatLabel("chat.notEditableTitle"), getChatLabel("chat.notEditableBody"));
      handleCancelEdit();
      return;
    }

    const { userMessage, assistantMessage: existingAssistantMessage } = editable;
    const sourcedTurn = libraryConversation ? readLibraryChatQuestion(userMessage.content) : null;
    const editPayload = sourcedTurn
      ? serializeLibraryChatQuestion(nextContent, sourcedTurn.sources)
      : null;
    if (sourcedTurn && !editPayload) {
      setError(getLibraryLabel("library.errors.composerLength"));
      return;
    }
    const {
      sendContent: editSendContent,
      displayContent: editDisplayContent,
      targetMcpServer: editTargetMcpServer,
    } = editPayload
      ? { sendContent: editPayload, displayContent: editPayload, targetMcpServer: undefined }
      : resolveSkillMcpSlash(nextContent);

    // The round's mode is the user message's: an editable round's reply, when
    // there is one, has the same mode. A user message with no reply yet is still
    // an agent round and runs in the sidecar like a fresh send. A refused rerun
    // keeps the editor open with the draft intact.
    const route = routeRerun(userMessage.mode);
    if (!route) return;
    if (route.kind === "server" && hasMissingPdfInput(userMessage)) {
      setError(getChatLabel("chat.document.document_missing"));
      return;
    }
    const assistantMessageId = existingAssistantMessage?.id ?? `temp-assistant-edit-${Date.now()}`;
    const turn = beginTurn();
    turn.abort = () => {
      useChatStore.getState().updateMessage(assistantMessageId, { finishReason: "stopped" });
    };
    handleCancelEdit();
    pendingScrollTargetRef.current = { type: "message", id: userMessage.id };
    setLoading(true);
    setStreaming(true, currentConversation.id, assistantMessageId);
    setStreamingAssistantId(assistantMessageId);
    setError(null);
    useChatStore.getState().updateMessage(userMessage.id, { content: editDisplayContent });
    if (existingAssistantMessage) {
      useChatStore.getState().updateMessage(existingAssistantMessage.id, {
        content: "",
        streamTail: undefined,
        streamPulseKey: 0,
        citations: undefined,
        nativeMetadata: undefined,
        liveStatus: undefined,
        liveRoute: undefined,
        liveLabel: undefined,
        finishReason: undefined,
        agentRun:
          existingAssistantMessage.mode === "agent"
            ? {
                status: "partial",
                summary: "Thinking",
                steps: [],
                research: existingAssistantMessage.agentRun?.research,
              }
            : undefined,
      });
    } else {
      addMessage({
        id: assistantMessageId,
        conversationId: currentConversation.id,
        role: "assistant",
        content: "",
        mode: userMessage.mode,
        agentRun:
          userMessage.mode === "agent"
            ? {
                status: "partial",
                summary: "Thinking",
                steps: [],
              }
            : undefined,
        createdAt: new Date(),
      });
    }

    try {
      if (route.kind === "sidecar") {
        turn.abort = () =>
          persistStoppedAgentPreparation({
            ownsTurn: () => activeTurnRef.current === turn,
            conversationId: currentConversation.id,
            assistantMessageId,
            userContent: editDisplayContent,
            model: route.modelId,
            existingUserMessageId: userMessage.id,
            existingAssistantMessageId: existingAssistantMessage?.id,
            research: existingAssistantMessage?.agentRun?.research,
            documentInputKey: existingAssistantMessage?.agentRun?.documentInputKey,
            documentInputRequired: existingAssistantMessage?.agentRun?.documentInputRequired,
            attachmentsMeta: toSyncAttachmentsMeta(userMessage.attachmentsMeta),
          });
        const historyMsgs = useChatStore
          .getState()
          .messages.filter(
            (m) => m.conversationId === currentConversation.id && !m.id.startsWith("draft-"),
          )
          .filter((m) => m.id !== userMessage.id && m.id !== assistantMessageId);
        const conversationHistory = buildConversationHistory(historyMsgs);
        const {
          systemPrompt: editSystemPrompt,
          tavilyApiKey: editTavilyApiKey,
          deepseekApiKey: editDeepseekApiKey,
          toolConnection: editToolConnection,
          nativeSearchConnection: editNativeSearchConnection,
          openRouterSearchConnection: editOpenRouterSearchConnection,
          searchProvider: editSearchProvider,
        } = await resolveRunSettings(chatAreaApi, forceWebSearch);
        const editGenUiSection = await loadCurrentGenUiSection();
        if (turn.stopped || activeTurnRef.current !== turn) {
          await turn.stopping;
          return;
        }
        turn.abort = undefined;
        await sidecarRun.startRun({
          conversationId: currentConversation.id,
          channelId: route.channelId,
          modelId: route.modelId,
          assistantMessageId,
          prompt: editSendContent,
          displayContent: editDisplayContent,
          existingUserMessageId: userMessage.id,
          existingAssistantMessageId: existingAssistantMessage?.id,
          research: existingAssistantMessage?.agentRun?.research,
          documentInputKey: existingAssistantMessage?.agentRun?.documentInputKey,
          documentInputRequired: existingAssistantMessage?.agentRun?.documentInputRequired,
          previousUserContent: userMessage.content,
          previousAssistantContent: existingAssistantMessage?.content,
          // No previousReply: the question changed, so the old reply no longer
          // answers it — a stop before any output keeps the edit and an empty,
          // explicitly stopped reply.
          stoppedBeforeStart: turn.stopped,
          permissionMode: fullAccessEnabled ? "full-access" : "default",
          systemPrompt: withGenUiPrompt(editSystemPrompt, editGenUiSection),
          webSearchEnabled: forceWebSearch,
          tavilyApiKey: editTavilyApiKey,
          deepseekApiKey: editDeepseekApiKey,
          toolConnection: editToolConnection,
          nativeSearchConnection: editNativeSearchConnection,
          openRouterSearchConnection: editOpenRouterSearchConnection,
          searchProvider: editSearchProvider,
          targetMcpServer: editTargetMcpServer,
          conversationHistory: conversationHistory.length > 0 ? conversationHistory : undefined,
          attachmentsMeta: toSyncAttachmentsMeta(userMessage.attachmentsMeta),
        });
        if (activeTurnRef.current === turn) setLoading(false);
      } else {
        const genUiSection = await loadCurrentGenUiSection();
        if (activeTurnRef.current !== turn) return;
        const response = await editUserMessage(userMessage.id, editPayload ?? nextContent, {
          appendSystemPrompt: genUiSection ?? undefined,
        });
        // Stopped while the request was going out: abort it now. The server has
        // already saved the edited question and persists whatever streamed.
        if (turn.stopped && activeTurnRef.current === turn) abortStreaming();
        await consumeStreamingResponse(assistantMessageId, response, turn);
        if (activeTurnRef.current !== turn) return;
        setStreaming(false);
        setStreamingAssistantId(null);
        await Promise.all([loadMessages(currentConversation.id), loadConversations()]);
      }
    } catch (error) {
      if (activeTurnRef.current !== turn) return;
      if (turn.stopped) {
        await turn.stopping;
        return;
      }
      setLoading(false);
      setStreaming(false);
      setStreamingAssistantId(null);
      if (isAbortError(error)) {
        // Stopped: the server saved the edited question and the reply as far as
        // it got, marked stopped — mirror the mark on the on-screen copy.
        useChatStore.getState().updateMessage(assistantMessageId, { finishReason: "stopped" });
        return;
      }
      setError(error instanceof Error ? error.message : "Edit message failed");
      useChatStore
        .getState()
        .failStreamingMessage(
          error instanceof ChatStreamFailure ? error.messageId : assistantMessageId,
          error instanceof Error ? error.message : "Edit message failed",
        );
    } finally {
      if (activeTurnRef.current === turn) setLoading(false);
      endTurn(turn);
    }
  };

  const handleToggleWebSearch = async () => {
    if (!currentConversation) return;

    const next = !forceWebSearch;
    if (next) {
      try {
        const status = await fetchDesktopSearchStatus();
        if (!status.configured || status.source === "none") {
          notifyWarning(
            getChatLabel("chat.search.notConfiguredTitle"),
            getChatLabel("chat.search.notConfiguredBody"),
          );
        } else if (status.source === "disabled") {
          notifyWarning(
            getChatLabel("chat.search.disabledTitle"),
            getChatLabel("chat.search.disabledBody"),
          );
        }
      } catch {
        // ignore search-status probe failures
      }
    }

    try {
      await useChatStore
        .getState()
        .updateConversation(currentConversation.id, { forceWebSearch: next });
    } catch {
      // updateConversation already restores previous state and records the error
    }
  };

  // Stop = stop generating, never "undo this turn". Every path keeps the
  // question and persists the reply as far as it got (an agent reply is marked
  // "cancelled"); nothing is deleted and nothing is reloaded over the live copy.
  const handleStop = async () => {
    // Never cancel another conversation's run from here.
    if (!streamingHere) return;
    const turn = activeTurnRef.current;
    if (turn && !turn.stopped) {
      turn.stopped = true;
      turn.stopping = turn.abort?.();
    }
    // Server-streamed chat regenerate / edit: the server keeps what streamed.
    abortStreaming();
    // Agent run: aborts it in the sidecar and persists the stopped turn.
    await Promise.all([turn?.stopping, sidecarRun.cancel()]);

    if (activeTurnRef.current !== turn) return;
    if (turn) endTurn(turn);
    setLoading(false);
    setStreaming(false);
    setStreamingAssistantId(null);
    queueMicrotask(() => inputRef.current?.focus());
  };

  if (!currentConversation) {
    return <DesktopWelcomeScreen />;
  }

  const renderMessageRow = (message: Message, libraryQuestionContent?: string) => (
    <div
      data-chat-message-id={message.id}
      tabIndex={-1}
      className={cn(
        "flex min-w-0 flex-col rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
        message.role === "assistant" ? "items-start" : "items-end",
      )}
    >
      {(() => {
        // "In progress" must be derived from the globally-persisted agentRun.status
        // (partial/running) rather than only the local streamingAssistantId. The
        // local id is reset whenever the user switches conversations / the area
        // unmounts, which previously made an active run look frozen on return.
        // Reading agentRun.status restores the live appearance on remount because
        // the global chat store (with messageCache fallback) keeps writing it.
        const isInProgress =
          message.agentRun?.status === "partial" || message.agentRun?.status === "running";
        // Keep the local-streaming fallback for chat-mode messages, which have no
        // agentRun. It also covers the brief window after sending an agent message
        // but before the first agent_event materializes agentRun.
        const isLocallyStreaming = Boolean(
          isStreaming && (message.id === streamingMessageId || message.id === streamingAssistantId),
        );
        const isMessageStreaming = isInProgress || isLocallyStreaming;

        return (
          <MessageBubble
            message={message}
            libraryConversation={libraryConversation}
            libraryQuestionContent={libraryQuestionContent}
            isStreaming={isMessageStreaming}
            canEdit={editableMessageIds.has(message.id)}
            canRetry={
              message.role === "assistant" &&
              !isLoading &&
              !isStreaming &&
              !sidecarRun.isBusy &&
              !isMessageStreaming &&
              !isUploading
            }
            canDelete={
              !message.id.startsWith("draft-") &&
              !message.id.startsWith("temp-") &&
              !savingMessageIds.has(message.id) &&
              !useChatStore.getState().isMessageActive(message.id)
            }
            onEdit={() => handleStartEdit(message)}
            onRetry={() => void handleRetryMessage(message.id)}
            onDelete={() => setPendingDeleteId(message.id)}
            assistantWidth={ASSISTANT_BUBBLE_WIDTH}
            userMaxWidth={USER_BUBBLE_MAX_WIDTH}
            knownCommands={knownSlashCommands}
          />
        );
      })()}

      {message.role === "user" && editingMessageId === message.id && (
        <div className="mt-1 flex w-full max-w-[72%] self-end flex-col items-end gap-1">
          <Textarea
            value={editingContent}
            onChange={(event) => setEditingContent(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                const composing =
                  event.nativeEvent.isComposing ||
                  ("keyCode" in event.nativeEvent && event.nativeEvent.keyCode === 229);
                if (composing) return;
                event.preventDefault();
                void handleSaveEdit(message.id);
              }
              if (event.key === "Escape") {
                event.preventDefault();
                handleCancelEdit();
              }
            }}
            className="w-full"
            rows={3}
            autoFocus
          />
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={handleCancelEdit}>
              {getChatLabel("chat.edit.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleSaveEdit(message.id)}
              disabled={!editingContent.trim() || isStreaming}
            >
              {getChatLabel("chat.edit.confirm")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full flex-1 flex-col overflow-x-hidden">
      <div
        data-tauri-drag-region
        // The top offset is a token, not a constant: it has to track the sidebar's
        // first button, which sits lower in a browser than under the overlay title bar.
        style={{ padding: PAGE_PAD, paddingTop: "var(--pane-header-top)", paddingBottom: "8px" }}
      >
        <DesktopChatHeader conversation={currentConversation} />
      </div>

      <div
        ref={viewportRef}
        data-chat-scroll-viewport
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-scroll scrollbar-thin"
        style={{ paddingLeft: PAGE_PAD, paddingRight: PAGE_PAD }}
      >
        <div className="flex min-w-0 w-full flex-col">
          {/*
            Virtualized round-group list. `mt-auto` keeps short conversations
            hugging the composer (unchanged). The inner spacer owns the full
            measured height; each round group is absolutely positioned at its
            measured offset and only the visible window (+overscan +forced
            rows) is mounted. `getItemKey` (= group.key) keeps measurements and
            scroll stable across streaming updates and post-stream reloads.
          */}
          <div className="mt-auto flex min-w-0 flex-col pb-2">
            <div
              style={{
                position: "relative",
                width: "100%",
                height: virtualizer.getTotalSize(),
              }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const group: MessageRoundGroup | undefined = groupedMessages[virtualRow.index];
                if (!group) return null;
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    data-chat-round-key={group.key}
                    ref={virtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${virtualRow.start}px)`,
                      // Replaces the removed flex `gap-2` between groups so the
                      // measured height still includes the inter-group spacing.
                      paddingBottom: 8,
                    }}
                  >
                    <div className="flex min-w-0 flex-col gap-2">
                      {group.user ? renderMessageRow(group.user.msg) : null}
                      {group.assistant
                        ? renderMessageRow(
                            group.assistant.msg,
                            libraryConversation ? group.user?.msg.content : undefined,
                          )
                        : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {!effectiveModel.ok && (
        <div style={{ paddingLeft: PAGE_PAD, paddingRight: PAGE_PAD }}>
          {effectiveModel.scope === "conversation" ? (
            <div className="mb-2 rounded-xl border border-orange-200 bg-orange-50 p-3 text-sm shadow-minimal">
              <p className="font-medium text-orange-800">
                {getChatLabel("chat.model.unavailableTitle")}
              </p>
              <p className="text-orange-700">{effectiveModel.reason}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {getChatLabel("chat.model.fixHint")}
              </p>
            </div>
          ) : (
            <div className="mb-2 flex items-center gap-3 rounded-xl border border-orange-200 bg-orange-50 p-3 text-sm shadow-minimal">
              <p className="flex-1 text-orange-700">{effectiveModel.reason}</p>
              <p className="text-xs text-muted-foreground">
                Set a default model in Settings (gear) → Channels
              </p>
            </div>
          )}
        </div>
      )}

      <div
        style={{
          paddingLeft: PAGE_PAD,
          paddingRight: PAGE_PAD,
          paddingBottom: COMPOSER_PAD_BOTTOM,
        }}
      >
        <DesktopSidecarRuntimePanel
          pendingApproval={
            sidecarRun.pendingApproval &&
            (!sidecarRun.activeRun ||
              sidecarRun.activeRun.conversationId === currentConversation?.id)
              ? sidecarRun.pendingApproval
              : null
          }
          isBusy={
            sidecarRun.isBusy &&
            !sidecarRun.pendingApproval &&
            !isStreaming &&
            (!sidecarRun.activeRun ||
              sidecarRun.activeRun.conversationId === currentConversation?.id)
          }
          onApprove={(toolUseId) => void sidecarRun.respondToApproval(toolUseId, true)}
          onReject={(toolUseId) => void sidecarRun.respondToApproval(toolUseId, false)}
          onCancel={() => void sidecarRun.cancel()}
        />
        <DesktopCheckpointNotice
          key={`${currentConversation?.id}:${sidecarRun.lastFinishedRunId}`}
          conversationId={currentConversation?.id ?? null}
          checkpointConversationId={sidecarRun.lastFinishedConversationId}
          runId={sidecarRun.lastFinishedRunId}
          busy={sidecarRun.isBusy || sidecarRun.isRollingBack}
          rollingBack={sidecarRun.isRollingBack}
          error={!!sidecarRun.rollbackError}
          onRollback={sidecarRun.rollbackLast}
        />
        {error ? (
          <div role="alert" className="mb-2 px-2 text-sm text-destructive">
            {error}
          </div>
        ) : null}
        {modeUnavailableReason ? (
          <p className="mb-2 px-2 text-xs text-muted-foreground">{modeUnavailableReason}</p>
        ) : null}
        {researchIssue ? (
          <p className="mb-2 px-2 text-xs text-muted-foreground">
            {getChatLabel(
              researchIssue === "research_question_required"
                ? "chat.research.question"
                : `chat.${researchIssue}`,
            )}
          </p>
        ) : null}
        {librarySources && librarySourcePanelOpen && (
          <div className="mb-2">
            <LibraryComposerSources
              id="chat-library-sources"
              key={currentConversation.id}
              sources={libraryOptions ?? librarySources}
              selection={
                canSelectSources &&
                libraryOptions &&
                (libraryOptions.length > 1 || !librarySources.length)
                  ? {
                      keys: librarySources.map(librarySourceKey),
                      disabled: isLoading || isStreaming || isUploading,
                      onChange: setLibrarySourceSelection,
                    }
                  : undefined
              }
            />
          </div>
        )}
        {libraryLengthIssue && (
          <p role="alert" className="mb-2 px-2 text-sm text-destructive">
            {getLibraryLabel("library.errors.composerLength")}
          </p>
        )}
        <DesktopComposer
          value={input}
          afterAttach={
            librarySources && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-[30px] shrink-0 rounded-full text-foreground/60 hover:bg-amber-50 hover:text-foreground aria-expanded:bg-amber-100 aria-expanded:text-amber-950"
                aria-label={getLibraryLabel("library.composerSourceToggle")}
                title={getLibraryLabel("library.composerSourceToggle")}
                aria-expanded={librarySourcePanelOpen}
                aria-controls={librarySourcePanelOpen ? "chat-library-sources" : undefined}
                onClick={() =>
                  setLibrarySourcePanel(librarySourcePanelOpen ? null : currentConversation.id)
                }
              >
                <BookOpen className="size-4" />
              </Button>
            )
          }
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          slashHighlight={slashHighlight}
          slashOpen={!librarySources && slashOpen}
          slashItems={slashItems}
          slashIndex={slashIndex}
          slashEmptyLabel={getSlashLabel("slash.empty")}
          onSlashSelect={handleSlashSelect}
          onSlashHover={setSlashIndex}
          onSlashClose={() => setSlashOpen(false)}
          placeholderPool={COMPOSER_PLACEHOLDERS}
          placeholderResetKey={currentConversation?.id ?? null}
          attachments={pendingAttachments}
          disabled={isUploading}
          onAddAttachments={handleAddAttachments}
          onRemoveAttachment={handleRemoveAttachment}
          mode={composerMode}
          visionAvailable={
            effectiveModel.ok &&
            modelSupportsVision(effectiveModel.modelId) &&
            isResearchProtocol(selectedProtocol ?? "openai")
          }
          researchMode={!librarySources && researchQuestion(input) !== null}
          researchAvailable={
            isResearchProtocol(selectedProtocol ?? "openai") &&
            !librarySources &&
            agentModeSupported &&
            researchRuntimeReady
          }
          onResearch={() => {
            setComposerMode("agent");
            setInput(withResearchCommand(input));
          }}
          onModeChange={(nextMode) => {
            if (librarySources) return;
            if (nextMode === "agent" && !agentModeSupported) {
              notifyWarning(
                getChatLabel("chat.agentUnavailableTitle"),
                agentModeDisabledReason || getChatLabel("chat.agentUnavailableReason"),
              );
              return;
            }
            setInput(withoutResearchCommand(input));
            setComposerMode(nextMode);
          }}
          agentModeAvailable={agentModeSupported && !librarySources}
          agentModeDisabledReason={agentModeDisabledReason}
          onSubmit={() => void handleSend()}
          modelProvider={effectiveModel.ok ? effectiveModel.provider : null}
          modelLabel={
            effectiveModel.ok
              ? effectiveModel.modelDisplayName
              : effectiveModel.scope === "conversation"
                ? "Fix model"
                : "Select model"
          }
          modelTone={effectiveModel.ok ? "normal" : "warning"}
          onOpenModelPicker={() => setModelPickerOpen(true)}
          fullAccessEnabled={fullAccessEnabled}
          onToggleFullAccess={toggleFullAccess}
          forceWebSearch={forceWebSearch}
          onToggleWebSearch={() => void handleToggleWebSearch()}
          streaming={streamingHere}
          busyElsewhere={busyElsewhere}
          notice={
            serverConnection.notice === "unavailable"
              ? getChatLabel("chat.server.unavailable")
              : serverConnection.notice === "connecting"
                ? getChatLabel("chat.server.connecting")
                : null
          }
          canSubmit={canSendWithResearch}
          onStop={() => void handleStop()}
          inputRef={inputRef}
        />
      </div>

      {modelPickerOpen && (
        <DesktopModelPickerModal
          opened={modelPickerOpen}
          onClose={() => {
            setModelPickerOpen(false);
            setTimeout(() => inputRef.current?.focus(), 100);
          }}
          onSelect={(selection) =>
            useChatStore.getState().updateConversation(currentConversation.id, selection)
          }
          conversationFixReason={
            !effectiveModel.ok && effectiveModel.scope === "conversation"
              ? effectiveModel.reason
              : null
          }
          current={
            currentConversation.channelId && currentConversation.modelId
              ? {
                  channelId: currentConversation.channelId,
                  modelId: currentConversation.modelId,
                }
              : effectiveModel.ok
                ? {
                    channelId: effectiveModel.channelId,
                    modelId: effectiveModel.modelId,
                  }
                : null
          }
          acpModels={sidecarRun.acpAvailableModels}
          onAcpChannelSelect={async (channelId) => {
            return await sidecarRun.preconnect(channelId);
          }}
        />
      )}
      <Dialog
        open={pendingDeleteId !== null}
        onOpenChange={(open) => {
          if (!open && !deleteInFlight) setPendingDeleteId(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{getChatLabel("chat.action.deleteConfirm")}</DialogTitle>
            <DialogDescription>{getChatLabel("chat.action.deleteConfirmDesc")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              disabled={deleteInFlight}
              onClick={() => setPendingDeleteId(null)}
            >
              {getChatLabel("chat.edit.cancel")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              autoFocus
              disabled={deleteInFlight}
              onClick={() => void confirmDeleteMessage()}
            >
              {getChatLabel("chat.action.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
