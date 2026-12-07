import {
  MAX_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  normalizeModelContextMetadata,
} from "shared/context-policy";
import { OPENROUTER_SEARCH_MODELS } from "shared/openrouter-search";
import { z } from "zod";

export const WsRequestSchema = z.object({
  type: z.literal("request"),
  requestId: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export type WsRequest = z.infer<typeof WsRequestSchema>;

export const WsResponseSchema = z.object({
  type: z.literal("response"),
  requestId: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export type WsResponse = z.infer<typeof WsResponseSchema>;

export const WsEventSchema = z.object({
  type: z.literal("event"),
  event: z.string().min(1),
  data: z.unknown().optional(),
});

export type WsEvent = z.infer<typeof WsEventSchema>;

export const IncomingMessageSchema = z.discriminatedUnion("type", [
  WsRequestSchema,
  WsResponseSchema,
  WsEventSchema,
]);

export type IncomingMessage = z.infer<typeof IncomingMessageSchema>;

export const AuthHandshakeParamsSchema = z.object({
  token: z.string().min(1),
});

export const WorkspaceSetCurrentParamsSchema = z.object({
  // Empty string asks the router to resolve its validated default workspace.
  // agent.run.workspaceRoot remains strict: it must name an explicit directory.
  root: z.string(),
});

export const FsListParamsSchema = z.object({
  dir: z.string().default("."),
});

export const FsReadParamsSchema = z.object({
  path: z.string().min(1),
});

export const FsWriteParamsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const ApprovalsRespondParamsSchema = z.object({
  toolUseId: z.string().min(1),
  allow: z.boolean(),
});

export const AttachmentPartSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    mediaType: z.string(),
    dataBase64: z.string(),
    fileName: z.string().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    fileName: z.string(),
    mediaType: z.string(),
    text: z.string(),
  }),
]);

export const SkillMetaSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  /** Absolute path of the skill's real folder (read in place, Claude-style). */
  path: z.string().min(1),
});

const ContextWindowSchema = z
  .number()
  .int()
  .min(MIN_CONTEXT_WINDOW)
  .max(MAX_CONTEXT_WINDOW)
  .nullable()
  .optional();

// Capability reports cross the same untrusted RPC boundary as user input.
// Normalize to known fields and reject malformed limits rather than dropping
// their ceilings and silently falling back to a larger model allowance.
const ContextMetadataSchema = z
  .unknown()
  .transform((value, ctx) => {
    const normalized = normalizeModelContextMetadata(value);
    if (!normalized) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid model context metadata" });
      return z.NEVER;
    }
    return normalized;
  })
  .nullable()
  .optional();

export const AgentRunParamsSchema = z.object({
  research: z.boolean().optional(),
  documentInput: z.boolean().optional(),
  prompt: z.string().min(1),
  apiKey: z.string().default(""),
  model: z.string().min(1),
  contextWindow: ContextWindowSchema,
  contextMetadata: ContextMetadataSchema,
  // Omitted preserves old clients; an explicit invalid root must never fall back.
  workspaceRoot: z
    .string()
    .refine((root) => root.trim().length > 0, "Workspace root must not be empty")
    .optional(),
  baseUrl: z.string().optional(),
  // "google" must be listed: the server's agent-capability check reports google
  // channels as agent-capable, so rejecting it here made those runs fail at the
  // schema before reaching a runtime.
  protocol: z.enum(["anthropic", "openai", "google", "codex_cli", "acp"]).optional(),
  // Local ACP agent binary for protocol "acp": spawn command + args + extra env
  // (auth keys travel here, e.g. GEMINI_API_KEY). Zod strips unknown keys, so
  // the field must be declared or the desktop's config never reaches the run.
  acpAgent: z
    .object({
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string()).optional(),
    })
    .optional(),
  sdkSessionId: z.string().optional(),
  permissionMode: z.enum(["default", "full-access"]).optional(),
  systemPrompt: z.string().optional(),
  conversationHistory: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
    .optional(),
  webSearchEnabled: z.boolean().optional(),
  tavilyApiKey: z.string().optional(),
  deepseekApiKey: z.string().max(4096).optional(),
  toolConnection: z
    .object({
      kind: z.enum(["deepseek", "openrouter"]),
      baseUrl: z.string().min(1).max(2048),
      apiKey: z.string().min(1).max(4096),
      model: z.string().max(200).optional(),
    })
    .optional(),
  nativeSearchConnection: z
    .object({
      baseUrl: z.literal("https://api.deepseek.com/v1"),
      model: z.literal("deepseek-v4-pro"),
      apiKey: z.string().min(1).max(4096),
    })
    .optional(),
  openRouterSearchConnection: z
    .object({
      baseUrl: z.literal("https://openrouter.ai/api/v1"),
      model: z.enum(OPENROUTER_SEARCH_MODELS),
      engine: z.literal("exa"),
      apiKey: z
        .string()
        .min(1)
        .max(4096)
        .refine((key) => !/\s/.test(key) && !key.startsWith("__cli_oauth__:")),
    })
    .optional(),
  searchProvider: z
    .enum(["auto", "tavily", "deepseek", "deepseek-native", "openrouter", "duckduckgo"])
    .optional(),
  // Enabled MCP servers keyed by name. Zod strips unknown keys, so this field
  // must be declared here or the desktop's mcpServers never reaches the run.
  mcpServers: z.record(z.record(z.unknown())).optional(),
  targetMcpServer: z.string().trim().min(1).max(200).optional(),
  attachments: z.array(AttachmentPartSchema).optional(),
  skills: z.array(SkillMetaSchema).optional(),
  tokenBudgetPerRun: z.number().int().positive().max(10_000_000).optional(),
});

