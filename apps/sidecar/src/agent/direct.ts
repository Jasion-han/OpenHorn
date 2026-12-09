import { execFile } from "node:child_process";
import { mkdir, open as openFile, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  Agent,
  type AgentTool,
  type AgentEvent as PiAgentEvent,
} from "@earendil-works/pi-agent-core";
import {
  type Api,
  type ImageContent,
  type Message,
  type Model,
  streamSimple,
  type TSchema,
  Type,
} from "@earendil-works/pi-ai";
import { resolveContextPolicy } from "shared/context-policy";
import {
  buildTavilyPayload,
  fetchToolService,
  formatNativeSearchResult,
  formatOpenRouterSearchResult,
  formatUntrustedWebSources,
  isNewsQuery,
  normalizeCitations,
  normalizeSearchQuery,
  type PreferredSearchProvider,
  type ResolveWebHostname,
  rerankCitations,
  type SearchCitation,
  searchDeepSeekNative,
  searchDuckDuckGo,
  searchOpenRouter,
  searchToolService,
  selectSearchProvider,
  type TavilyResult,
} from "shared/search";
import { type ToolConnection, toolBaseUrl } from "shared/tool-connection";
import type { AttachmentPart, ModelContextMetadata } from "shared/types";

const effectiveToolConnection = (options: {
  toolConnection?: ToolConnection;
  deepseekApiKey?: string;
}): ToolConnection | undefined =>
  options.toolConnection ??
  (options.deepseekApiKey?.trim()
    ? { kind: "deepseek", baseUrl: toolBaseUrl("deepseek"), apiKey: options.deepseekApiKey }
    : undefined);

export type { PreferredSearchProvider } from "shared/search";
export { isBlockedIpAddress } from "shared/search";

import { readSearchExecutionSource } from "shared/search-settings";
import type { SearchExecutionSource } from "shared/types";
import { modelSupportsVision } from "shared/vision";
import {
  createCheckpointSession,
  ensureCheckpointBackup,
  finalizeCheckpoint,
} from "../checkpoints";
import {
  assertReadPathInsideRoot,
  resolvePathInsideWorkspace,
  resolveWritePathInsideWorkspace,
  toWorkspaceRelative,
  writeFileNoFollow,
} from "../workspace";
import {
  buildFileContext,
  getImageAttachments,
  imageFallbackText,
  imageUnsupportedFormatText,
  partitionImagesByFormat,
} from "./attachments";
import { sanitizeChildEnv } from "./childEnv";
import { compactDirectMessagesSync } from "./compaction";
import { buildHistoryMessages, type HistoryMessage } from "./context";
import { assertAgentContext, boundAgentHistory } from "./contextPolicy";
import { type AgentEvent, buildUsageEvent, toCount } from "./events";
import { type HooksConfig, loadHooksConfig, runPostToolHooks, runPreToolHooks } from "./hooks";
import { buildIntentContext } from "./intent-context";
import { applyMcpSearchPolicy } from "./mcp-search-policy";
import { capMcpTools, connectMcpTools, truncateToolOutput } from "./mcp-tools";
import { fetchPublicPage, readDirectPageBody } from "./public-page-fetch";
import { runShellCommand } from "./shell";
import { buildSkillsPromptSection, type MaterializedSkill } from "./skills";
import { runDirectSubagent } from "./subagent";
import { buildAgentSystemPrompt, buildReActBehaviorSection } from "./system-prompt";

