import {
  AlarmClock,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Star,
  Trash2,
  Workflow,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Project, UnifiedSearchResult } from "shared/types";
import {
  Badge,
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  ScrollArea,
} from "ui";
import { useClockTick } from "../../hooks/useClockTick";
import { useServerConnection } from "../../hooks/useServerConnection";
import { getDesktopBackendBase } from "../../lib/backendBase";
import { displayConversationTitle } from "../../lib/conversationTitle";
import {
  formatSidebarLabel,
  getSidebarLabel,
  getWorkbenchLabel,
  type SidebarLabelKey,
} from "../../lib/i18n/agent";
import { notifyError, notifyErrorOnce, notifySuccess } from "../../lib/notify";
import { workbenchApi } from "../../lib/workbenchApi";
import { useAuthStore } from "../../stores/authStore";
import { useBackendStatusStore } from "../../stores/backendStatusStore";
import { useChatStore } from "../../stores/chatStore";
import { useDesktopShellStore } from "../../stores/desktopShellStore";
import { useLibraryStore } from "../../stores/libraryStore";
import { useProjectStore } from "../../stores/projectStore";
import { useScheduledTaskStore } from "../../stores/scheduledTaskStore";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import type { Conversation } from "../../types/chat";
import { SidebarConversationGroups } from "./SidebarConversationGroups";
import { UnifiedSearchResults } from "./UnifiedSearchResults";

// The shortcut hint next to the new-conversation button. The handler accepts both
// modifiers, so the label follows the platform instead of always showing ⌘.
const NEW_CONVERSATION_SHORTCUT_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ N" : "Ctrl N";

type DateGroupKey = Extract<
  SidebarLabelKey,
  "sidebar.group.today" | "sidebar.group.yesterday" | "sidebar.group.earlier"
>;

// `now` is a parameter rather than a `new Date()` inside, so the caller is forced
// to supply a reading that re-renders when the day turns — and so the boundary
// arithmetic, which is where the off-by-one lives, is testable without a clock.
export function groupByCreatedAt(
  items: Conversation[],
  now: Date,
): Array<{ label: DateGroupKey; items: Conversation[] }> {
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // Calendar arithmetic, not minus-24-hours: on a DST day the previous midnight
  // is 23 or 25 hours back, and a fixed offset would put an hour of yesterday
  // into "earlier".
  const yesterdayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();

  const today: Conversation[] = [];
  const yesterday: Conversation[] = [];
  const earlier: Conversation[] = [];

  for (const item of items) {
    const ts = item.createdAt.getTime();
    if (ts >= todayStart) today.push(item);
    else if (ts >= yesterdayStart) yesterday.push(item);
    else earlier.push(item);
  }

  const desc = (a: Conversation, b: Conversation) => b.createdAt.getTime() - a.createdAt.getTime();
  const groups: Array<{ label: DateGroupKey; items: Conversation[] }> = [];
  if (today.length) groups.push({ label: "sidebar.group.today", items: today.sort(desc) });
  if (yesterday.length)
    groups.push({ label: "sidebar.group.yesterday", items: yesterday.sort(desc) });
  if (earlier.length) groups.push({ label: "sidebar.group.earlier", items: earlier.sort(desc) });
  return groups;
}

/** How many of a project's conversations show before "load more" takes over. */
export const PROJECT_PAGE_SIZE = 10;
/** How many more rows each "load more" click reveals. */
export const PROJECT_PAGE_STEP = 20;

/**
 * Splits conversations into the plain list and per-project buckets. A
 * conversation whose project is not in `projects` (removed elsewhere, or the
 * project list failed to load) falls back to the plain list rather than
 * disappearing. Project buckets are ordered by last activity, newest first —
 * a project is a working folder, so "what did I do here last" matters more
 * than creation date.
 */
export function partitionByProject(
  items: Conversation[],
  projects: Project[],
): { plain: Conversation[]; byProject: Map<string, Conversation[]> } {
  const byProject = new Map<string, Conversation[]>();
  for (const project of projects) byProject.set(project.id, []);
  const plain: Conversation[] = [];
  for (const item of items) {
    const bucket = item.projectId ? byProject.get(item.projectId) : undefined;
    if (bucket) bucket.push(item);
    else plain.push(item);
  }
  const byUpdatedDesc = (a: Conversation, b: Conversation) =>
    b.updatedAt.getTime() - a.updatedAt.getTime();
  for (const bucket of byProject.values()) bucket.sort(byUpdatedDesc);
  return { plain, byProject };
}

