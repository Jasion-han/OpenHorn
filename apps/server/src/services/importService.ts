/**
 * Data import service — restores from .openhorn-backup.zip or imports
 * conversations from ChatGPT / Claude.ai export files.
 *
 * Merge strategy (backup): rows are matched by id / natural key and existing
 * rows are always kept — an incoming row with the same key is skipped, never
 * merged or replaced. Conversations dedupe on id (their messages/attachments
 * only come along with a newly inserted conversation); channels on
 * (name, provider) and are inserted without an apiKey; projects on rootPath;
 * MCP servers on name; settings on key. Scheduled tasks are inserted disabled.
 *
 * Every import writes an `import_records` row (source `file`) and stamps the
 * conversations / MCP servers it created with `imported_from` / `imported_at`.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { validateProviderChatState } from "adapters";
import {
  attachments,
  backupRestoreConversations,
  channelModels,
  channels,
  conversations,
  mcpServers,
  messages,
  projects,
  reviewWorkspaces,
  savedArtifacts,
  savedArtifactVersions,
  scheduledTasks,
  settings,
  taskRecipes,
  taskRecipeVersions,
} from "db";
import { and, eq, sql } from "drizzle-orm";
import { assistantMessageContent } from "shared/message-text";
import { validateRecipeSpec } from "shared/recipes";
import { validateReviewData } from "shared/reviews";
import type {
  BackupImportFailure,
  ImportKind,
  ImportPart,
  LibraryImportCounts,
} from "shared/types";
import yauzl from "yauzl";
import { db } from "../db";
import { normalizeStoredAgentReply } from "./agentReplyNormalization";
import { BACKUP_ARCHIVE_LIMITS } from "./backupArchiveBudget";
import {
  deepseekConversationId,
  isDeepSeekManifest,
  prepareDeepSeekArchive,
} from "./deepseekImport";
import { deepseekTransaction, retryDeepSeekBusy } from "./deepseekImportTransaction";
import type { ExportManifest } from "./exportService";
import { addPartItem, createImportRecord, createPart, IMPORT_DETAIL } from "./importRecordsService";
import {
  buildImportedAgentRun,
  type ImportStep,
  ImportTurnBuilder,
  parseToolArguments,
  toolResultContentToText,
} from "./importTurnBuilder";
import { prepareLibraryBackup, restorePreparedLibraryBackup } from "./libraryBackup";
import { libraryTransaction } from "./libraryService";

async function indexImportedMessageFts(
  tx: { run: (query: ReturnType<typeof sql>) => Promise<unknown> },
  messageId: string,
  conversationId: string,
  content: string,
): Promise<void> {
  const truncated = content.substring(0, 5000);
  if (!truncated.trim()) return;
  try {
    // Imported messages always carry freshly generated unique IDs; skipping
    // `DELETE FROM messages_fts WHERE message_id = ?` avoids an O(N) full-table
    // FTS5 scan per row (O(N^2) across large imports) on the UNINDEXED column.
    await tx.run(
      sql`INSERT INTO messages_fts(message_id, conversation_id, content) VALUES (${messageId}, ${conversationId}, ${truncated})`,
    );
  } catch {
    // Minimal test databases may not initialize the optional FTS5 table.
  }
}

const FILE_IMPORT_SOURCE = "file";
export const MAX_IMPORT_JSON_BYTES = BACKUP_ARCHIVE_LIMITS.totalBytes;

export interface ImportResult {
  format: "openhorn" | "chatgpt" | "claude" | "deepseek";
  conversations: { imported: number; skipped: number };
  messages: { imported: number };
  attachments: { imported: number; missing: number };
  channels: { imported: number; skipped: number; needsKey: number };
  projects: { imported: number; needsRebind: number };
  mcpServers: { imported: number; skipped: number; needsConfirm: number };
  scheduledTasks: { imported: number };
  errors: string[];
  recipes?: { imported: number; skipped: number };
  artifacts?: { imported: number; skipped: number };
  reviewWorkspaces?: { imported: number; skipped: number };
  library?: LibraryImportCounts;
  backupFailure?: BackupImportFailure;
  /** Id of the `import_records` row written for this run (absent when nothing could be parsed). */
  recordId?: string;
}

