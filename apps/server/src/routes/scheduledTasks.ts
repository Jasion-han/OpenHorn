import { Hono } from "hono";
import { enqueueManualTask } from "../services/manualTaskRun";
import { rescheduleScheduler } from "../services/scheduledTaskScheduler";
import {
  claimTaskRun,
  createScheduledTask,
  deleteScheduledTask,
  deleteTaskRun,
  finishTaskRun,
  heartbeatTaskRun,
  isTaskRunOwnerToken,
  isValidScheduledTaskFrequency,
  isValidScheduledTaskTime,
  listPendingTaskRuns,
  listScheduledTasks,
  listTaskRuns,
  reconcileExpiredTaskRuns,
  TASK_RUN_LEASE_MS,
  toggleScheduledTask,
  updateScheduledTask,
} from "../services/scheduledTaskService";
import { requireUser, type UserEnv } from "../utils/requestUser";

const router = new Hono<UserEnv>();

router.use("*", requireUser);

router.get("/", async (c) => {
  const user = c.get("user");
  const tasks = await listScheduledTasks(user.id);
  return c.json({ tasks });
});

router.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{
    title: string;
    prompt: string;
    frequency: string;
    time: string;
    notifyOnComplete?: boolean;
    channelId?: string;
    modelId?: string;
    projectId?: string;
  }>();

  if (!body.title?.trim() || !body.prompt?.trim() || !body.frequency || !body.time) {
    return c.json({ error: "title, prompt, frequency, and time are required" }, 400);
  }
  if (!isValidScheduledTaskFrequency(body.frequency)) {
    return c.json({ error: "Invalid frequency" }, 400);
  }
  if (!isValidScheduledTaskTime(body.time)) {
    return c.json({ error: "Invalid time format (expected HH:MM)" }, 400);
  }

  try {
    const task = await createScheduledTask(user.id, {
      title: body.title.trim(),
      prompt: body.prompt.trim(),
      frequency: body.frequency,
      time: body.time.trim(),
      notifyOnComplete: body.notifyOnComplete,
      channelId: body.channelId,
      modelId: body.modelId,
      projectId: body.projectId,
    });
    rescheduleScheduler();
    return c.json({ task }, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to create task" }, 400);
  }
});

router.put("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const body = await c.req.json();
  if (body.frequency !== undefined && !isValidScheduledTaskFrequency(body.frequency)) {
    return c.json({ error: "Invalid frequency" }, 400);
  }
  if (body.time !== undefined && !isValidScheduledTaskTime(body.time)) {
    return c.json({ error: "Invalid time format (expected HH:MM)" }, 400);
  }

  try {
    const task = await updateScheduledTask(user.id, id, body);
    if (!task) return c.json({ error: "not found" }, 404);
    rescheduleScheduler();
    return c.json({ task });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to update task" }, 400);
  }
});

router.delete("/:id", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await deleteScheduledTask(user.id, id);
  rescheduleScheduler();
  return c.json({ success: true });
});

router.patch("/:id/toggle", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const task = await toggleScheduledTask(user.id, id);
  if (!task) return c.json({ error: "not found" }, 404);
  rescheduleScheduler();
  return c.json({ task });
});

router.post("/:id/run", async (c) => {
  const requestId = c.req.header("Idempotency-Key") ?? c.req.header("X-Request-ID");
  if (!requestId || !/^[a-zA-Z0-9_-]{16,128}$/.test(requestId)) {
    return c.json({ error: "Idempotency-Key is required" }, 400);
  }
  const receipt = await enqueueManualTask(c.get("user").id, c.req.param("id"), requestId);
  if (!receipt) return c.json({ error: "not found" }, 404);
  rescheduleScheduler();
  return c.json({ success: true, ...receipt });
});

router.put("/:id/manual-runs/:requestId", async (c) => {
  const key = c.req.param("requestId");
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(key)) return c.json({ error: "invalid request id" }, 400);
  const receipt = await enqueueManualTask(c.get("user").id, c.req.param("id"), key);
  if (!receipt) return c.json({ error: "not found" }, 404);
  rescheduleScheduler();
  return c.json({ success: true, ...receipt });
});

router.get("/:id/runs", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const runs = await listTaskRuns(user.id, id);
  return c.json({ runs });
});

router.get("/runs", async (c) => {
  const user = c.get("user");
  await reconcileExpiredTaskRuns(user.id);
  const runs = await listTaskRuns(user.id);
  return c.json({ runs });
});

router.get("/runs/pending", async (c) => {
  const user = c.get("user");
  await reconcileExpiredTaskRuns(user.id);
  return c.json({ runs: await listPendingTaskRuns(user.id) });
});

// Desktop-side execution of a scheduler-created run: claim it (pending →
// running, first caller wins), then report the outcome once the agent turn
// has been persisted through the regular sync-sidecar path.
router.patch("/runs/:runId/claim", async (c) => {
  const user = c.get("user");
  const runId = c.req.param("runId");
  const body = await c.req
    .json<{ ownerToken?: unknown }>()
    .catch(() => ({}) as { ownerToken?: unknown });
  if (!isTaskRunOwnerToken(body.ownerToken))
    return c.json({ error: "valid ownerToken is required" }, 400);
  const claimed = await claimTaskRun(user.id, runId, body.ownerToken);
  return c.json({ claimed, leaseDurationMs: TASK_RUN_LEASE_MS });
});

router.patch("/runs/:runId/heartbeat", async (c) => {
  const user = c.get("user");
  const body = await c.req
    .json<{ ownerToken?: unknown }>()
    .catch(() => ({}) as { ownerToken?: unknown });
  if (!isTaskRunOwnerToken(body.ownerToken))
    return c.json({ error: "valid ownerToken is required" }, 400);
  const renewed = await heartbeatTaskRun(user.id, c.req.param("runId"), body.ownerToken);
  if (!renewed) return c.json({ error: "execution lease lost" }, 409);
  return c.json({ renewed, leaseDurationMs: TASK_RUN_LEASE_MS });
});

router.patch("/runs/:runId/complete", async (c) => {
  const user = c.get("user");
  const runId = c.req.param("runId");
  const body = await c.req.json<{
    status?: string;
    result?: string;
    error?: string;
    ownerToken?: unknown;
  }>();
  if (body.status !== "completed" && body.status !== "failed") {
    return c.json({ error: "status must be completed or failed" }, 400);
  }
  if (!isTaskRunOwnerToken(body.ownerToken))
    return c.json({ error: "valid ownerToken is required" }, 400);
  const updated = await finishTaskRun(
    user.id,
    runId,
    {
      status: body.status,
      result: typeof body.result === "string" ? body.result : undefined,
      error: typeof body.error === "string" ? body.error : undefined,
    },
    body.ownerToken,
  );
  if (!updated) return c.json({ error: "execution lease lost or run already settled" }, 409);
  return c.json({ success: true });
});

router.delete("/runs/:runId", async (c) => {
  const user = c.get("user");
  const runId = c.req.param("runId");
  await deleteTaskRun(user.id, runId);
  return c.json({ success: true });
});

export default router;
