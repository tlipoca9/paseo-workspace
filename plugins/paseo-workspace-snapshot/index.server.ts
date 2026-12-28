import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildWorkspaceSnapshot } from "./server/snapshot.ts";

function appendPrompt(existing: string[] | undefined, addition: string): string[] {
  const list = existing ? [...existing] : [];
  if (!list.includes(addition)) list.push(addition);
  return list;
}

export default function contribute(server: PluginServerContext) {
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (request.metadata?.["paseo-board.role"] === "bot") return;
    if (request.reason !== "create" || !request.cwd) return;

    const snapshot = await buildWorkspaceSnapshot(request.cwd);
    if (!snapshot) return;

    return {
      ...request,
      appendSystemPrompt: appendPrompt(request.appendSystemPrompt, snapshot),
    };
  });

  return () => {
    removeOpenHook();
  };
}