function emptyResult(format: ImportResult["format"]): ImportResult {
  return {
    format,
    conversations: { imported: 0, skipped: 0 },
    messages: { imported: 0 },
    attachments: { imported: 0, missing: 0 },
    channels: { imported: 0, skipped: 0, needsKey: 0 },
    projects: { imported: 0, needsRebind: 0 },
    mcpServers: { imported: 0, skipped: 0, needsConfirm: 0 },
    scheduledTasks: { imported: 0 },
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Import history — per-item detail collected while importing, then written as
// one `import_records` row. Kept on a small collector so the counters in
// ImportResult (the shape the existing UI dialog reads) stay untouched.
// ---------------------------------------------------------------------------

const IMPORT_KIND_BY_FORMAT: Record<ImportResult["format"], ImportKind> = {
  openhorn: "backup",
  chatgpt: "chatgpt",
  claude: "claude-export",
  deepseek: "deepseek-export",
};

class PartCollector {
  private readonly parts = new Map<ImportPart["type"], ImportPart>();

  part(type: ImportPart["type"]): ImportPart {
    let part = this.parts.get(type);
    if (!part) {
      part = createPart(type);
      this.parts.set(type, part);
    }
    return part;
  }

  add(type: ImportPart["type"], item: Parameters<typeof addPartItem>[1]): void {
    addPartItem(this.part(type), item);
  }

  /** Count-only bump for parts that have no meaningful per-item label (attachments). */
  count(type: ImportPart["type"], field: "imported" | "skipped" | "needsAction", n = 1): void {
    this.part(type)[field] += n;
  }

  /** Messages are not a part: their total rides on the conversations part as a note. */
  noteMessages(count: number): void {
    if (count > 0) this.part("conversations").note = IMPORT_DETAIL.messagesNote(count);
  }

  list(): ImportPart[] {
    return Array.from(this.parts.values());
  }
}

async function finishImport(
  userId: string,
  result: ImportResult,
  collector: PartCollector,
): Promise<ImportResult> {
  const parts = collector.list();
  if (parts.length === 0 && result.errors.length === 0) return result;
  try {
    const writeRecord = () =>
      createImportRecord(userId, {
        source: FILE_IMPORT_SOURCE,
        kind: IMPORT_KIND_BY_FORMAT[result.format],
        parts,
        errors: result.errors,
      });
    const record = await (result.format === "deepseek"
      ? retryDeepSeekBusy(writeRecord)
      : writeRecord());
    result.recordId = record.id;
  } catch (error) {
    result.errors.push(
      `import record not written: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Backup rows come out of JSON with ISO-string timestamps; Drizzle's
// `integer({ mode: "timestamp" })` columns need Date instances (it calls
// `.getTime()`), so every row is revived before insert.
// ---------------------------------------------------------------------------

const TIMESTAMP_FIELDS = [
  "createdAt",
  "updatedAt",
  "lastSummarizedAt",
  "lastRunAt",
  "nextRunAt",
  "importedAt",
] as const;

function reviveDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of TIMESTAMP_FIELDS) {
    const value = out[field];
    if (value === undefined || value === null || value instanceof Date) continue;
    const parsed = typeof value === "number" ? new Date(value) : new Date(String(value));
    out[field] = Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return out as T;
}

// ---------------------------------------------------------------------------
// ZIP extraction helpers
// ---------------------------------------------------------------------------

export async function extractZipEntries(zipPath: string): Promise<Map<string, Buffer>> {
  const { totalBytes: maxTotal, entryBytes: maxEntry, entries: maxEntries } = BACKUP_ARCHIVE_LIMITS;
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err || new Error("Failed to open zip"));
      let failed = false,
        total = 0;
      const entries = new Map<string, Buffer>(),
        names = new Set<string>();
      const fail = (error: Error) => {
        if (!failed) {
          failed = true;
          zipfile.close();
          reject(error);
        }
      };
      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (!failed) resolve(entries);
      });
      zipfile.on("entry", (entry) => {
        if (failed) return;
        if (
          names.has(entry.fileName) ||
          names.size >= maxEntries ||
          entry.uncompressedSize > maxEntry ||
          total + entry.uncompressedSize > maxTotal
        )
          return fail(new Error("Duplicate or oversized backup entry"));
        names.add(entry.fileName);
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (error, stream) => {
          if (error || !stream) return fail(error || new Error("Unreadable backup entry"));
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on("error", fail);
          stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            total += chunk.length;
            if (size > maxEntry || total > maxTotal) {
              stream.destroy();
              fail(new Error("Backup decompression budget exceeded"));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("end", () => {
            if (!failed) {
              entries.set(entry.fileName, Buffer.concat(chunks, size));
              zipfile.readEntry();
            }
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

export type PreparedImport = {
  format: DetectedFormat;
  zipEntries?: Map<string, Buffer>;
  jsonText?: string;
};

async function readBoundedJson(filePath: string): Promise<string> {
  const info = await stat(filePath);
  if (info.size > MAX_IMPORT_JSON_BYTES) throw new Error("Import JSON exceeds size limit");
  return readFile(filePath, "utf8");
}

function parseJsonEntry<T>(entries: Map<string, Buffer>, name: string): T | null {
  const buf = entries.get(name);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

export type DetectedFormat = ImportResult["format"] | "unknown";

function isOpenHornManifest(value: unknown): value is ExportManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Record<string, unknown>;
  // A foreign or ambiguous manifest must never enter the backup restore path.
  if ("export_format_version" in manifest || typeof manifest.formatVersion !== "string")
    return false;
  const version = /^(1)(?:\.(\d+)\.(\d+))?$/.exec(manifest.formatVersion);
  if (
    !version ||
    Number(version[2] ?? 0) > 3 ||
    (Number(version[2]) === 3 && Number(version[3]) > 0)
  )
    return false;
  // Older backups/tests can carry just the supported version. Validate optional
  // metadata whenever present; rows are independently preflighted before writes.
  if (
    manifest.exportedAt !== undefined &&
    (typeof manifest.exportedAt !== "string" || !Number.isFinite(Date.parse(manifest.exportedAt)))
  )
    return false;
  if (
    manifest.appVersion !== undefined &&
    (typeof manifest.appVersion !== "string" || !manifest.appVersion.trim())
  )
    return false;
  if (manifest.contents === undefined) return true;
  if (
    !manifest.contents ||
    typeof manifest.contents !== "object" ||
    Array.isArray(manifest.contents)
  )
    return false;
  return Object.values(manifest.contents).every((n) => Number.isSafeInteger(n) && n >= 0);
}

function detectConversationJson(parsed: unknown): DetectedFormat {
  if (!Array.isArray(parsed) || !parsed.length) return "unknown";
  if (parsed[0]?.mapping) return "chatgpt";
  if (parsed[0]?.chat_messages) return "claude";
  return "unknown";
}

export async function prepareImportFile(filePath: string): Promise<PreparedImport> {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".zip") {
    const entries = await extractZipEntries(filePath);
    if (entries.has("manifest.json")) {
      const manifest = parseJsonEntry<unknown>(entries, "manifest.json");
      if (isOpenHornManifest(manifest)) return { format: "openhorn", zipEntries: entries };
      if (isDeepSeekManifest(manifest)) return { format: "deepseek", zipEntries: entries };
      return { format: "unknown", zipEntries: entries };
    }
    if (entries.has("conversations.json")) {
      const raw = entries.get("conversations.json")?.toString("utf8").trim() ?? "";
      if (!raw) return { format: "unknown", zipEntries: entries };
      try {
        return { format: detectConversationJson(JSON.parse(raw)), zipEntries: entries };
      } catch {
        return { format: "unknown", zipEntries: entries };
      }
    }
    return { format: "unknown", zipEntries: entries };
  }

  if (ext === ".json") {
    const raw = await readBoundedJson(filePath);
    try {
      return { format: detectConversationJson(JSON.parse(raw)), jsonText: raw };
    } catch {
      return { format: "unknown", jsonText: raw };
    }
  }

  return { format: "unknown" };
}

export async function detectFormat(filePath: string): Promise<DetectedFormat> {
  return (await prepareImportFile(filePath)).format;
}

// ---------------------------------------------------------------------------
// OpenHorn backup import
// ---------------------------------------------------------------------------

const activeBackupImports = new Map<string, Promise<void>>();
export async function importOpenHornBackup(
  userId: string,
  zipPath: string,
  zipEntries?: Map<string, Buffer>,
): Promise<ImportResult> {
  const previous = activeBackupImports.get(userId);
  let release = () => {};
  const pending = new Promise<void>((done) => {
    release = done;
  });
  activeBackupImports.set(userId, pending);
  await previous;
  try {
    return await importBackupOnce(userId, zipPath, zipEntries);
  } finally {
    release();
    if (activeBackupImports.get(userId) === pending) activeBackupImports.delete(userId);
  }
}
async function importBackupOnce(
  userId: string,
  zipPath: string,
  zipEntries?: Map<string, Buffer>,
): Promise<ImportResult> {
  const result = emptyResult("openhorn");
  const collector = new PartCollector();
  const progress = { writing: false, section: "archive" };
  try {
    await applyOpenHornBackup(userId, zipPath, result, collector, progress, zipEntries);
  } catch {
    result.backupFailure = progress.writing ? "interrupted" : "validation";
    result.errors.push(
      progress.writing
        ? `Backup restore interrupted: ${progress.section}`
        : `Invalid backup: ${progress.section}`,
    );
    collector.noteMessages(result.messages.imported);
  }
  return finishImport(userId, result, collector);
}

async function applyOpenHornBackup(
  userId: string,
  zipPath: string,
  result: ImportResult,
  collector: PartCollector,
  progress: { writing: boolean; section: string },
  preparedEntries?: Map<string, Buffer>,
): Promise<void> {
  const importedAt = new Date();
  const entries = preparedEntries ?? (await extractZipEntries(zipPath));
  const archiveDigest = createHash("sha256");
  for (const name of [...entries.keys()].sort()) {
    archiveDigest.update(JSON.stringify([name, entries.get(name)?.length]));
    archiveDigest.update(entries.get(name) as Buffer);
  }
  const archiveHash = archiveDigest.digest("hex");
  const checkpoints = await db
    .select()
    .from(backupRestoreConversations)
    .where(
      and(
        eq(backupRestoreConversations.userId, userId),
        eq(backupRestoreConversations.archiveHash, archiveHash),
      ),
    );
  const checkpointBySource = new Map(checkpoints.map((row) => [row.sourceId, row]));
  const manifest = parseJsonEntry<ExportManifest>(entries, "manifest.json");
  if (!isOpenHornManifest(manifest)) throw new Error("Invalid manifest");
  // Incoming JSON is external. Only owner-checked maps may become references.
  // biome-ignore lint/suspicious/noExplicitAny: legacy backup row schemas vary by version
  type Row = Record<string, any>;
  const rows = (name: string): Row[] => {
    progress.section = name;
    const value = parseJsonEntry<unknown>(entries, name);
    if (value === null) {
      if (entries.has(name)) throw new Error(`Invalid backup entry: ${name}`);
      return [];
    }
    if (
      !Array.isArray(value) ||
      value.some((row) => !row || typeof row !== "object" || typeof row.id !== "string" || !row.id)
    ) {
      throw new Error(`Invalid backup entry: ${name}`);
    }
    if (new Set(value.map((row) => row.id)).size !== value.length)
      throw new Error(`Duplicate backup identity: ${name}`);
    return value;
  };
  const convRows = rows("conversations.json"),
    msgRows = rows("messages.json");
  const channelRows = rows("channels.json"),
    modelRows = rows("channel-models.json");
  const projectRows = rows("projects.json"),
    mcpRows = rows("mcp-servers.json");
  const taskRows = rows("scheduled-tasks.json"),
    settingRows = rows("settings.json");
  const attRows = rows("attachments.json"),
    recipeRows = rows("task-recipes.json");
  const recipeVersionRows = rows("task-recipe-versions.json");
  const artifactRows = rows("saved-artifacts.json"),
    artifactVersionRows = rows("saved-artifact-versions.json");
  const reviewRows = rows("review-workspaces.json");
  const libraryDocuments = rows("library-documents.json");
  const libraryQuestions = rows("library-questions.json");
  const libraryFolders = rows("library-folders.json");
  progress.section = "library";
  const libraryBackup = prepareLibraryBackup(libraryDocuments, libraryQuestions, libraryFolders);
  const groupVersions = (versions: Row[], key: "recipeId" | "artifactId") => {
    const histories = new Map<string, Row[]>();
    for (const version of versions) {
      const group = histories.get(version[key]);
      if (group) group.push(version);
      else histories.set(version[key], [version]);
    }
    return histories;
  };
  progress.section = "recipes";
  const recipeHistories = groupVersions(recipeVersionRows, "recipeId");
  for (const row of recipeRows) {
    const versions = (recipeHistories.get(row.id) ?? []).sort((a, b) => a.version - b.version);
    if (
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      versions.length !== row.version ||
      versions.some((version, index) => version.version !== index + 1)
    )
      throw new Error("Invalid recipe backup history");
    validateRecipeSpec(typeof row.spec === "string" ? JSON.parse(row.spec) : row.spec);
    for (const version of versions)
      validateRecipeSpec(
        typeof version.spec === "string" ? JSON.parse(version.spec) : version.spec,
      );
  }
  progress.section = "artifacts";
  const artifactHistories = groupVersions(artifactVersionRows, "artifactId");
  for (const row of artifactRows) {
    const versions = (artifactHistories.get(row.id) ?? []).sort((a, b) => a.version - b.version);
    if (
      !Number.isSafeInteger(row.currentVersion) ||
      row.currentVersion < 1 ||
      versions.length !== row.currentVersion ||
      versions.some(
        (version, index) =>
          version.version !== index + 1 ||
          typeof version.content !== "string" ||
          !["markdown", "html", "openui"].includes(version.format),
      )
    )
      throw new Error("Invalid artifact backup history");
  }
  progress.section = "review workspaces";
  const reviewSnapshots = new Map<
    string,
    { data: ReturnType<typeof validateReviewData>; dates: Row }
  >();
  for (const row of reviewRows) {
    if (
      typeof row.title !== "string" ||
      !row.title.trim() ||
      row.title.length > 200 ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 1
    )
      throw new Error("Invalid review workspace backup");
    const data = validateReviewData(typeof row.data === "string" ? JSON.parse(row.data) : row.data);
    const dates = reviveDates(row);
    if (
      !(dates.createdAt instanceof Date) ||
      !Number.isFinite(dates.createdAt.getTime()) ||
      !(dates.updatedAt instanceof Date) ||
      !Number.isFinite(dates.updatedAt.getTime())
    )
      throw new Error("Invalid review workspace dates");
    reviewSnapshots.set(row.id, { data, dates });
  }
  progress.section = "scheduled tasks";
  for (const row of taskRows) {
    if (!row.recipeSnapshot) continue;
    const snapshot =
      typeof row.recipeSnapshot === "string" ? JSON.parse(row.recipeSnapshot) : row.recipeSnapshot;
    validateRecipeSpec(
      typeof snapshot.spec === "string" ? JSON.parse(snapshot.spec) : snapshot.spec,
    );
  }
  progress.section = "settings";
  if (settingRows.some((row) => typeof row.key !== "string" || typeof row.value !== "string"))
    throw new Error("Invalid backup setting");
  progress.section = "destination";
  const [
    ownConvs,
    ownChannels,
    ownProjects,
    ownMcps,
    ownTasks,
    ownSettings,
    ownRecipes,
    ownArtifacts,
    ownReviews,
    ownMessageRows,
    ownAttachmentRows,
    ownModelRows,
  ] = await Promise.all([
    db.select().from(conversations).where(eq(conversations.userId, userId)),
    db.select().from(channels).where(eq(channels.userId, userId)),
    db.select().from(projects).where(eq(projects.userId, userId)),
    db.select().from(mcpServers).where(eq(mcpServers.userId, userId)),
    db.select().from(scheduledTasks).where(eq(scheduledTasks.userId, userId)),
    db.select().from(settings).where(eq(settings.userId, userId)),
    db.select().from(taskRecipes).where(eq(taskRecipes.userId, userId)),
    db.select().from(savedArtifacts).where(eq(savedArtifacts.userId, userId)),
    db.select().from(reviewWorkspaces).where(eq(reviewWorkspaces.userId, userId)),
    db
      .select()
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(eq(conversations.userId, userId)),
    db
      .select()
      .from(attachments)
      .innerJoin(conversations, eq(attachments.conversationId, conversations.id))
      .where(eq(conversations.userId, userId)),
    db
      .select()
      .from(channelModels)
      .innerJoin(channels, eq(channelModels.channelId, channels.id))
      .where(eq(channels.userId, userId)),
  ]);
  type IdentityTable =
    | typeof conversations
    | typeof messages
    | typeof channels
    | typeof projects
    | typeof mcpServers
    | typeof scheduledTasks
    | typeof settings
    | typeof attachments
    | typeof channelModels
    | typeof taskRecipes
    | typeof savedArtifacts;
  type ReviewIdentityTable = IdentityTable | typeof reviewWorkspaces;
  const importedRow = <
    T extends ReviewIdentityTable | typeof taskRecipeVersions | typeof savedArtifactVersions,
  >(
    _table: T,
    row: Row,
  ): T["$inferInsert"] => reviveDates(row) as T["$inferInsert"];
  const stableId = (kind: string, original: string, salt = 0) => {
    const hex = createHash("sha256")
      .update(JSON.stringify(["openhorn-backup", userId, kind, original, salt]))
      .digest("hex");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      `4${hex.slice(13, 16)}`,
      `8${hex.slice(17, 20)}`,
      hex.slice(20, 32),
    ].join("-");
  };
  async function identities(
    table: ReviewIdentityTable,
    incoming: Row[],
    ownedRows: Array<{ id: string }>,
    kind: string,
    natural?: (row: Row) => string,
  ) {
    const occupied = new Set((await db.select({ id: table.id }).from(table)).map((row) => row.id));
    const owned = new Set(ownedRows.map((row) => row.id));
    const naturalRows = new Map(natural ? ownedRows.map((row) => [natural(row), row.id]) : []);
    const map = new Map<string, string>();
    for (const row of incoming) {
      const sameNatural = natural ? naturalRows.get(natural(row)) : undefined;
      let id = sameNatural ?? row.id;
      if (!sameNatural && !owned.has(id)) {
        const stable = stableId(kind, row.id);
        if (owned.has(stable)) id = stable;
        else if (occupied.has(id)) {
          id = stable;
          let salt = 0;
          while (occupied.has(id) && !owned.has(id)) {
            if (++salt > 100) throw new Error("Unable to map backup identity");
            id = stableId(kind, row.id, salt);
          }
        }
      }
      map.set(row.id, id);
      occupied.add(id);
    }
    return { map, owned };
  }
  const convIds = await identities(conversations, convRows, ownConvs, "conversation");
  for (const [sourceId, checkpoint] of checkpointBySource) {
    if (ownConvs.some((row) => row.id === checkpoint.conversationId))
      convIds.map.set(sourceId, checkpoint.conversationId);
  }
  const messageIds = await identities(
    messages,
    msgRows,
    ownMessageRows.map((row) => row.messages),
    "message",
  );
  const channelIds = await identities(channels, channelRows, ownChannels, "channel", (row) =>
    JSON.stringify([row.name, row.provider]),
  );
  const projectIds = await identities(
    projects,
    projectRows,
    ownProjects,
    "project",
    (row) => row.rootPath,
  );
  const mcpIds = await identities(mcpServers, mcpRows, ownMcps, "mcp", (row) => row.name);
  const taskIds = await identities(scheduledTasks, taskRows, ownTasks, "task");
  const settingIds = await identities(
    settings,
    settingRows,
    ownSettings,
    "setting",
    (row) => row.key,
  );
  const attachmentIds = await identities(
    attachments,
    attRows,
    ownAttachmentRows.map((row) => row.attachments),
    "attachment",
  );
  const modelIds = await identities(
    channelModels,
    modelRows,
    ownModelRows.map((row) => row.channel_models),
    "model",
  );
  const recipeIds = await identities(taskRecipes, recipeRows, ownRecipes, "recipe");
  const artifactIds = await identities(savedArtifacts, artifactRows, ownArtifacts, "artifact");
  const reviewIds = await identities(reviewWorkspaces, reviewRows, ownReviews, "review-workspace");
  const reference = (
    ids: { map: Map<string, string>; owned: Set<string> },
    value: unknown,
  ): string | null =>
    typeof value === "string"
      ? (ids.map.get(value) ?? (ids.owned.has(value) ? value : null))
      : null;
  const insertable = (ids: { map: Map<string, string>; owned: Set<string> }, original: string) =>
    !!ids.map.get(original) && !ids.owned.has(ids.map.get(original) as string);
  const rebindSpec = (raw: unknown) => {
    const spec = validateRecipeSpec(typeof raw === "string" ? JSON.parse(raw) : raw);
    const projectId = reference(projectIds, spec.projectId);
    const channelId = reference(channelIds, spec.channelId);
    return validateRecipeSpec({
      ...spec,
      projectId: projectId ?? undefined,
      channelId: channelId ?? undefined,
      modelId: channelId ? spec.modelId : undefined,
    });
  };

  progress.writing = true;
  progress.section = "channels";
  for (const row of channelRows) {
    const id = channelIds.map.get(row.id);
    if (!insertable(channelIds, row.id)) {
      result.channels.skipped++;
      collector.add("channels", {
        label: String(row.name),
        detail: IMPORT_DETAIL.alreadyExists,
        status: "skipped",
        link: { kind: "channel", id: id as string },
      });
      continue;
    }
    await db.insert(channels).values({ ...importedRow(channels, row), id, userId, apiKey: "" });
    result.channels.imported++;
    result.channels.needsKey++;
    collector.add("channels", {
      label: String(row.name),
      detail: IMPORT_DETAIL.channelKeyMissing,
      status: "needsAction",
      link: { kind: "channel", id: id as string },
    });
  }
  for (const row of modelRows) {
    const channelId = reference(channelIds, row.channelId);
    if (!channelId || !insertable(modelIds, row.id)) continue;
    const [existing] = await db
      .select({ id: channelModels.id })
      .from(channelModels)
      .where(and(eq(channelModels.channelId, channelId), eq(channelModels.modelId, row.modelId)))
      .limit(1);
    if (!existing)
      await db
        .insert(channelModels)
        .values({ ...importedRow(channelModels, row), id: modelIds.map.get(row.id), channelId });
  }
  progress.section = "projects";
  for (const row of projectRows) {
    const id = projectIds.map.get(row.id);
    if (!insertable(projectIds, row.id)) {
      result.projects.imported++;
      collector.add("projects", {
        label: String(row.name ?? row.rootPath),
        detail: IMPORT_DETAIL.alreadyExists,
        status: "skipped",
        link: { kind: "project", id: id as string },
      });
      continue;
    }
    let exists = false;
    try {
      exists = (await stat(String(row.rootPath))).isDirectory();
    } catch {
      /* needs rebind */
    }
    await db.insert(projects).values({ ...importedRow(projects, row), id, userId });
    result.projects.imported++;
    if (!exists) result.projects.needsRebind++;
    collector.add("projects", {
      label: String(row.name ?? row.rootPath),
      detail: exists
        ? String(row.rootPath)
        : IMPORT_DETAIL.projectFolderMissing(String(row.rootPath)),
      status: exists ? "imported" : "needsAction",
      link: { kind: "project", id: id as string },
    });
  }
  progress.section = "MCP";
  for (const row of mcpRows) {
    const id = mcpIds.map.get(row.id);
    if (!insertable(mcpIds, row.id)) {
      result.mcpServers.skipped++;
      collector.add("mcp", {
        label: String(row.name),
        detail: IMPORT_DETAIL.mcpSameName,
        status: "skipped",
        link: { kind: "mcp", id: id as string },
      });
      continue;
    }
    await db.insert(mcpServers).values({
      ...importedRow(mcpServers, row),
      id,
      userId,
      isEnabled: false,
      importedFrom: FILE_IMPORT_SOURCE,
      importedAt,
    });
    result.mcpServers.imported++;
    result.mcpServers.needsConfirm++;
    collector.add("mcp", {
      label: String(row.name),
      detail: IMPORT_DETAIL.mcpVerifyBeforeEnable,
      status: "needsAction",
      link: { kind: "mcp", id: id as string },
    });
  }
  const importedConversations = new Set<string>();
  const ownedMessages = new Map(
    ownMessageRows.map(({ messages: row }) => [row.id, row.conversationId]),
  );
  const ownedAttachments = new Map(
    ownAttachmentRows.map(({ attachments: row }) => [row.id, row.conversationId]),
  );
  const attachmentGroups = new Map<string, Row[]>();
  for (const row of attRows) {
    const group = attachmentGroups.get(row.conversationId);
    if (group) group.push(row);
    else attachmentGroups.set(row.conversationId, [row]);
  }
  const messageGroups = new Map<string, Row[]>();
  for (const row of msgRows) {
    const group = messageGroups.get(row.conversationId);
    if (group) group.push(row);
    else messageGroups.set(row.conversationId, [row]);
  }
  const messageValues = (original: Row, conversationId: string) => {
    const row = reviveDates(original);
    const providerState =
      row.role === "assistant" && !row.agentRun && row.mode !== "agent"
        ? validateProviderChatState(row.providerState)
        : null;
    if (row.providerState && !providerState)
      result.errors.push(`Message ${original.id}: invalid provider continuation state was omitted`);
    if (row.role === "assistant" && typeof row.agentRun === "string")
      Object.assign(
        row,
        normalizeStoredAgentReply({
          content: typeof row.content === "string" ? row.content : "",
          agentRun: row.agentRun,
        }),
      );
    let reboundAttachments: string | null = null;
    if (typeof row.attachments === "string") {
      try {
        const values: unknown = JSON.parse(row.attachments);
        if (Array.isArray(values))
          reboundAttachments = JSON.stringify(
            values.map((value) => reference(attachmentIds, value)).filter(Boolean),
          );
      } catch {
        /* Invalid legacy attachment lists remain unavailable. */
      }
    }
    return {
      ...importedRow(messages, row),
      providerState: providerState ? JSON.stringify(providerState) : null,
      attachments: reboundAttachments,
      id: messageIds.map.get(original.id),
      conversationId,
      workspaceId: null,
    };
  };
  progress.section = "conversations";
  for (const row of convRows) {
    const id = convIds.map.get(row.id) as string;
    const previous = checkpointBySource.get(row.id);
    if (!insertable(convIds, row.id)) {
      result.conversations.skipped++;
      // Only an authenticated checkpoint authorizes resuming this exact archive.
      if (previous?.conversationId === id) importedConversations.add(row.id);
      else {
        const expected = messageGroups.get(row.id) ?? [];
        if (
          expected.some((source) => {
            const messageId = reference(messageIds, source.id);
            return !messageId || ownedMessages.get(messageId) !== id;
          })
        )
          result.errors.push(
            `Existing conversation has missing backup messages: ${String(row.title ?? row.id)}`,
          );
      }
      if (
        !previous &&
        (attachmentGroups.get(row.id) ?? []).some((source) => {
          const attachmentId = reference(attachmentIds, source.id);
          return !attachmentId || ownedAttachments.get(attachmentId) !== id;
        })
      )
        result.errors.push(
          `Existing conversation has missing backup attachments: ${String(row.title ?? row.id)}`,
        );
      collector.add("conversations", {
        label: String(row.title ?? row.id),
        detail: IMPORT_DETAIL.alreadyExists,
        status: "skipped",
        link: { kind: "conversation", id },
      });
      continue;
    }
    const originals = messageGroups.get(row.id) ?? [];
    await libraryTransaction(async (tx) => {
      await tx.insert(conversations).values({
        ...importedRow(conversations, row),
        id,
        userId,
        projectId: reference(projectIds, row.projectId),
        channelId: reference(channelIds, row.channelId),
        scheduledTaskId: reference(taskIds, row.scheduledTaskId),
        workspaceId: null,
        importedFrom: FILE_IMPORT_SOURCE,
        importedAt,
      });
      progress.section = "messages";
      for (const original of originals) {
        if (!insertable(messageIds, original.id))
          throw new Error("Backup message identity unavailable");
        const values = messageValues(original, id);
        await tx.insert(messages).values(values);
        await indexImportedMessageFts(tx, values.id, id, values.content);
      }
      await tx.insert(backupRestoreConversations).values({
        id: stableId("backup-conversation", `${archiveHash}:${row.id}`),
        userId,
        archiveHash,
        sourceId: row.id,
        conversationId: id,
        attachmentIds: "[]",
        createdAt: importedAt,
      });
    });
    importedConversations.add(row.id);
    result.conversations.imported++;
    result.messages.imported += originals.length;
    collector.add("conversations", {
      label: String(row.title ?? row.id),
      detail: IMPORT_DETAIL.messageCount(originals.length),
      status: "imported",
      link: { kind: "conversation", id },
    });
    progress.section = "conversations";
  }
  collector.noteMessages(result.messages.imported);
  progress.section = "attachments";
  const uploadsDir = path.resolve(
    process.env.OPENHORN_DATA_DIR || path.join(process.cwd(), "data"),
    "uploads",
  );
  await mkdir(uploadsDir, { recursive: true });
  for (const row of attRows) {
    if (!importedConversations.has(row.conversationId) || !insertable(attachmentIds, row.id))
      continue;
    const conversationId = reference(convIds, row.conversationId) as string;
    const [checkpoint] = await db
      .select()
      .from(backupRestoreConversations)
      .where(
        and(
          eq(backupRestoreConversations.userId, userId),
          eq(backupRestoreConversations.archiveHash, archiveHash),
          eq(backupRestoreConversations.sourceId, row.conversationId),
          eq(backupRestoreConversations.conversationId, conversationId),
        ),
      )
      .limit(1);
    if (!checkpoint) continue;
    const completed = new Set<string>(JSON.parse(checkpoint.attachmentIds));
    if (completed.has(row.id)) continue;
    const messageId = reference(messageIds, row.messageId);
    if (row.messageId != null) {
      const [parent] = messageId
        ? await db
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)))
            .limit(1)
        : [];
      if (!parent) {
        result.errors.push(
          `Backup attachment parent unavailable: ${String(row.fileName ?? row.id)}`,
        );
        continue;
      }
    }
    const ext = path.extname(String(row.fileName || ""));
    const fileData = entries.get(`attachments/${row.id}${ext}`);
    if (!fileData) {
      result.attachments.missing++;
      collector.add("attachments", {
        label: String(row.fileName ?? row.id),
        detail: IMPORT_DETAIL.attachmentMissing,
        status: "skipped",
      });
      continue;
    }
    const safeExt = /^\.[a-zA-Z0-9]{1,12}$/.test(ext) ? ext : "";
    const localPath = path.join(uploadsDir, `imported-${crypto.randomUUID()}${safeExt}`);
    await writeFile(localPath, fileData);
    try {
      await libraryTransaction(async (tx) => {
        await tx.insert(attachments).values({
          ...importedRow(attachments, row),
          id: attachmentIds.map.get(row.id),
          conversationId,
          messageId,
          sessionId: null,
          filePath: localPath,
        });
        completed.add(row.id);
        await tx
          .update(backupRestoreConversations)
          .set({ attachmentIds: JSON.stringify([...completed]) })
          .where(
            and(
              eq(backupRestoreConversations.id, checkpoint.id),
              eq(backupRestoreConversations.userId, userId),
            ),
          );
      });
    } catch (error) {
      // A lost commit ACK must not delete an original that the DB already references.
      try {
        const [saved] = await db
          .select({ id: attachments.id })
          .from(attachments)
          .where(eq(attachments.filePath, localPath))
          .limit(1);
        if (!saved) await rm(localPath, { force: true });
      } catch {
        /* Unknown commit state: retain the original. */
      }
      throw error;
    }
    result.attachments.imported++;
    collector.count("attachments", "imported");
  }

  if (entries.has("task-recipes.json")) result.recipes = { imported: 0, skipped: 0 };
  progress.section = "recipes";
  for (const row of recipeRows) {
    if (!insertable(recipeIds, row.id)) {
      if (result.recipes) result.recipes.skipped++;
      collector.add("recipes", {
        label: String(typeof row.spec === "string" ? JSON.parse(row.spec).title : row.id),
        status: "skipped",
      });
      continue;
    }
    const versions = recipeHistories.get(row.id) ?? [];
    const spec = rebindSpec(row.spec);
    await db.transaction(async (tx) => {
      await tx.insert(taskRecipes).values({
        ...importedRow(taskRecipes, row),
        id: recipeIds.map.get(row.id),
        userId,
        spec: JSON.stringify(spec),
      });
      for (const version of versions)
        await tx.insert(taskRecipeVersions).values({
          ...importedRow(taskRecipeVersions, version),
          id: stableId("recipe-version", `${String(recipeIds.map.get(row.id))}:${version.version}`),
          recipeId: recipeIds.map.get(row.id),
          spec: JSON.stringify(rebindSpec(version.spec)),
        });
    });
    if (result.recipes) result.recipes.imported++;
    collector.add("recipes", { label: spec.title, status: "imported" });
  }
  if (entries.has("saved-artifacts.json")) result.artifacts = { imported: 0, skipped: 0 };
  progress.section = "artifacts";
  for (const row of artifactRows) {
    if (!insertable(artifactIds, row.id)) {
      if (result.artifacts) result.artifacts.skipped++;
      collector.add("artifacts", { label: String(row.title), status: "skipped" });
      continue;
    }
    const versions = artifactHistories.get(row.id) ?? [];
    await db.transaction(async (tx) => {
      await tx.insert(savedArtifacts).values({
        ...importedRow(savedArtifacts, row),
        id: artifactIds.map.get(row.id),
        userId,
        projectId: reference(projectIds, row.projectId),
      });
      for (const version of versions) {
        let sourceConversationId = reference(convIds, version.sourceConversationId);
        let sourceMessageId = reference(messageIds, version.sourceMessageId);
        if (sourceMessageId) {
          const [source] = await tx
            .select({ conversationId: messages.conversationId })
            .from(messages)
            .innerJoin(conversations, eq(messages.conversationId, conversations.id))
            .where(and(eq(messages.id, sourceMessageId), eq(conversations.userId, userId)))
            .limit(1);
          if (!source || source.conversationId !== sourceConversationId) sourceMessageId = null;
        }
        if (sourceConversationId) {
          const [source] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(eq(conversations.id, sourceConversationId), eq(conversations.userId, userId)),
            )
            .limit(1);
          if (!source) {
            sourceConversationId = null;
            sourceMessageId = null;
          }
        }
        await tx.insert(savedArtifactVersions).values({
          ...importedRow(savedArtifactVersions, version),
          id: stableId(
            "artifact-version",
            `${String(artifactIds.map.get(row.id))}:${version.version}`,
          ),
          artifactId: artifactIds.map.get(row.id),
          sourceConversationId,
          sourceMessageId,
        });
      }
    });
    if (result.artifacts) result.artifacts.imported++;
    collector.add("artifacts", { label: String(row.title), status: "imported" });
  }
  if (entries.has("review-workspaces.json")) result.reviewWorkspaces = { imported: 0, skipped: 0 };
  progress.section = "review workspaces";
  for (const row of reviewRows) {
    if (!insertable(reviewIds, row.id)) {
      if (result.reviewWorkspaces) result.reviewWorkspaces.skipped++;
      continue;
    }
    const preparedReview = reviewSnapshots.get(row.id);
    if (!preparedReview) throw new Error("Missing review backup snapshot");
    const { data, dates } = preparedReview;
    for (const run of data.runs) {
      run.conversationId = reference(convIds, run.conversationId);
      run.sourceMessageId = reference(messageIds, run.sourceMessageId);
      if (run.sourceMessageId) {
        const [source] = await db
          .select({ conversationId: messages.conversationId })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(and(eq(messages.id, run.sourceMessageId), eq(conversations.userId, userId)))
          .limit(1);
        if (!source || source.conversationId !== run.conversationId) run.sourceMessageId = null;
      }
    }
    await db.insert(reviewWorkspaces).values({
      id: reviewIds.map.get(row.id) as string,
      userId,
      title: row.title.trim(),
      revision: row.revision,
      data: JSON.stringify(data),
      createdAt: dates.createdAt,
      updatedAt: dates.updatedAt,
    });
    if (result.reviewWorkspaces) result.reviewWorkspaces.imported++;
  }
  if (
    entries.has("library-documents.json") ||
    entries.has("library-questions.json") ||
    entries.has("library-folders.json")
  ) {
    progress.section = "library";
    const restored = await restorePreparedLibraryBackup(userId, libraryBackup, {
      project: (value) => reference(projectIds, value),
      conversation: (value) => reference(convIds, value),
      channel: (value) => reference(channelIds, value),
      stable: stableId,
    });
    result.library = { imported: restored.imported, skipped: restored.skipped };
    collector.count("library", "imported", restored.imported);
    collector.count("library", "skipped", restored.skipped);
    result.errors.push(...restored.errors);
  }
  progress.section = "scheduled tasks";
  for (const row of taskRows) {
    if (!insertable(taskIds, row.id)) continue;
    let recipeSnapshot = null;
    if (row.recipeSnapshot) {
      const snapshot =
        typeof row.recipeSnapshot === "string"
          ? JSON.parse(row.recipeSnapshot)
          : row.recipeSnapshot;
      // Deleted recipes still have usable frozen snapshots; their derived ID
      // is historical provenance and is never used to load another user's recipe.
      recipeSnapshot = JSON.stringify({
        ...snapshot,
        recipeId:
          reference(recipeIds, snapshot.recipeId) ??
          stableId("missing-recipe", String(snapshot.recipeId)),
        spec: rebindSpec(snapshot.spec),
      });
    }
    await db.insert(scheduledTasks).values({
      ...importedRow(scheduledTasks, row),
      id: taskIds.map.get(row.id),
      userId,
      enabled: false,
      channelId: reference(channelIds, row.channelId),
      modelId: reference(channelIds, row.channelId) ? row.modelId : null,
      projectId: reference(projectIds, row.projectId),
      recipeSnapshot,
    });
    result.scheduledTasks.imported++;
    collector.add("scheduledTasks", {
      label: String(row.title ?? row.id),
      detail: IMPORT_DETAIL.scheduledTaskDisabled,
      status: "imported",
    });
  }
  progress.section = "settings";
  for (const row of settingRows) {
    if (!insertable(settingIds, row.id)) {
      collector.add("settings", { label: String(row.key), status: "skipped" });
      continue;
    }
    await db
      .insert(settings)
      .values({ ...importedRow(settings, row), id: settingIds.map.get(row.id), userId });
    collector.add("settings", { label: String(row.key), status: "imported" });
  }
}

// ---------------------------------------------------------------------------
// DeepSeek import — merge by a durable per-user source identity, never restore.
// ---------------------------------------------------------------------------

export async function importDeepSeek(
  userId: string,
  filePath: string,
  preparedEntries?: Map<string, Buffer>,
): Promise<ImportResult> {
  const result = emptyResult("deepseek");
  const collector = new PartCollector();
  let prepared: ReturnType<typeof prepareDeepSeekArchive>;
  try {
    prepared = prepareDeepSeekArchive(preparedEntries ?? (await extractZipEntries(filePath)));
  } catch {
    result.errors.push("Invalid DeepSeek archive: validation failed; no conversations imported");
    return finishImport(userId, result, collector);
  }
  const importedAt = new Date();
  for (const conversation of prepared) {
    const id = deepseekConversationId(userId, conversation.sourceId);
    const writtenFiles: { id: string; filePath: string }[] = [];
    try {
      // This queue reduces local LibSQL contention. SQL's PK + the transaction,
      // rather than the queue, enforce identity even across processes/restarts.
      const outcome = await deepseekTransaction(async (tx) => {
        const inserted = await tx
          .insert(conversations)
          .values({
            id,
            userId,
            title: conversation.title,
            isPinned: conversation.isPinned,
            defaultMode: "chat",
            lastMode: "chat",
            contextLength: 4096,
            importedFrom: FILE_IMPORT_SOURCE,
            importedAt,
            createdAt: conversation.createdAt,
            updatedAt: conversation.updatedAt,
          })
          .onConflictDoNothing({ target: conversations.id })
          .returning({ id: conversations.id });
        if (!inserted.length) {
          const [existing] = await tx
            .select({ userId: conversations.userId })
            .from(conversations)
            .where(eq(conversations.id, id))
            .limit(1);
          if (!existing || existing.userId !== userId)
            throw new Error("DeepSeek identity collision");
          return { skipped: true, attachmentCount: 0 };
        }
        let attachmentCount = 0;
        for (const message of conversation.messages) {
          const messageId = crypto.randomUUID();
          const agentRun =
            message.role === "assistant"
              ? buildImportedAgentRun(message.steps, message.content)
              : null;
          // Imported failures/stops must not masquerade as a completed run.
          const storedRun =
            agentRun && message.finishReason
              ? JSON.stringify({
                  ...JSON.parse(agentRun),
                  status: message.finishReason === "stopped" ? "stopped" : "error",
                })
              : agentRun;
          const normalizedContent = assistantMessageContent(message.content, storedRun);
          await tx.insert(messages).values({
            id: messageId,
            conversationId: id,
            role: message.role,
            content: normalizedContent,
            model: null,
            mode: storedRun ? "agent" : "chat",
            agentRun: storedRun,
            finishReason: message.finishReason,
            createdAt: message.createdAt,
          });
          await indexImportedMessageFts(tx, messageId, id, normalizedContent);
          const attachmentIds: string[] = [];
          for (const attachment of message.attachments) {
            if (!attachment.data || !attachment.mime) continue;
            const attachmentId = crypto.randomUUID();
            const dir = path.resolve(
              process.env.OPENHORN_DATA_DIR || path.join(process.cwd(), "data"),
              "uploads",
            );
            await mkdir(dir, { recursive: true });
            // Never use an archive-supplied name as a destination path.
            const destination = path.join(dir, `deepseek-${attachmentId}`);
            const handle = await open(destination, "wx");
            writtenFiles.push({ id: attachmentId, filePath: destination });
            try {
              await handle.writeFile(attachment.data);
            } finally {
              await handle.close();
            }
            await tx.insert(attachments).values({
              id: attachmentId,
              conversationId: id,
              messageId,
              fileName: attachment.source.file_name,
              filePath: destination,
              fileType: attachment.mime,
              fileSize: attachment.data.length,
              createdAt: new Date(attachment.source.inserted_at),
            });
            attachmentIds.push(attachmentId);
            attachmentCount++;
          }
          if (attachmentIds.length)
            await tx
              .update(messages)
              .set({ attachments: JSON.stringify(attachmentIds) })
              .where(eq(messages.id, messageId));
        }
        return { skipped: false, attachmentCount };
      });
      if (outcome.skipped) {
        result.conversations.skipped++;
        collector.add("conversations", {
          label: conversation.title,
          status: "skipped",
          detail: IMPORT_DETAIL.alreadyExists,
          link: { kind: "conversation", id },
        });
        continue;
      }
      result.conversations.imported++;
      result.messages.imported += conversation.messages.length;
      result.attachments.imported += outcome.attachmentCount;
      if (outcome.attachmentCount)
        collector.count("attachments", "imported", outcome.attachmentCount);
      result.errors.push(...conversation.warnings);
      collector.add("conversations", {
        label: conversation.title,
        status: "imported",
        detail: IMPORT_DETAIL.messageCount(conversation.messages.length),
        link: { kind: "conversation", id },
      });
      for (const message of conversation.messages) {
        for (const attachment of message.attachments) {
          if (attachment.data) continue;
          result.attachments.missing++;
          collector.add("attachments", {
            label: attachment.source.file_name,
            status: "needsAction",
            detail:
              attachment.unavailableReason === "unsupported"
                ? IMPORT_DETAIL.attachmentUnsupported
                : IMPORT_DETAIL.attachmentMissing,
          });
        }
      }
      if (conversation.warnings.length) {
        collector.part("conversations").needsAction++;
        collector.part("conversations").note = conversation.warnings.join("\n");
      }
    } catch {
      // A failed acknowledgement is ambiguous. Delete only blobs whose absence
      // from SQL is confirmed; otherwise retain them for the committed rows.
      for (const file of writtenFiles) {
        const rows = await db
          .select({ id: attachments.id })
          .from(attachments)
          .where(eq(attachments.id, file.id))
          .catch(() => null);
        if (rows?.length === 0) await rm(file.filePath, { force: true }).catch(() => {});
      }
      result.errors.push(`DeepSeek conversation not imported: ${conversation.sourceId}`);
      collector.add("conversations", { label: conversation.title, status: "needsAction" });
    }
  }
  collector.noteMessages(result.messages.imported);
  return finishImport(userId, result, collector);
}

// ---------------------------------------------------------------------------
// ChatGPT import
// ---------------------------------------------------------------------------

interface ChatGPTConversation {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number;
  update_time?: number;
  mapping?: Record<
    string,
    {
      id: string;
      parent?: string | null;
      children?: string[];
      message?: {
        id: string;
        author: { role: string; name?: string | null };
        // biome-ignore lint/suspicious/noExplicitAny: ChatGPT export content varies by content_type
        content: { content_type: string; parts?: any[]; text?: string; [key: string]: any };
        metadata?: { model_slug?: string };
        recipient?: string | null;
        create_time?: number;
      } | null;
    }
  >;
  current_node?: string;
}

function stableImportedConversationId(
  userId: string,
  format: "chatgpt" | "claude",
  sourceId: string,
) {
  const hex = createHash("sha256")
    .update(JSON.stringify(["openhorn-file-import", userId, format, sourceId]))
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/** One row to insert; assistant rows carry the turn's steps. */
interface LinearMessage {
  role: "user" | "assistant";
  content: string;
  model: string | null;
  createdAt: Date;
  steps?: ImportStep[];
}

/**
 * Text of a `parts` list: strings as they are, image / audio pointers as a
 * marker (the export references the asset by pointer; the file itself is not
 * in conversations.json).
 */
function chatGPTPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      out.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string") {
      out.push(p.text);
      continue;
    }
    if (p.content_type === "image_asset_pointer") {
      out.push(`[图片 ${typeof p.asset_pointer === "string" ? p.asset_pointer : "image"}]`);
      continue;
    }
    if (p.content_type === "audio_transcription" && typeof p.text === "string") {
      out.push(p.text);
      continue;
    }
    try {
      out.push(JSON.stringify(part));
    } catch {
      /* unserialisable part */
    }
  }
  return out.join("\n");
}

/**
 * What an assistant message addressed to a tool (`recipient` ≠ all) asked of
 * it, keyed so the run panel summarises it well: code runs as `command`,
 * browser / search calls as `query`, JSON arguments as they are.
 */
function chatGPTToolInput(recipient: string, contentType: string, text: string): unknown {
  if (contentType === "code" || recipient === "python") return { command: text };
  const parsed = parseToolArguments(text);
  if (parsed && typeof parsed === "object") return parsed;
  if (recipient === "browser" || recipient.startsWith("web")) return { query: text };
  return { command: text };
}

/** Text the model saw from a tool: the whole thing, whatever shape the tool wrote. */
function chatGPTToolOutput(content: Record<string, unknown>): string {
  switch (content.content_type) {
    case "execution_output":
    case "text":
    case "code":
      return typeof content.text === "string" ? content.text : chatGPTPartsText(content.parts);
    case "multimodal_text":
      return chatGPTPartsText(content.parts);
    case "tether_browsing_display": {
      const result = typeof content.result === "string" ? content.result : "";
      const summary = typeof content.summary === "string" ? content.summary : "";
      return [summary, result].filter((s) => s.trim()).join("\n\n") || JSON.stringify(content);
    }
    case "tether_quote": {
      const title = typeof content.title === "string" ? content.title : "";
      const url = typeof content.url === "string" ? content.url : "";
      const text = typeof content.text === "string" ? content.text : "";
      return [title, url, text].filter((s) => s.trim()).join("\n");
    }
    default:
      if (typeof content.text === "string") return content.text;
      if (Array.isArray(content.parts)) return chatGPTPartsText(content.parts);
      return JSON.stringify(content);
  }
}

/** Reasoning models' `thoughts`: each summary + body as one thinking step. */
function chatGPTThoughts(content: Record<string, unknown>): string[] {
  if (!Array.isArray(content.thoughts)) return [];
  const out: string[] = [];
  for (const thought of content.thoughts) {
    if (!thought || typeof thought !== "object") continue;
    const t = thought as Record<string, unknown>;
    const summary = typeof t.summary === "string" ? t.summary.trim() : "";
    const body = typeof t.content === "string" ? t.content.trim() : "";
    const text = summary && body ? `**${summary}**\n\n${body}` : summary || body;
    if (text) out.push(text);
  }
  return out;
}

const CHATGPT_CONTEXT_TYPES = new Set(["model_editable_context", "user_editable_context"]);

/**
 * Walks the export's node tree along `current_node` and folds it into rows.
 * Every non-user node between two prompts is part of the reply: thoughts,
 * tool calls (assistant messages addressed to a tool), tool outputs, interim
 * text — all kept as steps; the final visible text is the body.
 */
function linearizeChatGPT(conv: ChatGPTConversation): LinearMessage[] {
  if (!conv.mapping || !conv.current_node) return [];

  const chain: string[] = [];
  let nodeId: string | null | undefined = conv.current_node;
  while (nodeId && conv.mapping[nodeId]) {
    chain.unshift(nodeId);
    nodeId = conv.mapping[nodeId].parent;
  }

  const result: LinearMessage[] = [];
  const turn = new ImportTurnBuilder();
  const flush = (fallback: number) => {
    const folded = turn.flush(fallback);
    if (!folded) return;
    if (!folded.content.trim() && folded.steps.length === 0) return;
    result.push({
      role: "assistant",
      content: folded.content,
      model: folded.model,
      createdAt: new Date(folded.createdAt),
      ...(folded.steps.length ? { steps: folded.steps } : {}),
    });
  };
  let lastTs = (conv.create_time ?? Date.now() / 1000) * 1000;

  for (const id of chain) {
    const node = conv.mapping[id];
    const msg = node?.message;
    if (!msg || !msg.author) continue;
    const role = msg.author.role;
    const content = (msg.content ?? {}) as Record<string, unknown>;
    const contentType = typeof content.content_type === "string" ? content.content_type : "text";
    const ts = (msg.create_time ?? conv.create_time ?? Date.now() / 1000) * 1000;
    lastTs = ts;
    if (CHATGPT_CONTEXT_TYPES.has(contentType)) continue;

    if (role === "user") {
      const text =
        chatGPTPartsText(content.parts) || (typeof content.text === "string" ? content.text : "");
      if (!text.trim()) continue;
      flush(ts);
      result.push({ role: "user", content: text, model: null, createdAt: new Date(ts) });
      continue;
    }

    if (role === "assistant") {
      turn.touch(ts);
      turn.setModel(msg.metadata?.model_slug ?? null);
      const recipient = (msg.recipient ?? "all").trim() || "all";
      switch (contentType) {
        case "thoughts":
          for (const thought of chatGPTThoughts(content)) turn.thinking(thought);
          break;
        case "reasoning_recap":
          if (typeof content.content === "string") turn.thinking(content.content);
          break;
        case "code": {
          const code = typeof content.text === "string" ? content.text : "";
          turn.toolStart(
            recipient === "all" ? "python" : recipient,
            chatGPTToolInput(recipient, contentType, code),
          );
          break;
        }
        case "system_error":
          turn.error(chatGPTToolOutput(content));
          break;
        default: {
          const text =
            typeof content.text === "string" && !Array.isArray(content.parts)
              ? content.text
              : chatGPTPartsText(content.parts);
          if (!text.trim()) break;
          if (recipient !== "all") {
            turn.toolStart(recipient, chatGPTToolInput(recipient, contentType, text));
          } else {
            turn.text(text);
          }
        }
      }
      continue;
    }

    if (role === "tool") {
      turn.touch(ts);
      const toolName = msg.author.name?.trim() || undefined;
      const output = chatGPTToolOutput(content);
      if (contentType === "system_error") turn.toolResult(output, { toolName, isError: true });
      else turn.toolResult(output, { toolName });
    }
    // system: the export's empty root / instructions, not part of the reply.
  }
  flush(lastTs);
  return result;
}

export async function importChatGPT(
  userId: string,
  filePath: string,
  prepared?: PreparedImport,
): Promise<ImportResult> {
  const result = emptyResult("chatgpt");
  const collector = new PartCollector();
  const importedAt = new Date();

  let convs: ChatGPTConversation[];
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".zip") {
    const entries = prepared?.zipEntries ?? (await extractZipEntries(filePath));
    const raw = entries.get("conversations.json");
    if (!raw) {
      result.errors.push("ZIP 中未找到 conversations.json");
      return result;
    }
    convs = JSON.parse(raw.toString("utf8"));
  } else {
    convs = JSON.parse(prepared?.jsonText ?? (await readBoundedJson(filePath)));
  }

  for (const conv of convs) {
    const linearMessages = linearizeChatGPT(conv);
    if (linearMessages.length === 0) continue;

    const sourceId = conv.conversation_id ?? conv.id;
    const convId = sourceId
      ? stableImportedConversationId(userId, "chatgpt", sourceId)
      : crypto.randomUUID();
    const [existing] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, convId))
      .limit(1);
    const title = conv.title || "ChatGPT 导入";
    if (existing) {
      result.conversations.skipped++;
      collector.add("conversations", {
        label: title,
        detail: IMPORT_DETAIL.alreadyExists,
        status: "skipped",
        link: { kind: "conversation", id: convId },
      });
      continue;
    }
    const convCreatedAt = new Date((conv.create_time ?? Date.now() / 1000) * 1000);
    await db.transaction(async (tx) => {
      await tx.insert(conversations).values({
        id: convId,
        userId,
        title,
        contextLength: 4096,
        defaultMode: "chat",
        lastMode: "chat",
        isPinned: false,
        importedFrom: FILE_IMPORT_SOURCE,
        importedAt,
        createdAt: convCreatedAt,
        updatedAt: new Date((conv.update_time ?? conv.create_time ?? Date.now() / 1000) * 1000),
      });
      for (const msg of linearMessages) {
        const agentRun = buildImportedAgentRun(msg.steps ?? [], msg.content);
        const msgId = crypto.randomUUID();
        const normalizedContent = assistantMessageContent(msg.content, agentRun);
        await tx.insert(messages).values({
          id: msgId,
          conversationId: convId,
          role: msg.role,
          content: normalizedContent,
          model: msg.model,
          ...(agentRun ? { mode: "agent", agentRun } : {}),
          createdAt: msg.createdAt,
        });
        await indexImportedMessageFts(tx, msgId, convId, normalizedContent);
      }
    });
    result.conversations.imported++;
    result.messages.imported += linearMessages.length;
    collector.add("conversations", {
      label: title,
      detail: IMPORT_DETAIL.messageCount(linearMessages.length),
      status: "imported",
      link: { kind: "conversation", id: convId },
    });
  }
  collector.noteMessages(result.messages.imported);

  return finishImport(userId, result, collector);
}

// ---------------------------------------------------------------------------
// Claude import
// ---------------------------------------------------------------------------

interface ClaudeConversation {
  uuid?: string;
  name?: string;
  model?: string;
  created_at?: string;
  updated_at?: string;
  chat_messages?: {
    uuid?: string;
    text?: string;
    sender?: string;
    content?: Record<string, unknown>[];
    created_at?: string;
  }[];
}

/**
 * Feeds one assistant message's content blocks into the turn: text, thinking,
 * tool_use and tool_result in the order the export lists them. A message
 * without blocks falls back to its flat `text`.
 */
function claudeExportBlocksToTurn(
  turn: ImportTurnBuilder,
  msg: NonNullable<ClaudeConversation["chat_messages"]>[number],
) {
  if (!Array.isArray(msg.content) || msg.content.length === 0) {
    if (msg.text) turn.text(msg.text);
    return;
  }
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") turn.text(block.text);
        break;
      case "thinking":
        if (typeof block.thinking === "string") turn.thinking(block.thinking);
        break;
      case "tool_use":
        turn.toolStart(
          typeof block.name === "string" ? block.name : "tool",
          block.input,
          typeof block.id === "string" ? block.id : undefined,
        );
        break;
      case "tool_result":
        turn.toolResult(toolResultContentToText(block.content), {
          toolCallId: typeof block.tool_use_id === "string" ? block.tool_use_id : undefined,
          toolName: typeof block.name === "string" ? block.name : undefined,
          isError: block.is_error === true,
        });
        break;
      default:
        if (typeof block.text === "string") turn.text(block.text);
        else turn.text(`[${typeof block.type === "string" ? block.type : "block"}]`);
    }
  }
}

/** Text of a human message: its blocks' text, else the flat `text`. */
function claudeExportHumanText(
  msg: NonNullable<ClaudeConversation["chat_messages"]>[number],
): string {
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    const texts = msg.content
      .filter((c) => c && typeof c === "object" && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string);
    if (texts.join("").trim()) return texts.join("\n");
  }
  return msg.text ?? "";
}

export async function importClaude(
  userId: string,
  filePath: string,
  prepared?: PreparedImport,
): Promise<ImportResult> {
  const result = emptyResult("claude");
  const collector = new PartCollector();
  const importedAt = new Date();

  let convs: ClaudeConversation[];
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".zip") {
    const entries = prepared?.zipEntries ?? (await extractZipEntries(filePath));
    const raw = entries.get("conversations.json");
    if (!raw) {
      result.errors.push("ZIP 中未找到 conversations.json");
      return result;
    }
    convs = JSON.parse(raw.toString("utf8"));
  } else {
    convs = JSON.parse(prepared?.jsonText ?? (await readBoundedJson(filePath)));
  }

  for (const conv of convs) {
    const chatMessages = conv.chat_messages ?? [];
    if (chatMessages.length === 0) continue;

    const sourceId = conv.uuid;
    const convId = sourceId
      ? stableImportedConversationId(userId, "claude", sourceId)
      : crypto.randomUUID();
    const [existing] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, convId))
      .limit(1);
    const now = new Date();
    const title = conv.name || "Claude 导入";
    if (existing) {
      result.conversations.skipped++;
      collector.add("conversations", {
        label: title,
        detail: IMPORT_DETAIL.alreadyExists,
        status: "skipped",
        link: { kind: "conversation", id: convId },
      });
      continue;
    }

    const importedMessages = await db.transaction(async (tx) => {
      await tx.insert(conversations).values({
        id: convId,
        userId,
        title,
        contextLength: 4096,
        defaultMode: "chat",
        lastMode: "chat",
        isPinned: false,
        importedFrom: FILE_IMPORT_SOURCE,
        importedAt,
        createdAt: conv.created_at ? new Date(conv.created_at) : now,
        updatedAt: conv.updated_at ? new Date(conv.updated_at) : now,
      });
      let count = 0;
      const turn = new ImportTurnBuilder();
      const insertTurn = async (fallback: number) => {
        const folded = turn.flush(fallback);
        if (!folded) return;
        if (!folded.content.trim() && folded.steps.length === 0) return;
        const agentRun = buildImportedAgentRun(folded.steps, folded.content);
        const msgId = crypto.randomUUID();
        const normalizedContent = assistantMessageContent(folded.content, agentRun);
        await tx.insert(messages).values({
          id: msgId,
          conversationId: convId,
          role: "assistant",
          content: normalizedContent,
          model: folded.model ?? conv.model ?? null,
          ...(agentRun ? { mode: "agent", agentRun } : {}),
          createdAt: new Date(folded.createdAt),
        });
        await indexImportedMessageFts(tx, msgId, convId, normalizedContent);
        count++;
      };
      let lastTs = now.getTime();
      for (const msg of chatMessages) {
        const ts = msg.created_at ? new Date(msg.created_at).getTime() : now.getTime();
        lastTs = ts;
        if (msg.sender === "assistant") {
          turn.touch(ts);
          claudeExportBlocksToTurn(turn, msg);
          continue;
        }
        if (msg.sender !== "human") continue;
        const content = claudeExportHumanText(msg);
        if (!content.trim()) continue;
        await insertTurn(ts);
        const msgId = crypto.randomUUID();
        await tx.insert(messages).values({
          id: msgId,
          conversationId: convId,
          role: "user",
          content,
          model: conv.model ?? null,
          createdAt: new Date(ts),
        });
        await indexImportedMessageFts(tx, msgId, convId, content);
        count++;
      }
      await insertTurn(lastTs);
      return count;
    });
    result.conversations.imported++;
    result.messages.imported += importedMessages;
    collector.add("conversations", {
      label: title,
      detail: IMPORT_DETAIL.messageCount(importedMessages),
      status: "imported",
      link: { kind: "conversation", id: convId },
    });
  }
  collector.noteMessages(result.messages.imported);

  return finishImport(userId, result, collector);
}
