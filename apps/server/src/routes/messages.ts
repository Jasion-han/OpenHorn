import { Hono } from "hono";
import { parseAppendSystemPrompt } from "../services/appendSystemPrompt";
import { SidecarSaveConflictError } from "../services/messageSaveToken";
import {
  AgentModeUnsupportedError,
  ChatModeUnsupportedError,
  ChatTurnPreparationError,
  completeChatFromSidecar,
  deleteMessage,
  editUserMessage,
  getMessagesForUserWithAttachments,
  prepareChatForSidecar,
  regenerateMessage,
  searchMessages,
  sendMessage,
  stopChatPreparation,
  streamMessage,
  syncSidecarMessages,
} from "../services/messageService";
import { requireLoopback } from "../utils/loopback";
import { requireUser, type UserEnv } from "../utils/requestUser";

/**
 * Validates the client-supplied token usage. The desktop app forwards whatever
 * the provider reported, so coerce it here rather than trusting the shape:
 * anything missing or non-finite drops the whole object instead of persisting
 * a half-filled record.
 */
function parseUsagePayload(
  raw: unknown,
): { promptTokens: number; completionTokens: number; totalTokens: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const toCount = (input: unknown) => {
    const n = typeof input === "number" ? input : Number(input);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  };
  const promptTokens = toCount(value.promptTokens);
  const completionTokens = toCount(value.completionTokens);
  const totalTokens = toCount(value.totalTokens);
  if (promptTokens === null || completionTokens === null || totalTokens === null) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens };
}

/** Capability errors are rejected before opening a stream or writing a turn. */
function modeUnsupportedBody(error: AgentModeUnsupportedError | ChatModeUnsupportedError) {
  return { error: error.message, code: error.code };
}

const messages = new Hono<UserEnv>();

messages.use("*", requireUser);

messages.get("/search", async (c) => {
  const user = c.get("user");
  const query = c.req.query("q") ?? "";
  try {
    const results = await searchMessages(user.id, query);
    return c.json({ results });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Search failed" }, 500);
  }
});

messages.get("/:conversationId", async (c) => {
  const user = c.get("user");

  try {
    const conversationId = c.req.param("conversationId");
    const result = await getMessagesForUserWithAttachments(user.id, conversationId);
    return c.json({ messages: result });
  } catch (_error) {
    // Avoid leaking which conversation ids exist to other users.
    return c.json({ error: "Conversation not found" }, 404);
  }
});

messages.post("/", async (c) => {
  const user = c.get("user");

  try {
    const body = await c.req.json();
    if (!body?.conversationId) {
      return c.json({ error: "conversationId is required" }, 400);
    }

    const hasContent = typeof body.content === "string" && body.content.trim().length > 0;
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!hasContent && !hasAttachments) {
      return c.json({ error: "content or attachments are required" }, 400);
    }

    const result = await sendMessage(user.id, body);
    return c.json(result);
  } catch (error) {
    if (error instanceof AgentModeUnsupportedError || error instanceof ChatModeUnsupportedError) {
      return c.json(modeUnsupportedBody(error), 400);
    }
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to send message",
      },
      400,
    );
  }
});

messages.post("/stream", async (c) => {
  const user = c.get("user");

  try {
    const body = await c.req.json();
    if (!body?.conversationId) {
      return c.json({ error: "conversationId is required" }, 400);
    }

    const hasContent = typeof body.content === "string" && body.content.trim().length > 0;
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!hasContent && !hasAttachments) {
      return c.json({ error: "content or attachments are required" }, 400);
    }

    const stream = await streamMessage(user.id, body);

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    if (error instanceof AgentModeUnsupportedError || error instanceof ChatModeUnsupportedError) {
      return c.json(modeUnsupportedBody(error), 400);
    }
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to stream message",
      },
      400,
    );
  }
});

messages.delete("/:id", async (c) => {
  const user = c.get("user");

  const messageId = c.req.param("id");
  await deleteMessage(user.id, messageId);
  return c.json({ success: true });
});

