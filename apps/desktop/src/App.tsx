import { lazy, Suspense, useEffect } from "react";
import { Toaster, TooltipProvider } from "ui";
import { DesktopShellLayout } from "./components/app/DesktopShellLayout";
import { DesktopChatArea } from "./components/chat/DesktopChatArea";
import { ThemeListener } from "./components/theme/ThemeListener";
import { useRefreshOnFocus } from "./hooks/useRefreshOnFocus";
import { startBackgroundTaskRunner } from "./lib/backgroundTaskRunner";
import { startServerConnection } from "./lib/serverState";
import { getTauriSidecarPlatform, hasOverlayTitleBar } from "./lib/tauriBridge";
import { useAuthStore } from "./stores/authStore";
import { useDesktopShellStore } from "./stores/desktopShellStore";
import { useSidecarStore } from "./stores/sidecarStore";
import { useWorkbenchStore } from "./stores/workbenchStore";

const LibraryView = lazy(() =>
  import("./components/library/LibraryView").then((m) => ({ default: m.LibraryView })),
);
const ScheduledTasksView = lazy(() =>
  import("./components/scheduled-tasks/ScheduledTasksView").then((m) => ({
    default: m.ScheduledTasksView,
  })),
);
const SettingsView = lazy(() =>
  import("./components/settings/SettingsView").then((m) => ({ default: m.SettingsView })),
);
const WorkbenchView = lazy(() =>
  import("./components/workbench/WorkbenchView").then((m) => ({ default: m.WorkbenchView })),
);
const ArtifactSaveDialog = lazy(() =>
  import("./components/workbench/ArtifactSaveDialog").then((m) => ({
    default: m.ArtifactSaveDialog,
  })),
);

export function App() {
  const activeView = useDesktopShellStore((state) => state.activeView);
  const authReady = useAuthStore((state) => state.ready);
  const artifactMessageId = useWorkbenchStore((state) => state.artifactMessageId);

  useEffect(() => {
    if (hasOverlayTitleBar()) {
      document.documentElement.dataset.titlebar = "overlay";
    }
  }, []);

  useEffect(() => {
    const handleLinkClick = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement).closest("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.href;
      if (!href || href === "#" || href.startsWith("javascript:")) return;
      if (
        href.startsWith("http://localhost") ||
        href.startsWith("https://localhost") ||
        href.startsWith("tauri://")
      )
        return;
      e.preventDefault();
      import("@tauri-apps/plugin-shell")
        .then((mod) => mod.open(href))
        .catch(() => window.open(href, "_blank"));
    };
    document.addEventListener("click", handleLinkClick);
    return () => document.removeEventListener("click", handleLinkClick);
  }, []);

  // The one load of server-backed state (user, channels, conversations,
  // projects, scheduled tasks, prompt templates). It also arms the automatic
  // reconnect: while the server is unreachable the shell shows that state, and
  // the first sign of life reloads all of it.
  useEffect(() => {
    void startServerConnection();
  }, []);

  useRefreshOnFocus();

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const platform = await getTauriSidecarPlatform();
      if (cancelled) return;
      useSidecarStore
        .getState()
        .attachPlatform(
          platform,
          platform === null ? "sidecar runtime requires the desktop shell" : undefined,
        );
      if (platform !== null) {
        void useSidecarStore.getState().start();
        startBackgroundTaskRunner();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (!authReady) {
    return (
      <div className="flex h-dvh w-dvw items-center justify-center gap-3 bg-gradient-to-br from-background via-background to-muted/20">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={200}>
      <ThemeListener />
      <Toaster />
      <DesktopShellLayout activeView={activeView}>
        {activeView === "chat" ? (
          <DesktopChatArea />
        ) : (
          <Suspense fallback={null}>
            {activeView === "library" ? (
              <LibraryView />
            ) : activeView === "workbench" ? (
              <WorkbenchView />
            ) : activeView === "settings" ? (
              <SettingsView />
            ) : (
              <ScheduledTasksView />
            )}
          </Suspense>
        )}
      </DesktopShellLayout>
      {artifactMessageId ? (
        <Suspense fallback={null}>
          <ArtifactSaveDialog
            messageId={artifactMessageId}
            onClose={() => useWorkbenchStore.getState().setArtifactMessageId(null)}
            onSaved={() => useWorkbenchStore.getState().refreshArtifacts()}
          />
        </Suspense>
      ) : null}
    </TooltipProvider>
  );
}
