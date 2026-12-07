import { readFile } from "node:fs/promises";
import { agentSessions, attachments as attachmentsTable, conversations } from "db";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import {
  AttachmentMultipartError,
  parseAttachmentMultipart,
} from "../services/attachmentMultipart";
import { storeAttachment } from "../services/attachmentService";
import { requireUser, type UserEnv } from "../utils/requestUser";

const attachments = new Hono<UserEnv>();

attachments.use("*", requireUser);

function inferSessionIdFromPath(filePath: string): string | null {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const marker = "/attachments/agent/";
  const idx = normalized.indexOf(marker);
  if (idx < 0) return null;
  const rest = normalized.slice(idx + marker.length);
  const [sessionId] = rest.split("/");
  return sessionId || null;
}

function sanitizeAsciiFilename(name: string): string {
  const safe = String(name || "attachment")
    .replace(/["\\]/g, "_")
    .replace(/[^\x20-\x7E]/g, "_");
  return safe.length > 0 ? safe : "attachment";
}

function contentDisposition(mode: "inline" | "attachment", fileName: string): string {
  const fallback = sanitizeAsciiFilename(fileName);
  const encoded = encodeURIComponent(fileName).replace(/['()]/g, escape).replace(/\*/g, "%2A");
  return `${mode}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

attachments.post("/upload", async (c) => {
  const user = c.get("user");

  let body: Awaited<ReturnType<typeof parseAttachmentMultipart>>;
  try {
    body = await parseAttachmentMultipart(c.req.raw);
  } catch (error) {
    const code =
      error instanceof AttachmentMultipartError ? error.code : "invalid_attachment_multipart";
    return c.json(
      { errorCode: code, error: code },
      code === "attachment_payload_too_large" ? 413 : 400,
    );
  }
  if (
    (body.conversationId !== undefined && typeof body.conversationId !== "string") ||
    (body.sessionId !== undefined && typeof body.sessionId !== "string")
  )
    return c.json({ error: "Invalid attachment scope" }, 400);
  const conversationId = typeof body.conversationId === "string" ? body.conversationId : undefined;
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;

  if (!conversationId && !sessionId) {
    return c.json({ error: "conversationId or sessionId is required" }, 400);
  }

  if (conversationId) {
    const conv = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, user.id)))
      .limit(1);
    if (conv.length === 0) {
      return c.json({ error: "Conversation not found" }, 404);
    }
  }

  if (sessionId) {
    const sess = await db
      .select()
      .from(agentSessions)
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.userId, user.id)))
      .limit(1);
    if (sess.length === 0) {
      return c.json({ error: "Session not found" }, 404);
    }
  }

  const files = body.files;
  const uploadFiles = Array.isArray(files) ? files : files ? [files] : [];
  if (uploadFiles.length === 0) {
    return c.json({ error: "No files uploaded" }, 400);
  }

  const results: Array<{
    id: string;
    fileName: string;
    fileType: string;
    fileSize: number;
  }> = [];

  for (const file of uploadFiles) {
    if (!(file instanceof File)) {
      continue;
    }

    try {
      const stored = await storeAttachment({ conversationId, sessionId, file, userId: user.id });
      results.push({
        id: stored.id,
        fileName: stored.fileName,
        fileType: stored.fileType,
        fileSize: stored.fileSize,
      });
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : "Failed to store attachment",
        },
        400,
      );
    }
  }

  if (results.length === 0) {
    return c.json({ error: "No valid files uploaded" }, 400);
  }

  return c.json({ attachments: results }, 201);
});

attachments.get("/:id", async (c) => {
  const user = c.get("user");

  const id = c.req.param("id");
  const rows = await db.select().from(attachmentsTable).where(eq(attachmentsTable.id, id)).limit(1);
  if (rows.length === 0) {
    return c.json({ error: "Not found" }, 404);
  }

  const record = rows[0];

  let authorized = false;
  const conversationId = record.conversationId;
  const sessionId = record.sessionId;

  if (conversationId) {
    const conv = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, user.id)))
      .limit(1);
    authorized = conv.length > 0;
  } else {
    const effectiveSessionId = sessionId || inferSessionIdFromPath(record.filePath as string);
    if (effectiveSessionId) {
      const sess = await db
        .select({ id: agentSessions.id })
        .from(agentSessions)
        .where(and(eq(agentSessions.id, effectiveSessionId), eq(agentSessions.userId, user.id)))
        .limit(1);
      authorized = sess.length > 0;
    }
  }

  if (!authorized) {
    return c.json({ error: "Not found" }, 404);
  }

  // Sidecar-synced attachments are metadata-only (`local:` sentinel path):
  // the file lives on the user's machine and was never uploaded.
  if (typeof record.filePath === "string" && record.filePath.startsWith("local:")) {
    return c.json({ error: "Not found" }, 404);
  }

  const SAFE_INLINE_MIME_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
    "text/plain",
  ]);
  const download = c.req.query("download") === "1";
  const fileType = record.fileType || "application/octet-stream";
  const normalizedMime = fileType.split(";")[0]?.trim().toLowerCase() ?? "";
  const canInline = !download && SAFE_INLINE_MIME_TYPES.has(normalizedMime);
  const mode = canInline ? "inline" : "attachment";

  try {
    const buffer = await readFile(record.filePath);
    return new Response(buffer, {
      headers: {
        "Content-Type": fileType,
        "Content-Disposition": contentDisposition(mode, record.fileName),
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  } catch {
    return c.json({ error: "Not found" }, 404);
  }
});

export default attachments;
