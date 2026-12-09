import { existsSync } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { agentSessions, attachments, channels, conversations, messages } from "db";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { decrypt, generateId } from "../utils";
import { MAX_ATTACHMENT_SIZE } from "./attachmentLimits";
import { formatAttachmentContext, parseAttachmentContent } from "./attachmentParser";

export { MAX_ATTACHMENT_SIZE } from "./attachmentLimits";

/**
 * Marker prefix used as `filePath` for attachments that were only ever
 * referenced by a local sidecar run. No blob exists on this server for them.
 */
export const LOCAL_ATTACHMENT_PATH_PREFIX = "local:";

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/markdown",
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

export function isAllowedMimeType(mime: string) {
  return ALLOWED_MIME_TYPES.has(mime);
}

function resolveMimeType(file: File) {
  if (isAllowedMimeType(file.type)) {
    return file.type;
  }

  const lowerName = file.name.toLowerCase();
  const extension = Object.keys(EXTENSION_MIME_MAP).find((ext) => lowerName.endsWith(ext));

  if (extension) {
    return EXTENSION_MIME_MAP[extension];
  }

  return file.type || "";
}

export function buildAttachmentDir(input: { conversationId?: string; sessionId?: string }) {
  const dataDir = resolveDataDir();
  if (input.sessionId) {
    return join(dataDir, "attachments", "agent", input.sessionId);
  }

  if (!input.conversationId) {
    throw new Error("conversationId or sessionId is required");
  }

  return join(dataDir, "attachments", input.conversationId);
}

function sanitizeFileName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

let cachedResolvedDataDir: { envValue: string | undefined; cwd: string; dir: string } | null = null;

export function resolveDataDir() {
  const envDir = process.env.OPENHORN_DATA_DIR;
  if (envDir) {
    return envDir;
  }

  const cwd = process.cwd();
  if (
    cachedResolvedDataDir &&
    cachedResolvedDataDir.envValue === undefined &&
    cachedResolvedDataDir.cwd === cwd
  ) {
    return cachedResolvedDataDir.dir;
  }

  const rootDataDir = join(cwd, "..", "..", "data");
  const resolved = existsSync(rootDataDir) ? rootDataDir : join(cwd, "data");
  cachedResolvedDataDir = { envValue: undefined, cwd, dir: resolved };
  return resolved;
}

/**
 * Resolve an OpenAI-compatible embedding API key for the given user.
 * Returns null when the user has no enabled OpenAI-compatible channel.
 */
export async function getEmbeddingApiKey(
  userId: string,
): Promise<{ apiKey: string; baseUrl?: string } | null> {
  const rows = await db
    .select()
    .from(channels)
    .where(and(eq(channels.userId, userId), eq(channels.enabled, true)));

  const compatible = rows.filter((ch) => {
    const p = (ch.protocol || "").toLowerCase();
    return p === "openai" || p === "";
  });

  for (const row of compatible) {
    if (!row.apiKey) continue;
    const apiKey = decrypt(row.apiKey);
    // CLI credentials are not embedding API keys; try the next compatible channel.
    if (!apiKey || apiKey.startsWith("__cli_oauth__")) continue;
    let baseUrl: string | undefined;
    if (row.baseUrl) {
      // Ensure the base URL ends with /v1 for OpenAI-compatible calls.
      let url = row.baseUrl.replace(/\/+$/, "");
      if (!url.match(/\/v\d+$/)) {
        url = `${url}/v1`;
      }
      baseUrl = url;
    }

    return { apiKey, baseUrl };
  }
  return null;
}

