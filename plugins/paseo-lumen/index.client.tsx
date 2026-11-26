import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { isGroupableToolCall } from "./client/model";
import { installLumenStyles } from "./client/theme";
import {
  LiveReasoningRenderer,
  LiveStepTrailRenderer,
  LiveToolCallRenderer,
} from "./client/live-renderers";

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

  const removeToolTransformer = client.addTimelineTransformer({
    id: "lumen-tool-call",
    query: { itemType: "tool_call" },
    transform({ item, phase }) {
      if (item.type !== "tool_call") return undefined;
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

  return () => {
    removeStyles();
    removeToolTransformer();
    removeReasoningTransformer();
    removeToolRenderer();
    removeReasoningRenderer();
    removeStepTrailRenderer();
  };
}
