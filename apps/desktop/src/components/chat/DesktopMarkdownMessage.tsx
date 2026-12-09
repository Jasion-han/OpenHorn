import { Check, Copy, FileCode2 } from "lucide-react";
import {
  Fragment,
  memo,
  Suspense,
  startTransition,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { captureLocalPathScrollAnchor } from "../../lib/chatScrollAnchor";
import { getDomainBadge } from "../../lib/domainBadge";
import { blockStateKey } from "../../lib/genui/blockState";
import { endsInsideOpenFence, genUiKindOf } from "../../lib/genui/fence";
import { formatLibraryLabel, formatPreviewLabel, getPreviewLabel } from "../../lib/i18n/agent";
import { localPathErrorLabel, parseInlineLocalPath } from "../../lib/localPathReference";
import { remarkCjkStrong } from "../../lib/markdownCjkStrong";
import {
  type LibraryMarkdownCitations,
  remarkLibraryCitations,
} from "../../lib/markdownLibraryCitations";
import { notifyError } from "../../lib/notify";
import { classifyReferenceHref, referenceUrlTransform } from "../../lib/referenceLink";
import { openLocalPath, openWorkspaceFile } from "../../lib/tauriBridge";
import { THEME_MODE_CHANGE_EVENT } from "../../lib/theme";
import { useChatStore } from "../../stores/chatStore";
import { useExternalEditorStore } from "../../stores/externalEditorStore";
import { usePreviewPanelStore } from "../../stores/previewPanelStore";
import { resolveProjectRootForConversation } from "../../stores/projectStore";
import { useSidecarStore } from "../../stores/sidecarStore";
import { DeferredSyntaxCode } from "./DeferredSyntaxCode";
import { DesktopLocalPathLink, LocalPathLinkContext } from "./DesktopLocalPathLink";
import styles from "./desktop-markdown.module.css";
import { HtmlUiBlock } from "./genui/HtmlUiBlock";
import { LazyGenUiBlock } from "./genui/lazy";

const BASE_REMARK_PLUGINS: NonNullable<
  React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
> = [remarkGfm, remarkBreaks, remarkCjkStrong];

const LANGUAGE_META: Record<string, { label: string; syntax: string; accent: string }> = {
  bash: { label: "Bash", syntax: "bash", accent: "#16a34a" },
  css: { label: "CSS", syntax: "css", accent: "#2563eb" },
  html: { label: "HTML", syntax: "html", accent: "#ea580c" },
  javascript: { label: "JavaScript", syntax: "javascript", accent: "#ca8a04" },
  js: { label: "JavaScript", syntax: "javascript", accent: "#ca8a04" },
  json: { label: "JSON", syntax: "json", accent: "#7c3aed" },
  jsx: { label: "React JSX", syntax: "jsx", accent: "#0891b2" },
  markdown: { label: "Markdown", syntax: "markdown", accent: "#475569" },
  md: { label: "Markdown", syntax: "markdown", accent: "#475569" },
  python: { label: "Python", syntax: "python", accent: "#2563eb" },
  py: { label: "Python", syntax: "python", accent: "#2563eb" },
  sh: { label: "Shell", syntax: "bash", accent: "#16a34a" },
  shell: { label: "Shell", syntax: "bash", accent: "#16a34a" },
  ts: { label: "TypeScript", syntax: "typescript", accent: "#2563eb" },
  tsx: { label: "React TSX", syntax: "tsx", accent: "#0891b2" },
  typescript: { label: "TypeScript", syntax: "typescript", accent: "#2563eb" },
  yaml: { label: "YAML", syntax: "yaml", accent: "#db2777" },
  yml: { label: "YAML", syntax: "yaml", accent: "#db2777" },
};

/**
 * Drops a thematic break the answer opens with.
 *
 * Models habitually start a formatted reply with `---`, which renders as a rule
 * immediately under whatever the bubble already draws above the body (the agent
 * panel's divider), reading as two stacked lines. Only a *leading* break is
 * removed; rules between sections are meaningful and stay.
 */
export function stripLeadingThematicBreak(content: string): string {
  return content.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})[ \t]*(?:\r?\n)+/, "");
}

