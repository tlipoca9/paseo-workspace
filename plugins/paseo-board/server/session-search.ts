import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import type { z } from "zod";
import type { boardSearchSessionsRpc, SessionSearchHit } from "../shared/contracts.ts";

export async function searchBoardSessions(
  paseo: Pick<PluginServerPaseoApi, "sessions">,
  { query, workspaceIds, limit }: z.infer<typeof boardSearchSessionsRpc.input>,
) {
  const hits = await paseo.sessions.search({ query, workspaceIds, limit });
  // The SDK ranks agents. A board row represents one workspace, even with multiple agents.
  const rows = new Map<string, SessionSearchHit>();
  for (const { workspaceId, recap, snippet, matchSource } of hits) {
    if (workspaceId && !rows.has(workspaceId)) {
      rows.set(workspaceId, { workspaceId, recap, snippet, matchSource });
    }
  }
  return { items: [...rows.values()], saturated: hits.length === limit };
}
