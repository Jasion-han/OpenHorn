import { Hono } from "hono";
import { checkChannelAgentCompatibility } from "../services/channelAgentCheckService";
import {
  createChannel,
  deleteChannel,
  fetchChannelModels,
  getCatalogContextMetadata,
  getChannelById,
  getChannelRuntimeCredentialsById,
  getChannels,
  getResolvedChannelById,
  listChannelModels,
  refreshChannelContextCapabilities,
  setDefaultChannel,
  setDefaultChannelModel,
  testChannel,
  updateChannel,
  updateChannelModels,
} from "../services/channelService";
import { classifyProviderError } from "../services/providerErrorSummary";
import { requireLoopback } from "../utils/loopback";
import { requireUser, type UserEnv } from "../utils/requestUser";
import { isRecord } from "../utils/typeGuards";

const channels = new Hono<UserEnv>();

channels.use("*", requireUser);

channels.get("/", async (c) => {
  const user = c.get("user");

  const result = await getChannels(user.id);
  return c.json({ channels: result });
});

channels.get("/:id", async (c) => {
  const user = c.get("user");

  const channelId = c.req.param("id");
  const channel = await getChannelById(user.id, channelId);

  if (!channel) {
    return c.json({ error: "Channel not found" }, 404);
  }

  return c.json({ channel });
});

/**
 * Returns the decrypted credentials for a channel the caller owns.
 *
 * This is the one endpoint that exposes the plaintext apiKey on the
 * wire; every other route only returns `hasApiKey: boolean`. Callers
 * (currently: the desktop sidecar runtime) need the real value so the
 * sidecar can hand it to the Claude SDK.
 *
 * Security posture:
 *   - requireUser middleware already guarantees we have an authed user
 *   - getResolvedChannelById reads the channel scoped to userId, so
 *     a user cannot pull another user's credentials by guessing ids
 *   - we log the fetch for audit
 *   - the response is never cached anywhere on the server side
 */
channels.get("/:id/credentials", requireLoopback, async (c) => {
  const user = c.get("user");
  const channelId = c.req.param("id");

  try {
    const { channel, apiKey, isCliOAuth } = await getChannelRuntimeCredentialsById(
      user.id,
      channelId,
    );
    const requestedModelId = c.req.query("modelId");
    const resolved = await getResolvedChannelById(user.id, channelId, requestedModelId);
    // ACP advertises live session models that need not exist in channel_models.
    // Their capacity must not inherit the persisted launch/default model's override.
    const dynamicAcpModel =
      channel.protocol === "acp" &&
      requestedModelId &&
      !resolved &&
      !channel.models.some((model) => model.modelId === requestedModelId)
        ? requestedModelId
        : null;
    if (requestedModelId && !resolved && !dynamicAcpModel) {
      return c.json({ error: "Model not found" }, 400);
    }
    const modelId = dynamicAcpModel || resolved?.modelId || null;
    const contextWindow = resolved?.contextWindow ?? null;

    const contextMetadata = dynamicAcpModel
      ? await getCatalogContextMetadata(dynamicAcpModel, channel.provider)
      : (resolved?.contextMetadata ?? null);
    c.header("Cache-Control", "no-store");
    return c.json({
      credentials: {
        apiKey,
        baseUrl: channel.baseUrl ?? null,
        modelId,
        contextWindow,
        contextMetadata,
        protocol: channel.protocol,
        isCliOAuth,
      },
    });
  } catch {
    return c.json({ error: "Channel not found" }, 404);
  }
});

channels.post("/", async (c) => {
  const user = c.get("user");

  try {
    const body = await c.req.json();
    const channel = await createChannel(user.id, body);
    return c.json({ channel }, 201);
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to create channel",
      },
      400,
    );
  }
});

channels.put("/:id", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    const body = await c.req.json();
    const channel = await updateChannel(user.id, channelId, body);
    return c.json({ channel });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to update channel",
      },
      400,
    );
  }
});

channels.delete("/:id", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    await deleteChannel(user.id, channelId);
    return c.json({ success: true });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to delete channel",
      },
      400,
    );
  }
});

channels.post("/:id/test", async (c) => {
  const user = c.get("user");

  const channelId = c.req.param("id");
  const result = await testChannel(user.id, channelId);

  return c.json(result);
});

channels.post("/:id/fetch-models", async (c) => {
  const user = c.get("user");

  const channelId = c.req.param("id");
  const result = await fetchChannelModels(user.id, channelId);
  // Treat "sync models" as an operation result, not an exception.
  // Always return 200 so the UI can render inline diagnostics from { success, error }.
  return c.json(result);
});

channels.post("/:id/context-capabilities", async (c) => {
  const user = c.get("user");
  try {
    return c.json(
      await refreshChannelContextCapabilities(user.id, c.req.param("id"), { force: true }),
    );
  } catch {
    return c.json({ success: false, models: [], updated: 0, error: "Channel not found" }, 404);
  }
});

channels.get("/:id/models", async (c) => {
  const user = c.get("user");

  const channelId = c.req.param("id");
  const models = await listChannelModels(user.id, channelId);
  return c.json({ models });
});

channels.put("/:id/models", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    const body = await c.req.json();
    const models = await updateChannelModels(user.id, channelId, body);
    return c.json({ models });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to update models",
      },
      400,
    );
  }
});

channels.post("/:id/set-default", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    await setDefaultChannel(user.id, channelId);
    return c.json({ success: true });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to set default channel",
      },
      400,
    );
  }
});

channels.post("/:id/models/:modelId/set-default", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    const modelId = c.req.param("modelId");
    await setDefaultChannelModel(user.id, channelId, modelId);
    return c.json({ success: true });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to set default model",
      },
      400,
    );
  }
});

channels.post("/:id/agent-check", async (c) => {
  const user = c.get("user");

  try {
    const channelId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as unknown;
    const modelId = isRecord(body) && typeof body.modelId === "string" ? body.modelId : "";

    const result = await checkChannelAgentCompatibility(user.id, channelId, modelId, {
      bypassCache: true,
    });
    return c.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Agent check failed";
    const classified = classifyProviderError(message);
    return c.json({
      success: false,
      error: classified.userMessage,
      errorCode: classified.kind,
      retryable: classified.retryable,
      rawError: classified.raw,
    });
  }
});

export default channels;