export function getLanguageMeta(language: string | undefined) {
  const normalized = (language || "text").trim().toLowerCase();
  return (
    LANGUAGE_META[normalized] || {
      label: normalized === "text" ? "Plain text" : normalized,
      syntax: normalized,
      accent: "#64748b",
    }
  );
}

// Shared so the plain-text placeholder and the highlighted version keep an
// identical mono font — any drift here would shift text when highlight lands.
const CODE_FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

// The gutter width (minWidth + paddingRight) must match the highlighted line
// numbers exactly so switching from placeholder to highlight causes no
// horizontal jump. `display`/`textAlign` mirror react-syntax-highlighter's own
// default line-number styles.
const LINE_NUMBER_STYLE: React.CSSProperties = {
  minWidth: "1.65rem",
  paddingRight: "0.55rem",
  color: "hsl(var(--muted-foreground) / 0.48)",
  fontVariantNumeric: "tabular-nums",
  userSelect: "none",
};

const PLACEHOLDER_LINE_NUMBER_STYLE: React.CSSProperties = {
  display: "inline-block",
  textAlign: "right",
  ...LINE_NUMBER_STYLE,
};

const CODE_CUSTOM_STYLE: React.CSSProperties = {
  margin: 0,
  padding: 0,
  background: "transparent",
  // Pin the line-height so the placeholder and the highlighted output stay
  // vertically identical. SyntaxHighlighter puts the prism theme's inline
  // `line-height: 1.5` on its scroll container (inline style beats the
  // `.codeScroll` class), so the plain-text placeholder must match it or the
  // block shrinks the moment highlight lands.
  lineHeight: 1.5,
};

// Once the renderer is cached, small blocks highlight synchronously: their Prism
// tokenize cost is negligible, so deferring them only produces a visible
// plain-text -> colored flash. Only large blocks keep the "placeholder then
// idle highlight" path that keeps conversation switching smooth. Line count is
// the primary gate; the char cap guards against a single absurdly long line
// (few lines but expensive to tokenize).
const EAGER_HIGHLIGHT_MAX_LINES = 12;
const EAGER_HIGHLIGHT_MAX_CHARS = 2000;

export function shouldHighlightEagerly(codeString: string, lineCount: number): boolean {
  return lineCount <= EAGER_HIGHLIGHT_MAX_LINES && codeString.length <= EAGER_HIGHLIGHT_MAX_CHARS;
}

type IdleWindow = typeof window & {
  requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

// The idle callback is bounded by a timeout so a busy main thread (e.g.
// mounting a whole message list on conversation switch) cannot starve the
// highlight for ~1s. 200ms keeps the large-block plain-text window short
// enough to be barely perceptible while still yielding the first paint.
const IDLE_HIGHLIGHT_TIMEOUT_MS = 200;

// Defer the highlight work until the browser is idle so switching into a
// conversation with many long code blocks paints the plain text immediately.
function scheduleIdle(run: () => void): () => void {
  const w = window as IdleWindow;
  if (typeof w.requestIdleCallback === "function") {
    const id = w.requestIdleCallback(run, { timeout: IDLE_HIGHLIGHT_TIMEOUT_MS });
    return () => {
      if (typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(id);
      }
    };
  }
  // Fall back to the same bounded delay rather than 0 so we do not contend
  // with the synchronous first paint while still capping the wait.
  const id = window.setTimeout(run, IDLE_HIGHLIGHT_TIMEOUT_MS);
  return () => window.clearTimeout(id);
}

/** Flattens a link's React children into the plain text the model wrote. */
function reactNodeToText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeToText).join("");
  if (typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: React.ReactNode } }).props;
    return reactNodeToText(props?.children);
  }
  return "";
}

function openWithShell(url: string) {
  import("@tauri-apps/plugin-shell")
    .then((mod) => mod.open(url))
    .catch(() => window.open(url, "_blank"));
}

function CopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const copyResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button type="button" onClick={handleCopy} className={styles.copyButton} title="Copy code">
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

type CodeBlockProps = {
  codeString: string;
  className?: string;
  language: string;
  accent: string;
  label: string;
  lineCount: number;
  isDark: boolean;
  streaming?: boolean;
  codeProps: React.ComponentPropsWithoutRef<"code">;
};

