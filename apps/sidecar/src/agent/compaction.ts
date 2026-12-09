import { estimateContextMessageTokens } from "shared/context-budget";
import { resolveContextPolicy } from "shared/context-policy";
import type { AgentContextInput, AgentContextParts } from "./contextPolicy";

export interface CompactionResult<T> {
  compacted: boolean;
  messages: T[];
  beforeTokens: number;
  afterTokens: number;
  droppedCount: number;
  summaryText?: string;
}

export interface CompactOptions {
  /** Trigger compaction when estimated tokens exceed this fraction of maxInputTokens. Default: 0.85. */
  triggerRatio?: number;
  /** Minimum number of trailing messages to preserve verbatim. Default: 4. */
  keepRecent?: number;
  /** Optional model-assisted summarizer. Falls back deterministically on failure or empty output. */
  summarize?: (transcript: string) => Promise<string | null>;
}

function fixedPartsTokens(parts: Omit<AgentContextParts, "prompt">): number {
  let total = (parts.imageCount ?? 0) * 1_024;
  if (parts.systemPrompt) {
    total += estimateContextMessageTokens({ role: "system", content: parts.systemPrompt });
  }
  if (parts.tools) {
    total += estimateContextMessageTokens({ role: "system", content: JSON.stringify(parts.tools) });
  }
  return total;
}

export function estimateMessageTokens(message: { role: string; content: unknown }): number {
  return estimateContextMessageTokens({
    role: "user",
    content: Array.isArray(message.content)
      ? message.content.map((part) => {
          if (
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown }).type === "image"
          ) {
            return { type: "image" };
          }
          if (
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown }).type === "text"
          ) {
            return part as { type: "text"; text: string };
          }
          return { type: "text", text: JSON.stringify(part) };
        })
      : typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content),
  });
}

export function estimateTranscriptTokens(
  parts: Omit<AgentContextParts, "prompt">,
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), fixedPartsTokens(parts));
}

function extractCompactSnippet(content: unknown, maxChars = 240): string {
  if (typeof content === "string") {
    const clean = content.replace(/\s+/g, " ").trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
  }
  if (Array.isArray(content)) {
    const fragments: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
        fragments.push(rec.text.replace(/\s+/g, " ").trim());
      } else if (rec.type === "tool_use" || rec.type === "toolCall") {
        const name = typeof rec.name === "string" ? rec.name : "tool";
        const argObj = (rec.input ?? rec.arguments) as Record<string, unknown> | undefined;
        const hint =
          argObj && typeof argObj === "object"
            ? (argObj.file_path ?? argObj.path ?? argObj.command ?? argObj.pattern ?? argObj.query)
            : undefined;
        fragments.push(hint ? `[call ${name}: ${String(hint).slice(0, 80)}]` : `[call ${name}]`);
      } else if (rec.type === "tool_result") {
        const text =
          typeof rec.content === "string" ? rec.content : JSON.stringify(rec.content ?? "");
        fragments.push(`[result: ${text.replace(/\s+/g, " ").trim().slice(0, 120)}]`);
      }
    }
    const joined = fragments.join(" | ").trim();
    return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
  }
  const serialized = JSON.stringify(content ?? "");
  return serialized.length > maxChars ? `${serialized.slice(0, maxChars)}…` : serialized;
}

function buildDeterministicSummary(
  dropped: ReadonlyArray<{ role: string; content: unknown; toolName?: string }>,
  maxTotalChars = 3_600,
): string {
  const lines: string[] = [
    `<compacted_context dropped_messages="${dropped.length}">`,
    "Earlier turns were automatically compacted to stay within the model context window. Key facts and actions from those turns:",
  ];
  let budget = maxTotalChars;
  for (const msg of dropped) {
    const roleTag = msg.toolName ? `${msg.role}(${msg.toolName})` : msg.role;
    const snippet = extractCompactSnippet(msg.content, 220);
    if (!snippet) continue;
    const line = `- ${roleTag}: ${snippet}`;
    if (line.length > budget) {
      lines.push("- ...(older intermediate details omitted)");
      break;
    }
    lines.push(line);
    budget -= line.length;
  }
  lines.push("</compacted_context>");
  return lines.join("\n");
}

