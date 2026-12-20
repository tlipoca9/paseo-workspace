import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDataQueryTools } from "./server/tools.ts";

export default function contribute(server: PluginServerContext) {
  const tools = createDataQueryTools();

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    const existingNames = new Set(request.tools.map((t) => t.name));
    const missingTools = tools.filter((t) => !existingNames.has(t.name));
    if (missingTools.length === 0) return;
    return {
      ...request,
      tools: [...request.tools, ...missingTools],
    };
  });

  return () => {
    removeOpenHook();
  };
}
