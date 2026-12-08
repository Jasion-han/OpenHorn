import {
  CheckCircle2,
  Download,
  FileUp,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Trash2,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ImportPartItem, ImportSource } from "shared/types";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  SettingsCard,
  SettingsSection,
  Switch,
  Textarea,
} from "ui";
import {
  formatImportLabel,
  formatMcpSettingsLabel,
  getImportLabel,
  getMcpLabel,
  getMcpSettingsLabel,
} from "../../lib/i18n/agent";
import { notifyError, notifySuccess, notifyWarning } from "../../lib/notify";
import { createServerApi } from "../../lib/serverApi";
import {
  type DiscoveredMcpServer,
  discoverMcpConfigs,
  isDesktopRuntime,
  pickMcpConfigFile,
} from "../../lib/tauriBridge";
import { BACKEND_UP_EVENT } from "../../stores/backendStatusStore";
import { importSourceFromClientLabel, useImportStore } from "../../stores/importStore";
import { useSidecarStore } from "../../stores/sidecarStore";

const api = createServerApi();

/**
 * Writes the MCP import into the import history. The record's source is the
 * client most rows came from (ties → first in row order); other clients are
 * still visible per item via the "来源" detail. A failed write only warns —
 * the servers themselves were already created.
 */
async function recordMcpImport(rows: ImportRow[], items: ImportPartItem[]) {
  if (items.length === 0) return;
  const tally = new Map<ImportSource, number>();
  for (const row of rows) {
    const source = importSourceFromClientLabel(row.client) ?? "file";
    tally.set(source, (tally.get(source) ?? 0) + 1);
  }
  let primary: ImportSource = "file";
  let best = -1;
  for (const [source, count] of tally) {
    if (count > best) {
      best = count;
      primary = source;
    }
  }
  const imported = items.filter((item) => item.status === "imported").length;
  try {
    await api.importRecords.create({
      source: primary,
      kind: "local",
      parts: [
        {
          type: "mcp",
          imported,
          skipped: 0,
          needsAction: items.length - imported,
          items,
        },
      ],
    });
    void useImportStore.getState().loadRecords();
  } catch {
    notifyWarning(
      getImportLabel("import.notify.recordFailedTitle"),
      getImportLabel("import.notify.recordFailedBody"),
    );
  }
}

type MCPServer = {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  isEnabled: boolean;
};

type ImportRow = DiscoveredMcpServer & { exists: boolean };

// Session-only health-check state per server row — deliberately not
// persisted anywhere (a probe result is only trustworthy at probe time).
type McpTestRowState =
  | { status: "testing" }
  | { status: "ok"; toolCount: number; toolNames: string[] }
  | { status: "fail"; error: string };

// Transport type is implied by the config shape — no need to ask for it.
// `url`/`httpUrl` ⇒ http (or sse when declared), otherwise stdio.
function inferMcpType(config: Record<string, unknown>): string {
  const declared = typeof config.type === "string" ? config.type.toLowerCase() : "";
  if (declared === "sse") return "sse";
  if (config.url || config.httpUrl || declared === "http" || declared === "remote") {
    return "http";
  }
  return "stdio";
}