// Memoized: switching conversations changes `currentConversation`, which re-renders
// the sidebar. Without this, every row (each mounting a Radix DropdownMenu) would
// re-render — the dominant cost of a conversation switch. The comparator ignores the
// callback props (they behave identically for a given conversation) and only reacts
// to the fields that actually change what a row renders.
const ConversationRow = memo(
  function ConversationRow({
    conversation,
    isActive,
    isRunning,
    projects,
    indent,
    onSelect,
    onRename,
    onTogglePin,
    onMoveToProject,
    onDelete,
    onMenuOpenChange,
    pinLabel,
  }: {
    conversation: Conversation;
    isActive: boolean;
    /** A turn is streaming in this conversation — shown as a pulsing dot. */
    isRunning: boolean;
    /** Targets for the "move to project" submenu (the row's own project is excluded). */
    projects: Project[];
    /** Nested under a project header. */
    indent?: boolean;
    onSelect: () => void;
    onRename: () => void;
    onTogglePin: () => void;
    onMoveToProject: (projectId: string | null) => void;
    onDelete: () => void;
    onMenuOpenChange: (open: boolean) => void;
    pinLabel: string;
  }) {
    const moveTargets = projects.filter((project) => project.id !== conversation.projectId);
    return (
      // biome-ignore lint/a11y/useSemanticElements: cannot use <button> due to nested interactive menu controls
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect();
          }
        }}
        className={cn(
          "group flex cursor-pointer items-center justify-between rounded-[10px] border border-transparent py-[7px] pr-3 text-left text-sm transition-colors duration-100 titlebar-no-drag",
          indent ? "pl-7" : "pl-3",
          isActive
            ? "bg-foreground/[0.08] text-foreground shadow-[0_1px_2px_0_rgba(0,0,0,0.05)]"
            : "text-foreground/70 hover:bg-foreground/[0.04] hover:text-foreground",
        )}
      >
        {isRunning && (
          <span className="mr-2 h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-500" />
        )}
        <span className="min-w-0 flex-1 truncate">
          {displayConversationTitle(conversation.title)}
        </span>
        <DropdownMenu onOpenChange={onMenuOpenChange}>
          <DropdownMenuTrigger asChild onClick={(event) => event.stopPropagation()}>
            <Button
              variant="ghost"
              size="icon-sm"
              className="h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100"
            >
              <MoreHorizontal size={13} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-36">
            <DropdownMenuItem
              onClick={(event) => {
                event.stopPropagation();
                onRename();
              }}
            >
              <Pencil size={14} />
              {getSidebarLabel("sidebar.action.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={(event) => {
                event.stopPropagation();
                onTogglePin();
              }}
            >
              <Pin size={14} />
              {pinLabel}
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger onClick={(event) => event.stopPropagation()}>
                <FolderInput size={14} />
                {getSidebarLabel("sidebar.action.moveToProject")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 w-48 overflow-y-auto">
                {moveTargets.length === 0 && !conversation.projectId ? (
                  <DropdownMenuItem disabled>
                    {getSidebarLabel("sidebar.action.noProjects")}
                  </DropdownMenuItem>
                ) : null}
                {moveTargets.map((project) => (
                  <DropdownMenuItem
                    key={project.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      onMoveToProject(project.id);
                    }}
                  >
                    <Folder size={14} />
                    <span className="truncate">{project.name}</span>
                  </DropdownMenuItem>
                ))}
                {conversation.projectId ? (
                  <>
                    {moveTargets.length > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      onClick={(event) => {
                        event.stopPropagation();
                        onMoveToProject(null);
                      }}
                    >
                      {getSidebarLabel("sidebar.action.moveOutOfProject")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={(event) => {
                event.stopPropagation();
                window.setTimeout(() => onDelete(), 0);
              }}
            >
              <Trash2 size={14} />
              {getSidebarLabel("sidebar.action.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  },
  (prev, next) =>
    prev.isActive === next.isActive &&
    prev.isRunning === next.isRunning &&
    prev.indent === next.indent &&
    prev.projects === next.projects &&
    prev.pinLabel === next.pinLabel &&
    prev.conversation.id === next.conversation.id &&
    prev.conversation.title === next.conversation.title &&
    prev.conversation.isPinned === next.conversation.isPinned &&
    (prev.conversation.projectId ?? null) === (next.conversation.projectId ?? null),
);

export function DesktopLeftSidebar() {
  // Regroups when the day turns. Without it a window left open overnight keeps
  // labelling yesterday's conversations "today" until some unrelated interaction
  // happens to re-render the list.
  const today = useClockTick("day");
  const [query, setQuery] = useState("");
  // The search field is collapsed behind an icon (Qoder-style) so the resting
  // sidebar is just "new conversation + the list".
  const [searchOpen, setSearchOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [taskGroupsOpen, setTaskGroupsOpen] = useState<Record<string, boolean>>({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [openConversationMenuId, setOpenConversationMenuId] = useState<string | null>(null);
  const retainedConversationIds = useMemo(
    () => [openConversationMenuId, renamingId].filter((id): id is string => !!id),
    [openConversationMenuId, renamingId],
  );
  const [renameValue, setRenameValue] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const [projectRenamingId, setProjectRenamingId] = useState<string | null>(null);
  const [projectRenameValue, setProjectRenameValue] = useState("");
  const [pendingRemoveProject, setPendingRemoveProject] = useState<Project | null>(null);
  // Rows revealed per project beyond the first page ("load more" is client-side:
  // the conversation list is already fully loaded).
  const [projectVisibleCounts, setProjectVisibleCounts] = useState<Record<string, number>>({});

  const activeView = useDesktopShellStore((state) => state.activeView);
  const setActiveView = useDesktopShellStore((state) => state.setActiveView);
  const setSidebarCollapsed = useDesktopShellStore((state) => state.setSidebarCollapsed);
  const openSettings = useDesktopShellStore((state) => state.openSettings);
  const openScheduledTasks = useDesktopShellStore((state) => state.openScheduledTasks);
  const user = useAuthStore((state) => state.user);
  const backendStatus = useBackendStatusStore((state) => state.status);
  const backendRetry = useBackendStatusStore((state) => state.retry);
  // Until the full server state has loaded, empty lists and a missing user are
  // "not loaded", not "nothing there" — the connection notice replaces them.
  const serverConnection = useServerConnection();
  const connectionNoticeLabel =
    serverConnection.notice === "unavailable"
      ? getSidebarLabel("sidebar.connection.unavailable")
      : getSidebarLabel("sidebar.connection.connecting");
  const [retrying, setRetrying] = useState(false);

  const conversations = useChatStore((state) => state.conversations);
  const currentConversation = useChatStore((state) => state.currentConversation);
  const startNewConversation = useChatStore((state) => state.startNewConversation);
  const selectConversation = useChatStore((state) => state.selectConversation);
  const loadConversations = useChatStore((state) => state.loadConversations);
  const updateConversation = useChatStore((state) => state.updateConversation);
  const deleteConversation = useChatStore((state) => state.deleteConversation);
  const streamingConversationId = useChatStore((state) => state.streamingConversationId);
  const projects = useProjectStore((state) => state.projects);
  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const projectsExpanded = useProjectStore((state) => state.expanded);
  const addProjectFromPicker = useProjectStore((state) => state.addProjectFromPicker);
  const renameProject = useProjectStore((state) => state.renameProject);
  const toggleProjectStar = useProjectStore((state) => state.toggleStar);
  const removeProject = useProjectStore((state) => state.removeProject);
  const setActiveProject = useProjectStore((state) => state.setActiveProject);
  const setProjectExpanded = useProjectStore((state) => state.setExpanded);
  const toggleProjectExpanded = useProjectStore((state) => state.toggleExpanded);
  const backendBase = getDesktopBackendBase();
  const recentRuns = useScheduledTaskStore((state) => state.runs);
  const loadRuns = useScheduledTaskStore((state) => state.loadRuns);
  const scheduledTasks = useScheduledTaskStore((state) => state.tasks);
  const loadTasks = useScheduledTaskStore((state) => state.loadTasks);

  const [searchResults, setSearchResults] = useState<UnifiedSearchResult[] | null>(null);
  const searchNavigation = useRef(0);
  const [searchStatus, setSearchStatus] = useState<"idle" | "loading" | "failed" | "done">("idle");
  const [searchRetry, setSearchRetry] = useState(0);

  useEffect(() => {
    void loadRuns();
    void loadTasks();
    const timer = setInterval(() => {
      void loadRuns();
      void loadTasks();
    }, 30_000);
    return () => clearInterval(timer);
  }, [loadRuns, loadTasks]);

  // ⌘N / Ctrl+N — the shortcut advertised next to the new-conversation button.
  const createConvRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "n" || !(event.metaKey || event.ctrlKey) || event.shiftKey) {
        return;
      }
      event.preventDefault();
      createConvRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Debounced full-text search via backend FTS5 API. When the query is empty,
  // searchResults is set to null so the sidebar falls back to the normal
  // conversation list with client-side title filtering.
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry must reissue the same query
  useEffect(() => {
    const q = query.trim();
    searchNavigation.current++;
    let cancelled = false;
    setSearchResults(null);
    if (!q) {
      setSearchStatus("idle");
      return;
    }
    setSearchStatus("loading");
    const timer = setTimeout(async () => {
      try {
        const { results } = await workbenchApi.search(q);
        if (
          cancelled ||
          backendBase !== getDesktopBackendBase() ||
          user?.id !== useAuthStore.getState().user?.id
        )
          return;
        setSearchResults(results);
        setSearchStatus("done");
      } catch {
        if (!cancelled) setSearchStatus("failed");
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, searchRetry, user?.id, backendBase]);

  const filteredConversations = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    // A scheduled-task conversation is marked at the data layer (scheduledTaskId)
    // and shown only under its task group — never in the user's chat list. This
    // is robust against the runs window: filtering by the runs list dropped older
    // scheduled conversations back into the chat list once their run scrolled off.
    const base = conversations.filter((c) => !c.scheduledTaskId);
    if (!normalizedQuery) return base;
    return base.filter((conversation) =>
      conversation.title.toLowerCase().includes(normalizedQuery),
    );
  }, [conversations, query]);

  // Opens the welcome screen rather than creating a row up front — the
  // conversation is created by the first message that is actually sent.
  // Blocked while the server state is not loaded: the welcome screen could not
  // start a conversation anyway, and the list it returns to is not real yet.
  const handleCreateConversation = () => {
    if (!serverConnection.ready) return;
    searchNavigation.current++;
    setQuery("");
    setSearchOpen(false);
    startNewConversation();
    setActiveView("chat");
  };
  createConvRef.current = handleCreateConversation;

  const handleDeleteConversation = async (conversation: Conversation) => {
    try {
      await deleteConversation(conversation.id);
      notifySuccess(
        getSidebarLabel("sidebar.notify.deletedTitle"),
        getSidebarLabel("sidebar.notify.deletedBody"),
      );
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.notify.deleteFailedTitle"),
        error instanceof Error ? error.message : getSidebarLabel("sidebar.notify.deleteFailedBody"),
      );
    }
  };

  const handleTogglePin = async (conversation: Conversation) => {
    try {
      await updateConversation(conversation.id, { isPinned: !conversation.isPinned });
    } catch {
      // store 已记录 error
    }
  };

  const handleSubmitRename = async (conversation: Conversation) => {
    const nextTitle = renameValue.trim();
    setRenamingId(null);
    if (!nextTitle || nextTitle === conversation.title) return;

    try {
      await updateConversation(conversation.id, { title: nextTitle });
      notifySuccess(
        getSidebarLabel("sidebar.notify.savedTitle"),
        getSidebarLabel("sidebar.notify.savedBody"),
      );
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.notify.saveFailedTitle"),
        error instanceof Error ? error.message : getSidebarLabel("sidebar.notify.saveFailedBody"),
      );
      void useChatStore.getState().loadConversations();
    }
  };

  const handleMoveToProject = async (conversation: Conversation, projectId: string | null) => {
    if ((conversation.projectId ?? null) === projectId) return;
    try {
      await updateConversation(conversation.id, { projectId });
      if (projectId) setProjectExpanded(projectId, true);
    } catch {
      // store 已记录 error 并回滚
    }
  };

  // Selecting a project makes it the scope for the next conversation and opens
  // the welcome screen, mirroring "new conversation" but inside that folder.
  const handleSelectProject = (project: Project) => {
    searchNavigation.current++;
    setActiveProject(project.id);
    setProjectExpanded(project.id, true);
    startNewConversation();
    setActiveView("chat");
  };
  const openSearchResult = async (result: UnifiedSearchResult) => {
    const epoch = ++searchNavigation.current;
    const view = useDesktopShellStore.getState().activeView;
    const tab = useWorkbenchStore.getState().tab;
    const owns = () =>
      epoch === searchNavigation.current &&
      user?.id === useAuthStore.getState().user?.id &&
      backendBase === getDesktopBackendBase() &&
      useDesktopShellStore.getState().activeView === view &&
      useWorkbenchStore.getState().tab === tab;
    try {
      if (result.kind === "message" || result.kind === "conversation") {
        await loadConversations();
        if (!owns()) return;
        if (
          !useChatStore
            .getState()
            .conversations.some((item) => item.id === (result.conversationId ?? result.id))
        )
          throw new Error("search_target_missing");
        await selectConversation(result.conversationId ?? result.id);
        if (!owns()) return;
        if (
          useChatStore.getState().currentConversation?.id !== (result.conversationId ?? result.id)
        )
          throw new Error("search_target_missing");
        if (result.kind === "message") {
          const conversation = useChatStore.getState().currentConversation;
          if (
            !conversation ||
            !useChatStore
              .getState()
              .messages.some(
                (message) => message.id === result.id && message.conversationId === conversation.id,
              )
          )
            throw new Error("search_target_missing");
          useDesktopShellStore.getState().openChatMessage({
            conversationId: conversation.id,
            messageId: result.id,
          });
        } else {
          setActiveView("chat");
        }
      } else if (result.kind === "project") {
        await useProjectStore.getState().loadProjects();
        if (!owns()) return;
        const project = useProjectStore.getState().projects.find((p) => p.id === result.id);
        if (!project) throw new Error("search_target_missing");
        handleSelectProject(project);
      } else if (result.kind === "library") {
        useLibraryStore.getState().openDocument(result.id);
        setActiveView("library");
      } else {
        useWorkbenchStore
          .getState()
          .openItem(
            result.kind === "artifact"
              ? "artifacts"
              : result.kind === "recipe"
                ? "recipes"
                : "reviews",
            result.id,
          );
        setActiveView("workbench");
      }
      setQuery("");
      setSearchOpen(false);
    } catch {
      if (owns())
        notifyError(
          getSidebarLabel("sidebar.searchOpenFailed"),
          getSidebarLabel("sidebar.searchOpenFailedBody"),
        );
    }
  };

  const handleAddProject = async () => {
    try {
      const project = await addProjectFromPicker();
      if (!project) return;
      notifySuccess(getSidebarLabel("sidebar.project.notify.addedTitle"), project.name);
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.project.notify.addFailedTitle"),
        error instanceof Error
          ? error.message
          : getSidebarLabel("sidebar.project.notify.addFailedBody"),
      );
    }
  };

  const handleToggleProjectStar = async (project: Project) => {
    try {
      await toggleProjectStar(project.id);
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.project.notify.updateFailedTitle"),
        error instanceof Error ? error.message : "",
      );
    }
  };

  const handleSubmitProjectRename = async (project: Project) => {
    const nextName = projectRenameValue.trim();
    setProjectRenamingId(null);
    if (!nextName || nextName === project.name) return;
    try {
      await renameProject(project.id, nextName);
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.project.notify.updateFailedTitle"),
        error instanceof Error ? error.message : "",
      );
    }
  };

  const handleRemoveProject = async (project: Project) => {
    try {
      await removeProject(project.id);
      notifySuccess(getSidebarLabel("sidebar.project.notify.removedTitle"), project.name);
    } catch (error) {
      notifyError(
        getSidebarLabel("sidebar.project.notify.removeFailedTitle"),
        error instanceof Error ? error.message : "",
      );
    }
  };

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      // Same path as the automatic reconnect: a reachable server triggers the
      // full reload, whose completion shows the "reconnected" toast.
      const ok = await backendRetry();
      if (ok) return;
      // Read after the probe: the render-time value predates this attempt.
      const lastError = useBackendStatusStore.getState().lastError;
      const hint =
        lastError === "Blocked by browser (CORS?)"
          ? getSidebarLabel("sidebar.notify.backendDownCors")
          : lastError === "Blocked by browser (mixed content)"
            ? getSidebarLabel("sidebar.notify.backendDownMixedContent")
            : formatSidebarLabel("sidebar.notify.backendDownGeneric", { base: backendBase });
      notifyErrorOnce("backend_down", getSidebarLabel("sidebar.notify.backendDownTitle"), hint);
    } finally {
      setRetrying(false);
    }
  };

  const { plain, byProject } = useMemo(
    () => partitionByProject(filteredConversations, projects),
    [filteredConversations, projects],
  );
  const pinned = useMemo(() => plain.filter((conversation) => conversation.isPinned), [plain]);
  const groups = useMemo(
    () =>
      groupByCreatedAt(
        plain.filter((conversation) => !conversation.isPinned),
        today,
      ),
    [plain, today],
  );

  // One place decides how a conversation row renders (inline rename vs. row), so
  // the plain, pinned and project lists cannot drift apart in menu items.
  const renderConversation = (conversation: Conversation, indent?: boolean) =>
    renamingId === conversation.id ? (
      <div key={conversation.id} className={cn("py-1", indent ? "pl-6 pr-2" : "px-2")}>
        <Input
          autoFocus
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onBlur={() => void handleSubmitRename(conversation)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void handleSubmitRename(conversation);
            if (event.key === "Escape") setRenamingId(null);
          }}
        />
      </div>
    ) : (
      <ConversationRow
        key={conversation.id}
        conversation={conversation}
        isActive={currentConversation?.id === conversation.id}
        isRunning={streamingConversationId === conversation.id}
        projects={projects}
        indent={indent}
        onSelect={() => {
          setActiveView("chat");
          searchNavigation.current++;
          void selectConversation(conversation.id);
        }}
        onRename={() => {
          setRenamingId(conversation.id);
          setRenameValue(displayConversationTitle(conversation.title));
        }}
        onTogglePin={() => void handleTogglePin(conversation)}
        onMoveToProject={(projectId) => void handleMoveToProject(conversation, projectId)}
        onDelete={() => setPendingDelete(conversation)}
        onMenuOpenChange={(open) =>
          setOpenConversationMenuId((current) =>
            open ? conversation.id : current === conversation.id ? null : current,
          )
        }
        pinLabel={getSidebarLabel(
          conversation.isPinned ? "sidebar.action.unpin" : "sidebar.action.pin",
        )}
      />
    );

  const taskGroups = useMemo(() => {
    const map = new Map<string, { taskTitle: string; runs: typeof recentRuns }>();
    for (const task of scheduledTasks) {
      if (task.enabled) map.set(task.id, { taskTitle: task.title, runs: [] });
    }
    for (const run of recentRuns) {
      map.get(run.taskId)?.runs.push(run);
    }
    return Array.from(map.entries());
  }, [recentRuns, scheduledTasks]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Also the window's drag handle under the macOS overlay title bar — there
          is no native bar left to grab. Tauri only starts a drag when the event
          target itself carries the attribute, so the buttons stay clickable. */}
      <div
        data-tauri-drag-region
        className="titlebar-traffic-light-inset flex items-center justify-between gap-1 px-2 pb-2 pt-2"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          className="titlebar-no-drag"
          aria-label={getSidebarLabel("sidebar.collapse")}
          title={getSidebarLabel("sidebar.collapse")}
          onClick={() => setSidebarCollapsed(true)}
        >
          <PanelLeftClose size={17} />
        </Button>

        <div className="flex min-w-0 items-center gap-1">
          {backendStatus === "down" && (
            <>
              <Badge variant="destructive">offline</Badge>
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                onClick={() => void handleRetry()}
                disabled={retrying}
              >
                {retrying ? "Retrying…" : "Retry"}
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className="titlebar-no-drag"
            aria-label={getSidebarLabel("sidebar.searchToggle")}
            title={getSidebarLabel("sidebar.searchToggle")}
            onClick={() => {
              setSearchOpen(!searchOpen);
              setQuery("");
            }}
          >
            <Search size={17} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="flex h-full flex-col gap-2 px-2 pb-2">
          <Button
            variant="outline"
            className="w-full justify-start gap-2 px-3 titlebar-no-drag"
            onClick={handleCreateConversation}
            disabled={!serverConnection.ready}
          >
            <Plus size={16} />
            <span className="flex-1 text-left">{getSidebarLabel("sidebar.newConversation")}</span>
            <kbd className="font-sans text-xs font-normal tracking-wide text-muted-foreground/70">
              {NEW_CONVERSATION_SHORTCUT_LABEL}
            </kbd>
          </Button>

          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => setActiveView("workbench")}
              className={cn(
                "flex items-center gap-2 rounded-[10px] px-3 py-[7px] text-left text-sm transition-colors duration-100 titlebar-no-drag",
                activeView === "workbench"
                  ? "bg-foreground/[0.08] text-foreground"
                  : "text-foreground/70 hover:bg-foreground/[0.04] hover:text-foreground",
              )}
            >
              <Workflow size={15} className="shrink-0 text-muted-foreground" />
              {getWorkbenchLabel("workbench.title")}
            </button>
            <button
              type="button"
              className={cn(
                "flex items-center gap-2 rounded-[10px] px-3 py-[7px] text-left text-sm transition-colors duration-100 titlebar-no-drag",
                activeView === "scheduled-tasks"
                  ? "bg-foreground/[0.08] text-foreground"
                  : "text-foreground/70 hover:bg-foreground/[0.04] hover:text-foreground",
              )}
              onClick={() => openScheduledTasks("tasks")}
            >
              <AlarmClock size={15} className="shrink-0 text-muted-foreground" />
              {getSidebarLabel("sidebar.scheduledTasks")}
            </button>
            <button
              type="button"
              onClick={() => setActiveView("library")}
              className={cn(
                "flex items-center gap-2 rounded-[10px] px-3 py-[7px] text-left text-sm transition-colors duration-100 titlebar-no-drag",
                activeView === "library"
                  ? "bg-foreground/[0.08] text-foreground"
                  : "text-foreground/70 hover:bg-foreground/[0.04] hover:text-foreground",
              )}
            >
              <BookOpen size={15} className="shrink-0 text-muted-foreground" />
              {getSidebarLabel("sidebar.knowledgeBase")}
            </button>
          </div>

          {searchOpen && (
            <Input
              autoFocus
              placeholder={getSidebarLabel("sidebar.searchPlaceholder")}
              maxLength={200}
              aria-label={getSidebarLabel("sidebar.searchToggle")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("");
                  setSearchOpen(false);
                }
              }}
            />
          )}

          <ScrollArea className="flex-1 min-h-0">
            <div className="flex flex-col gap-1 py-1">
              {query.trim() && searchStatus === "loading" ? (
                <output className="px-3 py-4 text-sm text-muted-foreground">
                  {getSidebarLabel("sidebar.searchLoading")}
                </output>
              ) : query.trim() && searchStatus === "failed" ? (
                <div role="alert" className="space-y-2 px-3 py-4 text-sm text-destructive">
                  <p>{getSidebarLabel("sidebar.searchFailed")}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSearchRetry((value) => value + 1)}
                  >
                    {getSidebarLabel("sidebar.searchRetry")}
                  </Button>
                </div>
              ) : searchResults !== null ? (
                searchResults.length > 0 ? (
                  <UnifiedSearchResults
                    results={searchResults}
                    onOpen={(result) => void openSearchResult(result)}
                  />
                ) : (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {getSidebarLabel("sidebar.searchNoResults")}
                  </p>
                )
              ) : (
                <>
                  {pinned.length > 0 && (
                    <div>
                      <div className="flex items-center justify-between px-3 pb-1 pt-2">
                        <span className="text-[11px] font-medium text-muted-foreground/80">
                          {getSidebarLabel("sidebar.pinnedHeading")}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="h-5 w-5"
                          onClick={() => setPinnedOpen((value) => !value)}
                        >
                          {pinnedOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </Button>
                      </div>

                      {pinnedOpen && pinned.map((conversation) => renderConversation(conversation))}
                    </div>
                  )}

                  {taskGroups.map(([taskId, { taskTitle, runs }]) => (
                    <div key={`task-${taskId}`}>
                      <button
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-1 px-3 pb-1 pt-2 text-left"
                        onClick={() =>
                          setTaskGroupsOpen((prev) => ({
                            ...prev,
                            [taskId]: !(prev[taskId] ?? false),
                          }))
                        }
                      >
                        <AlarmClock size={11} className="shrink-0 text-muted-foreground/60" />
                        <span className="text-[11px] font-medium text-muted-foreground/80">
                          {taskTitle}
                        </span>
                      </button>
                      {(taskGroupsOpen[taskId] ?? false) &&
                        runs.map((run) => (
                          // biome-ignore lint/a11y/useSemanticElements: same row layout as the conversation rows
                          <div
                            key={run.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              const conversationId = run.conversationId;
                              if (conversationId) {
                                void loadConversations().then(() => {
                                  searchNavigation.current++;
                                  void selectConversation(conversationId);
                                  setActiveView("chat");
                                });
                              } else {
                                openScheduledTasks("runs");
                              }
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                const conversationId = run.conversationId;
                                if (conversationId) {
                                  void loadConversations().then(() => {
                                    searchNavigation.current++;
                                    void selectConversation(conversationId);
                                    setActiveView("chat");
                                  });
                                } else {
                                  openScheduledTasks("runs");
                                }
                              }
                            }}
                            className="flex cursor-pointer items-center gap-2 rounded-[10px] px-3 py-[7px] text-left text-sm text-foreground/70 transition-colors duration-100 titlebar-no-drag hover:bg-foreground/[0.04] hover:text-foreground"
                          >
                            <Clock size={14} className="shrink-0 text-muted-foreground" />
                            <span className="min-w-0 flex-1 truncate text-xs">
                              {run.startedAt
                                ? new Date(run.startedAt).toLocaleString("zh-CN", {
                                    month: "2-digit",
                                    day: "2-digit",
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })
                                : run.id.slice(0, 8)}
                            </span>
                            <span
                              className={cn(
                                "h-2 w-2 shrink-0 rounded-full",
                                run.status === "completed" && "bg-emerald-500",
                                run.status === "failed" && "bg-red-500",
                                // pending（到点刚建、桌面端尚未认领的一瞬）也算执行中，
                                // 统一蓝色脉冲，一到点就是蓝点，不闪一下灰。
                                (run.status === "running" || run.status === "pending") &&
                                  "bg-blue-500 animate-pulse",
                              )}
                            />
                          </div>
                        ))}
                    </div>
                  ))}

                  {/* Projects: local folders, each grouping the conversations filed
                      under it; selecting one scopes the next conversation to it.
                      Placed above the (unbounded) plain list so it stays reachable. */}
                  <div>
                    <div className="flex items-center justify-between px-3 pb-1 pt-3">
                      <span className="text-[11px] font-medium text-muted-foreground/80">
                        {getSidebarLabel("sidebar.projectsHeading")}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="h-5 w-5"
                        aria-label={getSidebarLabel("sidebar.project.add")}
                        title={getSidebarLabel("sidebar.project.add")}
                        onClick={() => void handleAddProject()}
                        disabled={!serverConnection.ready}
                      >
                        <FolderPlus size={13} />
                      </Button>
                    </div>

                    {serverConnection.loaded && projects.length === 0 && (
                      <p className="px-3 py-2 text-xs text-muted-foreground/70">
                        {getSidebarLabel("sidebar.project.empty")}
                      </p>
                    )}

                    {projects.map((project) => {
                      const items = byProject.get(project.id) ?? [];
                      // Project conversations are part of the history. Keep a
                      // populated project visible until the user explicitly
                      // collapses it, so a refresh cannot make recent chats
                      // appear to disappear into the project row.
                      const open =
                        projectsExpanded[project.id] ??
                        (project.id === activeProjectId ||
                          project.id === currentConversation?.projectId ||
                          items.length > 0);
                      const visibleCount = projectVisibleCounts[project.id] ?? PROJECT_PAGE_SIZE;
                      const visible = items.slice(0, visibleCount);
                      const remaining = items.length - visible.length;
                      const isScope = activeProjectId === project.id && !currentConversation;
                      return (
                        <div key={`project-${project.id}`}>
                          {projectRenamingId === project.id ? (
                            <div className="px-2 py-1">
                              <Input
                                autoFocus
                                value={projectRenameValue}
                                onChange={(event) => setProjectRenameValue(event.target.value)}
                                onBlur={() => void handleSubmitProjectRename(project)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter")
                                    void handleSubmitProjectRename(project);
                                  if (event.key === "Escape") setProjectRenamingId(null);
                                }}
                              />
                            </div>
                          ) : (
                            <div
                              className={cn(
                                "group flex items-center gap-1 rounded-[10px] border border-transparent pl-1.5 pr-1 text-sm transition-colors duration-100 titlebar-no-drag",
                                isScope
                                  ? "bg-foreground/[0.08] text-foreground"
                                  : "text-foreground/80 hover:bg-foreground/[0.04] hover:text-foreground",
                              )}
                              title={project.rootPath}
                            >
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-1 py-2 text-left"
                                onClick={() => {
                                  if (open) toggleProjectExpanded(project.id);
                                  else handleSelectProject(project);
                                }}
                                aria-expanded={open}
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground/60">
                                  {project.isStarred ? (
                                    <Star
                                      size={13}
                                      className="shrink-0 fill-amber-400 text-amber-400"
                                    />
                                  ) : open ? (
                                    <FolderOpen
                                      size={13}
                                      className="shrink-0 text-muted-foreground"
                                    />
                                  ) : (
                                    <Folder size={13} className="shrink-0 text-muted-foreground" />
                                  )}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {project.name}
                                </span>
                              </button>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
                                  >
                                    <MoreHorizontal size={13} />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-44">
                                  <DropdownMenuItem onClick={() => handleSelectProject(project)}>
                                    <Plus size={14} />
                                    {getSidebarLabel("sidebar.project.newConversation")}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => void handleToggleProjectStar(project)}
                                  >
                                    <Star size={14} />
                                    {getSidebarLabel(
                                      project.isStarred
                                        ? "sidebar.project.unstar"
                                        : "sidebar.project.star",
                                    )}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setProjectRenamingId(project.id);
                                      setProjectRenameValue(project.name);
                                    }}
                                  >
                                    <Pencil size={14} />
                                    {getSidebarLabel("sidebar.project.rename")}
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    className="text-destructive focus:text-destructive"
                                    onClick={() =>
                                      window.setTimeout(() => setPendingRemoveProject(project), 0)
                                    }
                                  >
                                    <Trash2 size={14} />
                                    {getSidebarLabel("sidebar.project.remove")}
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          )}

                          {open && items.length === 0 && (
                            <p className="py-1.5 pl-7 pr-3 text-xs text-muted-foreground/60">
                              {getSidebarLabel("sidebar.project.noConversations")}
                            </p>
                          )}
                          {open &&
                            visible.map((conversation) => renderConversation(conversation, true))}
                          {open && remaining > 0 && (
                            <button
                              type="button"
                              className="w-full py-1.5 pl-7 pr-3 text-left text-xs text-muted-foreground/70 transition-colors hover:text-foreground"
                              onClick={() =>
                                setProjectVisibleCounts((prev) => ({
                                  ...prev,
                                  [project.id]: visibleCount + PROJECT_PAGE_STEP,
                                }))
                              }
                            >
                              {formatSidebarLabel("sidebar.project.loadMore", { count: remaining })}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {plain.length > 0 && projects.length > 0 && (
                    <p className="px-3 pb-0 pt-3 text-[11px] font-medium text-muted-foreground/80">
                      {getSidebarLabel("sidebar.conversationsHeading")}
                    </p>
                  )}

                  <SidebarConversationGroups
                    groups={groups}
                    renderConversation={renderConversation}
                    retainedConversationIds={retainedConversationIds}
                  />

                  {plain.length === 0 && (
                    <p className="py-8 text-center text-xs text-muted-foreground">
                      {serverConnection.loaded
                        ? getSidebarLabel("sidebar.emptyState")
                        : connectionNoticeLabel}
                    </p>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </div>
      </div>

      <div className="flex items-center gap-1 border-t border-border/50 px-2 py-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="titlebar-no-drag flex min-w-0 flex-1 items-center gap-2 rounded-[10px] px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
            >
              <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
                {user?.username?.slice(0, 1)?.toUpperCase() || (serverConnection.loaded ? "U" : "")}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium leading-4">
                  {user?.username || (serverConnection.loaded ? "User" : connectionNoticeLabel)}
                </div>
                {user?.email && !user.email.endsWith("@openhorn.local") && (
                  <div className="truncate text-[11px] leading-4 text-muted-foreground">
                    {user.email}
                  </div>
                )}
              </div>
              <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="w-44">
            <DropdownMenuLabel>
              {user?.username || (serverConnection.loaded ? "User" : connectionNoticeLabel)}
            </DropdownMenuLabel>
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          aria-label={getSidebarLabel("sidebar.settings")}
          title={getSidebarLabel("sidebar.settings")}
          onClick={() => openSettings("channels")}
          className={cn(
            "titlebar-no-drag inline-flex size-8 shrink-0 items-center justify-center rounded-[10px] transition-colors",
            activeView === "settings"
              ? "bg-foreground/[0.08] text-foreground"
              : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
          )}
        >
          <Settings size={17} />
        </button>
      </div>

      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => !open && setPendingDelete(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{getSidebarLabel("sidebar.deleteDialog.title")}</DialogTitle>
            <DialogDescription>
              {getSidebarLabel("sidebar.deleteDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              {getSidebarLabel("sidebar.deleteDialog.cancel")}
            </Button>
            <Button
              ref={(el) => {
                queueMicrotask(() => el?.focus());
              }}
              variant="destructive"
              onClick={() => {
                const target = pendingDelete;
                setPendingDelete(null);
                if (target) {
                  void handleDeleteConversation(target);
                }
              }}
            >
              {getSidebarLabel("sidebar.deleteDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(pendingRemoveProject)}
        onOpenChange={(open) => !open && setPendingRemoveProject(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{getSidebarLabel("sidebar.project.removeDialog.title")}</DialogTitle>
            <DialogDescription>
              {getSidebarLabel("sidebar.project.removeDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingRemoveProject(null)}>
              {getSidebarLabel("sidebar.project.removeDialog.cancel")}
            </Button>
            <Button
              ref={(el) => {
                queueMicrotask(() => el?.focus());
              }}
              variant="destructive"
              onClick={() => {
                const target = pendingRemoveProject;
                setPendingRemoveProject(null);
                if (target) void handleRemoveProject(target);
              }}
            >
              {getSidebarLabel("sidebar.project.removeDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
