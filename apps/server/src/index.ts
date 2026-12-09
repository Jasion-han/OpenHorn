import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { client } from "./db";
import { bootstrapDatabase } from "./db/bootstrap";
import artifactRoutes from "./routes/artifacts";
import attachmentRoutes from "./routes/attachments";
import authRoutes from "./routes/auth";
import channelRoutes from "./routes/channels";
import conversationRoutes from "./routes/conversations";
import credentialRoutes from "./routes/credentials";
import dataTransferRoutes from "./routes/dataTransfer";
import decisionRoutes from "./routes/decisions";
import importRoutes from "./routes/importRecords";
import libraryRoutes from "./routes/library";
import mcpRoutes from "./routes/mcp";
import messageRoutes from "./routes/messages";
import projectRoutes from "./routes/projects";
import recipeRoutes from "./routes/recipes";
import reviewWorkspaceRoutes from "./routes/reviewWorkspaces";
import scheduledTaskRoutes from "./routes/scheduledTasks";
import searchRoutes from "./routes/search";
import settingsRoutes from "./routes/settings";
import { drainAttachmentFileDeletes } from "./services/attachmentFileDeletes";
import { startScheduler, stopScheduler } from "./services/scheduledTaskScheduler";

await bootstrapDatabase();
void drainAttachmentFileDeletes().catch(() =>
  console.warn("[attachments] startup cleanup deferred"),
);
startScheduler();

const app = new Hono();

app.use("*", logger());
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (!origin) return null;
      // Note: a literal "null" Origin (file://, sandboxed iframes, data: URLs) is
      // deliberately NOT reflected — no legitimate OpenHorn client sends it, and
      // allowing it with credentials:true would widen the credentialed-CORS surface.
      if (origin === "tauri://localhost") return origin;

      try {
        const url = new URL(origin);
        const host = url.hostname;
        if (
          host === "localhost" ||
          host === "127.0.0.1" ||
          host === "0.0.0.0" ||
          host.endsWith(".localhost")
        ) {
          return origin;
        }
      } catch {
        // ignore
      }

      return null;
    },
    credentials: true,
  }),
);

app.get("/", (c) => c.json({ message: "OpenHorn API", version: "2.0.0" }));
app.get("/health", (c) => c.json({ ok: true, version: "2.0.0" }));

app.route("/auth", authRoutes);
app.route("/channels", channelRoutes);
app.route("/conversations", conversationRoutes);
app.route("/projects", projectRoutes);
app.route("/recipes", recipeRoutes);
app.route("/review-workspaces", reviewWorkspaceRoutes);
app.route("/artifacts", artifactRoutes);
app.route("/messages", messageRoutes);
app.route("/attachments", attachmentRoutes);
app.route("/mcp", mcpRoutes);
app.route("/credentials", credentialRoutes);
app.route("/scheduled-tasks", scheduledTaskRoutes);
app.route("/settings", settingsRoutes);
app.route("/search", searchRoutes);
app.route("/library", libraryRoutes);
app.route("/decisions", decisionRoutes);
app.route("/data-transfer", dataTransferRoutes);
app.route("/import", importRoutes);

const port = parseInt(process.env.PORT || "3002", 10);
const hostname = process.env.HOST || "127.0.0.1";

if (process.env.OPENHORN_PARENT_WATCH?.trim() === "1") {
  const initialPpid = process.ppid;
  if (Number.isInteger(initialPpid) && initialPpid > 1) {
    const watchTimer = setInterval(() => {
      try {
        process.kill(initialPpid, 0);
        if (process.ppid !== initialPpid) {
          clearInterval(watchTimer);
          process.exit(0);
        }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "ESRCH") {
          clearInterval(watchTimer);
          process.exit(0);
        }
      }
    }, 2_000);
    watchTimer.unref?.();
  }
}

let shuttingDown = false;
function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] received ${signal}, shutting down cleanly...`);
  try {
    stopScheduler();
  } catch {
    /* ignore */
  }
  try {
    client.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandledRejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[server] uncaughtException:", error);
});

console.log(`Server running on http://${hostname}:${port}`);

export default {
  hostname,
  port,
  fetch: app.fetch,
  idleTimeout: 120,
};
