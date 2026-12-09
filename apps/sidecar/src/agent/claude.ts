import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { buildAnthropicSystem, isAnthropicOAuthToken, normalizeAnthropicModelId } from "adapters";
import { resolveContextPolicy } from "shared/context-policy";
import type { AttachmentPart, ModelContextMetadata, SearchExecutionSource } from "shared/types";
import { modelSupportsVision } from "shared/vision";
import { type CheckpointSession, ensureCheckpointBackup, finalizeCheckpoint } from "../checkpoints";
import { classifyBashCommandRisk } from "../shell-risk";
import {
  assertReadPathInsideRoot,
  resolvePathInsideWorkspace,
  resolveWritePathInsideWorkspace,
  toWorkspaceRelative,
} from "../workspace";
import { resolveClaudeBillingMarker } from "./anthropic-billing";
import {
  buildFileContext,
  getImageAttachments,
  type ImageAttachment,
  imageFallbackText,
  imageUnsupportedFormatText,
  partitionImagesByFormat,
} from "./attachments";
import { compactClaudeMessages } from "./compaction";
import { buildHistoryMessages, type HistoryMessage } from "./context";
import { assertAgentContext, boundAgentHistory } from "./contextPolicy";
import { executeTool, initialSearchSource } from "./direct";
import { type AgentEvent, buildUsageEvent, toCount } from "./events";
import { loadHooksConfig, runPostToolHooks, runPreToolHooks } from "./hooks";
import { buildIntentContext } from "./intent-context";
import { applyMcpSearchPolicy } from "./mcp-search-policy";
import { capMcpTools, connectMcpTools, truncateToolOutput } from "./mcp-tools";
import { buildSkillsPromptSection, type MaterializedSkill } from "./skills";
import { runClaudeSubagent } from "./subagent";
import { buildAgentSystemPrompt, buildReActBehaviorSection } from "./system-prompt";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RunClaudeAgentInput = {
  apiKey: string;
  baseUrl?: string;
  model: string;
  contextWindow?: number | null;
  contextMetadata?: ModelContextMetadata | null;
  prompt: string;
  cwd: string;
  abortController: AbortController;
  checkpoint: CheckpointSession;
  sdkSessionId?: string;
  permissionMode?: "default" | "full-access";
  systemPrompt?: string;
  webSearchEnabled?: boolean;
  tavilyApiKey?: string;
  deepseekApiKey?: string;
  toolConnection?: import("shared/tool-connection").ToolConnection;
  nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
  openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
  searchProvider?: import("shared/search").PreferredSearchProvider;
  /** Enabled MCP servers keyed by name (stdio / http / sse), bridged via the shared MCP pool. */
  mcpServers?: Record<string, Record<string, unknown>>;
  targetMcpServer?: string;
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  attachments?: AttachmentPart[];
  /**
   * Enabled skills already materialized to the workspace. Surfaced to the model
   * as a Level-1 metadata block (read on demand via the `Read` tool).
   */
  skills?: MaterializedSkill[];
  /** Per-run token budget. When cumulative tokens exceed this limit the run is aborted. */
  tokenBudgetPerRun?: number;
  requestApproval: (input: {
    toolUseId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    decisionReason?: string;
    blockedPath?: string;
  }) => Promise<boolean>;
  onEvent: (event: AgentEvent) => void;
  onCheckpointReady: (runId: string) => void;
  onSdkSessionId: (sessionId: string) => void;
};

// ---------------------------------------------------------------------------
// Existing helper functions (exported for tests — UNCHANGED)
// ---------------------------------------------------------------------------

function extractTargetFilePath(toolName: string, toolInput: unknown): string | null {
  if (!toolInput || typeof toolInput !== "object") return null;
  const input = toolInput as Record<string, unknown>;
  if (toolName === "Write" || toolName === "Edit" || toolName === "Read") {
    const fp = input.file_path;
    if (typeof fp === "string" && fp.trim()) return fp;
  }
  return null;
}