function isToolResultOnlyUserMessage(msg: { role: string; content: unknown }): boolean {
  if (msg.role === "toolResult" || msg.role === "tool") return true;
  if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length === 0) return false;
  return msg.content.every(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "tool_result",
  );
}

function hasToolCallBlocks(msg: { role: string; content: unknown }): boolean {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
  return msg.content.some(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      ((block as { type?: unknown }).type === "tool_use" ||
        (block as { type?: unknown }).type === "toolCall"),
  );
}

/**
 * Finds a safe split index in `messages` so that:
 * 1. The first message (original user intent) stays at index 0.
 * 2. The kept tail (`messages.slice(splitIdx)`) never begins with an orphaned
 *    tool_result / toolResult message whose matching assistant tool_use was dropped.
 * 3. For Anthropic-style alternating roles, the kept tail starts on an assistant
 *    message or a plain user message cleanly following our compacted summary.
 */
function findSafeSplitIndex(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
  keepRecent: number,
  requireTailStartsWithAssistant: boolean,
): number {
  if (messages.length <= keepRecent + 2) return -1;
  let split = Math.max(2, messages.length - keepRecent);

  // Move split backward if it lands on a tool result message so we keep the
  // assistant tool_use + tool_result pair atomic.
  while (split > 1 && isToolResultOnlyUserMessage(messages[split])) {
    split--;
  }
  if (requireTailStartsWithAssistant) {
    // Summary will be injected as a user turn, so the very next kept message
    // should be an assistant message to preserve strict user/assistant alternation.
    while (split < messages.length - 1 && messages[split].role !== "assistant") {
      split++;
    }
    if (messages[split]?.role !== "assistant") {
      return -1;
    }
  } else {
    // Also avoid ending the dropped slice right after an assistant tool call
    // if the next message is its toolResult.
    while (
      split > 1 &&
      hasToolCallBlocks(messages[split - 1]) &&
      isToolResultOnlyUserMessage(messages[split])
    ) {
      split--;
    }
  }

  return split > 1 && split < messages.length ? split : -1;
}

/**
 * Compacts an Anthropic Messages API transcript in place (returning a new array)
 * when its estimated token footprint nears or exceeds `policy.maxInputTokens`.
 * Preserves the original user task, keeps recent tool exchanges atomic, and
 * maintains strict user/assistant role alternation.
 */
export async function compactClaudeMessages<
  T extends { role: "user" | "assistant"; content: unknown },
>(
  input: AgentContextInput,
  parts: Omit<AgentContextParts, "prompt">,
  messages: readonly T[],
  options?: CompactOptions,
): Promise<CompactionResult<T>> {
  const policy = resolveContextPolicy({ ...input, model: input.model ?? "", mode: "agent" });
  const triggerRatio = options?.triggerRatio ?? 0.85;
  const triggerTokens = Math.floor(policy.maxInputTokens * triggerRatio);
  const beforeTokens = estimateTranscriptTokens(parts, messages);

  if (beforeTokens <= triggerTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const keepRecent = options?.keepRecent ?? 4;
  const split = findSafeSplitIndex(messages, keepRecent, true);
  if (split < 0) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const head = messages[0];
  const dropped = messages.slice(1, split);
  const tail = messages.slice(split);
  if (dropped.length === 0) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  let summaryText = buildDeterministicSummary(dropped);
  if (options?.summarize) {
    try {
      const llmSummary = await options.summarize(summaryText);
      if (llmSummary && llmSummary.trim().length > 0) {
        summaryText = `<compacted_context dropped_messages="${dropped.length}">\n${llmSummary.trim()}\n</compacted_context>`;
      }
    } catch {
      // Deterministic summary stays intact on summarizer failure.
    }
  }

  // Merge original user task + compacted context summary into a single opening
  // user message so strict user -> assistant -> user alternation is preserved.
  const headText = extractCompactSnippet(head.content, 2_000);
  const mergedOpening = {
    role: "user" as const,
    content: `${headText}\n\n${summaryText}`,
  } as unknown as T;

  const compactedMessages = [mergedOpening, ...tail];
  const afterTokens = estimateTranscriptTokens(parts, compactedMessages);

  if (afterTokens >= beforeTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  return {
    compacted: true,
    messages: compactedMessages,
    beforeTokens,
    afterTokens,
    droppedCount: dropped.length,
    summaryText,
  };
}

function measureToolResultChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        total += (block as { text: string }).text.length;
      }
    }
    return total;
  }
  return 0;
}

