import type { PluginClientContext } from "@getpaseo/plugin/client";
import { presentCardDataSchema } from "./shared/contracts.ts";
import { PresentArtifactCard } from "./client/card.tsx";
import { transformPresentToolCall } from "./client/transform.ts";

export default function contribute(client: PluginClientContext) {
  const removeTransformer = client.addTimelineTransformer({
    id: "paseo-present-card",
    query: { itemType: "tool_call" },
    transform: transformPresentToolCall,
  });

  const removeRenderer = client.addTimelineRenderer({
    kind: "paseo-present-card",
    version: 1,
    schema: presentCardDataSchema,
    Component: PresentArtifactCard,
  });

  return () => {
    removeTransformer();
    removeRenderer();
  };
}