/**
 * Returns null if the SDK fs tool target is safely inside the workspace,
 * or a deny reason otherwise. Bash is handled separately and is not
 * routed through this helper.
 *
 * Exported for unit tests so we can verify the workspace boundary
 * without spinning up the full SDK query loop.
 */
export async function checkSdkFsToolPath(
  toolName: string,
  toolInput: unknown,
  workspaceRoot: string,
  readAllowRoots: string[] = [],
): Promise<string | null> {
  const filePath = extractTargetFilePath(toolName, toolInput);
  if (!filePath) return null;

  // Skills are read in place from their real folders (Claude-style), which live
  // outside the workspace. Allow READ tools within any enabled skill folder;
  // Write/Edit stay strictly workspace-bounded.
  if (toolName !== "Write" && toolName !== "Edit" && readAllowRoots.length > 0) {
    const abs = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(workspaceRoot, filePath);
    for (const root of readAllowRoots) {
      const r = path.resolve(root);
      if (abs === r || abs.startsWith(`${r}${path.sep}`)) {
        try {
          await assertReadPathInsideRoot({ rootDir: r, candidatePath: abs });
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : "Path escapes workspace";
        }
      }
    }
  }

  try {
    const relative = toWorkspaceRelative(workspaceRoot, filePath);
    if (toolName === "Write" || toolName === "Edit") {
      // Write/Edit needs the realpath-of-ancestor check so symlinks can't
      // be planted inside the workspace to escape on first write.
      await resolveWritePathInsideWorkspace({
        workspaceRoot,
        targetPath: relative,
      });
    } else {
      // Read: lexical check plus realpath verification on the existing file
      // (or deepest existing ancestor) so workspace symlinks cannot read outside.
      const lexical = resolvePathInsideWorkspace({
        workspaceRoot,
        targetPath: relative,
      });
      await assertReadPathInsideRoot({ rootDir: workspaceRoot, candidatePath: lexical });
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Path escapes workspace";
  }
}

/**
 * Extracts the bare hostname (without scheme / port / path) from a URL,
 * returning null if the input doesn't parse. Used to build a minimal
 * sandbox network allow-list — we don't want to grant `*.anthropic.com`
 * across the board, only the specific host the user configured.
 *
 * Exported for testing.
 */
export function extractHostname(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export const DEFAULT_ANTHROPIC_HOST = "api.anthropic.com";

/**
 * Builds the sandbox network allow-list from an optional user-provided
 * baseUrl. Always includes the default Anthropic host as a fallback so
 * SDK requests still work even if the user clears their custom relay.
 *
 * Exported for testing.
 */
export function buildNetworkAllowedDomains(baseUrl: string | undefined): string[] {
  const userHost = extractHostname(baseUrl);
  return Array.from(new Set([userHost ?? DEFAULT_ANTHROPIC_HOST, DEFAULT_ANTHROPIC_HOST]));
}

// ---------------------------------------------------------------------------
// Self-managed agent loop — constants
// ---------------------------------------------------------------------------

/** Maximum number of agent turns before forced stop (prevents infinite loops). */
const MAX_TURNS = 30;

// ---------------------------------------------------------------------------
// Tool definitions for the Anthropic Messages API
// ---------------------------------------------------------------------------

/**
 * Tool definitions use PascalCase names matching Claude Code conventions:
 * Read, Write, Edit, Bash, Grep, Glob, WebSearch, WebFetch. The model is
 * familiar with these names and their parameter shapes.
 */
function buildAnthropicTools(opts?: {
  webSearchEnabled?: boolean;
}): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = [
    {
      name: "Read",
      description:
        "Read the contents of a file at the given path. Use this to examine file contents, check configurations, or understand code structure.",
      input_schema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "The absolute path to the file to read",
          },
        },
        required: ["file_path"],
      },
    },
    {
      name: "Write",
      description:
        "Create or overwrite a file with the given content. Use this for new files or complete rewrites. For partial edits, prefer the Edit tool.",
      input_schema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "The absolute path to the file to write",
          },
          content: {
            type: "string",
            description: "The content to write to the file",
          },
        },
        required: ["file_path", "content"],
      },
    },
    {
      name: "Edit",
      description:
        "Edit a file by replacing the first occurrence of an exact string match. Use this for precise modifications to existing files. If the string appears multiple times, only the first match is replaced.",
      input_schema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "The absolute path to the file to modify",
          },
          old_string: {
            type: "string",
            description: "The exact string to find and replace",
          },
          new_string: {
            type: "string",
            description: "The replacement string",
          },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    {
      name: "Bash",
      description:
        "Run a shell command and return its output. Use this for file operations, git commands, package management, building, testing, and any other shell tasks.",
      input_schema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The shell command to execute",
          },
        },
        required: ["command"],
      },
    },
    {
      name: "Grep",
      description:
        "Search for a text pattern in files. Returns matching lines with file paths and line numbers.",
      input_schema: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Search pattern (literal string or regex)",
          },
          path: {
            type: "string",
            description: "Directory or file to search in. Defaults to '.'",
          },
          include: {
            type: "string",
            description: "File glob pattern to filter, e.g. '*.ts'",
          },
        },
        required: ["pattern"],
      },
    },
    {
      name: "Glob",
      description: "Find files matching a glob pattern. Returns a list of matching file paths.",
      input_schema: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern, e.g. '**/*.ts', 'src/**/*.json'",
          },
        },
        required: ["pattern"],
      },
    },
    {
      name: "Subagent",
      description:
        "Delegate a read-only workspace exploration or code-search task to an isolated subagent with its own context window. Returns a concise evidence-backed summary.",
      input_schema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "Clear research or codebase inspection question for the subagent.",
          },
          context: {
            type: "string",
            description: "Optional brief background or constraints from the current task.",
          },
        },
        required: ["task"],
      },
    },
  ];

  if (opts?.webSearchEnabled === true) {
    tools.push(
      {
        name: "WebSearch",
        description:
          "Search the web for information. Use this when you need current or real-time data.",
        input_schema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "The search query",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "WebFetch",
        description:
          "Fetch a web page and return its content as Markdown. Use this to read documentation, articles, or any web content.",
        input_schema: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "The URL to fetch",
            },
          },
          required: ["url"],
        },
      },
    );
  }

  return tools;
}

