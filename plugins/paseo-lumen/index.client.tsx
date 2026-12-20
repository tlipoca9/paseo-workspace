import type { PluginClientContext, PluginComposerItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { disposeSharedLumenAnimationGate } from "./client/animation-gate";
import { createLumenBtwController } from "./client/btw-controller";
import { createLumenPromptAssistController } from "./client/prompt-assist-controller";
import { LumenPromptAssistControl } from "./client/components/prompt-assist-control";
import { LumenSettingsScreen } from "./client/components/btw-settings";
import { LUMEN_THEMES } from "./client/lumen-themes";
import { isGroupableToolCall } from "./client/model";
import { getLumenTokens, installLumenStyles } from "./client/theme";
import { ensurePresentStyles } from "./client/present-styles";
import {
  LiveReasoningRenderer,
  LiveStepTrailRenderer,
  LiveToolCallRenderer,
} from "./client/live-renderers";
import {
  LumenAssistantMessage,
  PresentArtifactCard,
} from "./client/components/present-card";
import { isPresentArtifactToolCall, transformPresentToolCall } from "./client/present-transform";
import { presentCardDataSchema } from "./shared/present-contracts";

/**
 * Zero-footprint composer observer that keeps Lumen's floating /btw overlay synced
 * with Paseo's live theme even in conversations with no timeline items yet.
 * Returning `null` measures 0px width in `PluginToolbarSlot`, reserving zero gap.
 */
function LumenThemeSyncItem({ theme }: PluginComposerItemProps) {
  getLumenTokens(theme.colors);
  return null;
}

type JsonValue = boolean | null | number | string | JsonValue[] | { [key: string]: JsonValue };

function toJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

const STEP_TRAIL_GROUP_DESCRIPTOR: JsonValue = {
  kind: "lumen-step-trail",
  version: 1,
  key: "step-trail",
};

export default function contribute(client: PluginClientContext) {
  const removeStyles = installLumenStyles();
  ensurePresentStyles();

  const removePresentTransformer = client.addTimelineTransformer({
    id: "lumen-present-artifact",
    query: { itemType: "tool_call" },
    transform: transformPresentToolCall,
  });

  const removeToolTransformer = client.addTimelineTransformer({
    id: "lumen-tool-call",
    query: { itemType: "tool_call" },
    transform({ item, phase }) {
      if (item.type !== "tool_call") return undefined;
      if (isPresentArtifactToolCall(item)) return undefined;
      const groupable = isGroupableToolCall({
        name: item.name,
        status: item.status,
        agentMessage: item.agentMessage,
      });
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "lumen-tool-call",
            version: 1,
            data: {
              name: item.name,
              status: item.status,
              detail: toJsonValue(item.detail),
              ...(item.metadata ? { metadata: toJsonValue(item.metadata) } : {}),
              ...(item.agentMessage ? { agentMessage: toJsonValue(item.agentMessage) } : {}),
              ...(item.callId ? { callId: item.callId } : {}),
              error: item.error ? String(item.error) : null,
              phase,
              ...(groupable ? { __paseoGroup: STEP_TRAIL_GROUP_DESCRIPTOR } : {}),
            },
          },
        ],
      };
    },
  });

  const removeReasoningTransformer = client.addTimelineTransformer({
    id: "lumen-reasoning",
    query: { itemType: "reasoning" },
    transform({ item, phase }) {
      if (item.type !== "reasoning") return undefined;
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "lumen-reasoning",
            version: 1,
            data: {
              text: item.text,
              phase,
              __paseoGroup: STEP_TRAIL_GROUP_DESCRIPTOR,
            },
          },
        ],
      };
    },
  });

  const removeToolRenderer = client.addTimelineRenderer({
    kind: "lumen-tool-call",
    version: 1,
    schema: z.object({
      name: z.string(),
      status: z.string(),
      detail: z.record(z.string(), z.unknown()).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      agentMessage: z.record(z.string(), z.unknown()).optional(),
      callId: z.string().optional(),
      error: z.string().nullable().optional(),
      phase: z.string().optional(),
    }),
    Component: LiveToolCallRenderer,
  });

  const removeReasoningRenderer = client.addTimelineRenderer({
    kind: "lumen-reasoning",
    version: 1,
    schema: z.object({
      text: z.string(),
      phase: z.string().optional(),
    }),
    Component: LiveReasoningRenderer,
  });

  const removeStepTrailRenderer = client.addTimelineRenderer({
    kind: "lumen-step-trail",
    version: 1,
    schema: z.object({
      groupKey: z.string(),
      isTail: z.boolean().optional(),
      endedAt: z.number().optional(),
      entries: z.array(
        z.object({
          id: z.string(),
          sourceId: z.string(),
          kind: z.string(),
          timestamp: z.number(),
          data: z.record(z.string(), z.unknown()),
        }),
      ),
    }),
    Component: LiveStepTrailRenderer,
  });

  const removeAssistantTransformer = client.addTimelineTransformer({
    id: "lumen-assistant-message",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      if (item.type !== "assistant_message") return undefined;
      if (!item.text || item.text.trim().length === 0) return undefined;
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "lumen-assistant-message",
            version: 1,
            data: {
              text: item.text,
              phase,
            },
          },
        ],
      };
    },
  });

  const removePresentRenderer = client.addTimelineRenderer({
    kind: "paseo-present-card",
    version: 1,
    schema: presentCardDataSchema,
    Component: PresentArtifactCard,
  });

  const removeAssistantRenderer = client.addTimelineRenderer({
    kind: "lumen-assistant-message",
    version: 1,
    schema: z.object({
      text: z.string(),
      phase: z.string().optional(),
    }),
    Component: LumenAssistantMessage,
  });

  const removeThemes = LUMEN_THEMES.map((theme) => client.addTheme(theme));

  const removeThemeSync = client.addComposerItem({
    id: "lumen-theme-sync",
    Component: LumenThemeSyncItem,
  });

  const removePromptAssistItem = client.addComposerItem({
    id: "lumen-prompt-assist",
    Component: LumenPromptAssistControl,
  });

  const removeSettings = client.addSettingsScreen({
    id: "lumen-settings",
    title: "Lumen",
    icon: "Sparkles",
    Component: LumenSettingsScreen,
  });

  const removeBtw = createLumenBtwController(client);
  const removePromptAssist = createLumenPromptAssistController(client);

  return () => {
    removePromptAssist();
    removeBtw();
    removeSettings();
    removePromptAssistItem();
    removeThemeSync();
    for (const removeTheme of removeThemes) removeTheme();
    removeStyles();
    removePresentTransformer();
    removeAssistantTransformer();
    removePresentRenderer();
    removeAssistantRenderer();
    removeToolTransformer();
    removeReasoningTransformer();
    removeToolRenderer();
    removeReasoningRenderer();
    removeStepTrailRenderer();
    disposeSharedLumenAnimationGate();
  };
}