function CodeBlockImpl({
  codeString,
  className,
  language,
  accent,
  label,
  lineCount,
  isDark,
  streaming = false,
  codeProps,
}: CodeBlockProps) {
  const showLineNumbers = lineCount > 1;
  // Never run synchronous Prism highlighting while a code fence is actively
  // streaming: doing so re-tokenizes the entire growing block on every tick
  // (O(L^2) main-thread work). Once streaming ends (or the fence moves into a
  // finalized prefix block), schedule highlighting during an idle slice.
  const [highlighted, setHighlighted] = useState(
    () => !streaming && shouldHighlightEagerly(codeString, lineCount),
  );

  useEffect(() => {
    if (streaming || highlighted) return;
    return scheduleIdle(() => {
      startTransition(() => setHighlighted(true));
    });
  }, [streaming, highlighted]);

  const placeholder = (
    <div className={styles.codeScroll} style={CODE_CUSTOM_STYLE}>
      <code className={className} style={{ fontFamily: CODE_FONT_FAMILY }} {...codeProps}>
        {showLineNumbers
          ? codeString.split("\n").map((line, index, lines) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: line order is stable
              <Fragment key={index}>
                <span>
                  <span
                    className="comment linenumber react-syntax-highlighter-line-number"
                    style={PLACEHOLDER_LINE_NUMBER_STYLE}
                  >
                    {index + 1}
                  </span>
                  {line}
                </span>
                {index < lines.length - 1 ? "\n" : null}
              </Fragment>
            ))
          : codeString}
      </code>
    </div>
  );

  return (
    <div className={styles.codeBlock} style={{ "--code-accent": accent } as React.CSSProperties}>
      <div className={styles.codeHeader}>
        <div className={styles.codeTitle}>
          <span className={styles.codeLang}>{label}</span>
          <span className={styles.codeMeta}>
            {lineCount} {lineCount === 1 ? "line" : "lines"}
          </span>
        </div>
        <CopyButton code={codeString} />
      </div>
      {!streaming && highlighted ? (
        <DeferredSyntaxCode
          codeString={codeString}
          className={className}
          language={language}
          isDark={isDark}
          showLineNumbers={showLineNumbers}
          customStyle={CODE_CUSTOM_STYLE}
          lineNumberStyle={LINE_NUMBER_STYLE}
          fontFamily={CODE_FONT_FAMILY}
          codeProps={codeProps}
          fallback={placeholder}
        />
      ) : (
        placeholder
      )}
    </div>
  );
}

const CodeBlock = memo(
  CodeBlockImpl,
  (prev, next) =>
    prev.codeString === next.codeString &&
    prev.className === next.className &&
    prev.language === next.language &&
    prev.isDark === next.isDark &&
    prev.streaming === next.streaming,
);

/**
 * Splits a streaming Markdown document into finalized top-level blocks and the
 * currently streaming tail so completed paragraphs and closed code fences are
 * never re-parsed on every incoming token (turning O(N^2) streaming work into
 * O(1) per finalized block).
 */
function splitStreamingMarkdownBlocks(source: string): {
  prefixBlocks: Array<{ id: string; text: string }>;
  tail: string;
} {
  const lines = source.split("\n");
  const blocks: Array<{ id: string; text: string }> = [];
  let current: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as "`" | "~";
      if (!openFenceChar) {
        openFenceChar = ch;
        openFenceLen = marker.length;
      } else if (
        ch === openFenceChar &&
        marker.length >= openFenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }

    current.push(line);

    // Split on a blank line outside fenced code blocks when more content follows.
    if (!openFenceChar && trimmed === "" && i < lines.length - 1) {
      const blockText = current.join("\n").trimEnd();
      if (blockText.length > 0) {
        blocks.push({ id: `blk-${blocks.length}-${blockText.length}`, text: blockText });
        current = [];
      }
    }
  }

  const tail = current.join("\n");
  if (blocks.length === 0) return { prefixBlocks: [], tail: source };
  return { prefixBlocks: blocks, tail };
}