function trimDirectToolResultsToBudget<
  T extends { role: string; content: unknown; timestamp?: number; toolName?: string },
>(
  parts: Omit<AgentContextParts, "prompt">,
  messages: readonly T[],
  targetTokens: number,
): { messages: T[]; trimmedCount: number } {
  const currentTokens = estimateTranscriptTokens(parts, messages);
  if (currentTokens <= targetTokens) {
    return { messages: [...messages], trimmedCount: 0 };
  }

  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "toolResult") {
      toolResultIndices.push(i);
    }
  }
  if (toolResultIndices.length === 0) {
    return { messages: [...messages], trimmedCount: 0 };
  }

  // Estimate excess tokens and shrink toolResult payloads proportionally (floor 400 chars).
  const excessTokens = Math.max(0, currentTokens - targetTokens);
  const totalToolChars = toolResultIndices.reduce(
    (sum, idx) => sum + measureToolResultChars(messages[idx]?.content),
    0,
  );
  if (totalToolChars <= 0) {
    return { messages: [...messages], trimmedCount: 0 };
  }
  // Rough 2.5 chars/token conservative ratio when cutting excess payload.
  const targetTotalChars = Math.max(
    toolResultIndices.length * 400,
    totalToolChars - Math.ceil(excessTokens * 3.5),
  );
  const perResultCap = Math.max(400, Math.floor(targetTotalChars / toolResultIndices.length));

  let trimmedCount = 0;
  const next = messages.map((msg) => {
    if (msg.role !== "toolResult") return msg;
    const content = msg.content;
    if (typeof content === "string" && content.length > perResultCap) {
      trimmedCount++;
      const headLen = Math.floor(perResultCap * 0.7);
      const tailLen = Math.max(80, perResultCap - headLen);
      const omitted = content.length - headLen - tailLen;
      return {
        ...msg,
        content: `${content.slice(0, headLen)}\n... [truncated ${omitted} chars to fit context budget] ...\n${content.slice(-tailLen)}`,
      };
    }
    if (Array.isArray(content)) {
      let modified = false;
      const newBlocks = content.map((block) => {
        if (
          block &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          const text = (block as { text: string }).text;
          if (text.length > perResultCap) {
            modified = true;
            const headLen = Math.floor(perResultCap * 0.7);
            const tailLen = Math.max(80, perResultCap - headLen);
            const omitted = text.length - headLen - tailLen;
            return {
              ...(block as Record<string, unknown>),
              text: `${text.slice(0, headLen)}\n... [truncated ${omitted} chars to fit context budget] ...\n${text.slice(-tailLen)}`,
            };
          }
        }
        return block;
      });
      if (modified) {
        trimmedCount++;
        return { ...msg, content: newBlocks };
      }
    }
    return msg;
  });

  return { messages: next, trimmedCount };
}

export function compactDirectMessagesSync<
  T extends { role: string; content: unknown; timestamp?: number; toolName?: string },