export type RunDirectAgentInput = {
  apiKey: string;
  baseUrl?: string;
  /**
   * Channel protocol. Decides which wire API the model speaks. Absent or
   * "openai" means OpenAI-compatible completions; "google" switches to
   * Gemini's generative-language API. Without this, google channels were
   * silently driven as openai-completions and every request failed.
   */
  protocol?: string;
  model: string;
  contextWindow?: number | null;
  contextMetadata?: ModelContextMetadata | null;
  prompt: string;
  cwd: string;
  abortController: AbortController;
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  permissionMode?: "default" | "full-access";
  systemPrompt?: string;
  webSearchEnabled?: boolean;
  tavilyApiKey?: string;
  deepseekApiKey?: string;
  toolConnection?: import("shared/tool-connection").ToolConnection;
  nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
  openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
  searchProvider?: PreferredSearchProvider;
  /** Enabled MCP servers keyed by name (`{ type, command/url, args, env }`). */
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Explicit /server invocation; ordinary searches use the configured product source. */
  targetMcpServer?: string;
  attachments?: AttachmentPart[];
  checkpoint?: import("../checkpoints").CheckpointSession;
  /** Enabled skills materialized to the workspace; read on demand via `read_file`. */
  skills?: MaterializedSkill[];
  /** Per-run token budget. When cumulative tokens exceed this limit the agent is aborted. */
  tokenBudgetPerRun?: number;
  requestApproval?: (input: {
    toolName: string;
    toolInput: Record<string, unknown>;
    reason: string;
  }) => Promise<boolean>;
  onEvent: (event: AgentEvent) => void;
  onCheckpointReady?: () => void;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum number of agent turns before forced stop (prevents infinite loops). */
const MAX_TURNS = 30;

/** Max characters returned from a single tool output for bash/read/grep etc. */
const MAX_READ_CHARS = 50_000;
const MAX_GREP_CHARS = 10_000;
const MAX_LIST_DIR_ENTRIES = 1_000;
const BASH_MAX_BUFFER = 1024 * 1024;
const BASH_TIMEOUT_MS = 30_000;
const SUBPROCESS_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// SSRF guard (web_fetch)
// ---------------------------------------------------------------------------

/** Max redirect hops re-validated for web_fetch before giving up. */
const WEB_FETCH_MAX_HOPS = 5;

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

export interface ExecuteToolOptions {
  resolvePublicHostname?: ResolveWebHostname;
  onSearchSource?: (source: SearchExecutionSource) => void;
  signal?: AbortSignal;
  permissionMode?: "default" | "full-access";
  tavilyApiKey?: string;
  deepseekApiKey?: string;
  toolConnection?: import("shared/tool-connection").ToolConnection;
  nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
  openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
  searchProvider?: PreferredSearchProvider;
  webSearchEnabled?: boolean;
  fetchImpl?: WebSearchFetchFn;
  resolveHostname?: ResolveWebHostname;
  timeoutMs?: number;
  /**
   * Extra roots that READ tools may reach outside the workspace — the enabled
   * skills' real folders. The system prompt tells the model to read each
   * skill's SKILL.md by absolute path; without this list every such read was
   * rejected as an escape, making Agent Skills unusable on this runtime.
   * Write/edit stay strictly workspace-bounded. Mirrors claude.ts.
   */
  readAllowRoots?: string[];
  checkpoint?: import("../checkpoints").CheckpointSession;
  hooksConfig?: HooksConfig;
  requestApproval?: (input: {
    toolName: string;
    toolInput: Record<string, unknown>;
    reason: string;
  }) => Promise<boolean>;
}

/**
 * Resolves a model-supplied path for a *read* operation, keeping it inside the
 * workspace (`cwd` is the canonicalized workspace root — see index.ts). Models
 * frequently emit absolute paths that happen to live inside the workspace, so we
 * normalise via `toWorkspaceRelative` first, then apply the lexical boundary
 * check. Throws on `..`/absolute/escape; callers turn the throw into a tool-error
 * string rather than crashing the agent. Mirrors claude.ts `checkSdkFsToolPath`.
 */
async function resolveReadPathInWorkspace(
  cwd: string,
  filePath: string,
  readAllowRoots: string[] = [],
): Promise<string> {
  // Skills live outside the workspace and are read in place by absolute path.
  // Check them first, verifying realpath so symlinks inside skills cannot escape.
  if (readAllowRoots.length > 0) {
    const abs = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(cwd, filePath);
    for (const root of readAllowRoots) {
      const r = path.resolve(root);
      if (abs === r || abs.startsWith(`${r}${path.sep}`)) {
        await assertReadPathInsideRoot({ rootDir: r, candidatePath: abs });
        return abs;
      }
    }
  }
  const relative = toWorkspaceRelative(cwd, filePath);
  const lexical = resolvePathInsideWorkspace({ workspaceRoot: cwd, targetPath: relative });
  await assertReadPathInsideRoot({ rootDir: cwd, candidatePath: lexical });
  return lexical;
}

/**
 * Resolves a model-supplied path for a *write* operation. Adds the
 * realpath-of-ancestor check so a symlink planted inside the workspace can't be
 * used to escape on first write.
 */
function resolveWritePathInWorkspace(cwd: string, filePath: string): Promise<string> {
  const relative = toWorkspaceRelative(cwd, filePath);
  return resolveWritePathInsideWorkspace({ workspaceRoot: cwd, targetPath: relative });
}

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  options?: ExecuteToolOptions,
): Promise<string> {
  if (options?.signal?.aborted) return "Command cancelled";
  if (name === "bash") {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) return "Error: command is empty";

    // Risk-based approval for bash commands in default permission mode
    if (options?.permissionMode !== "full-access") {
      const { classifyBashCommandRisk } = await import("../shell-risk");
      const risk = classifyBashCommandRisk(command);
      if (risk.level !== "allow") {
        if (!options?.requestApproval) {
          return "Error: Command requires user approval";
        }
        const allowed = await options.requestApproval({
          toolName: "bash",
          toolInput: { command },
          reason: risk.reason || "This command may be dangerous",
        });
        if (!allowed) return "Command rejected by user";
      }
    }
    if (options?.signal?.aborted) return "Command cancelled";

    const shellOutput = await runShellCommand(command, cwd, {
      signal: options?.signal,
      timeoutMs: BASH_TIMEOUT_MS,
      maxBuffer: BASH_MAX_BUFFER,
    });
    return truncateToolOutput(shellOutput);
  }

  if (name === "read_file") {
    const filePath = typeof input.path === "string" ? input.path.trim() : "";
    if (!filePath) return "Error: path is required";
    try {
      const resolved = await resolveReadPathInWorkspace(cwd, filePath, options?.readAllowRoots);
      // Bounded read: read at most MAX_READ_CHARS * 4 + 4 bytes so reading a
      // huge log/data file never allocates hundreds of MB of RAM.
      const maxBytes = MAX_READ_CHARS * 4 + 4;
      const fh = await openFile(resolved, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
        const content = buf.subarray(0, bytesRead).toString("utf-8");
        const hitByteCap = bytesRead === maxBytes;
        return content.length > MAX_READ_CHARS || hitByteCap
          ? `${content.slice(0, MAX_READ_CHARS)}\n...(truncated)`
          : content;
      } finally {
        await fh.close();
      }
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "read failed"}`;
    }
  }

  if (name === "list_dir") {
    const dirPath = typeof input.path === "string" ? input.path.trim() || "." : ".";
    try {
      const resolved = await resolveReadPathInWorkspace(cwd, dirPath);
      const entries = await readdir(resolved, { withFileTypes: true });
      const lines = entries
        .slice(0, MAX_LIST_DIR_ENTRIES)
        .map((e) => `${e.isDirectory() ? "\u{1F4C1}" : "\u{1F4C4}"} ${e.name}`);
      if (entries.length > MAX_LIST_DIR_ENTRIES) {
        lines.push(`...(${entries.length - MAX_LIST_DIR_ENTRIES} more entries omitted)`);
      }
      return lines.join("\n");
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "list failed"}`;
    }
  }

  if (name === "write_file") {
    const filePath = typeof input.path === "string" ? input.path.trim() : "";
    if (!filePath) return "Error: path is required";
    const content = typeof input.content === "string" ? input.content : "";
    try {
      if (options?.checkpoint) {
        const relative = toWorkspaceRelative(options.checkpoint.workspaceRoot, filePath);
        await ensureCheckpointBackup(options.checkpoint, relative).catch(() => {});
      }
      const resolved = await resolveWritePathInWorkspace(cwd, filePath);
      await mkdir(path.dirname(resolved), { recursive: true });
      if (options?.signal?.aborted) return "Command cancelled";
      await writeFileNoFollow(resolved, content);
      return `File written: ${filePath}`;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "write failed"}`;
    }
  }

  if (name === "edit_file") {
    const filePath = typeof input.path === "string" ? input.path.trim() : "";
    if (!filePath) return "Error: path is required";
    const oldStr = typeof input.old_string === "string" ? input.old_string : "";
    const newStr = typeof input.new_string === "string" ? input.new_string : "";
    if (!oldStr) return "Error: old_string must not be empty";
    try {
      const resolved = await resolveWritePathInWorkspace(cwd, filePath);
      const content = await readFile(resolved, "utf-8");
      if (!content.includes(oldStr)) return "Error: old_string not found in file";
      if (options?.checkpoint) {
        const relative = toWorkspaceRelative(options.checkpoint.workspaceRoot, filePath);
        await ensureCheckpointBackup(options.checkpoint, relative).catch(() => {});
      }
      const updated = content.replace(oldStr, () => newStr);
      if (options?.signal?.aborted) return "Command cancelled";
      await writeFileNoFollow(resolved, updated);
      return `File edited: ${filePath}`;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "edit failed"}`;
    }
  }

  if (name === "grep") {
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    if (!pattern) return "Error: pattern is required";
    const searchPath = (typeof input.path === "string" && input.path) || ".";
    const include = typeof input.include === "string" ? input.include : "";
    // Keep the search path inside the workspace before handing it to a
    // subprocess (execFile gets no boundary check on its own — an absolute or
    // `..` path would escape). Turn an escape into a tool-error like the fs tools.
    let resolvedSearchPath: string;
    try {
      resolvedSearchPath = await resolveReadPathInWorkspace(cwd, searchPath);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "invalid path"}`;
    }
    const execOpts = {
      cwd,
      timeout: SUBPROCESS_TIMEOUT_MS,
      maxBuffer: BASH_MAX_BUFFER,
      signal: options?.signal,
      env: sanitizeChildEnv(process.env),
    };
    const runGrepFallback = () =>
      new Promise<string>((resolve) => {
        const fallbackArgs = [
          "-rnI",
          "--exclude-dir=node_modules",
          "--exclude-dir=.git",
          "--exclude-dir=target",
          "--exclude-dir=dist",
          "--exclude-dir=.next",
          "--exclude-dir=build",
          "--exclude-dir=.venv",
        ];
        if (include) fallbackArgs.push(`--include=${include}`);
        fallbackArgs.push("--", pattern, resolvedSearchPath);
        execFile("grep", fallbackArgs, execOpts, (err, stdout) => {
          const out = (stdout || "").trim();
          if (out) {
            resolve(
              out.length > MAX_GREP_CHARS ? `${out.slice(0, MAX_GREP_CHARS)}\n...(truncated)` : out,
            );
            return;
          }
          const code = (err as { code?: unknown; killed?: boolean } | null)?.code;
          if ((err as { killed?: boolean } | null)?.killed) {
            resolve("Error: grep timed out (try narrowing the search path or include filter)");
          } else if (err && code !== 1) {
            resolve(`Error: ${err.message}`);
          } else {
            resolve("No matches found");
          }
        });
      });

    // Prefer ripgrep (`rg`): multi-threaded, respects .gitignore, skips binaries
    // and heavy build/vendor dirs (10x-100x faster on monorepos). Falls back to
    // pruned POSIX `grep -rnI` when `rg` is unavailable.
    return new Promise((resolve) => {
      const rgArgs = [
        "--no-heading",
        "--line-number",
        "--color=never",
        "--max-count=500",
        "--max-filesize=2M",
        "--glob=!node_modules/**",
        "--glob=!.git/**",
        "--glob=!target/**",
        "--glob=!dist/**",
      ];
      if (include) rgArgs.push("--glob", include);
      rgArgs.push("--", pattern, resolvedSearchPath);
      execFile("rg", rgArgs, execOpts, (err, stdout) => {
        const code = (err as { code?: unknown; killed?: boolean } | null)?.code;
        if (code === "ENOENT") {
          void runGrepFallback().then(resolve);
          return;
        }
        const out = (stdout || "").trim();
        if (out) {
          resolve(
            out.length > MAX_GREP_CHARS ? `${out.slice(0, MAX_GREP_CHARS)}\n...(truncated)` : out,
          );
          return;
        }
        if ((err as { killed?: boolean } | null)?.killed) {
          resolve("Error: search timed out (try narrowing the search path or include filter)");
        } else if (err && code !== 1) {
          // Regex syntax error or unsupported flag in rg — fall back to grep
          void runGrepFallback().then(resolve);
        } else {
          resolve("No matches found");
        }
      });
    });
  }

  if (name === "glob") {
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    if (!pattern) return "Error: pattern is required";
    const namePattern = pattern.includes("/") ? path.basename(pattern) : pattern;
    // Strip "**" segments from dir -- `find` already recurses; "**" is shell glob
    // syntax that find would treat as a literal directory name.
    const rawDir = pattern.includes("/") ? path.dirname(pattern) : ".";
    const dirPattern =
      rawDir
        .split("/")
        .filter((seg) => seg !== "**")
        .join("/") || ".";
    // Only the base directory must be workspace-bounded; the glob wildcard
    // (namePattern) is unaffected. Reject an absolute/`..` base before spawning.
    let resolvedDir: string;
    try {
      resolvedDir = await resolveReadPathInWorkspace(cwd, dirPattern);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : "invalid path"}`;
    }
    // Use `-prune` so `find` never descends into node_modules/.git/target/dist
    // (10x-100x faster than `-not -path` which still traverses every child file).
    const args = [
      resolvedDir,
      "(",
      "-name",
      "node_modules",
      "-o",
      "-name",
      ".git",
      "-o",
      "-name",
      "target",
      "-o",
      "-name",
      "dist",
      "-o",
      "-name",
      ".next",
      "-o",
      "-name",
      "build",
      "-o",
      "-name",
      ".venv",
      ")",
      "-prune",
      "-o",
      "-name",
      namePattern,
      "-print",
    ];
    return new Promise((resolve) => {
      execFile(
        "find",
        args,
        {
          cwd,
          timeout: SUBPROCESS_TIMEOUT_MS,
          maxBuffer: BASH_MAX_BUFFER,
          signal: options?.signal,
          env: sanitizeChildEnv(process.env),
        },
        (err, stdout) => {
          const out = (stdout || "").trim();
          if (out) {
            // Sort and limit results (replaces piped `| sort | head -200`)
            const lines = out.split("\n").sort();
            resolve(lines.slice(0, 200).join("\n"));
          } else if ((err as { killed?: boolean } | null)?.killed) {
            resolve("Error: glob timed out (try a narrower directory prefix)");
          } else {
            resolve("No matches found");
          }
        },
      );
    });
  }

  if (name === "web_search") {
    const query = typeof input.query === "string" ? input.query : "";
    if (options?.webSearchEnabled !== true) return "Error: web access is disabled";
    return runWebSearch(query, options);
  }

  if (name === "web_fetch") {
    if (options?.webSearchEnabled !== true) return "Error: web access is disabled";
    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!url) return "Error: url is required";

    const toolConnection =
      options.searchProvider === "openrouter" ? undefined : effectiveToolConnection(options);
    if (options.searchProvider === "deepseek" && toolConnection?.kind === "openrouter") {
      return "Fetch error: this connection does not expose DeepSeek tools. Another provider cannot replace the requested source.";
    }
    if (options.searchProvider === "deepseek" && !toolConnection) {
      return "Fetch error: not_configured. Page content was not read.";
    }
    if (toolConnection) {
      try {
        const page = await fetchToolService(url, {
          connection: toolConnection,
          fetchImpl: options.fetchImpl,
          resolveHostname: options.resolveHostname,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        });
        return formatUntrustedWebSources([page]);
      } catch (error) {
        return `Fetch error: ${error instanceof Error ? error.message : "failed"}. Page content was not read.`;
      }
    }
    try {
      const signal = options.signal
        ? AbortSignal.any([
            options.signal,
            AbortSignal.timeout(options.timeoutMs ?? SUBPROCESS_TIMEOUT_MS),
          ])
        : AbortSignal.timeout(options.timeoutMs ?? SUBPROCESS_TIMEOUT_MS);
      // Follow redirects manually so each hop is re-validated against the SSRF
      // guard — a public URL that 30x-redirects to 169.254.169.254 or localhost
      // must not slip through.
      let currentUrl = url;
      let resp: Response | undefined;
      for (let hop = 0; hop < WEB_FETCH_MAX_HOPS; hop++) {
        signal.throwIfAborted();
        resp = await fetchPublicPage(currentUrl, {
          signal,
          resolveHostname: options.resolveHostname,
          resolvePublicHostname: options.resolvePublicHostname,
          fetchImpl: options.fetchImpl,
        });
        if (resp.status < 300 || resp.status >= 400) break;
        const location = resp.headers.get("location");
        if (!location) break;
        void resp.body?.cancel().catch(() => {});
        currentUrl = new URL(location, currentUrl).toString();
        resp = undefined;
      }
      if (!resp) return "Error: too many redirects";
      if (!resp.ok) return `Error: HTTP ${resp.status} ${resp.statusText}`;
      const contentType = (resp.headers.get("content-type") || "").toLowerCase();
      const plainText =
        contentType.includes("text/plain") ||
        contentType.includes("text/markdown") ||
        contentType.includes("text/x-markdown") ||
        contentType.includes("application/json");
      if (!contentType.includes("text/html") && !plainText) {
        return `Error: unsupported content type: ${contentType}`;
      }
      const html = await readDirectPageBody(resp, signal);
      const formatPage = (content: string) =>
        formatUntrustedWebSources([
          {
            title: currentUrl,
            url: currentUrl,
            content: content.slice(0, MAX_READ_CHARS),
          },
        ]);
      if (plainText) {
        return formatPage(html);
      }
      // HTML -> Markdown via turndown
      const TurndownService = (await import("turndown")).default;
      const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
      td.remove(["script", "style", "nav", "footer", "header", "aside", "iframe", "noscript"]);
      const md = td.turndown(html);
      // A client-rendered documentation shell is not the requested page text.
      // Try one real Markdown representation at the final origin, then fail honestly.
      if (
        md.trim().length < 160 &&
        /<script\b/i.test(html) &&
        /<(?:app-root|[a-z][\w-]*-app)\b|\bid=["'](?:root|app|__next)["']/i.test(html)
      ) {
        const target = new URL(currentUrl);
        if (!new URL(url).pathname.endsWith(".md") && !target.pathname.endsWith(".md")) {
          target.pathname = `${target.pathname.replace(/\/$/, "")}.md`;
          return executeTool("web_fetch", { url: target.href }, cwd, { ...options, signal });
        }
        return "Fetch error: page_requires_javascript. Original page content was not read.";
      }
      return formatPage(md);
    } catch (err) {
      return `Fetch error: ${err instanceof Error ? err.message : "failed"}`;
    }
  }

  return `Unknown tool: ${name}`;
}

