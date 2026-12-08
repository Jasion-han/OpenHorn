import {
  Activity,
  Calendar,
  ChevronDown,
  Clock,
  CloudSun,
  Coffee,
  FileText,
  Globe,
  Languages,
  Lightbulb,
  MapPin,
  MessageCircle,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Pencil,
  PenLine,
  Play,
  Plus,
  Trash2,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ScheduledTaskFrequency } from "shared/types";
import {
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
  DropdownMenuTrigger,
  ScrollArea,
  Switch,
} from "ui";
import { wakeBackgroundTaskRunner } from "../../lib/backgroundTaskRunner";
import { getScheduledTaskLabel, getScheduledTaskTemplateLabel } from "../../lib/i18n/agent";
import { notifyError, notifySuccess } from "../../lib/notify";
import { useChatStore } from "../../stores/chatStore";
import { useDesktopShellStore } from "../../stores/desktopShellStore";
import { useScheduledTaskStore } from "../../stores/scheduledTaskStore";
import { type RecipeScheduleHandoff, useWorkbenchStore } from "../../stores/workbenchStore";
import { CreateTaskDialog } from "./CreateTaskDialog";

const TEMPLATES: {
  title: string;
  prompt: string;
  frequency: ScheduledTaskFrequency;
  time: string;
  icon: typeof FileText;
}[] = [
  {
    title: getScheduledTaskTemplateLabel("financeTitle"),
    prompt: getScheduledTaskTemplateLabel("financePrompt"),
    frequency: "daily",
    time: "08:00",
    icon: FileText,
  },
  {
    title: getScheduledTaskTemplateLabel("workspaceCleanupTitle"),
    prompt: getScheduledTaskTemplateLabel("workspaceCleanupPrompt"),
    frequency: "weekly_mon",
    time: "09:30",
    icon: Calendar,
  },
  {
    title: getScheduledTaskTemplateLabel("englishWordsTitle"),
    prompt: getScheduledTaskTemplateLabel("englishWordsPrompt"),
    frequency: "daily",
    time: "09:00",
    icon: Languages,
  },
  {
    title: getScheduledTaskTemplateLabel("weeklyReportTitle"),
    prompt: getScheduledTaskTemplateLabel("weeklyReportPrompt"),
    frequency: "weekly_fri",
    time: "17:00",
    icon: FileText,
  },
  {
    title: getScheduledTaskTemplateLabel("techNewsTitle"),
    prompt: getScheduledTaskTemplateLabel("techNewsPrompt"),
    frequency: "daily",
    time: "08:30",
    icon: Globe,
  },
  {
    title: getScheduledTaskTemplateLabel("noonRelaxTitle"),
    prompt: getScheduledTaskTemplateLabel("noonRelaxPrompt"),
    frequency: "daily",
    time: "12:30",
    icon: Coffee,
  },
  {
    title: getScheduledTaskTemplateLabel("dailyQuoteTitle"),
    prompt: getScheduledTaskTemplateLabel("dailyQuotePrompt"),
    frequency: "daily",
    time: "07:30",
    icon: MessageCircle,
  },
  {
    title: getScheduledTaskTemplateLabel("brainTeaserTitle"),
    prompt: getScheduledTaskTemplateLabel("brainTeaserPrompt"),
    frequency: "daily",
    time: "10:00",
    icon: Lightbulb,
  },
  {
    title: getScheduledTaskTemplateLabel("historyTodayTitle"),
    prompt: getScheduledTaskTemplateLabel("historyTodayPrompt"),
    frequency: "daily",
    time: "08:30",
    icon: Calendar,
  },
  {
    title: getScheduledTaskTemplateLabel("tomorrowWeatherTitle"),
    prompt: getScheduledTaskTemplateLabel("tomorrowWeatherPrompt"),
    frequency: "daily",
    time: "17:30",
    icon: CloudSun,
  },
  {
    title: getScheduledTaskTemplateLabel("weekendPlanTitle"),
    prompt: getScheduledTaskTemplateLabel("weekendPlanPrompt"),
    frequency: "weekly_fri",
    time: "18:00",
    icon: MapPin,
  },
  {
    title: getScheduledTaskTemplateLabel("dailyAiTitle"),
    prompt: getScheduledTaskTemplateLabel("dailyAiPrompt"),
    frequency: "daily",
    time: "09:00",
    icon: Zap,
  },
  {
    title: getScheduledTaskTemplateLabel("eveningReviewTitle"),
    prompt: getScheduledTaskTemplateLabel("eveningReviewPrompt"),
    frequency: "daily",
    time: "22:00",
    icon: Moon,
  },
  {
    title: getScheduledTaskTemplateLabel("weeklyFitnessTitle"),
    prompt: getScheduledTaskTemplateLabel("weeklyFitnessPrompt"),
    frequency: "weekly_mon",
    time: "07:30",
    icon: Activity,
  },
];

