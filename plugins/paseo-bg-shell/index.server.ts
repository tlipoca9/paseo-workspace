import type { PluginServerContext } from "@getpaseo/plugin/server";
import { BackgroundTaskManager } from "./server/manager.ts";
import { BG_SHELL_SYSTEM_PROMPT, createBgShellTools } from "./server/tools.ts";

function appendPrompt(existing: string[] | undefined, addition: string): string[] {
  const list = existing ? [...existing] : [];
  if (!list.includes(addition)) list.push(addition);
  return list;
}

export default function contribute(server: PluginServerContext) {
  const manager = new BackgroundTaskManager();
  const tools = createBgShellTools(manager);

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    const existingNames = new Set(request.tools.map((t) => t.name));
    const missingTools = tools.filter((t) => !existingNames.has(t.name));
    return {
      ...request,
      tools: missingTools.length > 0 ? [...request.tools, ...missingTools] : request.tools,
      appendSystemPrompt: appendPrompt(request.appendSystemPrompt, BG_SHELL_SYSTEM_PROMPT),
    };
  });

  return () => {
    removeOpenHook();
    manager.dispose();
  };
}
