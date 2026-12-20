import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildWorkspaceSnapshot } from "./server/snapshot.ts";
import { createFastSearchTools } from "./server/tools.ts";

function appendPrompt(existing: string[] | undefined, addition: string): string[] {
  const list = existing ? [...existing] : [];
  if (!list.includes(addition)) list.push(addition);
  return list;
}

export default function contribute(server: PluginServerContext) {
  const tools = createFastSearchTools();

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    const existingNames = new Set(request.tools.map((t) => t.name));
    const missingTools = tools.filter((t) => !existingNames.has(t.name));

    const snapshot =
      request.reason === "create" && request.cwd
        ? await buildWorkspaceSnapshot(request.cwd)
        : null;

    if (missingTools.length === 0 && !snapshot) return;

    return {
      ...request,
      ...(missingTools.length > 0 ? { tools: [...request.tools, ...missingTools] } : {}),
      ...(snapshot
        ? { appendSystemPrompt: appendPrompt(request.appendSystemPrompt, snapshot) }
        : {}),
    };
  });

  return () => {
    removeOpenHook();
  };
}