export const AgentCancelParamsSchema = z.object({
  runId: z.string().min(1),
});

// Health-check probe for a single MCP server: same config shape agent.run
// carries in mcpServers, but for exactly one server.
export const McpTestParamsSchema = z.object({
  name: z.string().min(1),
  config: z.record(z.unknown()),
});

export const AcpPreconnectParamsSchema = z.object({
  acpAgent: z.object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
  }),
  mcpServers: z.record(z.record(z.unknown())).optional(),
});

export const ChatStreamParamsSchema = z.object({
  apiKey: z.string().default(""),
  baseUrl: z.string().optional(),
  protocol: z.string().min(1),
  model: z.string().min(1),
  contextWindow: ContextWindowSchema,
  contextMetadata: ContextMetadataSchema,
  nativeWeb: z
    .object({ search: z.boolean(), readUrls: z.boolean(), thinking: z.boolean() })
    .optional(),
  messages: z.array(
    z.object({ role: z.string(), content: z.unknown(), providerState: z.unknown().optional() }),
  ),
});

export const CheckpointRollbackParamsSchema = z.object({
  runId: z.string().min(1),
});

export const AuthDetectCredentialsParamsSchema = z.object({}).optional();

export function parseIncomingJsonMessage(raw: string): IncomingMessage {
  const parsed = JSON.parse(raw);
  return IncomingMessageSchema.parse(parsed);
}

export function validateMethodParams(method: string, params: unknown): unknown {
  switch (method) {
    case "auth.handshake":
      return AuthHandshakeParamsSchema.parse(params);
    case "workspace.setCurrent":
      return WorkspaceSetCurrentParamsSchema.parse(params);
    case "fs.list":
      return FsListParamsSchema.parse(params);
    case "fs.read":
      return FsReadParamsSchema.parse(params);
    case "fs.write":
      return FsWriteParamsSchema.parse(params);
    case "approvals.respond":
      return ApprovalsRespondParamsSchema.parse(params);
    case "chat.stream":
      return ChatStreamParamsSchema.parse(params);
    case "agent.run":
      return AgentRunParamsSchema.parse(params);
    case "agent.cancel":
      return AgentCancelParamsSchema.parse(params);
    case "acp.preconnect":
      return AcpPreconnectParamsSchema.parse(params);
    case "mcp.test":
      return McpTestParamsSchema.parse(params);
    case "checkpoint.rollback":
      return CheckpointRollbackParamsSchema.parse(params);
    case "auth.detectCredentials":
      return params ?? {};
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

export function buildOkResponse(requestId: string, result: unknown): WsResponse {
  return { type: "response", requestId, ok: true, result };
}

export function buildErrorResponse(requestId: string, error: string): WsResponse {
  return { type: "response", requestId, ok: false, error };
}

export function buildEvent(event: string, data?: unknown): WsEvent {
  return { type: "event", event, data };
}
