import {
  NATIVE_SEARCH_RUNTIME,
  type NativeSearchConnection,
  readNativeSearchRuntime,
} from "shared/deepseek-native-search";
import { DEEPSEEK_SEARCH_RUNTIME, readDeepSeekSearchRuntime } from "shared/deepseek-search";
import {
  OPENROUTER_SEARCH_RUNTIME,
  type OpenRouterSearchConnection,
  readOpenRouterSearchRuntime,
} from "shared/openrouter-search";
import { readSearchExecutionSource, TAVILY_SEARCH_RUNTIME_KEY } from "shared/search-settings";
import { TOOL_RUNTIME_SETTING, type ToolConnection } from "shared/tool-connection";
import { useChatStore } from "../stores/chatStore";
import type { AgentTaskStreamEvent } from "./agentTaskStream";
import { decisionApi } from "./decisionApi";
import { getRuntimeUiLabel } from "./i18n/agent";
import { normalizeMcpServerConfig } from "./mcpServerConfig";
import type { ServerApi } from "./serverApi";
import { discoverSkills, skillsDisabledList } from "./tauriBridge";

/**
 * Pieces of a sidecar agent turn that are independent of *who* starts it. The
 * composer (`useSidecarAgentRun`) and the scheduled-task runner both build a
 * run from these, so a scheduled run is the same turn a typed message would
 * be: same skills, same MCP roster, same event → chatStore projection.
 */

/** Skill metadata sent with a run — read in place from `path` (Claude-style). */
export interface SkillMeta {
  name: string;
  description: string;
  path: string;
}

/**
 * Resolve the user's enabled skills to send with a run. Skills are discovered
 * as real folders across the known locations (cc-switch, Claude Code, Codex,
 * Gemini) minus the user-disabled set, and read IN PLACE — the run carries each
 * skill's name/description + absolute folder path; nothing is copied.
 */
