import Anthropic from "@anthropic-ai/sdk";
import { type Api, type Message, type Model, streamSimple } from "@earendil-works/pi-ai";
import { buildAnthropicSystem, isAnthropicOAuthToken, normalizeAnthropicModelId } from "adapters";
import { resolveClaudeBillingMarker } from "./anthropic-billing";
import { toCount } from "./events";
import { truncateToolOutput } from "./mcp-tools";

export const MAX_SUBAGENT_TURNS = 8;
const MAX_SUBAGENT_RESULT_CHARS = 24_000;

export const SUBAGENT_ALLOWED_TOOLS = new Set(["read_file", "list_dir", "grep", "glob"]);

export interface SubagentUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface SubagentResult {
  output: string;
  usage: SubagentUsage;
}

export type SubagentExecutor = (
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  options: {
    permissionMode: "default";
    readAllowRoots?: string[];
    signal: AbortSignal;
  },
) => Promise<string>;

const SUBAGENT_SYSTEM_PROMPT = [
  "You are a focused read-only research subagent inside OpenHorn.",
  "Your job is to inspect files in the workspace using read-only tools (`read_file`, `list_dir`, `grep`, `glob`) and return a concise, evidence-backed report for the parent agent.",
  "Rules:",
  "- Stay strictly within the delegated task. Do not speculate about files you did not read.",
  "- Cite exact file paths and relevant symbols/lines when reporting findings.",
  "- Never attempt to modify files or run shell commands; you only have read-only inspection tools.",
  "- Stop and summarize clearly as soon as you have enough evidence.",
].join("\n");

const SUBAGENT_TOOL_SCHEMAS = [
  {
    name: "read_file",
    description: "Read a file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative or in-workspace file path" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_dir",
    description: "List files and directories inside the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory path (default '.')" } },
    },
  },
  {
    name: "grep",
    description: "Search for a text or regex pattern across workspace files.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Pattern to search for" },
        path: { type: "string", description: "Subdirectory or file path (default '.')" },
        include: { type: "string", description: "Optional glob filter such as '*.ts'" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    description: "Find workspace files matching a glob pattern.",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string", description: "Glob pattern such as '**/*.ts'" } },
      required: ["pattern"],
    },
  },
] as const;

export function buildSubagentUserPrompt(task: string, context?: string): string {
  const trimmedTask = task.trim();
  const trimmedContext = context?.trim();
  if (!trimmedContext) return trimmedTask;
  return `${trimmedTask}\n\nAdditional context from parent agent:\n${trimmedContext}`;
}

export async function runClaudeSubagent(input: {
  task: string;
  context?: string;
  cwd: string;
  apiKey: string;
  baseUrl?: string;
  model: string;
  maxOutputTokens?: number;
  readAllowRoots?: string[];
  signal: AbortSignal;
  executeReadOnlyTool: SubagentExecutor;
  clientOverride?: Pick<Anthropic, "messages">;
}): Promise<SubagentResult> {
  input.signal.throwIfAborted();
  const isOAuth = isAnthropicOAuthToken(input.apiKey);
  const client =
    input.clientOverride ??
    new Anthropic({
      apiKey: isOAuth ? null : input.apiKey,
      ...(isOAuth ? { authToken: input.apiKey } : {}),
      ...(input.baseUrl ? { baseURL: input.baseUrl } : {}),
    });
  const model = normalizeAnthropicModelId(input.model, isOAuth);
  const system = buildAnthropicSystem(isOAuth ? await resolveClaudeBillingMarker() : null, [
    `${SUBAGENT_SYSTEM_PROMPT}\nWorking directory: ${input.cwd}`,
  ]);

  const tools = SUBAGENT_TOOL_SCHEMAS.map((t, index, arr) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as unknown as Anthropic.Tool.InputSchema,
    ...(index === arr.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));

  const systemBlocks = system.map((block, index, arr) =>
    index === arr.length - 1 ? { ...block, cache_control: { type: "ephemeral" as const } } : block,
  );

  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: buildSubagentUserPrompt(input.task, input.context) },
  ];

  const usage: SubagentUsage = { promptTokens: 0, completionTokens: 0 };
  let lastText = "";

  for (let turn = 0; turn < MAX_SUBAGENT_TURNS; turn++) {
    input.signal.throwIfAborted();
    const response = await client.messages.create(
      {
        model,
        max_tokens: Math.min(4_096, input.maxOutputTokens ?? 4_096),
        system: systemBlocks,
        messages,
        tools,
      },
      { signal: input.signal },
    );

    if (response.usage) {
      const u = response.usage as unknown as Record<string, unknown>;
      usage.promptTokens +=
        toCount(u.input_tokens) +
        toCount(u.cache_creation_input_tokens) +
        toCount(u.cache_read_input_tokens);
      usage.completionTokens += toCount(u.output_tokens);
    }

    const textParts = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (textParts) lastText = textParts;

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );
    if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
      break;
    }

    // All subagent tools are strictly read-only, so execute batched calls concurrently.
    const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
      toolUses.map(async (block): Promise<Anthropic.ToolResultBlockParam> => {
        input.signal.throwIfAborted();
        if (!SUBAGENT_ALLOWED_TOOLS.has(block.name)) {
          return {
            type: "tool_result",
            tool_use_id: block.id,
            content: `Error: Tool "${block.name}" is not allowed in read-only subagent.`,
            is_error: true,
          };
        }
        const raw = await input.executeReadOnlyTool(
          block.name,
          (block.input ?? {}) as Record<string, unknown>,
          input.cwd,
          {
            permissionMode: "default",
            readAllowRoots: input.readAllowRoots,
            signal: input.signal,
          },
        );
        return {
          type: "tool_result",
          tool_use_id: block.id,
          content: truncateToolOutput(raw, 16_000),
        };
      }),
    );

    messages.push({ role: "assistant", content: response.content });
    messages.push({ role: "user", content: toolResults });
  }

  return {
    output: truncateToolOutput(
      lastText || "Subagent completed without returning a summary.",
      MAX_SUBAGENT_RESULT_CHARS,
    ),
    usage,
  };
}

