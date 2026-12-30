import { mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext, PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  jobFenceRpc,
  jobKillRpc,
  jobLogsRpc,
  jobStatusRpc,
  jobSubmitRpc,
  jobWatchSubscription,
  patchHasRpc,
  patchUploadChunkRpc,
  remoteExecSettings,
  runnerClearQuarantineRpc,
  runnerInfoRpc,
} from "./shared/contracts.ts";
import { HostClientPool } from "./server/host-pool.ts";
import { LocalJobTracker } from "./server/local-tracker.ts";
import { RunnerManager } from "./server/runner-manager.ts";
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

function hasSchedulerCapabilities(
  paseo: PluginServerPaseoApi | undefined,
): paseo is PluginServerPaseoApi {
  return (
    Boolean(paseo) &&
    typeof paseo?.plugins?.invokeRpc === "function" &&
    typeof paseo?.plugins?.observeRpc === "function"
  );
}

export default function contribute(server: PluginServerContext) {
  const teardownController = new AbortController();
  const stateDir = resolveStateDirSync();
  const settings = server.registerSettings(remoteExecSettings);

  // Role 1 — Runner (always registered on every host >= 0.19.0, including stock upstream)
  const runner = new RunnerManager({
    stateDir,
    settings,
    teardownSignal: teardownController.signal,
  });

  server.handle(runnerInfoRpc, (input) => runner.getRunnerInfo(input));
  server.handle(patchHasRpc, (input) => runner.patchHas(input));
  server.handle(patchUploadChunkRpc, (frame) => runner.patchUploadChunk(frame));
  server.handle(jobSubmitRpc, (input) => runner.submitJob(input));
  server.handle(jobFenceRpc, (input) => runner.fenceSubmit(input));
  server.handle(jobStatusRpc, (input) => runner.getJobStatus(input));
  server.handle(jobLogsRpc, (input) => runner.getJobLogs(input));
  server.handle(jobKillRpc, (input) => runner.killJob(input));
  server.handle(runnerClearQuarantineRpc, (input) => runner.clearQuarantine(input));
  server.handle(jobWatchSubscription, (input, ctx) => runner.watchJobs(input, ctx));

  // Role 2 — Scheduler (capability-gated on fork startup paseo.plugins)
  let pool: HostClientPool | null = null;
  let tracker: LocalJobTracker | null = null;

  if (hasSchedulerCapabilities(server.paseo)) {
    const startupPaseo = server.paseo;
    pool = new HostClientPool(startupPaseo);
    tracker = new LocalJobTracker({
      stateDir,
      paseo: startupPaseo,
      pool,
      teardownSignal: teardownController.signal,
      daemonReady: server.daemonReady,
      isStateLockHeld: () => runner.isRunnerAvailable,
      waitForLockReady: () => runner.startupPromise,
    });
    const tools = createRemoteExecTools({
      paseo: startupPaseo,
      pool,
      tracker,
      isStateLockHeld: () => runner.isRunnerAvailable,
    });

    server.addHook("agent.open.before", async ({ request }) => {
      if (request.background) return;
      const meta = (request as { metadata?: Record<string, unknown> }).metadata;
      if (meta && meta["paseo-board.role"] === "bot") return;
      return {
        ...request,
        tools: [...(request.tools ?? []), ...tools],
      };
    });
  }

  return async () => {
    // 1. Abort teardown signal FIRST so any in-flight notification send preserves pending_notify
    teardownController.abort();
    // 2. Dispose scheduler tracker & host client pool
    await tracker?.dispose().catch(() => undefined);
    await pool?.dispose().catch(() => undefined);
    // 3. Stop runner admissions, drain StateMutex, stop watchers, and release runner.lock
    await runner.dispose().catch(() => undefined);
  };
}
