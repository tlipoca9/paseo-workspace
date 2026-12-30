import { mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  remoteExecClearQuarantineRpc,
  remoteExecKillRpc,
  remoteExecLogsRpc,
  remoteExecRefreshRpc,
  remoteExecSettings,
  remoteExecSubscribe,
} from "./shared/contracts.ts";
import { bindRemoteExecActivities } from "./server/activity-sync.ts";
import { RemoteExecManager, type NotificationPaseoApi } from "./server/manager.ts";
import { createRemoteExecTools } from "./server/tools.ts";

function resolveStateDirSync(): string {
  const raw =
    process.env.PASEO_REMOTE_EXEC_STATE_DIR ||
    (process.env.PASEO_HOME
      ? path.join(process.env.PASEO_HOME, "remote-exec")
      : path.join(os.homedir(), ".local", "state", "paseo-remote-exec"));
  mkdirSync(raw, { recursive: true });
  return realpathSync(raw);
}

export default function contribute(server: PluginServerContext) {
  const teardownController = new AbortController();
  const stateDir = resolveStateDirSync();
  const settings = server.registerSettings(remoteExecSettings);

  const manager = new RemoteExecManager({
    stateDir,
    settings,
    teardownSignal: teardownController.signal,
    paseo: server.paseo,
    daemonReady: server.daemonReady,
  });

  const stopActivitySync = bindRemoteExecActivities(manager, server.activities);
  const tools = createRemoteExecTools({ manager });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, ctx) => {
    manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);
    if (request.background) return;
    const meta = (request as { metadata?: Record<string, unknown> }).metadata;
    if (meta && meta["paseo-board.role"] === "bot") return;
    return {
      ...request,
      tools: [...(request.tools ?? []), ...tools],
    };
  });

  // Synchronous subscription handler (never async — returning a resolved Promise closes subscriptions!)
  server.handle(remoteExecSubscribe, (_input, { paseo, push, signal }) => {
    if (signal.aborted) return;
    manager.bindPaseo(paseo as NotificationPaseoApi | undefined);
    const send = (triggerBackgroundProbe: boolean) => {
      if (signal.aborted) return;
      void push(manager.getDashboardSnapshot({ triggerBackgroundProbe })).catch(() => {});
    };
    const unsub = manager.subscribe(() => send(false));
    signal.addEventListener("abort", () => unsub(), { once: true });

    void manager.startupPromise
      .then(() => {
        if (!signal.aborted) send(true);
      })
      .catch(() => {
        if (!signal.aborted) send(false);
      });
  });

  server.handle(remoteExecRefreshRpc, async (_input, { paseo }) => {
    manager.bindPaseo(paseo as NotificationPaseoApi | undefined);
    const res = await manager.listHosts({ refresh: true });
    if (!res.ok) return res;
    return { ok: true as const, snapshot: manager.getDashboardSnapshot() };
  });

  server.handle(remoteExecKillRpc, async ({ jobId }, { paseo }) => {
    manager.bindPaseo(paseo as NotificationPaseoApi | undefined);
    return manager.killJob(jobId);
  });

  server.handle(remoteExecLogsRpc, async (input, { paseo }) => {
    manager.bindPaseo(paseo as NotificationPaseoApi | undefined);
    return manager.getJobLogs(input);
  });

  server.handle(remoteExecClearQuarantineRpc, async (input, { paseo }) => {
    manager.bindPaseo(paseo as NotificationPaseoApi | undefined);
    return manager.clearQuarantine(input);
  });

  return async () => {
    removeOpenHook();
    stopActivitySync();
    teardownController.abort();
    await manager.dispose().catch(() => undefined);
  };
}