// ---------------------------------------------------------------------------
// Tool name/parameter mapping from Claude conventions to executeTool format
// ---------------------------------------------------------------------------

/**
 * Maps PascalCase tool names and parameter conventions used by the Anthropic
 * Messages API (Read/Write/Edit with `file_path`) to the snake_case names and
 * parameter shapes expected by `executeTool` from `direct.ts` (read_file with
 * `path`, etc.).
 */
function mapToolForExecution(
  toolName: string,
  toolInput: Record<string, unknown>,
): { executorName: string; executorInput: Record<string, unknown> } {
  switch (toolName) {
    case "Read":
      return { executorName: "read_file", executorInput: { path: toolInput.file_path } };
    case "Write":
      return {
        executorName: "write_file",
        executorInput: { path: toolInput.file_path, content: toolInput.content },
      };
    case "Edit":
      return {
        executorName: "edit_file",
        executorInput: {
          path: toolInput.file_path,
          old_string: toolInput.old_string,
          new_string: toolInput.new_string,
        },
      };
    case "Bash":
      return { executorName: "bash", executorInput: { command: toolInput.command } };
    case "Grep":
      return { executorName: "grep", executorInput: toolInput };
    case "Glob":
      return { executorName: "glob", executorInput: toolInput };
    case "WebSearch":
      return { executorName: "web_search", executorInput: { query: toolInput.query } };
    case "WebFetch":
      return { executorName: "web_fetch", executorInput: { url: toolInput.url } };
    default:
      return { executorName: toolName, executorInput: toolInput };
  }
}

/**
 * Builds the opening `messages` for the Messages API loop: prior turns as real
 * alternating user/assistant messages (already normalized by
 * `buildHistoryMessages`), then the current prompt as the final user message.
 * With vision images the final message is a multi-block content array (text
 * first, then one image block per attachment); otherwise a plain string.
 */
