import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildWorkspaceSnapshot } from "./server/snapshot.ts";
import { createFastSearchTools, FAST_SEARCH_SYSTEM_PROMPT } from "./server/tools.ts";

function appendPrompts(existing: string[] | undefined, additions: readonly string[]): string[] {
  const list = existing ? [...existing] : [];
  for (const item of additions) {
    if (item && !list.includes(item)) list.push(item);
  }
  return list;
}

export default function contribute(server: PluginServerContext) {
  const tools = createFastSearchTools();

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    const existingNames = new Set(request.tools.map((t) => t.name));
    const missingTools = tools.filter((t) => !existingNames.has(t.name));
    const prompts = [FAST_SEARCH_SYSTEM_PROMPT];

    if (request.reason === "create" && request.cwd) {
      const snapshot = await buildWorkspaceSnapshot(request.cwd);
      if (snapshot) prompts.push(snapshot);
    }

    return {
      ...request,
      tools: missingTools.length > 0 ? [...request.tools, ...missingTools] : request.tools,
      appendSystemPrompt: appendPrompts(request.appendSystemPrompt, prompts),
    };
  });

  return () => {
    removeOpenHook();
  };
}