const MemoMarkdownBlock = memo(
  function MemoMarkdownBlockImpl({
    block,
    remarkPlugins,
    components,
  }: {
    block: string;
    remarkPlugins: NonNullable<React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;
    components: React.ComponentProps<typeof ReactMarkdown>["components"];
  }) {
    return (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={components}
        urlTransform={referenceUrlTransform}
      >
        {block}
      </ReactMarkdown>
    );
  },
  (prev, next) =>
    prev.block === next.block &&
    prev.remarkPlugins === next.remarkPlugins &&
    prev.components === next.components,
);

type DesktopMarkdownMessageProps = {
  content: string;
  /** True while this text is still arriving. Unclosed UI fences always remain inert. */
  streaming?: boolean;
  /**
   * Identifies the message (and agent text segment) so interaction state in
   * generative UI blocks can be persisted. Omit to keep that state in memory.
   */
  genUiScope?: string | null;
  libraryCitations?: LibraryMarkdownCitations;
};

type HastPosition = { start?: { offset?: number }; end?: { offset?: number } };

function DesktopMarkdownMessageImpl({
  content,
  streaming = false,
  genUiScope,
  libraryCitations,
}: DesktopMarkdownMessageProps) {
  const normalized = (content || "").replace(/\r\n/g, "\n").trim();
  const [isDark, setIsDark] = useState(false);
  const citationRef = useRef(libraryCitations);
  citationRef.current = libraryCitations;

  const openTail = useMemo(() => endsInsideOpenFence(normalized), [normalized]);
  // Read by the `code` renderer at render time instead of being memo
  // dependencies: recreating `components` on every delta would remount every
  // block (see the note on `components` below).
  const genUiRef = useRef({ streaming, scope: genUiScope ?? null, length: 0, openTail: false });
  genUiRef.current = {
    streaming,
    scope: genUiScope ?? null,
    length: normalized.length,
    openTail,
  };

  useEffect(() => {
    const compute = () => {
      setIsDark(document.documentElement.classList.contains("dark"));
    };
    compute();
    window.addEventListener(THEME_MODE_CHANGE_EVENT, compute);
    return () => {
      window.removeEventListener(THEME_MODE_CHANGE_EVENT, compute);
    };
  }, []);

  type CodeProps = React.ComponentPropsWithoutRef<"code"> & { inline?: boolean; node?: unknown };
  type PreProps = React.ComponentPropsWithoutRef<"pre"> & { node?: unknown };
  type LinkProps = React.ComponentPropsWithoutRef<"a"> & { node?: unknown };

  // Hoisted out of the render path on purpose. react-markdown uses these
  // functions as React element *types*; recreating them on every render (each
  // streaming delta) makes React see a brand-new type, unmount every custom
  // node and remount it — which replaces the code-block DOM, drops :hover on
  // the Copy button (visible flicker) and re-runs Prism on every keystroke.
  const components: Components = useMemo(
    () => ({
      span({ node, children, ...props }) {
        const number =
          node?.properties["data-library-citation"] ?? node?.properties.dataLibraryCitation;
        const citations = citationRef.current;
        const source = typeof number === "number" ? citations?.sources[number - 1] : undefined;
        if (!citations || !source || typeof number !== "number")
          return <span {...props}>{children}</span>;
        const title = formatLibraryLabel("library.answerSourceTitle", {
          number,
          file: source.fileName,
        });
        return (
          <button
            type="button"
            aria-label={title}
            title={title}
            className="ml-1 rounded-sm text-xs text-muted-foreground underline decoration-stone-400 underline-offset-2 hover:bg-amber-50 hover:text-amber-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
            onClick={(event) => citations.open(source, event.currentTarget)}
          >
            {formatLibraryLabel("library.answerSource", { number })}
          </button>
        );
      },
      a({ href, children, ...props }: LinkProps) {
        const linkText = reactNodeToText(children);
        // Classified without the workspace root: only the kind matters for
        // rendering, and the root is read fresh at click time from the store
        // so it never has to be a dependency of this memo.
        const link = classifyReferenceHref(href, linkText, null);
        const isFile = link.kind === "file";
        const targetUrl = link.kind === "web" || link.kind === "external" ? link.url : null;
        let domain = "";
        if (targetUrl) {
          try {
            domain = new URL(targetUrl).hostname;
          } catch {}
        }
        // Derived locally on purpose — see lib/domainBadge.ts. Fetching real
        // favicons would disclose every linked hostname to a third party.
        const badge = domain ? getDomainBadge(domain) : null;
        const handleClick = (e: React.MouseEvent) => {
          e.preventDefault();
          // Stop here so App.tsx's global click interceptor does not also fire
          // and open the same URL a second time.
          e.stopPropagation();
          // Same root the preview panel's open button uses: the conversation's
          // project folder, falling back to the sidecar's current workspace
          // (which may still point at a previously opened project).
          const currentConversation = useChatStore.getState().currentConversation;
          const workspaceRoot =
            resolveProjectRootForConversation(currentConversation) ??
            useSidecarStore.getState().workspaceRoot;
          const resolved = classifyReferenceHref(href, linkText, workspaceRoot);
          const wantsExternal = e.metaKey || e.ctrlKey;
          switch (resolved.kind) {
            case "anchor":
              return;
            case "external":
              openWithShell(resolved.url);
              return;
            case "web":
              if (wantsExternal) openWithShell(resolved.url);
              else usePreviewPanelStore.getState().openUrl(resolved.url);
              return;
            case "file": {
              const local = parseInlineLocalPath(resolved.path);
              if (local) {
                if (wantsExternal)
                  void openLocalPath(local.path).catch((reason) =>
                    notifyError(
                      getPreviewLabel("preview.file.openFailedTitle"),
                      localPathErrorLabel(reason),
                    ),
                  );
                else
                  usePreviewPanelStore.getState().openLocalPath({
                    path: local.path,
                    returnAnchor: captureLocalPathScrollAnchor(
                      e.currentTarget as HTMLElement,
                      local.path,
                    ),
                  });
                return;
              }
              if (wantsExternal) {
                if (!workspaceRoot) {
                  notifyError(
                    getPreviewLabel("preview.file.openFailedTitle"),
                    getPreviewLabel("preview.file.noWorkspace"),
                  );
                  return;
                }
                // Text files go to the remembered editor (with the line);
                // anything else, or no editor chosen yet, to the OS default app.
                const editors = useExternalEditorStore.getState();
                editors
                  .openWithPreference(workspaceRoot, resolved.path, resolved.line)
                  .then((handled) =>
                    handled ? undefined : openWorkspaceFile(workspaceRoot, resolved.path),
                  )
                  .catch((error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error);
                    notifyError(
                      getPreviewLabel("preview.file.openFailedTitle"),
                      formatPreviewLabel("preview.file.openExternalFailed", { message }),
                    );
                  });
                return;
              }
              usePreviewPanelStore.getState().openFile({
                path: resolved.path,
                line: resolved.line,
                endLine: resolved.endLine,
                conversationId: useChatStore.getState().currentConversation?.id ?? null,
              });
              return;
            }
          }
        };
        // File references get an inert href: a relative `apps/x/route.ts:144`
        // would resolve against the dev server / tauri origin, and any
        // middle-click, "copy link" or fallback navigation would then go to a
        // URL that does not exist. The path is still exposed via `title`.
        const anchorHref = targetUrl ?? "#";
        const anchorTitle = link.kind === "file" ? link.path : undefined;
        return (
          <a
            href={anchorHref}
            data-chat-local-path-id={
              link.kind === "file" && parseInlineLocalPath(link.path) ? link.path : undefined
            }
            title={anchorTitle}
            onClick={handleClick}
            className={styles.richLink}
            {...props}
          >
            {isFile ? (
              <span aria-hidden="true" className={styles.linkFileIcon}>
                <FileCode2 size={14} strokeWidth={1.9} />
              </span>
            ) : badge ? (
              <span
                aria-hidden="true"
                className={styles.linkFavicon}
                style={{
                  backgroundColor: `hsl(${badge.hue} 62% ${badge.lightness}%)`,
                  color: "hsl(0 0% 100%)",
                }}
              >
                {badge.letter}
              </span>
            ) : (
              <span className={styles.linkFaviconFallback}>🌐</span>
            )}
            <LocalPathLinkContext.Provider value>{children}</LocalPathLinkContext.Provider>
          </a>
        );
      },
      code({ className, children, node, ...props }: CodeProps) {
        const match = /language-([\w-]+)/.exec(className || "");
        const lang = match?.[1];
        const langMeta = getLanguageMeta(lang);
        const codeString = String(children).replace(/\n$/, "");
        const isBlock =
          String(children).endsWith("\n") || codeString.includes("\n") || Boolean(match);
        const genUiKind = isBlock ? genUiKindOf(lang) : null;
        if (genUiKind) {
          const position = (node as { position?: HastPosition } | undefined)?.position;
          const state = genUiRef.current;
          // Only the block the text currently ends in can still be streaming.
          const blockStreaming =
            state.openTail && (position?.end?.offset ?? state.length) >= state.length;
          const start = position?.start?.offset;
          const fallback = (
            <CodeBlock
              codeString={codeString}
              className={className}
              language={langMeta.syntax}
              accent={langMeta.accent}
              label={langMeta.label}
              lineCount={codeString.split("\n").length}
              isDark={isDark}
              codeProps={props}
            />
          );
          return genUiKind === "openui" ? (
            // The plain code block stands in while the renderer loads.
            <Suspense fallback={fallback}>
              <LazyGenUiBlock
                code={codeString}
                streaming={blockStreaming}
                stateKey={
                  // Streaming inputs are disabled: use one stable placeholder
                  // revision until the fence closes, then restore only the
                  // state owned by this complete raw program.
                  state.scope && start !== undefined
                    ? blockStateKey(state.scope, start, blockStreaming ? "" : codeString)
                    : null
                }
                fallback={fallback}
              />
            </Suspense>
          ) : (
            <HtmlUiBlock code={codeString} streaming={blockStreaming} />
          );
        }
        if (isBlock) {
          const position = (node as { position?: HastPosition } | undefined)?.position;
          const state = genUiRef.current;
          const blockStreaming =
            state.openTail && (position?.end?.offset ?? state.length) >= state.length;
          const lineCount = codeString.split("\n").length;
          return (
            <CodeBlock
              codeString={codeString}
              className={className}
              language={langMeta.syntax}
              accent={langMeta.accent}
              label={langMeta.label}
              lineCount={lineCount}
              isDark={isDark}
              streaming={blockStreaming}
              codeProps={props}
            />
          );
        }

        const path = parseInlineLocalPath(codeString);
        const inline = (
          <code className={className} {...props}>
            {children}
          </code>
        );
        return path ? (
          <DesktopLocalPathLink path={path.path}>{inline}</DesktopLocalPathLink>
        ) : (
          inline
        );
      },
      pre({ children }: PreProps) {
        return <>{children}</>;
      },
    }),
    [isDark],
  );

  const remarkPlugins = useMemo(
    () =>
      libraryCitations
        ? ([
            remarkGfm,
            remarkBreaks,
            remarkCjkStrong,
            [remarkLibraryCitations, libraryCitations.sources],
          ] as NonNullable<React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>)
        : BASE_REMARK_PLUGINS,
    [libraryCitations],
  );

  const streamingSplit = useMemo(() => {
    if (
      !streaming ||
      normalized.length <= 400 ||
      libraryCitations ||
      /```(?:openui|html-ui)\b/i.test(normalized)
    ) {
      return null;
    }
    const split = splitStreamingMarkdownBlocks(normalized);
    return split.prefixBlocks.length > 0 ? split : null;
  }, [streaming, normalized, libraryCitations]);

  return (
    <div className={styles.root}>
      {streamingSplit ? (
        <>
          {streamingSplit.prefixBlocks.map((item) => (
            <MemoMarkdownBlock
              key={item.id}
              block={item.text}
              remarkPlugins={remarkPlugins}
              components={components}
            />
          ))}
          {streamingSplit.tail ? (
            <ReactMarkdown
              remarkPlugins={remarkPlugins}
              components={components}
              urlTransform={referenceUrlTransform}
            >
              {streamingSplit.tail}
            </ReactMarkdown>
          ) : null}
        </>
      ) : (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          components={components}
          urlTransform={referenceUrlTransform}
        >
          {normalized}
        </ReactMarkdown>
      )}
    </div>
  );
}

export const DesktopMarkdownMessage = memo(
  DesktopMarkdownMessageImpl,
  (prev, next) =>
    prev.content === next.content &&
    prev.streaming === next.streaming &&
    prev.genUiScope === next.genUiScope &&
    prev.libraryCitations === next.libraryCitations,
);