export async function resolveEnabledSkills(options?: {
  prompt: string;
  required?: string[];
}): Promise<SkillMeta[]> {
  const [discovered, disabled] = await Promise.all([discoverSkills(), skillsDisabledList()]);
  const disabledSet = new Set(disabled.map((n) => n.trim().toLowerCase()));
  const all = (discovered ?? [])
    .filter((s) => !disabledSet.has(s.name.trim().toLowerCase()))
    .map((s) => ({
      name: s.name,
      description: (s.description ?? "").replace(/\s+/g, " ").trim(),
      path: s.path,
    }));
  if (!options?.prompt.trim() || options.prompt.trimStart().startsWith("/") || all.length < 2)
    return all;
  try {
    // Shortlist metadata only; all enabled skills remain available to the runtime.
    const terms =
      options.prompt.toLocaleLowerCase().match(/[a-z0-9_-]{2,}|[\p{Script=Han}]{2}/gu) ?? [];
    const candidates = all
      .map((skill, index) => ({
        skill,
        index,
        score: terms.filter((term) =>
          `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(term),
        ).length,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, 40)
      .map(({ skill }) => ({
        name: skill.name.slice(0, 150),
        description: skill.description.slice(0, 600),
      }));
    const { preferredNames } = await decisionApi.skills(options.prompt, candidates);
    return prioritizeEnabledSkills(all, preferredNames, options.required);
  } catch {
    return all;
  }
}

/**
 * Enabled MCP servers reshaped into the SDK's format (keyed by name) with the
 * transport type normalized to stdio/sse/http — see normalizeMcpServerConfig.
 * `targetMcpServer` (a `/server` slash invocation) narrows the roster to that
 * single server; if the name no longer matches an enabled server the full
 * roster is kept rather than silently dropping MCP. Undefined when none.
 */
export async function resolveEnabledMcpServers(
  api: ServerApi,
  targetMcpServer?: string,
): Promise<Record<string, Record<string, unknown>> | undefined> {
  const { servers } = await api.mcp.listServers();
  const map: Record<string, Record<string, unknown>> = Object.create(null);
  for (const server of (servers || []) as Array<{
    name: string;
    type: string;
    config: Record<string, unknown> | null;
    isEnabled: boolean;
  }>) {
    if (!server.isEnabled) continue;
    map[server.name] = normalizeMcpServerConfig(server.type, server.config);
  }
  let mcpServers = Object.keys(map).length > 0 ? map : undefined;
  const target = targetMcpServer?.trim().toLowerCase();
  if (mcpServers && target) {
    const hit = Object.entries(mcpServers).find(([name]) => name.toLowerCase() === target);
    if (hit) {
      const selected: Record<string, Record<string, unknown>> = Object.create(null);
      selected[hit[0]] = hit[1];
      mcpServers = selected;
    }
  }
  return mcpServers;
}

const GLOBAL_SYSTEM_PROMPT_KEY = "chat.systemPrompt";

/**
 * Per-run settings every sidecar turn carries: the global system prompt plus
 * the Tavily key when live search is requested (and not disabled). One resolver
 * for the send / retry / edit / scheduled paths so they cannot drift.
 */
export async function resolveRunSettings(
  api: ServerApi,
  forceWebSearch: boolean,
): Promise<{
  systemPrompt: string | undefined;
  tavilyApiKey: string | undefined;
  deepseekApiKey?: string;
  toolConnection?: ToolConnection;
  nativeSearchConnection?: NativeSearchConnection;
  openRouterSearchConnection?: OpenRouterSearchConnection;
  searchProvider?: "auto" | "tavily" | "deepseek" | "deepseek-native" | "openrouter" | "duckduckgo";
}> {
  let systemPrompt: string | undefined;
  try {
    const { settings } = await api.settings.get([GLOBAL_SYSTEM_PROMPT_KEY]);
    systemPrompt = settings[GLOBAL_SYSTEM_PROMPT_KEY] || undefined;
  } catch {
    systemPrompt = undefined;
  }
  let tavilyApiKey: string | undefined;
  let deepseekApiKey: string | undefined;
  let toolConnection: ToolConnection | undefined;
  let nativeSearchConnection: NativeSearchConnection | undefined;
  let openRouterSearchConnection: OpenRouterSearchConnection | undefined;
  let searchProvider:
    | "auto"
    | "tavily"
    | "deepseek"
    | "deepseek-native"
    | "openrouter"
    | "duckduckgo"
    | undefined;
  if (forceWebSearch) {
    try {
      const { settings } = await api.settings.get([
        "liveSearch.tavilyApiKey",
        "liveSearch.tavilyEnabled",
        "deepseek.toolsApiKey",
        "liveSearch.provider",
        TOOL_RUNTIME_SETTING,
        DEEPSEEK_SEARCH_RUNTIME,
        NATIVE_SEARCH_RUNTIME,
        OPENROUTER_SEARCH_RUNTIME,
        TAVILY_SEARCH_RUNTIME_KEY,
      ]);
      if (settings["liveSearch.tavilyEnabled"] !== "false") {
        tavilyApiKey =
          (Object.hasOwn(settings, TAVILY_SEARCH_RUNTIME_KEY)
            ? settings[TAVILY_SEARCH_RUNTIME_KEY]
            : settings["liveSearch.tavilyApiKey"]) || undefined;
      }
      toolConnection = readDeepSeekSearchRuntime(settings);
      // Modern runtimes receive one bound connection, never a second fallback Key.
      deepseekApiKey =
        Object.hasOwn(settings, DEEPSEEK_SEARCH_RUNTIME) ||
        Object.hasOwn(settings, TOOL_RUNTIME_SETTING)
          ? undefined
          : settings["deepseek.toolsApiKey"] || undefined;
      const provider = settings["liveSearch.provider"];
      if (
        provider === "auto" ||
        provider === "tavily" ||
        provider === "deepseek" ||
        provider === "deepseek-native" ||
        provider === "openrouter" ||
        provider === "duckduckgo"
      )
        searchProvider = provider;
      else if (provider !== undefined) throw new Error("invalid_search_provider");
      if (searchProvider === "deepseek-native")
        nativeSearchConnection = readNativeSearchRuntime(settings);
      if (searchProvider === "openrouter")
        openRouterSearchConnection = readOpenRouterSearchRuntime(settings);
      if (searchProvider === "openrouter") tavilyApiKey = undefined;
      if (searchProvider !== "deepseek") {
        toolConnection = undefined;
        deepseekApiKey = undefined;
      }
    } catch {
      // Unknown tool settings must not silently select a different provider.
      searchProvider = "deepseek";
      tavilyApiKey = undefined;
      deepseekApiKey = undefined;
      toolConnection = undefined;
      nativeSearchConnection = undefined;
      openRouterSearchConnection = undefined;
    }
  }
  return {
    systemPrompt,
    tavilyApiKey,
    ...(deepseekApiKey ? { deepseekApiKey } : {}),
    ...(toolConnection ? { toolConnection } : {}),
    ...(nativeSearchConnection ? { nativeSearchConnection } : {}),
    ...(openRouterSearchConnection ? { openRouterSearchConnection } : {}),
    ...(searchProvider ? { searchProvider } : {}),
  };
}

export interface RunUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** A model option dynamically provided by an ACP agent session. */
export interface AcpAvailableModel {
  id: string;
  name: string;
  description?: string;
}

/**
 * What the caller still has to react to after an event was projected into the
 * chat store. Everything visible (text, tool steps, failure state) is already
 * applied; these carry the side data the store does not own.
 */
export type SidecarEventOutcome =
  | { kind: "handled" }
  | { kind: "usage"; usage: RunUsage }
  | { kind: "acp_models"; models: AcpAvailableModel[] }
  | { kind: "done" }
  | { kind: "error"; message: string };

/**
 * Projects one sidecar stream event onto the assistant message through
 * chatStore.applyStreamEvent — the same interface the server runtime uses, and
 * the same projection whether the message is on screen or in the background
 * cache. Returns what the caller must still handle (usage capture, ACP model
 * list, run end).
 */
export function applySidecarEventToChat(
  assistantMessageId: string,
  event: AgentTaskStreamEvent,
): SidecarEventOutcome {
  const store = useChatStore.getState();
  if (event.type === "execution_event" && event.eventType === "final_text" && event.content) {
    store.applyStreamEvent(assistantMessageId, { type: "delta", content: event.content });
    return { kind: "handled" };
  }
  if (event.type === "execution_event" && event.eventType === "clear_streaming_text") {
    store.applyStreamEvent(assistantMessageId, { type: "clear_streaming_text" });
    return { kind: "handled" };
  }
  if (event.type === "execution_event" && event.eventType === "reasoning" && event.content) {
    store.applyStreamEvent(assistantMessageId, {
      type: "agent_event",
      event: { type: "reasoning", content: event.content },
    });
    return { kind: "handled" };
  }
  if (event.type === "execution_event" && event.eventType === "thinking" && event.content) {
    store.applyStreamEvent(assistantMessageId, {
      type: "agent_event",
      event: { type: "thinking", content: event.content },
    });
    return { kind: "handled" };
  }
  if (event.type === "execution_event" && event.eventType === "text" && event.content) {
    store.applyStreamEvent(assistantMessageId, { type: "delta", content: event.content });
    return { kind: "handled" };
  }
  // ACP dynamic model list — surfaced to the caller so the model picker can
  // show agent-provided models instead of the static channel list.
  if (event.type === "execution_event" && event.eventType === "available_models") {
    const meta = event.metadata as { models?: AcpAvailableModel[] } | undefined;
    if (Array.isArray(meta?.models)) {
      return { kind: "acp_models", models: meta.models };
    }
    return { kind: "handled" };
  }
  // Held for persistence rather than rendered: the bubble shows the token
  // count only after the row is saved, from the stored value.
  if (event.type === "execution_event" && event.eventType === "usage") {
    const meta = event.metadata as Record<string, unknown> | undefined;
    if (!meta) return { kind: "handled" };
    const usage: RunUsage = {
      promptTokens: Number(meta.promptTokens) || 0,
      completionTokens: Number(meta.completionTokens) || 0,
      totalTokens: Number(meta.totalTokens) || 0,
    };
    // ACP usage_update carries context window size and cost — surface them as
    // a context_usage agent event so the run panel can show a live occupancy bar.
    if (meta.contextSize || meta.cost) {
      store.applyStreamEvent(assistantMessageId, {
        type: "agent_event",
        event: {
          type: "context_usage",
          toolInput: {
            used: Number(meta.promptTokens) || 0,
            size: Number(meta.contextSize) || 0,
            cost: meta.cost,
          },
        },
      });
    }
    return { kind: "usage", usage };
  }
  if (
    event.type === "execution_event" &&
    event.eventType !== "final_text" &&
    event.eventType !== "text"
  ) {
    // For ACP-specific event types (tool_call_detail, plan, agent_info), the
    // data lives in metadata rather than toolInput — pass it through as
    // toolInput so applyAgentEventToRun can read it uniformly.
    const useMetadata =
      event.eventType === "tool_call_detail" ||
      event.eventType === "plan" ||
      event.eventType === "agent_info";
    // tool_start / tool_result carry the call id in metadata so the store can
    // merge the early "name only" tool_start with the later one that has input.
    const toolCallId =
      event.eventType === "tool_start" || event.eventType === "tool_result"
        ? (event.metadata as { toolCallId?: string } | undefined)?.toolCallId
        : undefined;
    store.applyStreamEvent(assistantMessageId, {
      type: "agent_event",
      event: {
        type: event.eventType ?? "",
        content: event.content,
        toolName: event.toolName,
        toolInput: useMetadata ? event.metadata : event.toolInput,
        toolCallId,
        searchSource: readSearchExecutionSource(
          (event.metadata as { searchSource?: unknown } | undefined)?.searchSource,
        ),
      },
    });
    return { kind: "handled" };
  }
  if (event.type === "done") {
    store.applyStreamEvent(assistantMessageId, { type: "done", messageId: assistantMessageId });
    return { kind: "done" };
  }
  if (event.type === "error") {
    const message = event.content || getRuntimeUiLabel("localRunError");
    store.applyStreamEvent(assistantMessageId, { type: "error", message });
    return { kind: "error", message };
  }
  return { kind: "handled" };
}

/** Recommendations change order only; explicit recipe requirements stay first. */
export function prioritizeEnabledSkills(
  all: SkillMeta[],
  names: string[] = [],
  requiredNames: string[] = [],
): SkillMeta[] {
  const required = new Set(requiredNames.map((name) => name.toLocaleLowerCase()));
  const preferred = new Set(names.map((name) => name.toLocaleLowerCase()));
  const priority = (skill: SkillMeta) =>
    required.has(skill.name.toLocaleLowerCase())
      ? 2
      : preferred.has(skill.name.toLocaleLowerCase())
        ? 1
        : 0;
  return all
    .map((skill, index) => ({ skill, index }))
    .sort((a, b) => priority(b.skill) - priority(a.skill) || a.index - b.index)
    .map(({ skill }) =>
      preferred.has(skill.name.toLocaleLowerCase()) && !required.has(skill.name.toLocaleLowerCase())
        ? { ...skill, description: `[Suggested for this task] ${skill.description}` }
        : skill,
    );
}
