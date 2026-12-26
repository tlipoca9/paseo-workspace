import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PresentCard } from "./client/present-card.tsx";
import { presentTransformer } from "./client/present-transform.ts";
import { presentCardDataSchema } from "./shared/contracts.ts";
import css from "./client/present.css";

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("present", css);
  const removeRenderer = client.addTimelineRenderer({
    kind: "paseo-present-card", version: 1, schema: presentCardDataSchema, Component: PresentCard,
  });
  const removeTransformer = client.addTimelineTransformer(presentTransformer);
  return () => {
    removeTransformer();
    removeRenderer();
  };
}
