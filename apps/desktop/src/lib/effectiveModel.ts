import type { Channel, Conversation } from "../types/chat";
import { getGlobalDefaultChannel } from "./defaultChannel";
import { getRuntimeUiLabel } from "./i18n/agent";

export type EffectiveModelResult =
  | {
      ok: true;
      channelId: string;
      provider: string;
      modelId: string;
      modelDisplayName: string;
      label: string;
      source: "conversation" | "global";
    }
  | {
      ok: false;
      scope: "conversation" | "global";
      reason: string;
    };

export function getEffectiveModelForConversation(
  channels: Channel[],
  conversation: Conversation | null,
): EffectiveModelResult {
  const hasConversationOverride = Boolean(conversation?.channelId || conversation?.modelId);
  if (conversation?.channelId && conversation.modelId) {
    const channel = channels.find((item) => item.id === conversation.channelId);
    if (!channel) {
      return {
        ok: false,
        scope: "conversation",
        reason: getRuntimeUiLabel("effectiveModelChannelMissing"),
      };
    }
    if (!channel.enabled) {
      return {
        ok: false,
        scope: "conversation",
        reason: getRuntimeUiLabel("effectiveModelChannelDisabled"),
      };
    }

    // ACP channels use dynamic models from configOptions (in-memory), not the
    // DB's channel_models table. The seed model is just a placeholder — the real
    // model list comes from the ACP session at runtime. Skip DB validation.
    if (channel.protocol === "acp") {
      return {
        ok: true,
        channelId: channel.id,
        provider: channel.provider,
        modelId: conversation.modelId,
        modelDisplayName: conversation.modelId,
        label: `${channel.name} · ${conversation.modelId}`,
        source: "conversation",
      };
    }

    const model = channel.models.find((item) => item.modelId === conversation.modelId);
    if (!model) {
      return {
        ok: false,
        scope: "conversation",
        reason: getRuntimeUiLabel("effectiveModelMissing"),
      };
    }
    if (!model.enabled) {
      return {
        ok: false,
        scope: "conversation",
        reason: getRuntimeUiLabel("effectiveModelDisabled"),
      };
    }

    return {
      ok: true,
      channelId: channel.id,
      provider: channel.provider,
      modelId: model.modelId,
      modelDisplayName: model.displayName || model.modelId,
      label: `${channel.provider} · ${model.displayName || model.modelId}`,
      source: "conversation",
    };
  }

  const fallback = getGlobalDefaultChannel(channels);
  if (!fallback) {
    if (hasConversationOverride) {
      return {
        ok: false,
        scope: "conversation",
        reason: getRuntimeUiLabel("effectiveModelIncomplete"),
      };
    }

    return {
      ok: false,
      scope: "global",
      reason: getRuntimeUiLabel("effectiveModelNoDefault"),
    };
  }

  return {
    ok: true,
    channelId: fallback.channelId,
    provider: fallback.provider,
    modelId: fallback.modelId,
    modelDisplayName: fallback.modelId,
    label: fallback.label,
    source: "global",
  };
}