messages.post("/:id/regenerate", async (c) => {
  const user = c.get("user");
  const messageId = c.req.param("id");
  try {
    const body = await c.req.json().catch(() => ({}));
    const append = parseAppendSystemPrompt(body?.appendSystemPrompt);
    if (append.error) {
      return c.json({ error: append.error }, 400);
    }
    const stream = await regenerateMessage(user.id, messageId, {
      fallbackUserMessageId:
        typeof body?.userMessageId === "string" ? body.userMessageId.trim() : undefined,
      fallbackUserContent:
        typeof body?.userContent === "string" ? body.userContent.trim() : undefined,
      appendSystemPrompt: append.value,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    if (error instanceof AgentModeUnsupportedError || error instanceof ChatModeUnsupportedError) {
      return c.json(modeUnsupportedBody(error), 400);
    }
    return c.json({ error: error instanceof Error ? error.message : "Failed" }, 400);
  }
});

messages.post("/:id/edit", async (c) => {
  const user = c.get("user");
  const messageId = c.req.param("id");
  try {
    const body = await c.req.json();
    const content = typeof body?.content === "string" ? body.content.trim() : "";
    if (!content) {
      return c.json({ error: "content is required" }, 400);
    }
    const append = parseAppendSystemPrompt(body?.appendSystemPrompt);
    if (append.error) {
      return c.json({ error: append.error }, 400);
    }
    const stream = await editUserMessage(user.id, messageId, content, {
      appendSystemPrompt: append.value,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    if (error instanceof AgentModeUnsupportedError || error instanceof ChatModeUnsupportedError) {
      return c.json(modeUnsupportedBody(error), 400);
    }
    return c.json({ error: error instanceof Error ? error.message : "Failed" }, 400);
  }
});

messages.post("/chat/prepare/cancel", async (c) => {
  const body: unknown = await c.req.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    !("conversationId" in body) ||
    !("preparationToken" in body) ||
    typeof body.conversationId !== "string" ||
    typeof body.preparationToken !== "string"
  )
    return c.json({ error: "invalid_chat_preparation_cancel" }, 400);
  try {
    await stopChatPreparation(c.get("user").id, body.conversationId, body.preparationToken);
    return c.json({ success: true });
  } catch {
    return c.json({ error: "chat_preparation_cancel_failed" }, 400);
  }
});

messages.post("/chat/prepare", requireLoopback, async (c) => {
  const user = c.get("user");
  try {
    const body = await c.req.json();
    if (!body?.conversationId) {
      return c.json({ error: "conversationId is required" }, 400);
    }
    const hasContent = typeof body.content === "string" && body.content.trim().length > 0;
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    const hasStoppedAttachments =
      body.stoppedBeforeStart === true &&
      Array.isArray(body.stoppedAttachmentMeta) &&
      body.stoppedAttachmentMeta.length > 0;
    if (!hasContent && !hasAttachments && !hasStoppedAttachments) {
      return c.json({ error: "content or attachments are required" }, 400);
    }
    const result = await prepareChatForSidecar(user.id, {
      conversationId: body.conversationId,
      content: typeof body.content === "string" ? body.content.trim() : "",
      attachments: body.attachments,
      preparationToken: body.preparationToken,
      stoppedBeforeStart: body.stoppedBeforeStart === true,
      stoppedAttachmentMeta: body.stoppedAttachmentMeta,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof ChatModeUnsupportedError) {
      return c.json(modeUnsupportedBody(error), 400);
    }
    if (error instanceof ChatTurnPreparationError) {
      return c.json(
        {
          error: error.message,
          code: error.code,
          userMessageId: error.userMessageId,
          assistantMessageId: error.assistantMessageId,
        },
        400,
      );
    }
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to prepare chat" },
      400,
    );
  }
});

messages.post("/chat/complete", async (c) => {
  const user = c.get("user");
  try {
    const body = await c.req.json();
    if (!body?.assistantMessageId || !body?.conversationId) {
      return c.json({ error: "assistantMessageId and conversationId are required" }, 400);
    }
    await completeChatFromSidecar(user.id, {
      assistantMessageId: body.assistantMessageId,
      conversationId: body.conversationId,
      content: body.content || "",
      model: body.model,
      usage: parseUsagePayload(body.usage),
      finishReason: body.finishReason,
      providerState: body.providerState,
      citations: body.citations,
      liveMetadata: body.liveMetadata,
      nativeMetadata: body.nativeMetadata,
      saveToken: body.saveToken,
    });
    return c.json({ success: true });
  } catch (error) {
    if (error instanceof SidecarSaveConflictError)
      return c.json({ error: error.message, errorCode: error.code }, 409);
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to complete chat" },
      400,
    );
  }
});

messages.post("/sync-sidecar", async (c) => {
  const user = c.get("user");
  try {
    const body = await c.req.json();
    if (!body?.conversationId || !body?.userContent) {
      return c.json({ error: "conversationId and userContent are required" }, 400);
    }
    // Same coercion as chat-complete: the client forwards whatever the runtime
    // reported, so the shape is validated here rather than trusted.
    const result = await syncSidecarMessages(user.id, {
      ...body,
      usage: parseUsagePayload(body.usage),
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof SidecarSaveConflictError) {
      return c.json({ errorCode: error.code, error: error.message }, 409);
    }
    return c.json({ error: error instanceof Error ? error.message : "Failed to sync" }, 400);
  }
});

export default messages;
