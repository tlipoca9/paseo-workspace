import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { BackgroundTaskManager, TaskError, deliverTerminalNotification } from "./server/manager.ts";
import { bindServerActivities } from "./server/activity-sync.ts";
import { createBgShellTools } from "./server/tools.ts";
import {
  bgTaskDismissRpc,
  bgTaskKillRpc,
  bgTaskLogsRpc,
  bgTaskRerunRpc,
  bgTasksSubscribe,
} from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const manager = new BackgroundTaskManager();
  const activities: PluginServerContext["activities"] | undefined = server.activities;
  const stopActivitySync = bindServerActivities(manager, activities);

  let disposed = false;
  let daemonReadyResolved = !server.daemonReady;
  let boundPaseo: PaseoApi | undefined = server.paseo as PaseoApi | undefined;
  let activeNotifierPaseo: PaseoApi | undefined;

  const applyNotifier = () => {
    if (disposed || !daemonReadyResolved || !boundPaseo || activeNotifierPaseo === boundPaseo) {
      return;
    }
    const paseo = boundPaseo;
    activeNotifierPaseo = paseo;
    manager.setTerminalNotifier(async (task) => {
      await deliverTerminalNotification(paseo, task);
    });
  };

  const bindPaseo = (paseo: PaseoApi) => {
    if (disposed) return;
    if (boundPaseo !== paseo) {
      boundPaseo = paseo;
      applyNotifier();
    }
  };

  if (server.daemonReady) {
    void server.daemonReady.then(() => {
      daemonReadyResolved = true;
      applyNotifier();
    });
  } else {
    applyNotifier();
  }

  const tools = createBgShellTools(manager, bindPaseo);

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    bindPaseo(paseo);
    if (request.background) return;
    if (request.metadata?.["paseo-board.role"] === "bot") return;
    const existingNames = new Set(request.tools.map((t) => t.name));
    const missingTools = tools.filter((t) => !existingNames.has(t.name));
    if (missingTools.length === 0) return;
    return {
      ...request,
      tools: [...request.tools, ...missingTools],
    };
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (_event, { paseo }) => {
    bindPaseo(paseo);
  });

  server.handle(bgTasksSubscribe, (_input, { paseo, push, signal }) => {
    bindPaseo(paseo);
    manager.reconcileAll();
    const send = (tasks: ReturnType<BackgroundTaskManager["listAll"]>) => {
      if (signal.aborted) return;
      void push({ tasks }).catch(() => {});
    };
    send(manager.listAll());
    const unsub = manager.subscribe(send);
    signal.addEventListener("abort", () => unsub(), { once: true });
  });

  const ioCodes = {
    ENOENT: "missingFile", EACCES: "permissionDenied", EPERM: "permissionDenied", ENOSPC: "diskFull",
  } as const;

  async function perform<T>(paseo: PaseoApi, action: () => T) {
    bindPaseo(paseo);
    try {
      return { ok: true as const, ...await action() };
    } catch (error) {
      if (error instanceof TaskError) return { ok: false as const, error: error.code };
      const io = error as NodeJS.ErrnoException;
      const code = ioCodes[io?.code as keyof typeof ioCodes] ?? "ioFailed";
      return { ok: false as const, error: code, path: io?.path };
    }
  }

  server.handle(bgTaskLogsRpc, (input, { paseo }) =>
    perform(paseo, () => manager.readLogs(undefined, input.taskId, input)));
  server.handle(bgTaskKillRpc, ({ taskId }, { paseo }) =>
    perform(paseo, () => ({ task: manager.kill(undefined, taskId) })));
  server.handle(bgTaskRerunRpc, ({ taskId }, { paseo }) =>
    perform(paseo, async () => ({ task: await manager.rerunById(taskId) })));
  server.handle(bgTaskDismissRpc, (input, { paseo }) => {
    bindPaseo(paseo);
    return { ok: true, removed: manager.dismiss(input) };
  });

  return () => {
    disposed = true;
    removeTurnAfterHook();
    removeOpenHook();
    stopActivitySync();
    manager.dispose();
  };
}
