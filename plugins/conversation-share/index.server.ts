import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { Connection } from "./server/connection";
import { capture } from "./server/timeline";
import { Publications } from "./server/publications";
import {
  readConfig,
  saveConfig,
  testConnection,
  statusSchema,
  preview,
  publish,
  publicationStatus,
  currentPublication,
  cancelPublication,
  retryPublication,
  listShares,
  listSchema,
  deleteShare,
  type Snapshot,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const connection = new Connection();
  const drafts = new Map<string, { agentId: string; snapshot: Snapshot }>();
  const publications = new Publications((snapshot, id, progress, signal) =>
    connection.upload(snapshot, id, progress, signal),
  );
  server.handle(publicationStatus, ({ id }) => publications.status(id));
  server.handle(currentPublication, ({ agentId }) =>
    publications.current(agentId),
  );
  server.handle(cancelPublication, ({ id }) => publications.cancel(id));
  server.handle(retryPublication, ({ id }) => publications.retry(id));
  server.handle(readConfig, () => connection.summary());
  server.handle(saveConfig, (input) => connection.save(input));
  server.handle(testConnection, async () =>
    statusSchema.parse(await connection.request("/api/v1/status")),
  );
  server.handle(preview, async ({ agentId }, { paseo }) => {
    const snapshot = await capture(paseo.agents.ref(agentId));
    while (drafts.size >= 8) drafts.delete(drafts.keys().next().value!);
    const draftId = randomUUID();
    drafts.set(draftId, { agentId, snapshot });
    return { draftId, snapshot };
  });
  server.handle(publish, ({ requestId, draftId, title, entryIds }) => {
    const draft = drafts.get(draftId);
    if (!draft) throw new Error("预览已释放，请重新加载会话");
    const { snapshot, agentId } = draft;
    const selected = new Set(entryIds);
    const entries = snapshot.entries.filter((item) => selected.has(item.id));
    if (entries.length !== selected.size)
      throw new Error("选择的记录不属于当前预览，请重新加载");
    if (
      entries.some((entry) => entry.images?.some((image) => "error" in image))
    )
      throw new Error(
        "选中的记录有图片未保存，请恢复图片后重新加载，或取消选择这些记录",
      );
    return publications.start(agentId, requestId, {
      ...snapshot,
      title,
      entries,
    });
  });
  server.handle(listShares, async ({ offset }) =>
    listSchema.parse(
      await connection.request(`/api/v1/shares?offset=${offset}`),
    ),
  );
  server.handle(deleteShare, async ({ id }) => {
    await connection.request(`/api/v1/shares/${id}`, "DELETE");
    return { deleted: true as const };
  });
  return () => {
    publications.close();
    connection.close();
    drafts.clear();
  };
}