// ---------------------------------------------------------------------------
// Web search (provider-agnostic core shared with the server)
// ---------------------------------------------------------------------------

type WebSearchFetchFn = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

export interface WebSearchOptions {
  onSearchSource?: (source: SearchExecutionSource) => void;
  /** Dedicated provider keys; auto keeps the legacy Tavily → DuckDuckGo order. */
  tavilyApiKey?: string;
  deepseekApiKey?: string;
  toolConnection?: import("shared/tool-connection").ToolConnection;
  nativeSearchConnection?: import("shared/deepseek-native-search").NativeSearchConnection;
  openRouterSearchConnection?: import("shared/openrouter-search").OpenRouterSearchConnection;
  searchProvider?: PreferredSearchProvider;
  signal?: AbortSignal;
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchImpl?: WebSearchFetchFn;
  /** Clock override for deterministic re-ranking in tests. */
  now?: () => number;
  /** Sleep hook (ms) — overridable in tests to avoid real DDG backoff delays. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  resolveHostname?: ResolveWebHostname;
}

/** Format normalized citations into the sidecar's plain-text tool output. */
function formatSearchResults(citations: SearchCitation[], answer?: string): string {
  if (!citations.length) return "No results found.";
  return [
    formatUntrustedWebSources(citations),
    answer?.trim() ? `Untrusted provider summary (JSON): ${JSON.stringify(answer.trim())}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Tavily branch. Returns the formatted string on success, or null on any
 * failure (non-2xx / timeout / no results) so the caller can degrade to DDG.
 */
async function tavilyWebSearch(
  query: string,
  apiKey: string,
  options: WebSearchOptions,
): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const payload = buildTavilyPayload(query, { route: "web_search", includeAnswer: true });
  try {
    const resp = await fetchImpl("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Sidecar keeps Tavily's legacy body-based auth (`api_key`).
      body: JSON.stringify({ api_key: apiKey, ...payload }),
      signal: options.signal
        ? AbortSignal.any([
            options.signal,
            AbortSignal.timeout(options.timeoutMs ?? SUBPROCESS_TIMEOUT_MS),
          ])
        : AbortSignal.timeout(options.timeoutMs ?? SUBPROCESS_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    options.signal?.throwIfAborted();
    const data = (await resp.json()) as { answer?: string; results?: TavilyResult[] };
    const citations = rerankCitations(
      normalizeCitations(data.results),
      isNewsQuery(query),
      options.now,
    );
    if (citations.length === 0) return null;
    return formatSearchResults(citations, data.answer);
  } catch {
    return null;
  }
}

/** DuckDuckGo branch (keyless default / Tavily fallback). */
async function duckDuckGoWebSearch(query: string, options: WebSearchOptions): Promise<string> {
  const rawCitations = await searchDuckDuckGo(normalizeSearchQuery(query), {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    now: options.now,
    sleep: options.sleep,
    signal: options.signal,
  });
  if (rawCitations.length === 0) return "No results found.";
  const citations = rerankCitations(rawCitations, isNewsQuery(query), options.now);
  return formatSearchResults(citations);
}

/**
 * Explicit DeepSeek requires its dedicated key and returns honest failure.
 * Auto preserves legacy Tavily → DuckDuckGo; DeepSeek is never selected implicitly.
 */
export function initialSearchSource(options: WebSearchOptions): SearchExecutionSource | undefined {
  const selected = selectSearchProvider({
    ...options,
    deepseekApiKey: effectiveToolConnection(options)?.apiKey,
    nativeSearchApiKey: options.nativeSearchConnection?.apiKey,
    openRouterSearchApiKey: options.openRouterSearchConnection?.apiKey,
  });
  return selected.provider === "none" ? undefined : { provider: selected.provider };
}

export async function runWebSearch(query: string, options: WebSearchOptions = {}): Promise<string> {
  const trimmed = query.trim();
  if (!trimmed) return "Error: query is required";

  if (options.signal?.aborted) return "Error: web search aborted";
  const toolConnection = effectiveToolConnection(options);
  const selected = selectSearchProvider({
    ...options,
    deepseekApiKey: toolConnection?.apiKey,
    nativeSearchApiKey: options.nativeSearchConnection?.apiKey,
    openRouterSearchApiKey: options.openRouterSearchConnection?.apiKey,
  });
  if (selected.provider === "none")
    return `Error: ${selected.reason}. Web search was not performed.`;
  options.onSearchSource?.({ provider: selected.provider });
  if (selected.provider === "openrouter") {
    try {
      if (!options.openRouterSearchConnection) throw new Error("not_configured");
      return formatOpenRouterSearchResult(
        await searchOpenRouter(trimmed, {
          connection: options.openRouterSearchConnection,
          fetchImpl: options.fetchImpl,
          resolveHostname: options.resolveHostname,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        }),
      );
    } catch {
      return "Search error: OpenRouter retrieval failed. Do not claim a search or substitute another search engine.";
    }
  }
  if (selected.provider === "deepseek-native") {
    try {
      if (!options.nativeSearchConnection) throw new Error("not_configured");
      return formatNativeSearchResult(
        await searchDeepSeekNative(normalizeSearchQuery(trimmed), {
          connection: options.nativeSearchConnection,
          fetchImpl: options.fetchImpl,
          resolveHostname: options.resolveHostname,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        }),
      );
    } catch (error) {
      return `Search error: ${error instanceof Error ? error.message : "failed"}. Native retrieval failed; do not claim a search or substitute another search engine.`;
    }
  }
  if (selected.provider === "deepseek") {
    try {
      if (!toolConnection) throw new Error("not_configured");
      if (toolConnection.kind !== "deepseek") throw new Error("deepseek_search_source_required");
      const citations = await searchToolService(normalizeSearchQuery(trimmed), {
        connection: toolConnection,
        resolveHostname: options.resolveHostname,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
      return formatSearchResults(rerankCitations(citations, isNewsQuery(trimmed), options.now));
    } catch (error) {
      return `Search error: ${error instanceof Error ? error.message : "failed"}. The configured route must expose DeepSeek Search; do not substitute another search engine or claim you searched the web.`;
    }
  }
  if (selected.provider === "tavily") {
    const result = await tavilyWebSearch(trimmed, selected.apiKey, options);
    if (result !== null) return result;
    if (options.signal?.aborted) return "Error: web search aborted";
    options.onSearchSource?.({ provider: "duckduckgo", fallbackFrom: "tavily" });
  }
  return duckDuckGoWebSearch(trimmed, options);
}

// ---------------------------------------------------------------------------
// AgentTool definitions (typebox schemas wrapping executeTool)
// ---------------------------------------------------------------------------

function makeAgentTool<T extends TSchema>(
  name: string,
  label: string,
  description: string,
  parameters: T,
  cwd: string,
  options?: ExecuteToolOptions,
): AgentTool<T> {
  return {
    name,
    label,
    description,
    parameters,
    execute: async (_toolCallId, params, signal) => {
      const toolInput = (params ?? {}) as Record<string, unknown>;
      if (options?.hooksConfig) {
        const preHook = await runPreToolHooks({
          config: options.hooksConfig,
          toolName: name,
          toolInput,
          cwd,
          signal,
        });
        if (preHook.blocked) {
          return {
            content: [{ type: "text", text: preHook.reason || "Blocked by PreToolUse hook" }],
            details: undefined,
          };
        }
      }
      let searchSource: SearchExecutionSource | undefined;
      let result = await executeTool(name, toolInput, cwd, {
        ...options,
        signal,
        onSearchSource: (source) => {
          searchSource = source;
          options?.onSearchSource?.(source);
        },
      });
      if (options?.hooksConfig) {
        const postHook = await runPostToolHooks({
          config: options.hooksConfig,
          toolName: name,
          toolInput,
          toolResult: result,
          cwd,
          signal,
        });
        if (postHook.additionalContext) {
          result = `${result}\n\n[Hook note]\n${postHook.additionalContext}`;
        }
      }
      return {
        content: [{ type: "text", text: result }],
        details: searchSource ? { searchSource } : undefined,
      };
    },
  };
}

interface BuildToolsOptions extends ExecuteToolOptions {
  webSearchEnabled?: boolean;
}

export function buildTools(cwd: string, options?: BuildToolsOptions): AgentTool<TSchema>[] {
  const tools: AgentTool<TSchema>[] = [
    makeAgentTool(
      "bash",
      "Bash",
      "Run a shell command and return its output.",
      Type.Object({
        command: Type.String({ description: "The shell command to execute" }),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "read_file",
      "Read File",
      "Read the contents of a file at the given path (relative to cwd).",
      Type.Object({
        path: Type.String({ description: "File path relative to workspace root" }),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "list_dir",
      "List Directory",
      "List files and directories at the given path.",
      Type.Object({
        path: Type.String({
          description: "Directory path relative to workspace root, use '.' for root",
        }),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "write_file",
      "Write File",
      "Create or overwrite a file with the given content.",
      Type.Object({
        path: Type.String({ description: "File path relative to workspace root" }),
        content: Type.String({ description: "The content to write" }),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "edit_file",
      "Edit File",
      "Edit a file by replacing the first occurrence of an exact string match. Use this for precise modifications. If the string appears multiple times, only the first match is replaced.",
      Type.Object({
        path: Type.String({ description: "File path relative to workspace root" }),
        old_string: Type.String({ description: "The exact string to find and replace" }),
        new_string: Type.String({ description: "The replacement string" }),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "grep",
      "Grep",
      "Search for a text pattern in files. Returns matching lines with file paths and line numbers.",
      Type.Object({
        pattern: Type.String({ description: "Search pattern (literal string or regex)" }),
        path: Type.Optional(
          Type.String({
            description:
              "Directory or file to search in, relative to workspace root. Defaults to '.'",
          }),
        ),
        include: Type.Optional(
          Type.String({ description: "File glob pattern to filter, e.g. '*.ts' or '*.py'" }),
        ),
      }),
      cwd,
      options,
    ),
    makeAgentTool(
      "glob",
      "Glob",
      "Find files matching a glob pattern. Returns a list of matching file paths.",
      Type.Object({
        pattern: Type.String({ description: "Glob pattern, e.g. '**/*.ts', 'src/**/*.json'" }),
      }),
      cwd,
      options,
    ),
  ];

  // Web tools require explicit per-run network consent.
  if (options?.webSearchEnabled === true) {
    tools.push(
      makeAgentTool(
        "web_search",
        "Web Search",
        "Search the web using the user's selected OpenHorn search connection. Use this for current or real-time information; do not substitute another search backend.",
        Type.Object({
          query: Type.String({ description: "The search query" }),
        }),
        cwd,
        options,
      ),
      makeAgentTool(
        "web_fetch",
        "Web Fetch",
        "Fetch a web page and return its content as Markdown. Use this to read documentation, articles, or any web content.",
        Type.Object({
          url: Type.String({ description: "The URL to fetch" }),
        }),
        cwd,
        options,
      ),
    );
  }

  return tools;
}

// ---------------------------------------------------------------------------
// Model construction helpers
// ---------------------------------------------------------------------------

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

/** Exported for tests: picks the wire API from the channel protocol. */
export function buildModel(input: RunDirectAgentInput, supportsVision: boolean): Model<Api> {
  // Only advertise image input when the model is vision-capable; otherwise the
  // provider may reject the request or mis-handle the image modality.
  const policy = resolveContextPolicy({ ...input, mode: "agent" });
  const modelInput: ("text" | "image")[] = supportsVision ? ["text", "image"] : ["text"];
  const useCodexResponses = isChatGptOAuthToken(input.apiKey);
  if (useCodexResponses) {
    return {
      id: input.model,
      name: input.model,
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://api.openai.com/v1",
      reasoning: false,
      input: modelInput,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: policy.contextWindow,
      maxTokens: policy.maxOutputTokens,
    };
  }
  if (input.protocol === "google") {
    return {
      id: input.model,
      name: input.model,
      api: "google-generative-ai",
      provider: "google",
      baseUrl: (input.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(
        /\/$/,
        "",
      ),
      reasoning: false,
      input: modelInput,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: policy.contextWindow,
      maxTokens: policy.maxOutputTokens,
    };
  }
  const baseUrl = (input.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    id: input.model,
    name: input.model,
    api: "openai-completions",
    provider: "openai",
    baseUrl,
    reasoning: false,
    input: modelInput,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: policy.contextWindow,
    maxTokens: policy.maxOutputTokens,
  };
}

/**
 * Converts normalized history into pi transcript messages for
 * `initialState.messages`. Assistant turns are synthesized as completed
 * (`stopReason: "stop"`) text replies attributed to the current model, so pi's
 * message transform replays them as plain assistant text; usage is zeroed
 * because these turns were already billed. Exported for tests.
 */
export function toPiHistoryMessages(history: HistoryMessage[], model: Model<Api>): Message[] {
  return history.map((m, i): Message => {
    const timestamp = Date.now() - (history.length - i);
    if (m.role === "user") return { role: "user", content: m.content, timestamp };
    return {
      role: "assistant",
      content: [{ type: "text", text: m.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp,
    };
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function runDirectAgent(input: RunDirectAgentInput): Promise<void> {
  if (input.abortController.signal.aborted) {
    input.onEvent({ type: "done" });
    return;
  }
  const images = getImageAttachments(input.attachments);
  const supportsVision = modelSupportsVision(input.model);
  const { injectable, unsupported } = supportsVision
    ? partitionImagesByFormat(images)
    : { injectable: [], unsupported: [] };
  const useVisionImages = injectable.length > 0;
  const model = buildModel(input, useVisionImages);
  const checkpoint = input.checkpoint ?? (await createCheckpointSession(input.cwd));
  const hooksConfig = await loadHooksConfig(input.cwd);
  const readAllowRoots = (input.skills ?? []).map((skill) => skill.skillDir);
  let promptTokens = 0;
  let completionTokens = 0;
  let tools = buildTools(input.cwd, {
    permissionMode: input.permissionMode,
    tavilyApiKey: input.tavilyApiKey,
    deepseekApiKey: input.deepseekApiKey,
    toolConnection: input.toolConnection,
    nativeSearchConnection: input.nativeSearchConnection,
    openRouterSearchConnection: input.openRouterSearchConnection,
    searchProvider: input.searchProvider,
    requestApproval: input.requestApproval,
    webSearchEnabled: input.webSearchEnabled,
    checkpoint,
    readAllowRoots,
    hooksConfig,
  });

  const subagentTool: AgentTool<TSchema> = {
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate a read-only workspace exploration or code-search task to an isolated subagent with its own context window. Returns a concise evidence-backed summary.",
    parameters: Type.Object({
      task: Type.String({ description: "Clear research or codebase inspection task" }),
      context: Type.Optional(
        Type.String({ description: "Optional brief background or constraints" }),
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const toolInput = (params ?? {}) as Record<string, unknown>;
      const preHook = await runPreToolHooks({
        config: hooksConfig,
        toolName: "subagent",
        toolInput,
        cwd: input.cwd,
        signal,
      });
      if (preHook.blocked) {
        return {
          content: [{ type: "text", text: preHook.reason || "Blocked by PreToolUse hook" }],
          details: undefined,
        };
      }
      const task = typeof toolInput.task === "string" ? toolInput.task.trim() : "";
      const subContext = typeof toolInput.context === "string" ? toolInput.context : undefined;
      if (!task) {
        return { content: [{ type: "text", text: "Error: task is required" }], details: undefined };
      }
      const subRes = await runDirectSubagent({
        task,
        context: subContext,
        cwd: input.cwd,
        apiKey: input.apiKey,
        model,
        readAllowRoots,
        signal: signal ?? input.abortController.signal,
        executeReadOnlyTool: (name, args, cwd, opts) => executeTool(name, args, cwd, opts),
      });
      promptTokens += subRes.usage.promptTokens;
      completionTokens += subRes.usage.completionTokens;
      let output = subRes.output;
      const postHook = await runPostToolHooks({
        config: hooksConfig,
        toolName: "subagent",
        toolInput,
        toolResult: output,
        cwd: input.cwd,
        signal,
      });
      if (postHook.additionalContext) {
        output = `${output}\n\n[Hook note]\n${postHook.additionalContext}`;
      }
      return { content: [{ type: "text", text: output }], details: undefined };
    },
  };
  tools = [...tools, subagentTool];

  // Bridge enabled MCP servers into the tool set (best-effort). The Claude SDK
  // path gets MCP natively; here we connect and expose them as agent tools so
  // OpenAI-protocol models get the same capability. capMcpTools keeps the
  // combined tool count under the provider limit (server order wins ties), so
  // an oversized MCP roster degrades loudly instead of failing the request.
  let mcpCleanup: (() => Promise<void>) | null = null;
  if (input.mcpServers && Object.keys(input.mcpServers).length > 0) {
    const connected = await connectMcpTools(input.mcpServers, input.abortController.signal);
    const mcpTools = capMcpTools(
      tools.length,
      applyMcpSearchPolicy(connected.toolsByServer, input),
    );
    if (mcpTools.length > 0) tools = [...tools, ...mcpTools];
    mcpCleanup = connected.cleanup;
  }
  const apiKey = input.apiKey;

  // History is seeded into the agent transcript as real user/assistant
  // messages (see `toPiHistoryMessages`); the current prompt plus attachments
  // stays the final user message sent via `agent.prompt`.
  let effectivePrompt = input.prompt;
  // Inject file attachment text (works for every model regardless of vision).
  const fileContext = buildFileContext(input.attachments);
  if (fileContext) effectivePrompt += fileContext;
  const pageNames = injectable
    .filter((image) => /\[page \d+\]\.jpg$/i.test(image.fileName ?? ""))
    .map((image) => image.fileName);
  if (pageNames.length)
    effectivePrompt += `\nPDF page images, in attachment order: ${JSON.stringify(injectable.map((image, index) => ({ image: index + 1, fileName: image.fileName ?? "image" })))}. Refer to these actual page numbers when describing figures.`;
  // Non-vision models can't receive images: degrade to a textual placeholder.
  // Vision models still degrade images whose format the provider rejects.
  if (!supportsVision && images.length > 0) {
    effectivePrompt += imageFallbackText(images);
  }
  if (unsupported.length > 0) {
    effectivePrompt += imageUnsupportedFormatText(unsupported);
  }

  // Merge product system prompt, user system prompt, and intent context
  const intentResult = await buildIntentContext(input.prompt, {
    webSearchEnabled: input.webSearchEnabled,
  });
  const finalSystemPrompt = [
    buildAgentSystemPrompt({
      cwd: input.cwd,
      permissionMode: input.permissionMode,
      // Same condition `buildTools` uses to register `web_fetch`.
      webFetchAvailable: input.webSearchEnabled === true,
      webSearchTool: input.webSearchEnabled === true ? "web_search" : undefined,
      extra: buildSkillsPromptSection(input.skills ?? [], "read_file"),
    }),
    buildReActBehaviorSection(),
    // Direct-runtime-specific: GPT models tend to fire all available tools in
    // one massive batch. This extra nudge keeps them iterative.
    "After each tool call round, analyze the results before deciding the next action. Do not request all tools at once — execute in small batches so you can inspect intermediate results and adjust your approach.",
    input.systemPrompt,
    intentResult.context,
  ]
    .filter(Boolean)
    .join("\n\n");

  const toolDefinitions = tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  let history: ReturnType<typeof buildHistoryMessages>;
  try {
    history = buildHistoryMessages(
      boundAgentHistory(input, {
        prompt: effectivePrompt,
        systemPrompt: finalSystemPrompt,
        tools: toolDefinitions,
        imageCount: injectable.length,
      }),
      effectivePrompt,
    );
    effectivePrompt = history.prompt;
  } catch (error) {
    await mcpCleanup?.();
    input.onEvent({
      type: "error",
      content: error instanceof Error ? error.message : String(error),
    });
    input.onEvent({ type: "done" });
    return;
  }

  let turnCount = 0;
  // Summed across turns, not read off the last one. An agent loop is many model
  // calls, and pi reports each turn's own counts — reporting only the final turn
  // would bill a ten-step run as a one-step one.
  const directSessionId = `direct-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let agentRef: Agent | null = null;
  const agent = new Agent({
    sessionId: directSessionId,
    initialState: {
      model,
      tools,
      systemPrompt: finalSystemPrompt,
      messages: toPiHistoryMessages(history.messages, model),
    },
    streamFn: (activeModel, context, options) => {
      const compacted = compactDirectMessagesSync(
        input,
        { systemPrompt: context.systemPrompt, tools: toolDefinitions },
        context.messages,
      );
      const effectiveContext = compacted.compacted
        ? { ...context, messages: compacted.messages }
        : context;
      if (compacted.compacted) {
        // Persist compacted messages onto agent state so subsequent turns don't
        // re-compact the uncompacted transcript from scratch (and keep prompt
        // cache prefixes stable).
        if (agentRef) {
          agentRef.state.messages = compacted.messages;
        }
        input.onEvent({
          type: "reasoning",
          content: `[Context compacted: folded ${compacted.droppedCount} earlier messages (${compacted.beforeTokens.toLocaleString()} → ${compacted.afterTokens.toLocaleString()} tokens)]`,
        });
      }
      assertAgentContext(
        input,
        { systemPrompt: effectiveContext.systemPrompt, tools: toolDefinitions },
        effectiveContext.messages,
      );
      return streamSimple(activeModel, effectiveContext, options);
    },
    getApiKey: () => apiKey,
    toolExecution: "parallel",
  });
  agentRef = agent;

  let turnTextBuffer = "";

  // Map pi-agent-core events to our AgentEvent format
  agent.subscribe((event: PiAgentEvent) => {
    switch (event.type) {
      case "turn_end": {
        turnTextBuffer = "";

        turnCount++;
        // pi's `input` has the cache buckets taken OUT of it (see its
        // openai-completions provider: `input = prompt_tokens - cacheRead -
        // cacheWrite`), so they go back in here to make this the whole input the
        // model processed — the same figure the Anthropic path reports.
        if (event.message.role === "assistant") {
          const used = event.message.usage;
          promptTokens +=
            toCount(used?.input) + toCount(used?.cacheRead) + toCount(used?.cacheWrite);
          completionTokens += toCount(used?.output);
        }
        // Token budget guard: abort the run when cumulative token spend
        // exceeds the per-run budget. Checked before MAX_TURNS so the user
        // sees a budget error rather than a generic turn-limit message.
        if (input.tokenBudgetPerRun) {
          const totalSpent = promptTokens + completionTokens;
          if (totalSpent > input.tokenBudgetPerRun) {
            input.onEvent({
              type: "error",
              content: `Token 预算已用尽（已消耗 ${totalSpent.toLocaleString()} tokens，上限 ${input.tokenBudgetPerRun.toLocaleString()} tokens）`,
            });
            agent.abort();
            return;
          }
        }
        if (turnCount >= MAX_TURNS) {
          input.onEvent({
            type: "error",
            content: `Agent stopped: reached maximum of ${MAX_TURNS} turns`,
          });
          agent.abort();
        }
        break;
      }
      case "message_update": {
        // Buffer text deltas instead of immediately emitting. The buffer is
        // flushed as `reasoning` when a tool call follows (intermediate turn)
        // or as `final_text` when the turn ends without tool calls (final turn).
        const ame = event.assistantMessageEvent;
        if (ame.type === "text_delta") {
          turnTextBuffer += ame.delta;
          input.onEvent({ type: "final_text", content: ame.delta });
        } else if (ame.type === "thinking_delta" && ame.delta) {
          input.onEvent({ type: "thinking", content: ame.delta });
        } else if (ame.type === "toolcall_start") {
          // The model has started emitting a tool call. Its arguments JSON may
          // take seconds to stream, so flush the text into reasoning and show
          // the tool row (name only) now; `tool_execution_start` fills in the
          // input on the same row via `toolCallId` once the args are complete.
          const tc = ame.partial.content[ame.contentIndex];
          if (tc && tc.type === "toolCall") {
            if (turnTextBuffer) {
              input.onEvent({ type: "clear_streaming_text" });
              input.onEvent({ type: "reasoning", content: turnTextBuffer });
              turnTextBuffer = "";
            }
            input.onEvent({ type: "tool_start", toolName: tc.name, toolCallId: tc.id });
          }
        }
        break;
      }
      case "tool_execution_start":
        if (turnTextBuffer) {
          input.onEvent({ type: "clear_streaming_text" });
          input.onEvent({ type: "reasoning", content: turnTextBuffer });
          turnTextBuffer = "";
        }
        input.onEvent({
          type: "tool_start",
          toolName: event.toolName,
          toolInput: event.args,
          toolCallId: event.toolCallId,
          ...(event.toolName === "web_search" ? { searchSource: initialSearchSource(input) } : {}),
        });
        break;
      case "tool_execution_end": {
        const resultContent = event.result?.content;
        let text = "";
        if (Array.isArray(resultContent)) {
          text = resultContent
            .filter((c: { type: string }) => c.type === "text")
            .map((c: { type: string; text?: string }) => c.text || "")
            .join("\n");
        }
        input.onEvent({
          type: "tool_result",
          content: text.length > 8000 ? `${text.slice(0, 8000)}...` : text,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          ...(event.toolName === "web_search"
            ? { searchSource: readSearchExecutionSource(event.result?.details?.searchSource) }
            : {}),
        });
        break;
      }
      case "agent_end": {
        turnTextBuffer = "";

        // Check if agent ended with an error
        const msgs = event.messages;
        if (msgs.length > 0) {
          const last = msgs[msgs.length - 1];
          if (
            last &&
            "role" in last &&
            last.role === "assistant" &&
            "errorMessage" in last &&
            last.errorMessage
          ) {
            input.onEvent({ type: "error", content: last.errorMessage });
          }
        }
        break;
      }
      default:
        break;
    }
  });

  // Wire up external abort to the agent
  const onAbort = () => agent.abort();
  if (!input.abortController.signal.aborted) {
    input.abortController.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    // Agent.prompt creates its own controller, so aborting the Agent before
    // prompt() does not cancel that future request. Recheck after async setup.
    if (input.abortController.signal.aborted) return;
    if (useVisionImages) {
      const piImages: ImageContent[] = injectable.map((img) => ({
        type: "image",
        data: img.dataBase64,
        mimeType: img.mediaType,
      }));
      await agent.prompt(effectivePrompt, piImages);
    } else {
      await agent.prompt(effectivePrompt);
    }
    await agent.waitForIdle();
  } catch (err) {
    if (!input.abortController.signal.aborted) {
      const msg = err instanceof Error ? err.message : String(err);
      input.onEvent({ type: "error", content: msg });
    }
  } finally {
    input.abortController.signal.removeEventListener("abort", onAbort);
    await mcpCleanup?.();
    if (checkpoint.files.size > 0) {
      try {
        await finalizeCheckpoint(checkpoint);
        input.onCheckpointReady?.();
      } catch {
        // best-effort
      }
    }
    const usage = buildUsageEvent(promptTokens, completionTokens);
    if (usage) input.onEvent(usage);
    input.onEvent({ type: "done" });
  }
}
