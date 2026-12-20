import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { BackgroundTaskManager, deliverTerminalNotification } from "./server/manager.ts";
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
  let boundPaseo: PaseoApi | null = null;

  const bindPaseo = (paseo: PaseoApi) => {
    boundPaseo = paseo;
    manager.setTerminalNotifier(async (finished) => {
      if (!boundPaseo) return;
      await deliverTerminalNotification(boundPaseo, finished);
    });
  };

  const tools = createBgShellTools(manager, bindPaseo);

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    bindPaseo(paseo);
    if (request.background) return;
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

  server.handle(bgTaskLogsRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    try {
      const res = await manager.readLogsById(input.taskId, {
        maxBytes: input.maxBytes,
        tail: input.tail,
      });
      return {
        ok: true,
        task: res.task,
        content: res.content,
        truncated: res.truncated,
        totalBytes: res.totalBytes,
        error: null,
      };
    } catch (error) {
      return {
        ok: false,
        task: null,
        content: "",
        truncated: false,
        totalBytes: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(bgTaskKillRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    try {
      const task = manager.killById(input.taskId);
      return { ok: true, task, error: null };
    } catch (error) {
      return {
        ok: false,
        task: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(bgTaskRerunRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    try {
      const task = await manager.rerunById(input.taskId);
      return { ok: true, task, error: null };
    } catch (error) {
      return {
        ok: false,
        task: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(bgTaskDismissRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    const removed = manager.dismiss({
      taskId: input.taskId,
      agentId: input.agentId,
    });
    return { ok: true, removed };
  });

  return () => {
    removeTurnAfterHook();
    removeOpenHook();
    manager.dispose();
  };
}