>(
  input: AgentContextInput,
  parts: Omit<AgentContextParts, "prompt">,
  messages: readonly T[],
  options?: Omit<CompactOptions, "summarize">,
): CompactionResult<T> {
  const policy = resolveContextPolicy({ ...input, model: input.model ?? "", mode: "agent" });
  const triggerRatio = options?.triggerRatio ?? 0.85;
  const triggerTokens = Math.floor(policy.maxInputTokens * triggerRatio);
  const beforeTokens = estimateTranscriptTokens(parts, messages);

  if (beforeTokens <= triggerTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  let candidate: T[] = [...messages];
  let droppedCount = 0;
  let summaryText: string | undefined;

  const keepCandidates = [options?.keepRecent ?? 4, 2, 1].filter(
    (v, i, arr) => v >= 1 && arr.indexOf(v) === i,
  );
  for (const keepRecent of keepCandidates) {
    const split = findSafeSplitIndex(messages, keepRecent, false);
    if (split > 1) {
      const head = messages[0];
      const dropped = messages.slice(1, split);
      const tail = messages.slice(split);
      if (dropped.length > 0) {
        const nextSummary = buildDeterministicSummary(dropped);
        const summaryMessage = {
          role: "user",
          content: nextSummary,
          timestamp: Date.now(),
        } as unknown as T;
        const nextCandidate = [head, summaryMessage, ...tail];
        if (estimateTranscriptTokens(parts, nextCandidate) < beforeTokens) {
          candidate = nextCandidate;
          droppedCount = dropped.length;
          summaryText = nextSummary;
          if (estimateTranscriptTokens(parts, candidate) <= triggerTokens) {
            break;
          }
        }
      }
    }
  }

  // If remaining recent toolResult payloads still exceed the context budget
  // (e.g., several large parallel file reads in the latest turn), trim those
  // toolResult blocks while preserving toolCall/toolResult pairing.
  const trimmed = trimDirectToolResultsToBudget(parts, candidate, triggerTokens);
  if (trimmed.trimmedCount > 0) {
    candidate = trimmed.messages;
    droppedCount += trimmed.trimmedCount;
  }

  const afterTokens = estimateTranscriptTokens(parts, candidate);
  if (afterTokens >= beforeTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  return {
    compacted: true,
    messages: candidate,
    beforeTokens,
    afterTokens,
    droppedCount,
    summaryText,
  };
}

/**
 * Compacts a pi-ai (`direct.ts`) Message transcript when it approaches or
 * exceeds `policy.maxInputTokens`. Preserves original user intent and keeps
 * recent assistant toolCalls paired with their toolResult messages.
 */
export async function compactDirectMessages<
  T extends { role: string; content: unknown; timestamp?: number; toolName?: string },
>(
  input: AgentContextInput,
  parts: Omit<AgentContextParts, "prompt">,
  messages: readonly T[],
  options?: CompactOptions,
): Promise<CompactionResult<T>> {
  const policy = resolveContextPolicy({ ...input, model: input.model ?? "", mode: "agent" });
  const triggerRatio = options?.triggerRatio ?? 0.85;
  const triggerTokens = Math.floor(policy.maxInputTokens * triggerRatio);
  const beforeTokens = estimateTranscriptTokens(parts, messages);

  if (beforeTokens <= triggerTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const keepRecent = options?.keepRecent ?? 4;
  const split = findSafeSplitIndex(messages, keepRecent, false);
  if (split < 0) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const head = messages[0];
  const dropped = messages.slice(1, split);
  const tail = messages.slice(split);
  if (dropped.length === 0) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  let summaryText = buildDeterministicSummary(dropped);
  if (options?.summarize) {
    try {
      const llmSummary = await options.summarize(summaryText);
      if (llmSummary && llmSummary.trim().length > 0) {
        summaryText = `<compacted_context dropped_messages="${dropped.length}">\n${llmSummary.trim()}\n</compacted_context>`;
      }
    } catch {
      // Deterministic summary stays intact on summarizer failure.
    }
  }

  const summaryMessage = {
    role: "user",
    content: summaryText,
    timestamp: Date.now(),
  } as unknown as T;

  const compactedMessages = [head, summaryMessage, ...tail];
  const afterTokens = estimateTranscriptTokens(parts, compactedMessages);

  if (afterTokens >= beforeTokens) {
    return {
      compacted: false,
      messages: [...messages],
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  return {
    compacted: true,
    messages: compactedMessages,
    beforeTokens,
    afterTokens,
    droppedCount: dropped.length,
    summaryText,
  };
}
