import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ArtifactStore } from "./server/present-store.ts";
import { createPresentArtifactTool, PRESENT_SYSTEM_PROMPT } from "./server/present-tool.ts";
import { loadArtifactRpc } from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const store = new ArtifactStore();
  const tool = createPresentArtifactTool(store);
  server.handle(loadArtifactRpc, input => store.load(input));
  return server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (request.metadata?.["paseo-board.role"] === "bot") return;
    const attached = request.tools.some(item => item.name === tool.name);
    const prompts = request.appendSystemPrompt ?? [];
    const prompted = prompts.includes(PRESENT_SYSTEM_PROMPT);
    if (attached && prompted) return;
    return {
      ...request,
      tools: attached ? request.tools : [...request.tools, tool],
      appendSystemPrompt: prompted ? prompts : [...prompts, PRESENT_SYSTEM_PROMPT],
    };
  });
}