export function buildClaudeInitialMessages(
  history: HistoryMessage[],
  prompt: string,
  images: ImageAttachment[],
): Array<{ role: "user" | "assistant"; content: unknown }> {
  let content: string | Array<Record<string, unknown>> = prompt;
  if (images.length > 0) {
    const blocks: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
    for (const img of images) {
      if (img.fileName && /\[page \d+\]\.jpg$/i.test(img.fileName))
        blocks.push({ type: "text", text: `PDF page image: ${JSON.stringify(img.fileName)}` });
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 },
      });
    }
    content = blocks;
  }
  return [...history.map((m) => ({ role: m.role, content: m.content })), { role: "user", content }];
}

// ---------------------------------------------------------------------------
// Main entry point — self-managed Messages API loop
// ---------------------------------------------------------------------------

/**
 * Runs a Claude agent using the Anthropic Messages API directly, with a
 * self-managed agent loop. This replaces the old Claude Agent SDK `query()`
 * approach, giving us access to intermediate reasoning text between tool
 * call rounds for true ReAct display.
 *
 * Tool execution reuses `executeTool` from `direct.ts` — the same battle-tested
 * code that powers the generic tool-calling runtime. Workspace boundary checks,
 * checkpoint backups, and Bash approval are handled identically to the old SDK
 * path.
 */
