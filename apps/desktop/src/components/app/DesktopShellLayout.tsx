import { PanelLeft, PanelRightOpen } from "lucide-react";
import { useEffect } from "react";
import { Button, cn } from "ui";
import { usePendingSidecarApproval } from "../../hooks/useSidecarAgentRun";
import { agentPanelLabels, getPreviewLabel, getSidebarLabel } from "../../lib/i18n/agent";
import { useChatStore } from "../../stores/chatStore";
import { type DesktopActiveView, useDesktopShellStore } from "../../stores/desktopShellStore";
import { usePreviewPanelStore } from "../../stores/previewPanelStore";
import { DesktopPreviewPanel } from "../preview/DesktopPreviewPanel";
import { DesktopLeftSidebar } from "./DesktopLeftSidebar";

export function DesktopShellLayout({
  children,
  activeView,
}: {
  children: React.ReactNode;
  activeView: DesktopActiveView;
}) {
  const needsOuterPadding = activeView === "settings";
  const nativeScroll = activeView === "settings";
  const sidebarCollapsed = useDesktopShellStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useDesktopShellStore((state) => state.setSidebarCollapsed);
  const setActiveView = useDesktopShellStore((state) => state.setActiveView);
  const { pendingApproval, activeRun } = usePendingSidecarApproval();
  const currentConversationId = useChatStore((state) => state.currentConversation?.id ?? null);
  const approvalConversationTitle = useChatStore((state) => {
    const convId = activeRun?.conversationId;
    if (!convId) return null;
    return (
      state.conversations.find((c) => c.id === convId)?.title ??
      (state.currentConversation?.id === convId ? state.currentConversation.title : null)
    );
  });
  const showGlobalApprovalBanner =
    Boolean(pendingApproval) &&
    (activeView !== "chat" ||
      (Boolean(activeRun?.conversationId) && activeRun?.conversationId !== currentConversationId));
  const previewOpen = usePreviewPanelStore((state) => state.isOpen);
  const previewCollapsed = usePreviewPanelStore((state) => state.collapsed);
  const previewTabCount = usePreviewPanelStore((state) => state.tabs.length);
  const expandPreview = usePreviewPanelStore((state) => state.expandPanel);
  const togglePreview = usePreviewPanelStore((state) => state.togglePanel);

  // ⌘⇧E / Ctrl+Shift+E — collapse / expand the preview panel. Only meaningful
  // while it has tabs; ⌘N (new conversation) is the only other shell shortcut.
  useEffect(() => {
    if (!previewOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "e" ||
        !(event.metaKey || event.ctrlKey) ||
        !event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      togglePreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen, togglePreview]);

  return (
    <div className="flex h-dvh w-dvw overflow-hidden bg-background">
      {/* Flush panes divided by a hairline (rather than two floating cards): the
          sidebar carries a faint tint, the content pane stays plain. */}
      {!sidebarCollapsed && (
        <div className="w-[272px] shrink-0 overflow-hidden border-r border-border/60 bg-muted/60">
          <DesktopLeftSidebar />
        </div>
      )}

      <div className="relative flex min-w-0 flex-1 flex-col">
        {sidebarCollapsed && (
          <div className="absolute left-0 top-0 z-10 px-2 py-2 titlebar-traffic-light-inset">
            <Button
              variant="ghost"
              size="icon-sm"
              className="titlebar-no-drag"
              aria-label={getSidebarLabel("sidebar.expand")}
              title={getSidebarLabel("sidebar.expand")}
              onClick={() => setSidebarCollapsed(false)}
            >
              <PanelLeft size={17} />
            </Button>
          </div>
        )}

        {previewOpen && previewCollapsed && (
          <div className="absolute right-2 top-2 z-10">
            <Button
              variant="ghost"
              size="icon-sm"
              className="titlebar-no-drag relative"
              aria-label={getPreviewLabel("preview.panel.expand")}
              title={`${getPreviewLabel("preview.panel.expand")} (⌘⇧E)`}
              onClick={expandPreview}
            >
              <PanelRightOpen size={17} />
              {previewTabCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground/80 px-1 text-[9px] font-medium leading-none text-background"
                >
                  {previewTabCount > 9 ? "9+" : previewTabCount}
                </span>
              )}
            </Button>
          </div>
        )}

        {showGlobalApprovalBanner && pendingApproval && (
          <output
            data-testid="global-approval-banner"
            className="titlebar-no-drag flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-medium">{agentPanelLabels.toolApprovalPendingBanner}</span>
              <code className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-900">
                {pendingApproval.toolName || "tool"}
              </code>
              {approvalConversationTitle ? (
                <span className="truncate text-amber-900/80">{approvalConversationTitle}</span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveView("chat");
                if (activeRun?.conversationId) {
                  void useChatStore.getState().selectConversation(activeRun.conversationId);
                }
              }}
              className="shrink-0 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-950 transition-colors hover:bg-amber-100"
            >
              {agentPanelLabels.toolApprovalJumpAction}
            </button>
          </output>
        )}

        <div
          data-tauri-drag-region
          className={cn("min-h-0 flex-1 overflow-hidden", needsOuterPadding ? "p-4" : "p-2")}
        >
          <div
            className={cn(
              "h-full min-h-0 min-w-0 w-full overflow-x-hidden",
              nativeScroll ? "overflow-y-auto" : "overflow-y-hidden",
            )}
          >
            {children}
          </div>
        </div>
      </div>

      {/* Third column: file / web preview opened from links in replies. Only
          mounted while open so the child webviews it owns are torn down with it;
          collapsing merely hides it so those webviews keep their state. */}
      {previewOpen && <DesktopPreviewPanel collapsed={previewCollapsed} />}
    </div>
  );
}
