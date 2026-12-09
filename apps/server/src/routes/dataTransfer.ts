import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import type { DataTransferImportErrorCode, DataTransferImportErrorResponse } from "shared/types";
import { BackupSizeLimitError } from "../services/backupArchiveBudget";
import { estimateExportSize, exportBackup, exportDTI } from "../services/exportService";
import {
  type detectFormat,
  importChatGPT,
  importClaude,
  importDeepSeek,
  importOpenHornBackup,
  prepareImportFile,
} from "../services/importService";
import { requireLoopback } from "../utils/loopback";
import { requireUser, type UserEnv } from "../utils/requestUser";

const router = new Hono<UserEnv>();
const MAX_PENDING_EXPORTS = 20;
const pendingExports = new Map<
  string,
  {
    userId: string;
    filePath: string;
    fileName: string;
    manifest: Record<string, unknown>;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function importError(
  errorCode: DataTransferImportErrorCode,
  error: string,
): DataTransferImportErrorResponse {
  return { errorCode, error };
}

function importRequest(body: unknown): { filePath: string; format?: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (typeof input.filePath !== "string" || !input.filePath.trim() || input.filePath.includes("\0"))
    return null;
  if (input.format !== undefined && (typeof input.format !== "string" || !input.format))
    return null;
  return {
    filePath: input.filePath,
    ...(typeof input.format === "string" ? { format: input.format } : {}),
  };
}

function fileError(error: unknown): DataTransferImportErrorResponse | null {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "ENOENT" || code === "ENOTDIR")
    return importError("import_file_not_found", "文件不存在");
  if (code === "EACCES" || code === "EPERM" || code === "EISDIR")
    return importError("import_file_unreadable", "Import file is not readable");
  return null;
}

async function detectImportFile(filePath: string): Promise<
  | {
      format: Awaited<ReturnType<typeof detectFormat>>;
      prepared: Awaited<ReturnType<typeof prepareImportFile>>;
    }
  | DataTransferImportErrorResponse
> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return importError("import_file_unreadable", "Import file is not readable");
    const prepared = await prepareImportFile(filePath);
    return { format: prepared.format, prepared };
  } catch (error) {
    return fileError(error) ?? importError("import_invalid_archive", "Invalid import archive");
  }
}

router.use("*", requireUser);

router.get("/export/estimate", async (c) => {
  const user = c.get("user");
  const estimate = await estimateExportSize(
    user.id,
    c.req.query("format") === "dti" ? "dti" : "backup",
  );
  return c.json(estimate);
});

router.post("/export/backup", async (c) => {
  const user = c.get("user");
  const dataDir = process.env.OPENHORN_DATA_DIR || path.join(process.cwd(), "data");
  const outputDir = path.join(dataDir, "exports");

  try {
    const { filePath, manifest } = await exportBackup(user.id, outputDir);
    const token = randomUUID();
    const fileName = path.basename(filePath);
    while (pendingExports.size >= MAX_PENDING_EXPORTS) {
      const oldestKey = pendingExports.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = pendingExports.get(oldestKey);
      pendingExports.delete(oldestKey);
      if (oldest) {
        clearTimeout(oldest.timer);
        void rm(oldest.filePath, { force: true }).catch(() => {});
      }
    }
    const timer = setTimeout(() => {
      const current = pendingExports.get(token);
      if (!current) return;
      pendingExports.delete(token);
      void rm(current.filePath, { force: true }).catch(() => {});
    }, 10 * 60_000);
    timer.unref?.();
    pendingExports.set(token, {
      userId: user.id,
      filePath,
      fileName,
      manifest: manifest as unknown as Record<string, unknown>,
      expiresAt: Date.now() + 10 * 60_000,
      timer,
    });
    return c.json({ filePath, fileName, manifest, downloadToken: token });
  } catch (error) {
    if (error instanceof BackupSizeLimitError) return c.json({ errorCode: error.code }, 413);
    throw error;
  }
});

router.get("/export/backup/:token", async (c) => {
  const user = c.get("user");
  const token = c.req.param("token");
  const pending = pendingExports.get(token);
  if (!pending || pending.userId !== user.id || pending.expiresAt < Date.now()) {
    if (pending && pending.expiresAt < Date.now()) {
      clearTimeout(pending.timer);
      pendingExports.delete(token);
      void rm(pending.filePath, { force: true }).catch(() => {});
    }
    return c.json({ error: "Export not found" }, 404);
  }
  clearTimeout(pending.timer);
  pendingExports.delete(token);
  const stream = createReadStream(pending.filePath);
  const cleanup = () => void rm(pending.filePath, { force: true }).catch(() => {});
  stream.once("close", cleanup);
  stream.once("error", cleanup);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${pending.fileName}"`,
      "Cache-Control": "no-store",
    },
  });
});

router.post("/export/dti", async (c) => {
  const user = c.get("user");
  const data = await exportDTI(user.id);
  return c.json(data);
});

router.post("/import/detect", requireLoopback, async (c) => {
  const body = importRequest(await c.req.json().catch(() => null));
  if (!body) return c.json(importError("import_invalid_request", "filePath is required"), 400);
  const detected = await detectImportFile(body.filePath);
  return "errorCode" in detected ? c.json(detected, 400) : c.json({ format: detected.format });
});

router.post("/import", requireLoopback, async (c) => {
  const user = c.get("user");
  const body = importRequest(await c.req.json().catch(() => null));
  if (!body) return c.json(importError("import_invalid_request", "filePath is required"), 400);

  // `format` is a UI hint, never authorization to enter a different importer.
  const detected = await detectImportFile(body.filePath);
  if ("errorCode" in detected) return c.json(detected, 400);
  const { format, prepared } = detected;
  if (body.format !== undefined && body.format !== format) {
    return c.json(
      importError("import_format_mismatch", "Import format does not match file contents"),
      400,
    );
  }

  try {
    switch (format) {
      case "openhorn":
        return c.json(await importOpenHornBackup(user.id, body.filePath, prepared.zipEntries));
      case "chatgpt":
        return c.json(await importChatGPT(user.id, body.filePath, prepared));
      case "claude":
        return c.json(await importClaude(user.id, body.filePath, prepared));
      case "deepseek":
        return c.json(await importDeepSeek(user.id, body.filePath, prepared.zipEntries));
      default:
        return c.json(
          importError(
            "import_unsupported_format",
            "无法识别文件格式，支持 OpenHorn 备份、ChatGPT、Claude 或 DeepSeek 导出文件",
          ),
          400,
        );
    }
  } catch (error) {
    const fileFailure = fileError(error);
    if (fileFailure) return c.json(fileFailure, 400);
    if (error instanceof SyntaxError)
      return c.json(importError("import_invalid_archive", "Invalid import archive"), 400);
    return c.json(importError("import_failed", "Import did not complete"), 500);
  }
});

export default router;
