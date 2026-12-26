import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { z } from "zod";
import lumenCss from "./client/lumen.css";
import { disposeSharedLumenAnimationGate } from "./client/animation-gate";
import { isGroupableToolCall } from "./client/model";
import { ReasoningCard } from "./client/components/reasoning-card";
import { StepTrailCard } from "./client/components/step-trail";
import { ToolCard } from "./client/components/tool-card";

type JsonValue = z.infer<ReturnType<typeof z.json>>;

const fields = z.record(z.string(), z.unknown());
const tool = z.object({
  name: z.string(),
  status: z.string(),
  detail: fields.optional(),
  metadata: fields.optional(),
  agentMessage: fields.optional(),
  callId: z.string().optional(),
  error: z.string().nullable().optional(),
  phase: z.string().optional(),
});
const reasoning = z.object({ text: z.string(), phase: z.string().optional() });
const trail = z.object({
  groupKey: z.string(),
  isTail: z.boolean().optional(),
  endedAt: z.number().optional(),
  entries: z.array(
    z.object({
      id: z.string(),
      sourceId: z.string(),
      timestamp: z.number(),
      kind: z.enum(["lumen-reasoning", "lumen-tool-call"]),
      data: fields,
    }),
  ),
});
const group = { kind: "lumen-step-trail", key: "step-trail", version: 1 };

function useTimelineContext(agentId: string) {
  const actor =
    useAgent(agentId, ({ provider, model }) => {
      const name = model?.toLowerCase() ?? "";
      if (/gemini/.test(name) || provider === "antigravity" || provider === "gemini")
        return "Gemini";
      if (/claude/.test(name) || provider === "claude") return "Claude";
      if (/gpt|codex/.test(name) || provider === "codex") return "Codex";
      return provider === "cursor" ? "Cursor" : provider === "pi" ? "Pi" : "AI";
    }) ?? "AI";
  const running = useAgent(agentId, (agent) => agent.status === "running") === true;
  const cwd = useAgent(agentId, (agent) => agent.cwd) ?? undefined;
  return { actor, running, cwd, agentId };
}

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("lumen", lumenCss);
  const removeTools = client.addTimelineTransformer({
    id: "lumen-tool-call",
    query: { itemType: "tool_call" },
    priority: 0,
    transform({ item, phase }) {
      const { name, status, detail, metadata, agentMessage, callId, error } = item;
      const data = {
        name,
        status,
        phase,
        detail: detail as JsonValue,
        error: error ? String(error) : null,
        ...(metadata && { metadata: metadata as JsonValue }),
        ...(agentMessage && { agentMessage }),
        ...(callId && { callId }),
        ...(isGroupableToolCall(item) && { __paseoGroup: group }),
      };
      return { items: [{ type: "plugin", kind: "lumen-tool-call", version: 1, data }] };
    },
  });
  const removeReasoning = client.addTimelineTransformer({
    id: "lumen-reasoning",
    query: { itemType: "reasoning" },
    priority: 0,
    transform({ item, phase }) {
      const data = { text: item.text, phase, __paseoGroup: group };
      return { items: [{ type: "plugin", kind: "lumen-reasoning", version: 1, data }] };
    },
  });

  const renderers = [
    client.addTimelineRenderer({
      kind: "lumen-tool-call",
      version: 1,
      schema: tool,
      Component({ agentId, item }) {
        return <ToolCard {...useTimelineContext(agentId)} data={item.data} />;
      },
    }),
    client.addTimelineRenderer({
      kind: "lumen-reasoning",
      version: 1,
      schema: reasoning,
      Component({ agentId, item }) {
        return <ReasoningCard {...useTimelineContext(agentId)} data={item.data} />;
      },
    }),
    client.addTimelineRenderer({
      kind: group.kind,
      version: group.version,
      schema: trail,
      Component({ agentId, item }) {
        return <StepTrailCard {...useTimelineContext(agentId)} data={item.data} />;
      },
    }),
  ];
  return () => {
    removeTools();
    removeReasoning();
    for (const remove of renderers) remove();
    disposeSharedLumenAnimationGate();
  };
}