export async function runDirectSubagent(input: {
  task: string;
  context?: string;
  cwd: string;
  apiKey: string;
  model: Model<Api>;
  readAllowRoots?: string[];
  signal: AbortSignal;
  executeReadOnlyTool: SubagentExecutor;
}): Promise<SubagentResult> {
  input.signal.throwIfAborted();
  const messages: Message[] = [
    {
      role: "user",
      content: buildSubagentUserPrompt(input.task, input.context),
      timestamp: Date.now(),
    },
  ];
  const piTools = SUBAGENT_TOOL_SCHEMAS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters as unknown as import("@earendil-works/pi-ai").TSchema,
  }));

  const usage: SubagentUsage = { promptTokens: 0, completionTokens: 0 };
  let lastText = "";

  for (let turn = 0; turn < MAX_SUBAGENT_TURNS; turn++) {
    input.signal.throwIfAborted();
    const stream = streamSimple(
      input.model,
      {
        systemPrompt: `${SUBAGENT_SYSTEM_PROMPT}\nWorking directory: ${input.cwd}`,
        messages,
        tools: piTools,
      },
      { apiKey: input.apiKey, signal: input.signal },
    );
    const assistantMsg = await stream.result();
    if (assistantMsg.usage) {
      const u = assistantMsg.usage as unknown as Record<string, unknown>;
      usage.promptTokens += toCount(u.input) + toCount(u.cacheRead) + toCount(u.cacheWrite);
      usage.completionTokens += toCount(u.output);
    }
    messages.push(assistantMsg);

    const textParts = assistantMsg.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (textParts) lastText = textParts;

    const toolCalls = assistantMsg.content.filter(
      (
        p,
      ): p is { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } =>
        p.type === "toolCall",
    );
    if (toolCalls.length === 0) {
      break;
    }

    // All subagent tools are strictly read-only, so execute batched calls concurrently.
    const batchResults = await Promise.all(
      toolCalls.map(async (tc) => {
        input.signal.throwIfAborted();
        const raw = SUBAGENT_ALLOWED_TOOLS.has(tc.name)
          ? await input.executeReadOnlyTool(tc.name, tc.arguments ?? {}, input.cwd, {
              permissionMode: "default",
              readAllowRoots: input.readAllowRoots,
              signal: input.signal,
            })
          : `Error: Tool "${tc.name}" is not allowed in read-only subagent.`;
        return {
          role: "toolResult" as const,
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: "text" as const, text: truncateToolOutput(raw, 16_000) }],
          isError: !SUBAGENT_ALLOWED_TOOLS.has(tc.name),
          timestamp: Date.now(),
        };
      }),
    );
    messages.push(...batchResults);
  }

  return {
    output: truncateToolOutput(
      lastText || "Subagent completed without returning a summary.",
      MAX_SUBAGENT_RESULT_CHARS,
    ),
    usage,
  };
}
