import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { randomUUID } from "node:crypto";
import { Connection } from "./server/connection.ts";
import { capture } from "./server/timeline.ts";
import { Publications } from "./server/publications.ts";
import * as rpc from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const connection = new Connection();
  const drafts = new Map<string, { agentId: string; snapshot: rpc.Snapshot }>();
  const jobs = new Publications(connection.upload.bind(connection));

  server.handle(rpc.readConfig, wrapRpc(() => connection.summary()));
  server.handle(rpc.saveConfig, wrapRpc(connection.save.bind(connection)));
  server.handle(rpc.testConnection, wrapRpc(async () =>
    rpc.statusSchema.parse(await connection.request("/api/v1/status"))));
  server.handle(rpc.listShares, wrapRpc(async ({ offset }: { offset: number }) =>
    rpc.listSchema.parse(await connection.request(`/api/v1/shares?offset=${offset}`))));
  server.handle(rpc.deleteShare, wrapRpc(async ({ id }: { id: string }) => {
    await connection.request(`/api/v1/shares/${id}`, "DELETE");
    return { deleted: true as const };
  }));

  server.handle(rpc.preview, async ({ agentId }, { paseo }) => {
    const snapshot = await capture(paseo.agents.ref(agentId));
    const draftId = randomUUID();
    if (drafts.size >= 8) drafts.delete(drafts.keys().next().value!);
    drafts.set(draftId, { agentId, snapshot });
    return { draftId, snapshot };
  });
  server.handle(rpc.publish, async ({ requestId, draftId, title, entryIds }) => {
    const draft = drafts.get(draftId);
    if (!draft) throw new Error("预览已释放，请重新加载会话");
    const { snapshot, agentId } = draft;
    const selected = new Set(entryIds);
    const entries = snapshot.entries.filter(item => selected.has(item.id));
    if (entries.length !== selected.size) throw new Error("选择的记录不属于当前预览，请重新加载");
    if (entries.some(entry => entry.images?.some(image => "error" in image)))
      throw new Error("选中的记录有图片未保存，请恢复图片后重新加载，或取消选择这些记录");
    const { url } = await connection.summary();
    if (!url) throw new Error("请先在插件设置中配置服务地址和 Token");
    return jobs.start(agentId, requestId, { ...snapshot, title, entries }, url);
  });
  server.handle(rpc.publicationStatus, ({ id }) => jobs.status(id));
  server.handle(rpc.currentPublication, ({ agentId }) => jobs.current(agentId));
  server.handle(rpc.cancelPublication, ({ id }) => jobs.cancel(id));
  server.handle(rpc.retryPublication, ({ id }) => jobs.retry(id));
  return () => {
    jobs.close();
    connection.close();
    drafts.clear();
  };
}