function formatFrequency(freq: string): string {
  const key = `scheduledTask.freq.${freq}` as Parameters<typeof getScheduledTaskLabel>[0];
  return getScheduledTaskLabel(key);
}

function formatNextRun(date: Date | undefined | null): string {
  if (!date) return "-";
  const d = new Date(date);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${minutes}`;
}

export function ScheduledTasksView() {
  const tab = useDesktopShellStore((s) => s.scheduledTasksTab);
  const runsTaskId = useDesktopShellStore((s) => s.scheduledTaskRunsTaskId);
  const openScheduledTasks = useDesktopShellStore((s) => s.openScheduledTasks);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [templateData, setTemplateData] = useState<{
    title: string;
    prompt: string;
    frequency: ScheduledTaskFrequency;
    time: string;
    notifyOnComplete?: boolean;
  } | null>(null);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const recipeScheduleDraft = useWorkbenchStore((state) => state.recipeScheduleDraft);
  const [recipeSchedule, setRecipeSchedule] = useState<RecipeScheduleHandoff | null>(null);
  useEffect(() => {
    if (!recipeScheduleDraft) return;
    // Keep the handoff in memory until confirmation/cancellation. StrictMode
    // may repeat this effect; consuming by deletion would lose the form.
    setEditingTaskId(null);
    setRecipeSchedule(recipeScheduleDraft);
    setTemplateData({
      title: recipeScheduleDraft.title,
      prompt: recipeScheduleDraft.prompt,
      frequency: "daily",
      time: "09:00",
      notifyOnComplete: true,
    });
    setDialogOpen(true);
  }, [recipeScheduleDraft]);
  const [runningTaskIds, setRunningTaskIds] = useState<Set<string>>(new Set());
  const navigationEpoch = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tab/filter changes invalidate a pending navigation even while the view stays mounted
  useEffect(() => {
    navigationEpoch.current++;
    return () => {
      navigationEpoch.current++;
    };
  }, [tab, runsTaskId]);
  const [deleteTarget, setDeleteTarget] = useState<{
    kind: "task" | "run";
    id: string;
    title: string;
  } | null>(null);
  const [deleteError, setDeleteError] = useState(false);

  const {
    tasks,
    runs,
    taskRuns,
    loading,
    error,
    runsLoading,
    runsErrors,
    pendingTasks,
    pendingRuns,
    loadTasks,
    loadRuns,
    deleteTask,
    deleteRun,
    toggleTask,
    runTaskNow,
  } = useScheduledTaskStore();
  const setActiveView = useDesktopShellStore((s) => s.setActiveView);
  const setPrefillComposer = useDesktopShellStore((s) => s.setPrefillComposer);
  const startNewConversation = useChatStore((s) => s.startNewConversation);

  useEffect(() => {
    void loadTasks();
    void loadRuns(runsTaskId ?? undefined);
    const timer = setInterval(() => {
      void loadTasks();
      void loadRuns(runsTaskId ?? undefined);
    }, 30_000);
    return () => clearInterval(timer);
  }, [loadTasks, loadRuns, runsTaskId]);

  const editingRecipe = editingTaskId
    ? tasks.find((task) => task.id === editingTaskId)?.recipeSnapshot
    : undefined;
  const visibleRuns = runsTaskId ? (taskRuns[runsTaskId] ?? []) : runs;
  const runsKey = runsTaskId ?? "";
  const runsTaskTitle = tasks.find((task) => task.id === runsTaskId)?.title ?? runsTaskId;
  const activeRuns = new Map(
    runs
      .filter((run) => run.status === "pending" || run.status === "running")
      .map((run) => [run.taskId, run.status]),
  );

  const clearRecipeHandoff = () => {
    if (recipeSchedule) useWorkbenchStore.getState().clearRecipeSchedule(recipeSchedule.handoffId);
    setRecipeSchedule(null);
  };
  const handleTemplateClick = (tpl: (typeof TEMPLATES)[0]) => {
    clearRecipeHandoff();
    setEditingTaskId(null);
    setTemplateData({
      title: tpl.title,
      prompt: tpl.prompt,
      frequency: tpl.frequency,
      time: tpl.time,
    });
    setDialogOpen(true);
  };

  const handleNewTask = () => {
    clearRecipeHandoff();
    setTemplateData(null);
    setEditingTaskId(null);
    setDialogOpen(true);
  };

  const handleEdit = (task: (typeof tasks)[0]) => {
    clearRecipeHandoff();
    setEditingTaskId(task.id);
    setTemplateData({
      title: task.title,
      prompt: task.prompt,
      frequency: task.frequency,
      time: task.time,
      notifyOnComplete: task.notifyOnComplete,
    });
    setDialogOpen(true);
  };

  const selectConversation = useChatStore((s) => s.selectConversation);

  const handleRunNow = async (task: (typeof tasks)[0]) => {
    if (runningTaskIds.has(task.id) || pendingTasks[task.id] || activeRuns.has(task.id)) return;
    const epoch = navigationEpoch.current;
    const ownsNavigation = () =>
      epoch === navigationEpoch.current &&
      useDesktopShellStore.getState().activeView === "scheduled-tasks";
    setRunningTaskIds((prev) => new Set(prev).add(task.id));
    const conversationId = await runTaskNow(task.id);
    setRunningTaskIds((prev) => {
      const next = new Set(prev);
      next.delete(task.id);
      return next;
    });
    if (conversationId) {
      wakeBackgroundTaskRunner();
      void loadRuns();
      void loadTasks();
      notifySuccess(
        getScheduledTaskLabel("scheduledTask.notify.queuedTitle"),
        getScheduledTaskLabel("scheduledTask.notify.queuedBody"),
      );
      if (!ownsNavigation() || useChatStore.getState().isStreaming) return;
      try {
        await useChatStore.getState().loadConversations();
        if (!ownsNavigation()) return;
        await selectConversation(conversationId);
        if (ownsNavigation()) setActiveView("chat");
      } catch {
        notifyError(
          getScheduledTaskLabel("scheduledTask.notify.openFailedTitle"),
          getScheduledTaskLabel("scheduledTask.notify.openFailedBody"),
        );
      }
    } else {
      notifyError(
        getScheduledTaskLabel("scheduledTask.notify.runFailedTitle"),
        getScheduledTaskLabel("scheduledTask.notify.runFailedBody"),
      );
    }
  };

  const handleToggle = async (id: string) => {
    if (!(await toggleTask(id)))
      notifyError(
        getScheduledTaskLabel("scheduledTask.notify.updateFailedTitle"),
        getScheduledTaskLabel("scheduledTask.notify.toggleFailedBody"),
      );
  };
  const deleting =
    !!deleteTarget &&
    (deleteTarget.kind === "task"
      ? pendingTasks[deleteTarget.id] === "delete"
      : !!pendingRuns[deleteTarget.id]);
  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleteError(false);
    const success =
      deleteTarget.kind === "task"
        ? await deleteTask(deleteTarget.id)
        : await deleteRun(deleteTarget.id);
    if (!success) {
      setDeleteError(true);
      return;
    }
    setDeleteTarget(null);
    notifySuccess(
      getScheduledTaskLabel("scheduledTask.notify.deletedTitle"),
      getScheduledTaskLabel(
        deleteTarget.kind === "task"
          ? "scheduledTask.notify.deletedBody"
          : "scheduledTask.notify.runDeletedBody",
      ),
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div data-tauri-drag-region className="shrink-0" style={{ height: "24px" }} />
      <ScrollArea className="flex-1 min-h-0">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 pb-8">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-2xl font-bold">{getScheduledTaskLabel("scheduledTask.title")}</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {getScheduledTaskLabel("scheduledTask.subtitle")}
              </p>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button className="gap-1.5">
                  <Plus size={16} />
                  {getScheduledTaskLabel("scheduledTask.newTask")}
                  <ChevronDown size={14} className="ml-0.5 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem
                  onClick={() => {
                    startNewConversation();
                    setPrefillComposer(getScheduledTaskTemplateLabel("createTaskPrefill"));
                    setActiveView("chat");
                  }}
                >
                  <MessageSquare size={14} />
                  {getScheduledTaskLabel("scheduledTask.createViaChat")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={handleNewTask}>
                  <PenLine size={14} />
                  {getScheduledTaskLabel("scheduledTask.createManually")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex gap-1 rounded-lg bg-muted/60 p-1 w-fit">
            <button
              type="button"
              className={cn(
                "rounded-md px-4 py-1.5 text-sm font-medium transition-colors",
                tab === "tasks"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => openScheduledTasks("tasks")}
            >
              {getScheduledTaskLabel("scheduledTask.tab.tasks")}
            </button>
            <button
              type="button"
              className={cn(
                "rounded-md px-4 py-1.5 text-sm font-medium transition-colors",
                tab === "runs"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => openScheduledTasks("runs")}
            >
              {getScheduledTaskLabel("scheduledTask.tab.runs")}
            </button>
          </div>

          {tab === "tasks" && (
            <div className="flex flex-col gap-6">
              {error ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 text-sm text-destructive"
                >
                  <p>{getScheduledTaskLabel("scheduledTask.loadFailed")}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={loading}
                    onClick={() => void loadTasks()}
                  >
                    {getScheduledTaskLabel("scheduledTask.retry")}
                  </Button>
                </div>
              ) : null}
              {loading && tasks.length === 0 ? (
                <div className="flex justify-center py-12">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                </div>
              ) : tasks.length === 0 && !error ? (
                <div className="flex flex-col items-center gap-2 py-12 text-muted-foreground">
                  <Clock size={48} strokeWidth={1} />
                  <p className="text-sm">{getScheduledTaskLabel("scheduledTask.emptyState")}</p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {tasks.map((task) => (
                    <div
                      key={task.id}
                      className="group flex items-center justify-between rounded-xl border border-border/60 bg-background px-4 py-3"
                    >
                      <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                        <span className="font-medium text-sm truncate">{task.title}</span>
                        {task.recipeSnapshot ? (
                          <span
                            className="text-xs text-muted-foreground truncate"
                            data-testid="scheduled-task-recipe-source"
                          >
                            {getScheduledTaskLabel("scheduledTask.recipe.source")
                              .replace("{title}", task.recipeSnapshot.spec.title)
                              .replace("{version}", String(task.recipeSnapshot.version))}
                          </span>
                        ) : null}
                        <span className="text-xs text-muted-foreground truncate">
                          {task.prompt}
                        </span>
                        <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
                          <span className="flex items-center gap-1">
                            <Clock size={12} />
                            {formatFrequency(task.frequency)} {task.time}
                          </span>
                          <span>
                            {getScheduledTaskLabel(
                              task.enabled
                                ? "scheduledTask.state.enabled"
                                : "scheduledTask.state.paused",
                            )}
                          </span>
                          {runningTaskIds.has(task.id) ? (
                            <span className="flex items-center gap-1 text-primary">
                              <span className="h-3 w-3 animate-spin rounded-full border border-primary border-t-transparent" />
                              {getScheduledTaskLabel("scheduledTask.submitting")}
                            </span>
                          ) : activeRuns.has(task.id) ? (
                            <span>
                              {getScheduledTaskLabel(
                                activeRuns.get(task.id) === "pending"
                                  ? "scheduledTask.runStatus.pending"
                                  : "scheduledTask.runStatus.running",
                              )}
                            </span>
                          ) : pendingTasks[task.id] ? (
                            <span aria-live="polite">
                              {getScheduledTaskLabel("scheduledTask.updating")}
                            </span>
                          ) : (
                            task.enabled &&
                            task.nextRunAt && (
                              <span>
                                {getScheduledTaskLabel("scheduledTask.nextRun")}:{" "}
                                {formatNextRun(task.nextRunAt)}
                              </span>
                            )
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <Switch
                          checked={task.enabled}
                          disabled={!!pendingTasks[task.id]}
                          aria-label={task.title}
                          onCheckedChange={() => void handleToggle(task.id)}
                        />
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={getScheduledTaskLabel(
                                "scheduledTask.action.moreFor",
                              ).replace("{title}", task.title)}
                              disabled={!!pendingTasks[task.id]}
                              className="h-8 w-8 text-muted-foreground hover:text-foreground"
                            >
                              <MoreHorizontal size={14} />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-36">
                            {activeRuns.has(task.id) ? (
                              <DropdownMenuLabel className="whitespace-normal text-xs font-normal text-muted-foreground">
                                {getScheduledTaskLabel("scheduledTask.action.activeHint")}
                              </DropdownMenuLabel>
                            ) : null}
                            <DropdownMenuItem onClick={() => openScheduledTasks("runs", task.id)}>
                              <Clock size={14} />
                              {getScheduledTaskLabel("scheduledTask.tab.runs")}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={
                                runningTaskIds.has(task.id) ||
                                !!pendingTasks[task.id] ||
                                activeRuns.has(task.id)
                              }
                              onClick={() => void handleRunNow(task)}
                            >
                              <Play size={14} />
                              {getScheduledTaskLabel("scheduledTask.action.runNow")}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => handleEdit(task)}>
                              <Pencil size={14} />
                              {getScheduledTaskLabel("scheduledTask.action.edit")}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              disabled={activeRuns.has(task.id)}
                              onClick={() => {
                                setDeleteError(false);
                                setDeleteTarget({ kind: "task", id: task.id, title: task.title });
                              }}
                            >
                              <Trash2 size={14} />
                              {getScheduledTaskLabel("scheduledTask.action.delete")}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <details className="border-t pt-3">
                <summary className="w-fit cursor-pointer rounded py-1 text-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                  {getScheduledTaskLabel("scheduledTask.templateHeading")}
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {TEMPLATES.map((tpl) => {
                    const Icon = tpl.icon;
                    return (
                      <button
                        key={tpl.title}
                        type="button"
                        className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background p-4 text-left transition-colors hover:border-border hover:bg-muted/30"
                        onClick={() => handleTemplateClick(tpl)}
                      >
                        <div className="flex items-start gap-3">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted">
                            <Icon size={18} className="text-muted-foreground" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="font-medium text-sm">{tpl.title}</p>
                            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                              {tpl.prompt}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 text-xs text-muted-foreground">
                          <Clock size={12} />
                          {formatFrequency(tpl.frequency)} {tpl.time}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </details>
            </div>
          )}

          {tab === "runs" && (
            <div className="flex flex-col gap-2">
              {runsErrors[runsKey] ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 text-sm text-destructive"
                >
                  <p>{getScheduledTaskLabel("scheduledTask.runsLoadFailed")}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={runsLoading[runsKey]}
                    onClick={() => void loadRuns(runsTaskId ?? undefined)}
                  >
                    {getScheduledTaskLabel("scheduledTask.retry")}
                  </Button>
                </div>
              ) : null}
              {runsTaskId && (
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate text-sm font-medium">{runsTaskTitle}</span>
                  <Button variant="ghost" size="sm" onClick={() => openScheduledTasks("runs")}>
                    {getScheduledTaskLabel("scheduledTask.runsAll")}
                  </Button>
                </div>
              )}
              {runsLoading[runsKey] && visibleRuns.length === 0 ? (
                <output className="py-12 text-center text-sm text-muted-foreground">
                  {getScheduledTaskLabel("scheduledTask.loadingRuns")}
                </output>
              ) : visibleRuns.length === 0 && !runsErrors[runsKey] ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {getScheduledTaskLabel("scheduledTask.runsEmpty")}
                </p>
              ) : (
                visibleRuns.map((run) => (
                  <div
                    key={run.id}
                    className="group flex items-center justify-between rounded-xl border border-border/60 bg-background px-4 py-3"
                  >
                    <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                      <span className="text-sm font-medium truncate">
                        {run.taskTitle ?? run.taskId}
                      </span>
                      {run.result && (
                        <span className="text-xs text-muted-foreground line-clamp-2">
                          {run.result}
                        </span>
                      )}
                      {(run.error || run.errorCode) && (
                        <span className="text-xs text-destructive line-clamp-1">
                          {run.errorCode === "lease_expired"
                            ? getScheduledTaskLabel("scheduledTask.run.interrupted")
                            : run.errorCode === "missed"
                              ? getScheduledTaskLabel("scheduledTask.run.missed")
                              : run.error}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-xs font-medium",
                          run.status === "completed" &&
                            "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
                          run.status === "failed" &&
                            "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
                          // pending 与 running 都算执行中，统一蓝色。
                          (run.status === "running" || run.status === "pending") &&
                            "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
                        )}
                      >
                        {getScheduledTaskLabel(
                          `scheduledTask.runStatus.${run.status}` as Parameters<
                            typeof getScheduledTaskLabel
                          >[0],
                        )}
                      </span>
                      <span className="text-xs text-muted-foreground whitespace-nowrap">
                        {formatNextRun(run.startedAt)}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        aria-label={getScheduledTaskLabel(
                          "scheduledTask.action.deleteRunFor",
                        ).replace("{title}", run.taskTitle ?? run.taskId)}
                        disabled={
                          !!pendingRuns[run.id] ||
                          run.status === "pending" ||
                          run.status === "running"
                        }
                        onClick={() => {
                          setDeleteError(false);
                          setDeleteTarget({
                            kind: "run",
                            id: run.id,
                            title: run.taskTitle ?? run.taskId,
                          });
                        }}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          <CreateTaskDialog
            open={dialogOpen}
            onOpenChange={(open) => {
              setDialogOpen(open);
              if (!open) {
                clearRecipeHandoff();
                setTemplateData(null);
                setEditingTaskId(null);
              }
            }}
            editTaskId={editingTaskId ?? undefined}
            initialTitle={templateData?.title}
            initialPrompt={templateData?.prompt}
            initialFrequency={templateData?.frequency}
            initialTime={templateData?.time}
            initialNotifyOnComplete={templateData?.notifyOnComplete}
            recipeSchedule={recipeSchedule}
            recipeSource={
              editingRecipe
                ? { title: editingRecipe.spec.title, version: editingRecipe.version }
                : null
            }
          />
          <Dialog
            open={!!deleteTarget}
            onOpenChange={(open) => {
              if (!open && !deleting) setDeleteTarget(null);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {getScheduledTaskLabel(
                    deleteTarget?.kind === "run"
                      ? "scheduledTask.deleteRunTitle"
                      : "scheduledTask.deleteTitle",
                  )}
                </DialogTitle>
                <DialogDescription>
                  {getScheduledTaskLabel(
                    deleteTarget?.kind === "run"
                      ? "scheduledTask.deleteRunHint"
                      : "scheduledTask.deleteHint",
                  ).replace("{title}", deleteTarget?.title ?? "")}
                </DialogDescription>
              </DialogHeader>
              {deleteError ? (
                <p role="alert" className="text-sm text-destructive">
                  {getScheduledTaskLabel("scheduledTask.deleteFailed")}
                </p>
              ) : null}
              <DialogFooter>
                <Button variant="outline" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                  {getScheduledTaskLabel("scheduledTask.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {getScheduledTaskLabel(
                    deleting ? "scheduledTask.deleting" : "scheduledTask.confirmDelete",
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </ScrollArea>
    </div>
  );
}
