import { mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { remoteExecSettings } from "./shared/contracts.ts";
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

  const tools = createRemoteExecTools({ manager });

  server.addHook("agent.open.before", async ({ request }, ctx) => {
    manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);
    if (request.background) return;
    const meta = (request as { metadata?: Record<string, unknown> }).metadata;
    if (meta && meta["paseo-board.role"] === "bot") return;
    return {
      ...request,
      tools: [...(request.tools ?? []), ...tools],
    };
  });

  return async () => {
    teardownController.abort();
    await manager.dispose().catch(() => undefined);
  };
}
