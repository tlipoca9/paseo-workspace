import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SnippetsControl } from "./client/snippets-control.tsx";

export default function contribute(client: PluginClientContext) {
  const removeComposerItem = client.addComposerItem({
    id: "snippets",
    Component: SnippetsControl,
  });
  return () => {
    removeComposerItem();
  };
}