export async function storeAttachment(params: {
  conversationId?: string;
  sessionId?: string;
  file: File;
  /** Optional — when provided, enables background RAG indexing of text-based attachments. */
  userId?: string;
}) {
  const resolvedType = resolveMimeType(params.file);

  if (!isAllowedMimeType(resolvedType)) {
    throw new Error("Unsupported file type");
  }

  if (params.file.size > MAX_ATTACHMENT_SIZE) {
    throw new Error("File too large");
  }

  const id = generateId();
  const dir = buildAttachmentDir(params);
  await mkdir(dir, { recursive: true });

  const safeName = sanitizeFileName(params.file.name);
  const filePath = join(dir, `${id}-${safeName}`);
  const buffer = Buffer.from(await params.file.arrayBuffer());

  const handle = await open(filePath, "wx");
  let insertAttempted = false;
  try {
    await handle.writeFile(buffer);
    await handle.close();
    insertAttempted = true;
    await db.insert(attachments).values({
      id,
      conversationId: params.conversationId || null,
      sessionId: params.sessionId || null,
      messageId: null,
      fileName: params.file.name,
      filePath,
      fileType: resolvedType,
      fileSize: params.file.size,
      createdAt: new Date(),
    });
  } catch (error) {
    await handle.close().catch(() => {});
    let mayBeStored = insertAttempted;
    if (insertAttempted) {
      try {
        mayBeStored =
          (
            await db
              .select({ id: attachments.id })
              .from(attachments)
              .where(eq(attachments.id, id))
              .limit(1)
          ).length > 0;
      } catch {
        // An uncertain database acknowledgement must not destroy a possibly committed blob.
        console.error("[attachments] upload state uncertain; retaining blob", id);
      }
    }
    if (!mayBeStored) await removeAttachmentFiles([filePath]);
    throw error;
  }

  // Fire-and-forget: asynchronously index text-based attachments into the
  // vector store for RAG retrieval. Images are skipped (no text to embed).
  if (params.userId && params.conversationId) {
    const capturedUserId = params.userId;
    const capturedConversationId = params.conversationId;
    const capturedFileName = params.file.name;
    const capturedFilePath = filePath;
    const capturedFileType = resolvedType;

    void (async () => {
      try {
        const creds = await getEmbeddingApiKey(capturedUserId);
        if (!creds) return;

        const text = await parseAttachmentContent({
          filePath: capturedFilePath,
          fileType: capturedFileType,
          fileName: capturedFileName,
        });
        // Skip images and empty content
        if (!text || text.startsWith("[Image:")) return;

        const { indexAttachment } = await import("./ragService");
        await indexAttachment(
          id,
          capturedUserId,
          capturedConversationId,
          capturedFileName,
          text,
          creds.apiKey,
          creds.baseUrl,
        );
      } catch (error) {
        // Best-effort: RAG indexing failure must never block attachment upload.
        console.error("[rag] indexing failed for attachment", id, error);
      }
    })();
  }

  return {
    id,
    fileName: params.file.name,
    filePath,
    fileType: resolvedType,
    fileSize: params.file.size,
  };
}

// Attachments have no direct `userId` column; ownership is derived from the owning
// conversation or agent session. Scope by joining to both so a user can only touch
// attachments they own — cross-user IDs are silently dropped (not linked, not read).
async function selectOwnedAttachments(attachmentIds: string[], userId: string) {
  if (attachmentIds.length === 0) return [];

  const rows = await db
    .select({
      attachment: attachments,
      convUserId: conversations.userId,
      sessUserId: agentSessions.userId,
    })
    .from(attachments)
    .leftJoin(conversations, eq(conversations.id, attachments.conversationId))
    .leftJoin(agentSessions, eq(agentSessions.id, attachments.sessionId))
    .where(inArray(attachments.id, attachmentIds));

  return rows
    .filter((row) => row.convUserId === userId || row.sessUserId === userId)
    .map((row) => row.attachment);
}

export type AttachmentLinkWriter = Pick<typeof db, "select" | "update">;

export async function linkAttachmentsToMessage(
  attachmentIds: string[],
  messageId: string,
  userId: string,
  writer?: AttachmentLinkWriter,
): Promise<string[]> {
  const bind = async (tx: AttachmentLinkWriter) => {
    const target = (
      await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.role, "user"),
            eq(conversations.userId, userId),
          ),
        )
        .limit(1)
    )[0];
    if (!target) throw new Error("User message not found");

    const candidates = attachmentIds.length
      ? await tx
          .select({
            attachment: attachments,
            sessionConversationId: agentSessions.conversationId,
            sessionUserId: agentSessions.userId,
          })
          .from(attachments)
          .leftJoin(agentSessions, eq(agentSessions.id, attachments.sessionId))
          .where(inArray(attachments.id, [...new Set(attachmentIds)]))
      : [];
    const sameScope = (row: (typeof candidates)[number]) =>
      row.attachment.conversationId === target.conversationId ||
      (row.attachment.conversationId === null &&
        row.sessionConversationId === target.conversationId &&
        row.sessionUserId === userId);
    const eligible = candidates
      .filter(
        (row) =>
          sameScope(row) &&
          (row.attachment.messageId === null || row.attachment.messageId === messageId),
      )
      .map((row) => row.attachment.id);
    if (eligible.length) {
      await tx.update(attachments).set({ messageId }).where(inArray(attachments.id, eligible));
    }

    // The stored ID list and attachment chips describe the same real bindings.
    // Linking is additive/idempotent; never steal another message's upload.
    const bound = await tx
      .select({
        attachment: attachments,
        sessionConversationId: agentSessions.conversationId,
        sessionUserId: agentSessions.userId,
      })
      .from(attachments)
      .leftJoin(agentSessions, eq(agentSessions.id, attachments.sessionId))
      .where(eq(attachments.messageId, messageId));
    const actual = bound.filter(sameScope).map((row) => row.attachment.id);
    await tx
      .update(messages)
      .set({ attachments: actual.length ? JSON.stringify(actual) : null })
      .where(eq(messages.id, messageId));
    return actual;
  };
  return writer ? bind(writer) : db.transaction(bind);
}