export async function runClaudeAgent(input: RunClaudeAgentInput): Promise<void> {
  const finalizeRunCheckpoint = async () => {
    if (input.checkpoint.files.size > 0) {
      try {
        await finalizeCheckpoint(input.checkpoint);
        input.onCheckpointReady(input.checkpoint.runId);
      } catch {
        // Preserve the original completion/abort/error outcome.
      }
    }
  };
  if (input.abortController.signal.aborted) {
    await finalizeRunCheckpoint();
    input.onEvent({ type: "done" });
    return;
  }
  // Claude Code OAuth request rules (Bearer auth, model id, billing marker as
  // its own system[0] block) are defined once in `adapters` (anthropic-oauth).
  const isOAuth = isAnthropicOAuthToken(input.apiKey);
  const anthropic = new Anthropic({
    apiKey: isOAuth ? null : input.apiKey,
    ...(isOAuth ? { authToken: input.apiKey } : {}),
    ...(input.baseUrl ? { baseURL: input.baseUrl } : {}),
  });
  const model = normalizeAnthropicModelId(input.model, isOAuth);

  // Merge user system prompt with intent context (time / weather)
  const intentResult = await buildIntentContext(input.prompt, {
    webSearchEnabled: input.webSearchEnabled,
  });
  const finalSystem = buildAnthropicSystem(isOAuth ? await resolveClaudeBillingMarker() : null, [
    buildAgentSystemPrompt({
      cwd: input.cwd,
      permissionMode: input.permissionMode ?? "default",
      webFetchAvailable: input.webSearchEnabled === true,
      webSearchTool: input.webSearchEnabled === true ? "WebSearch" : undefined,
      extra: buildSkillsPromptSection(input.skills ?? [], "Read"),
    }),
    buildReActBehaviorSection(),
    input.systemPrompt,
    intentResult.context,
  ]);

  // Build built-in + bridged MCP tool definitions
  const anthropicTools = buildAnthropicTools({ webSearchEnabled: input.webSearchEnabled });
  const mcpToolMap = new Map<
    string,
    {
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    }
  >();
  let mcpCleanup: (() => Promise<void>) | null = null;
  if (input.mcpServers && Object.keys(input.mcpServers).length > 0) {
    const connected = await connectMcpTools(input.mcpServers, input.abortController.signal);
    mcpCleanup = connected.cleanup;
    const mcpTools = capMcpTools(
      anthropicTools.length,
      applyMcpSearchPolicy(connected.toolsByServer, input),
    );
    for (const tool of mcpTools) {
      const schema =
        tool.parameters && typeof tool.parameters === "object"
          ? (tool.parameters as Anthropic.Tool.InputSchema)
          : ({ type: "object", properties: {} } as Anthropic.Tool.InputSchema);
      anthropicTools.push({
        name: tool.name,
        description: tool.description,
        input_schema: schema,
      });
      mcpToolMap.set(tool.name, tool as unknown as Parameters<typeof mcpToolMap.set>[1]);
    }
  }

  // Skill read-allow roots for workspace boundary checks
  const skillRoots = (input.skills ?? []).map((s) => s.skillDir);

  // History goes out as real alternating user/assistant messages; the current
  // prompt (plus attachments) is the final user message.
  let effectivePrompt = input.prompt;
  // Inject file attachment text (works for every model regardless of vision).
  const fileContext = buildFileContext(input.attachments);
  if (fileContext) effectivePrompt += fileContext;

  // Image attachments: send real content blocks to vision-capable models,
  // otherwise degrade to a textual placeholder so the run never errors.
  const images = getImageAttachments(input.attachments);
  const supportsVision = modelSupportsVision(input.model);
  const { injectable, unsupported } = supportsVision
    ? partitionImagesByFormat(images)
    : { injectable: [], unsupported: [] };
  if (!supportsVision && images.length > 0) {
    effectivePrompt += imageFallbackText(images);
  }
  if (unsupported.length > 0) {
    effectivePrompt += imageUnsupportedFormatText(unsupported);
  }

  const contextInput = { ...input, protocol: "anthropic", mode: "agent" as const };
  const policy = resolveContextPolicy(contextInput);
  const contextParts = { systemPrompt: JSON.stringify(finalSystem), tools: anthropicTools };
  let history: ReturnType<typeof buildHistoryMessages>;
  try {
    history = buildHistoryMessages(
      boundAgentHistory(contextInput, {
        ...contextParts,
        prompt: effectivePrompt,
        imageCount: injectable.length,
      }),
      effectivePrompt,
    );
    effectivePrompt = history.prompt;
  } catch (error) {
    input.onEvent({
      type: "error",
      content: error instanceof Error ? error.message : String(error),
    });
    input.onEvent({ type: "done" });
    return;
  }
  // Messages array for the API loop — grows as the agent interacts.
  let messages = buildClaudeInitialMessages(history.messages, effectivePrompt, injectable);
  const hooksConfig = await loadHooksConfig(input.cwd);

  // Attach Anthropic prompt-caching breakpoints on system prompt + last tool
  // definition so multi-turn agent loops reuse cached prefixes (0.1x input cost,
  // 2x-4x faster TTFT).
  const cachedSystemBlocks = finalSystem.map((block, index, arr) =>
    index === arr.length - 1 ? { ...block, cache_control: { type: "ephemeral" as const } } : block,
  );
  const cachedAnthropicTools = anthropicTools.map((tool, index, arr) =>
    index === arr.length - 1 ? { ...tool, cache_control: { type: "ephemeral" as const } } : tool,
  );
  const withPromptCacheBreakpoint = (
    msgs: ReadonlyArray<{ role: "user" | "assistant"; content: unknown }>,
  ): Anthropic.MessageParam[] => {
    if (msgs.length === 0) return [];
    const lastIdx = msgs.length - 1;
    return msgs.map((msg, idx) => {
      if (idx !== lastIdx || msg.role !== "user") {
        return msg as Anthropic.MessageParam;
      }
      if (typeof msg.content === "string") {
        return {
          role: "user",
          content: [
            {
              type: "text",
              text: msg.content,
              cache_control: { type: "ephemeral" },
            },
          ],
        } as Anthropic.MessageParam;
      }
      if (Array.isArray(msg.content) && msg.content.length > 0) {
        const blocks = msg.content.map((block, bIdx, bArr) =>
          bIdx === bArr.length - 1 && block && typeof block === "object"
            ? { ...(block as Record<string, unknown>), cache_control: { type: "ephemeral" } }
            : block,
        );
        return { role: "user", content: blocks } as Anthropic.MessageParam;
      }
      return msg as Anthropic.MessageParam;
    });
  };
  const CLAUDE_READ_ONLY_TOOLS = new Set([
    "Read",
    "Grep",
    "Glob",
    "WebSearch",
    "WebFetch",
    "Subagent",
  ]);

  let turnCount = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;

  try {
    while (turnCount < MAX_TURNS) {
      input.abortController.signal.throwIfAborted();
      const compacted = await compactClaudeMessages(contextInput, contextParts, messages);
      if (compacted.compacted) {
        messages = compacted.messages;
        input.onEvent({
          type: "reasoning",
          content: `[Context compacted: folded ${compacted.droppedCount} earlier messages (${compacted.beforeTokens.toLocaleString()} → ${compacted.afterTokens.toLocaleString()} tokens)]`,
        });
      }
      assertAgentContext(contextInput, contextParts, messages);
      // Create a streaming request to the Anthropic Messages API
      const stream = anthropic.messages.stream(
        {
          model,
          max_tokens: policy.maxOutputTokens,
          system: cachedSystemBlocks,
          messages: withPromptCacheBreakpoint(messages),
          tools: cachedAnthropicTools as unknown as Anthropic.Tool[],
        },
        { signal: input.abortController.signal },
      );

      // Stream text deltas to the UI in real-time
      let textBuf = "";
      stream.on("text", (text: string) => {
        textBuf += text;
        input.onEvent({ type: "final_text", content: text });
      });
      // The moment a tool_use block opens, the text so far is reasoning and the
      // tool row should appear (its input JSON may take seconds to stream). The
      // execution loop below re-emits `tool_start` with the same `toolCallId`
      // plus the full input, and the desktop merges the two into one step.
      stream.on("streamEvent", (event: Anthropic.MessageStreamEvent) => {
        if (event.type !== "content_block_start" || event.content_block.type !== "tool_use") {
          return;
        }
        if (textBuf) {
          input.onEvent({ type: "clear_streaming_text" });
          input.onEvent({ type: "reasoning", content: textBuf });
          textBuf = "";
        }
        input.onEvent({
          type: "tool_start",
          toolName: event.content_block.name,
          toolCallId: event.content_block.id,
        });
      });

      // Wait for the complete response
      let response: Anthropic.Message;
      try {
        response = await stream.finalMessage();
      } catch (err) {
        // Abort: re-throw so the guard in index.ts handles it (emits done)
        if (input.abortController.signal.aborted) throw err;
        // API error: emit error event and stop the loop gracefully
        input.onEvent({
          type: "error",
          content: err instanceof Error ? err.message : String(err),
        });
        break;
      }

      // Accumulate token usage across turns.
      // Anthropic reports cache reads/writes separately from input_tokens,
      // so we sum all buckets for the full input figure (same as the old path).
      const usage = response.usage as unknown as Record<string, unknown>;
      totalPromptTokens +=
        toCount(usage.input_tokens) +
        toCount(usage.cache_creation_input_tokens) +
        toCount(usage.cache_read_input_tokens);
      totalCompletionTokens += toCount(usage.output_tokens);

      // Token budget guard: abort the run when cumulative token spend
      // exceeds the per-run budget.
      if (input.tokenBudgetPerRun) {
        const totalSpent = totalPromptTokens + totalCompletionTokens;
        if (totalSpent > input.tokenBudgetPerRun) {
          input.onEvent({
            type: "error",
            content: `Token 预算已用尽（已消耗 ${totalSpent.toLocaleString()} tokens，上限 ${input.tokenBudgetPerRun.toLocaleString()} tokens）`,
          });
          break;
        }
      }

      // Any stop reason other than tool_use means the conversation is done
      if (response.stop_reason !== "tool_use") {
        break;
      }

      // ---------------------------------------------------------------
      // stop_reason === "tool_use": execute tools and continue the loop
      // ---------------------------------------------------------------

      // The text streamed so far was intermediate reasoning (the model was
      // thinking before deciding to call tools). Convert it from final_text
      // (which the UI renders as the chat reply) to reasoning (which the UI
      // renders in the collapsible agent reasoning section).
      if (textBuf) {
        input.onEvent({ type: "clear_streaming_text" });
        input.onEvent({ type: "reasoning", content: textBuf });
        textBuf = "";
      }

      // Extract tool_use blocks from the response
      const toolUseBlocks = response.content.filter(
        (b): b is Anthropic.ContentBlock & { type: "tool_use"; id: string; name: string } =>
          b.type === "tool_use",
      );

      // Defensive: if stop_reason is tool_use but no blocks exist, bail
      if (toolUseBlocks.length === 0) {
        break;
      }

      type ClaudeToolResultBlock = {
        type: "tool_result";
        tool_use_id: string;
        content: string;
        is_error?: boolean;
      };

      const executeSingleToolBlock = async (
        block: Anthropic.ToolUseBlock,
      ): Promise<ClaudeToolResultBlock> => {
        input.abortController.signal.throwIfAborted();
        const toolInput = (block.input || {}) as Record<string, unknown>;

        let searchSource: SearchExecutionSource | undefined;
        // Emit tool_start so the UI shows the tool being invoked
        input.onEvent({
          type: "tool_start",
          toolName: block.name,
          toolInput,
          toolCallId: block.id,
          ...(block.name === "WebSearch" ? { searchSource: initialSearchSource(input) } : {}),
        });

        // --- PreToolUse hooks ---
        const preHook = await runPreToolHooks({
          config: hooksConfig,
          toolName: block.name,
          toolInput,
          cwd: input.cwd,
          signal: input.abortController.signal,
        });
        input.abortController.signal.throwIfAborted();
        if (preHook.blocked) {
          const denyMsg = preHook.reason || "Blocked by PreToolUse hook";
          input.onEvent({
            type: "tool_result",
            content: denyMsg,
            toolName: block.name,
            toolCallId: block.id,
          });
          return {
            type: "tool_result",
            tool_use_id: block.id,
            content: denyMsg,
            is_error: true,
          };
        }

        // --- Workspace boundary check for fs tools (Read/Write/Edit) ---
        const fsDeny = await checkSdkFsToolPath(block.name, toolInput, input.cwd, skillRoots);
        input.abortController.signal.throwIfAborted();
        if (fsDeny !== null) {
          input.onEvent({
            type: "tool_result",
            content: fsDeny,
            toolName: block.name,
            toolCallId: block.id,
          });
          return {
            type: "tool_result",
            tool_use_id: block.id,
            content: fsDeny,
            is_error: true,
          };
        }

        // --- Bash approval for risky commands (default mode only) ---
        // Default to fail-closed ("default") matching Direct / Codex / ACP.
        const permissionMode = input.permissionMode ?? "default";
        if (block.name === "Bash" && permissionMode !== "full-access") {
          const cmd = typeof toolInput.command === "string" ? toolInput.command : "";
          const risk = classifyBashCommandRisk(cmd);
          if (risk.level !== "allow") {
            const allowed = await input.requestApproval({
              toolUseId: block.id,
              toolName: "Bash",
              toolInput,
              decisionReason: risk.reason,
            });
            input.abortController.signal.throwIfAborted();
            if (!allowed) {
              const denyMsg = "User denied command";
              input.onEvent({
                type: "tool_result",
                content: denyMsg,
                toolName: block.name,
                toolCallId: block.id,
              });
              return {
                type: "tool_result",
                tool_use_id: block.id,
                content: denyMsg,
                is_error: true,
              };
            }
          }
        }

        // --- Checkpoint backup for file-modifying tools (before execution) ---
        // Only back up Write/Edit (never Read, which would pollute checkpoints).
        if (block.name === "Write" || block.name === "Edit") {
          const filePath = extractTargetFilePath(block.name, toolInput);
          if (filePath) {
            try {
              const relPath = toWorkspaceRelative(input.checkpoint.workspaceRoot, filePath);
              await ensureCheckpointBackup(input.checkpoint, relPath);
            } catch (error) {
              console.error(
                `[claude-agent] checkpoint backup failed for ${filePath}:`,
                error instanceof Error ? error.message : error,
              );
            }
          }
        }

        // --- Map tool name/params and execute ---
        input.abortController.signal.throwIfAborted();
        const mcpTool = mcpToolMap.get(block.name);
        let result: string;
        if (block.name === "Subagent") {
          const task = typeof toolInput.task === "string" ? toolInput.task.trim() : "";
          const subContext = typeof toolInput.context === "string" ? toolInput.context : undefined;
          if (!task) {
            result = "Error: task is required for Subagent";
          } else {
            const subRes = await runClaudeSubagent({
              task,
              context: subContext,
              cwd: input.cwd,
              apiKey: input.apiKey,
              baseUrl: input.baseUrl,
              model: input.model,
              maxOutputTokens: policy.maxOutputTokens,
              readAllowRoots: skillRoots,
              signal: input.abortController.signal,
              executeReadOnlyTool: (name, args, cwd, opts) => executeTool(name, args, cwd, opts),
            });
            totalPromptTokens += subRes.usage.promptTokens;
            totalCompletionTokens += subRes.usage.completionTokens;
            result = subRes.output;
          }
        } else if (mcpTool) {
          const mcpResult = await mcpTool.execute(
            block.id,
            toolInput,
            input.abortController.signal,
          );
          const rawText = mcpResult.content
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text ?? "")
            .join("\n");
          result = truncateToolOutput(rawText || "(no output)");
        } else {
          const mapped = mapToolForExecution(block.name, toolInput);
          result = await executeTool(mapped.executorName, mapped.executorInput, input.cwd, {
            permissionMode: "full-access",
            webSearchEnabled: input.webSearchEnabled,
            tavilyApiKey: input.tavilyApiKey,
            deepseekApiKey: input.deepseekApiKey,
            toolConnection: input.toolConnection,
            nativeSearchConnection: input.nativeSearchConnection,
            openRouterSearchConnection: input.openRouterSearchConnection,
            searchProvider: input.searchProvider,
            onSearchSource: (source) => {
              searchSource = source;
            },
            checkpoint: input.checkpoint,
            readAllowRoots: skillRoots,
            signal: input.abortController.signal,
          });
        }
        input.abortController.signal.throwIfAborted();

        const postHook = await runPostToolHooks({
          config: hooksConfig,
          toolName: block.name,
          toolInput,
          toolResult: result,
          cwd: input.cwd,
          signal: input.abortController.signal,
        });
        if (postHook.additionalContext) {
          result = `${result}\n\n[Hook note]\n${postHook.additionalContext}`;
        }

        input.onEvent({
          type: "tool_result",
          content: result.length > 8000 ? `${result.slice(0, 8000)}...` : result,
          toolName: block.name,
          toolCallId: block.id,
          ...(searchSource ? { searchSource } : {}),
        });
        return { type: "tool_result", tool_use_id: block.id, content: result };
      };

      // Execute pure read-only batches concurrently (3x-5x faster multi-lookup turns);
      // keep mutating or mixed batches strictly sequential.
      const allReadOnly =
        toolUseBlocks.length > 1 &&
        toolUseBlocks.every((block) => CLAUDE_READ_ONLY_TOOLS.has(block.name));
      const toolResults: ClaudeToolResultBlock[] = allReadOnly
        ? await Promise.all(toolUseBlocks.map((block) => executeSingleToolBlock(block)))
        : [];
      if (!allReadOnly) {
        for (const block of toolUseBlocks) {
          toolResults.push(await executeSingleToolBlock(block));
        }
      }

      // Append the assistant's response and the tool results to the message
      // history so the model can see what happened on the next iteration.
      messages.push({ role: "assistant", content: response.content });
      messages.push({ role: "user", content: toolResults });

      turnCount++;
      if (turnCount >= MAX_TURNS) {
        input.onEvent({
          type: "error",
          content: `Agent stopped: reached maximum of ${MAX_TURNS} turns`,
        });
      }
    }
  } finally {
    await mcpCleanup?.();
    // Always finalize the checkpoint when this run actually backed up files,
    // even on abort or a mid-stream throw. Otherwise manifest.json is never
    // written and rollbackCheckpoint() fails with ENOENT.
    await finalizeRunCheckpoint();
  }

  // Emit final usage + done events. If the function threw (e.g. abort),
  // these are never reached — the guard in index.ts handles that case.
  const usageEvent = buildUsageEvent(totalPromptTokens, totalCompletionTokens);
  if (usageEvent) input.onEvent(usageEvent);
  input.onEvent({ type: "done" });
}