export function McpSettings() {
  const [mcpServers, setMcpServers] = useState<MCPServer[]>([]);
  const [, setLoading] = useState(false);

  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpConfig, setMcpConfig] = useState("{\n  \n}");
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);

  const [editTarget, setEditTarget] = useState<MCPServer | null>(null);
  const [editName, setEditName] = useState("");
  const [editConfig, setEditConfig] = useState("{\n  \n}");
  const [editSaving, setEditSaving] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [importRows, setImportRows] = useState<ImportRow[]>([]);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [importing, setImporting] = useState(false);

  const [testResults, setTestResults] = useState<Record<string, McpTestRowState>>({});
  const [testingAll, setTestingAll] = useState(false);
  const testEpochs = useRef<Record<string, number>>({});
  const configFingerprints = useRef<Record<string, string>>({});
  const sidecarStatus = useSidecarStore((s) => s.status);
  const sidecarReady = sidecarStatus === "ready";

  const loadServers = useCallback(async () => {
    setLoading(true);
    try {
      const { servers } = await api.mcp.listServers();
      const next = (servers || []) as MCPServer[];
      const fingerprints = Object.fromEntries(
        next.map((server) => [
          server.id,
          JSON.stringify([server.name, server.type, server.config]),
        ]),
      );
      const changed = new Set(
        Object.keys(configFingerprints.current).filter(
          (id) => fingerprints[id] !== configFingerprints.current[id],
        ),
      );
      for (const id of changed) testEpochs.current[id] = (testEpochs.current[id] ?? 0) + 1;
      configFingerprints.current = fingerprints;
      setTestResults((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => !changed.has(id))),
      );
      setMcpServers(next);
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("loadFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("loadFailedFallback"),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  useEffect(() => {
    const onUp = () => {
      void loadServers();
    };

    window.addEventListener(BACKEND_UP_EVENT, onUp);
    return () => {
      window.removeEventListener(BACKEND_UP_EVENT, onUp);
    };
  }, [loadServers]);

  const handleCreateMcp = async () => {
    if (!mcpName.trim()) {
      notifyError(getMcpSettingsLabel("configErrorTitle"), getMcpSettingsLabel("nameRequired"));
      return;
    }
    if (mcpServers.some((s) => s.name === mcpName.trim())) {
      notifyError(
        getMcpSettingsLabel("duplicateNameTitle"),
        formatMcpSettingsLabel("duplicateNameMessage", { name: mcpName.trim() }),
      );
      return;
    }

    let parsedConfig: Record<string, unknown>;
    try {
      parsedConfig = JSON.parse(mcpConfig);
      if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig))
        throw new Error("invalid_mcp_config");
    } catch {
      notifyError(
        getMcpLabel("settings.mcp.invalidConfigTitle"),
        getMcpLabel("settings.mcp.invalidConfigObject"),
      );
      return;
    }

    if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig)) {
      notifyError(
        getMcpLabel("settings.mcp.invalidConfigTitle"),
        getMcpLabel("settings.mcp.invalidConfigObject"),
      );
      return;
    }

    setLoading(true);
    try {
      await api.mcp.createServer({
        name: mcpName.trim(),
        type: inferMcpType(parsedConfig),
        config: parsedConfig,
      });
      setMcpModalOpen(false);
      setMcpName("");
      setMcpConfig("{\n  \n}");
      await loadServers();
      notifySuccess(getMcpSettingsLabel("createdTitle"), getMcpSettingsLabel("createdMessage"));
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("createFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("createFailedFallback"),
      );
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteMcp = async (id: string) => {
    setMcpBusyId(id);
    try {
      await api.mcp.deleteServer(id);
      await loadServers();
      notifySuccess(getMcpSettingsLabel("deletedTitle"), getMcpSettingsLabel("deletedMessage"));
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("deleteFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("deleteFailedFallback"),
      );
    } finally {
      setMcpBusyId(null);
    }
  };

  const handleToggleMcp = async (server: MCPServer) => {
    setMcpBusyId(server.id);
    try {
      await api.mcp.updateServer(server.id, { isEnabled: !server.isEnabled });
      await loadServers();
      notifySuccess(
        getMcpSettingsLabel("updatedTitle"),
        getMcpSettingsLabel("statusUpdatedMessage"),
      );
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("updateFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("statusUpdateFailedFallback"),
      );
    } finally {
      setMcpBusyId(null);
    }
  };

  // Health check goes through the sidecar (the real MCP runtime: local
  // PATH / process env), NOT the server's /mcp/servers/:id/test endpoint,
  // which cannot exercise stdio commands from inside a container.
  const handleTestServer = useCallback(async (server: MCPServer) => {
    const client = useSidecarStore.getState().client;
    if (!client) return;
    const epoch = (testEpochs.current[server.id] ?? 0) + 1;
    testEpochs.current[server.id] = epoch;
    setTestResults((prev) => ({ ...prev, [server.id]: { status: "testing" } }));
    let next: McpTestRowState;
    try {
      const result = await client.testMcpServer({ name: server.name, config: server.config });
      next = result.ok
        ? {
            status: "ok",
            toolCount: result.toolCount ?? 0,
            toolNames: result.toolNames ?? [],
          }
        : { status: "fail", error: result.error ?? "unknown error" };
    } catch (error) {
      next = {
        status: "fail",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (
      testEpochs.current[server.id] === epoch &&
      configFingerprints.current[server.id] ===
        JSON.stringify([server.name, server.type, server.config])
    )
      setTestResults((prev) => ({ ...prev, [server.id]: next }));
  }, []);

  const handleTestAll = async () => {
    setTestingAll(true);
    try {
      // Parallel on purpose: total wall time ≈ the slowest single probe
      // (bounded by the sidecar's 15s timeout), each row settles on its own.
      await Promise.all(mcpServers.map((server) => handleTestServer(server)));
    } finally {
      setTestingAll(false);
    }
  };

  const openEdit = (server: MCPServer) => {
    setEditTarget(server);
    setEditName(server.name);
    setEditConfig(JSON.stringify(server.config ?? {}, null, 2));
  };

  const handleUpdateMcp = async () => {
    if (!editTarget) return;
    if (!editName.trim()) {
      notifyError(getMcpSettingsLabel("configErrorTitle"), getMcpSettingsLabel("nameRequired"));
      return;
    }
    let parsedConfig: Record<string, unknown>;
    try {
      parsedConfig = JSON.parse(editConfig);
      if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig))
        throw new Error("invalid_mcp_config");
    } catch {
      notifyError(
        getMcpLabel("settings.mcp.invalidConfigTitle"),
        getMcpLabel("settings.mcp.invalidConfigObject"),
      );
      return;
    }
    if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig)) {
      notifyError(
        getMcpLabel("settings.mcp.invalidConfigTitle"),
        getMcpLabel("settings.mcp.invalidConfigObject"),
      );
      return;
    }
    setEditSaving(true);
    try {
      await api.mcp.updateServer(editTarget.id, {
        name: editName.trim(),
        type: inferMcpType(parsedConfig),
        config: parsedConfig,
      });
      setEditTarget(null);
      await loadServers();
      notifySuccess(getMcpSettingsLabel("savedTitle"), getMcpSettingsLabel("savedMessage"));
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("saveFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("saveFailedFallback"),
      );
    } finally {
      setEditSaving(false);
    }
  };

  // Default-select every freshly-discovered row whose name isn't already
  // configured, so re-importing duplicates is opt-in rather than automatic.
  const mergeImportRows = useCallback(
    (found: DiscoveredMcpServer[], existingNames: Set<string>) => {
      setImportRows((prev) => {
        const seen = new Set(prev.map((r) => `${r.client} ${r.name}`));
        const additions = found
          .filter((s) => !seen.has(`${s.client} ${s.name}`) && !existingNames.has(s.name))
          .map((s) => ({ ...s, exists: false }));
        const next = [...prev, ...additions];
        setSelectedRows((sel) => {
          const updated = new Set(sel);
          next.forEach((_, idx) => {
            if (idx >= prev.length) updated.add(idx);
          });
          return updated;
        });
        return next;
      });
    },
    [],
  );

  const openImport = async () => {
    setImportRows([]);
    setSelectedRows(new Set());
    setDiscovering(true);
    try {
      const found = await discoverMcpConfigs();
      const existingNames = new Set(mcpServers.map((s) => s.name));
      mergeImportRows(found, existingNames);
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("scanFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("scanFailedFallback"),
      );
    } finally {
      setDiscovering(false);
    }
    setImportOpen(true);
  };

  const handlePickFile = async () => {
    try {
      const found = await pickMcpConfigFile();
      if (found === null) return;
      if (found.length === 0) {
        notifyError(getMcpSettingsLabel("noConfigTitle"), getMcpSettingsLabel("noConfigMessage"));
        return;
      }
      const existingNames = new Set(mcpServers.map((s) => s.name));
      mergeImportRows(found, existingNames);
    } catch (error) {
      notifyError(
        getMcpSettingsLabel("readFailedTitle"),
        error instanceof Error ? error.message : getMcpSettingsLabel("readFailedFallback"),
      );
    }
  };

  const toggleRow = (idx: number) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const handleImport = async () => {
    // Same tool may be checked under several platform groups — collapse by
    // signature (first selected occurrence wins) so it's created once.
    const seen = new Set<string>();
    const rows = [...selectedRows]
      .sort((a, b) => a - b)
      .map((idx) => importRows[idx])
      .filter(Boolean)
      .filter((row) => {
        if (seen.has(row.signature)) return false;
        seen.add(row.signature);
        return true;
      });
    if (rows.length === 0) {
      notifyError(getMcpSettingsLabel("unselectedTitle"), getMcpSettingsLabel("unselectedMessage"));
      return;
    }
    setImporting(true);
    let ok = 0;
    const failed: string[] = [];
    const items: ImportPartItem[] = [];
    for (const row of rows) {
      const importedFrom = importSourceFromClientLabel(row.client) ?? "file";
      const detail = formatImportLabel("import.detail.clients", {
        clients: row.clients.join(" · "),
      });
      try {
        const { server } = await api.mcp.createServer({
          name: row.name,
          type: row.type,
          config: row.config,
          importedFrom,
        });
        ok += 1;
        items.push({
          label: row.name,
          detail,
          status: "imported",
          link: { kind: "mcp", id: server.id },
        });
      } catch (error) {
        failed.push(row.name);
        items.push({
          label: row.name,
          detail: formatImportLabel("import.detail.mcpFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          status: "needsAction",
          link: { kind: "mcp" },
        });
      }
    }
    await recordMcpImport(rows, items);
    setImporting(false);
    await loadServers();
    setImportOpen(false);
    if (failed.length === 0) {
      notifySuccess(
        getMcpSettingsLabel("importedTitle"),
        formatMcpSettingsLabel("importedMessage", { count: ok }),
      );
    } else {
      notifyError(
        getMcpSettingsLabel("partialImportFailedTitle"),
        formatMcpSettingsLabel("partialImportFailedMessage", {
          ok,
          failedCount: failed.length,
          failedNames: failed.join("、"),
        }),
      );
    }
  };

  // Union of every platform a tool was found in, so we only name sources that
  // actually exist (no CC Switch installed ⇒ not mentioned).
  const discoveredSources = [...new Set(importRows.flatMap((row) => row.clients))];

  const allSelected = importRows.length > 0 && selectedRows.size === importRows.length;
  const toggleSelectAll = () => {
    setSelectedRows(allSelected ? new Set() : new Set(importRows.map((_, idx) => idx)));
  };

  // How many distinct servers a selection will actually create (the same tool
  // picked from a file plus discovery collapses by signature).
  const uniqueSelectedCount = new Set(
    [...selectedRows].map((idx) => importRows[idx]?.signature).filter(Boolean),
  ).size;

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        title={getMcpSettingsLabel("pageTitle")}
        description={getMcpSettingsLabel("pageDescription")}
        action={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleTestAll()}
              disabled={!sidecarReady || testingAll || mcpServers.length === 0}
              title={!sidecarReady ? getMcpLabel("settings.mcp.sidecarNotReady") : undefined}
            >
              {testingAll ? <Loader2 size={16} className="animate-spin" /> : <PlugZap size={16} />}{" "}
              {testingAll
                ? getMcpLabel("settings.mcp.testingAll")
                : getMcpLabel("settings.mcp.testAll")}
            </Button>
            {isDesktopRuntime() && (
              <Button size="sm" variant="outline" onClick={() => void openImport()}>
                <Download size={16} /> {getMcpSettingsLabel("importAction")}
              </Button>
            )}
            <Button size="sm" onClick={() => setMcpModalOpen(true)}>
              <Plus size={16} /> {getMcpSettingsLabel("addAction")}
            </Button>
          </div>
        }
      >
        <SettingsCard divided={false} className="p-4">
          {mcpServers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{getMcpSettingsLabel("emptyList")}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {mcpServers.map((server) => {
                const testResult = testResults[server.id];
                return (
                  <div
                    key={server.id}
                    className="flex items-center justify-between rounded-xl border border-border/50 bg-background/60 p-3"
                  >
                    <div>
                      <p className="text-sm font-medium">{server.name}</p>
                      <p className="text-xs text-muted-foreground">{server.type}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      {testResult?.status === "testing" && (
                        <Loader2 size={16} className="animate-spin text-muted-foreground" />
                      )}
                      {testResult?.status === "ok" && (
                        <span
                          className="flex items-center gap-1 text-xs text-emerald-600"
                          title={testResult.toolNames.join("\n")}
                        >
                          <CheckCircle2 size={14} className="shrink-0" />
                          {getMcpLabel("settings.mcp.toolCount").replace(
                            "{count}",
                            String(testResult.toolCount),
                          )}
                        </span>
                      )}
                      {testResult?.status === "fail" && (
                        <span
                          className="flex max-w-[260px] items-center gap-1 text-xs text-destructive"
                          title={testResult.error}
                        >
                          <XCircle size={14} className="shrink-0" />
                          <span className="truncate">{testResult.error}</span>
                        </span>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleTestServer(server)}
                        disabled={!sidecarReady || testResult?.status === "testing"}
                        title={
                          !sidecarReady ? getMcpLabel("settings.mcp.sidecarNotReady") : undefined
                        }
                      >
                        {getMcpLabel("settings.mcp.test")}
                      </Button>
                      <Switch
                        checked={server.isEnabled}
                        onCheckedChange={() => void handleToggleMcp(server)}
                        disabled={mcpBusyId === server.id}
                      />
                      <div className="flex items-center gap-0.5">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => openEdit(server)}
                          disabled={mcpBusyId === server.id}
                          title={getMcpSettingsLabel("editAction")}
                        >
                          <Pencil size={18} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="text-destructive"
                          onClick={() => void handleDeleteMcp(server.id)}
                          disabled={mcpBusyId === server.id}
                          title={getMcpSettingsLabel("deleteAction")}
                        >
                          <Trash2 size={18} />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SettingsCard>
      </SettingsSection>

      <Dialog open={mcpModalOpen} onOpenChange={setMcpModalOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{getMcpSettingsLabel("createDialogTitle")}</DialogTitle>
            <DialogDescription className="sr-only">
              {getMcpSettingsLabel("createDialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label>{getMcpSettingsLabel("nameLabel")}</Label>
              <Input
                value={mcpName}
                onChange={(event) => setMcpName(event.target.value)}
                placeholder={getMcpSettingsLabel("namePlaceholder")}
              />
            </div>

            <div className="grid gap-1.5">
              <Label>{getMcpSettingsLabel("configJsonLabel")}</Label>
              <Textarea
                rows={12}
                className="font-mono text-sm"
                value={mcpConfig}
                onChange={(event) => setMcpConfig(event.target.value)}
                placeholder='{"command": "npx", "args": ["-y", "@example/mcp-server"]}'
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setMcpModalOpen(false)}>
              {getMcpSettingsLabel("cancelAction")}
            </Button>
            <Button onClick={() => void handleCreateMcp()}>
              {getMcpSettingsLabel("createSubmitAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editTarget !== null} onOpenChange={(open) => !open && setEditTarget(null)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{getMcpSettingsLabel("editDialogTitle")}</DialogTitle>
            <DialogDescription className="sr-only">
              {getMcpSettingsLabel("editDialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label>{getMcpSettingsLabel("nameLabel")}</Label>
              <Input value={editName} onChange={(event) => setEditName(event.target.value)} />
            </div>

            <div className="grid gap-1.5">
              <Label>{getMcpSettingsLabel("configJsonLabel")}</Label>
              <Textarea
                rows={12}
                className="font-mono text-sm"
                value={editConfig}
                onChange={(event) => setEditConfig(event.target.value)}
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditTarget(null)}>
              {getMcpSettingsLabel("cancelAction")}
            </Button>
            <Button onClick={() => void handleUpdateMcp()} disabled={editSaving}>
              {editSaving ? getMcpSettingsLabel("savingAction") : getMcpSettingsLabel("saveAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{getMcpSettingsLabel("importDialogTitle")}</DialogTitle>
            <DialogDescription>
              {discoveredSources.length > 0
                ? getMcpSettingsLabel("importDialogDescriptionDesktop")
                : getMcpSettingsLabel("importDialogDescriptionWeb")}
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-center justify-between gap-2">
            <Button variant="outline" size="sm" onClick={() => void handlePickFile()}>
              <FileUp size={16} /> {getMcpSettingsLabel("pickFileAction")}
            </Button>
            {importRows.length > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {formatMcpSettingsLabel("selectedSummary", {
                    selected: selectedRows.size,
                    total: importRows.length,
                  })}
                </span>
                <Button variant="ghost" size="sm" onClick={toggleSelectAll}>
                  {allSelected
                    ? getMcpSettingsLabel("unselectAllAction")
                    : getMcpSettingsLabel("selectAllAction")}
                </Button>
              </div>
            )}
          </div>

          <ScrollArea className="max-h-[320px] rounded-xl border border-border/50">
            {discovering ? (
              <p className="p-4 text-sm text-muted-foreground">
                {getMcpSettingsLabel("scanningLocalConfigs")}
              </p>
            ) : importRows.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                {getMcpSettingsLabel("noDiscoverableConfigs")}
              </p>
            ) : (
              <div className="flex flex-col gap-1 p-2">
                {importRows.map((row, idx) => {
                  const meta = [row.type !== "stdio" ? row.type : null, row.description]
                    .filter(Boolean)
                    .join(" · ");
                  // Wrapping the control makes the whole row clickable, but a
                  // screen reader still needs the pairing spelled out — without
                  // it the checkbox announces itself with no name at all.
                  const checkboxId = `mcp-import-row-${idx}`;
                  return (
                    <label
                      // biome-ignore lint/suspicious/noArrayIndexKey: index only disambiguates rows that are identical in name and signature
                      key={`${row.name}-${row.signature}-${idx}`}
                      htmlFor={checkboxId}
                      className="flex cursor-pointer items-start gap-3 rounded-lg px-2 py-2 hover:bg-muted/50"
                    >
                      <Checkbox
                        id={checkboxId}
                        className="mt-0.5"
                        checked={selectedRows.has(idx)}
                        onCheckedChange={() => toggleRow(idx)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">{row.name}</span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1">
                          {row.clients.map((c) => (
                            <span
                              key={c}
                              className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                            >
                              {c}
                            </span>
                          ))}
                          {meta && <span className="text-xs text-muted-foreground">· {meta}</span>}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </ScrollArea>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>
              {getMcpSettingsLabel("cancelAction")}
            </Button>
            <Button
              onClick={() => void handleImport()}
              disabled={importing || selectedRows.size === 0}
            >
              {importing
                ? getMcpSettingsLabel("importingAction")
                : formatMcpSettingsLabel("importSelectedAction", { count: uniqueSelectedCount })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