export async function getAttachmentsByIds(attachmentIds: string[], userId: string) {
  if (attachmentIds.length === 0) return [];

  return selectOwnedAttachments(attachmentIds, userId);
}

export type ImageAttachmentPayload = {
  id: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  dataBase64: string;
};

export async function buildAttachmentPayloadFromIds(attachmentIds: string[], userId: string) {
  if (attachmentIds.length === 0) {
    return {
      textContext: "",
      images: [] as ImageAttachmentPayload[],
      files: [] as Array<{ id: string; fileName: string; fileType: string; fileSize: number }>,
    };
  }

  const records = await getAttachmentsByIds(attachmentIds, userId);
  const parsed: Array<{ fileName: string; text: string }> = [];
  const images: ImageAttachmentPayload[] = [];
  const files: Array<{ id: string; fileName: string; fileType: string; fileSize: number }> = [];

  for (const record of records) {
    files.push({
      id: record.id,
      fileName: record.fileName,
      fileType: record.fileType,
      fileSize: record.fileSize,
    });

    // Images are sent as native vision blocks; do not include placeholder text.
    if (record.fileType?.startsWith("image/")) {
      try {
        const buffer = await readFile(record.filePath);
        images.push({
          id: record.id,
          fileName: record.fileName,
          fileType: record.fileType,
          fileSize: record.fileSize,
          dataBase64: buffer.toString("base64"),
        });
      } catch {
        // ignore: leave image out (fallback will be text-only).
      }
      continue;
    }

    try {
      const text = await parseAttachmentContent({
        fileName: record.fileName,
        filePath: record.filePath,
        fileType: record.fileType,
      });
      parsed.push({
        fileName: record.fileName,
        text:
          !text.trim() && record.fileType === "application/pdf"
            ? "This PDF has no extracted text. Use only any explicitly attached page images; do not infer unseen pages."
            : text,
      });
    } catch {
      parsed.push({
        fileName: record.fileName,
        text:
          record.fileType === "application/pdf"
            ? "PDF text extraction failed. No text was obtained; use only any explicitly attached page images."
            : "",
      });
    }
  }

  return {
    textContext: formatAttachmentContext(parsed),
    images,
    files,
  };
}

export async function buildAttachmentContextFromIds(attachmentIds: string[], userId: string) {
  const payload = await buildAttachmentPayloadFromIds(attachmentIds, userId);
  // Back-compat: include only text context (images are represented as blocks elsewhere).
  return payload.textContext;
}

/**
 * Deletes attachment blobs from disk.
 *
 * MUST be called *after* the transaction that removed the rows has committed:
 * a rolled-back transaction leaves the rows in place, and files deleted early
 * could not be restored. Losing the reverse case (rows gone, file left behind)
 * only wastes disk, which is why every failure here is swallowed and logged.
 *
 * Callers collect the paths inside the transaction — once the rows are gone
 * there is no way to find the files again.
 */
export async function removeAttachmentFiles(filePaths: string[]): Promise<void> {
  for (const filePath of filePaths) {
    if (!filePath) continue;
    // Sidecar-run attachments store a `local:<name>` marker rather than a real
    // path: the file lives on the user's machine and was never uploaded here.
    if (filePath.startsWith(LOCAL_ATTACHMENT_PATH_PREFIX)) continue;
    try {
      await unlink(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Already gone is the expected outcome of a retry, not a problem.
      if (code === "ENOENT") continue;
      console.error(`[attachments] failed to delete ${filePath}:`, error);
    }
  }
}

/** Reads the on-disk paths for the given attachment ids, before their rows are deleted. */
export async function collectAttachmentFilePaths(attachmentIds: string[]): Promise<string[]> {
  if (attachmentIds.length === 0) return [];
  const rows = await db
    .select({ filePath: attachments.filePath })
    .from(attachments)
    .where(inArray(attachments.id, attachmentIds));
  return rows.map((row) => row.filePath).filter((p): p is string => Boolean(p));
}
