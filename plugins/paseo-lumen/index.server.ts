import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { revealPathRpc } from "./shared/file-rpc";
import {
  BTW_SETTINGS_DEFAULTS,
  btwAskRpc,
  btwCancelRpc,
  btwClearRpc,
  btwGetStateRpc,
  btwListModelsRpc,
  btwSettingsDefinition,
  btwSubscribe,
} from "./shared/btw-contracts";
import {
  cancelBtwTurn,
  clearBtwSession,
  getBtwSettings,
  listAvailableBtwCatalog,
  reapOrphansOnce,
  shutdownBtwRunner,
  startBtwQuestion,
  updateBtwSettings,
} from "./server/btw-runner";
import { snapshotForAgent, subscribeAgentSnapshot } from "./server/btw-store";

function stripSelector(path: string): string {
  const trimmed = path.trim();
  const windowsDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const head = windowsDrive ? trimmed.slice(0, 3) : "";
  const tail = windowsDrive ? trimmed.slice(3) : trimmed;
  const cut = tail.search(/[\s:?#]/);
  return cut === -1 ? trimmed : head + tail.slice(0, cut);
}

function revealWithShell(target: string, isDirectory: boolean): void {
  const child =
    process.platform === "win32"
      ? spawn("explorer.exe", isDirectory ? [target] : [`/select,${target}`], {
          detached: true,
          stdio: "ignore",
          windowsVerbatimArguments: true,
        })
      : process.platform === "darwin"
        ? spawn("open", isDirectory ? [target] : ["-R", target], {
            detached: true,
            stdio: "ignore",
          })
        : spawn("xdg-open", [isDirectory ? target : dirname(target)], {
            detached: true,
            stdio: "ignore",
          });
  child.on("error", () => {});
  child.unref();
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(btwSettingsDefinition);
  const applySettings = (state: { status: string; values?: typeof BTW_SETTINGS_DEFAULTS }) => {
    if (state.status === "ready" && state.values) {
      updateBtwSettings(state.values);
    } else {
      updateBtwSettings(BTW_SETTINGS_DEFAULTS);
    }
  };
  void settingsHandle.read().then(applySettings).catch(() => {});
  const unsubscribeSettings = settingsHandle.subscribe((state) => applySettings(state));

  server.handle(revealPathRpc, async (input) => {
    const requested = stripSelector(input.path);
    if (!requested) return { revealed: null, error: "No path" };

    const target = isAbsolute(requested) ? requested : resolve(input.cwd, requested);
    try {
      const entry = await stat(target);
      revealWithShell(target, entry.isDirectory());
      return { revealed: target, error: null };
    } catch (error) {
      return {
        revealed: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(btwAskRpc, (input, { paseo }) => {
    return startBtwQuestion({
      paseo,
      agentId: input.agentId,
      question: input.question,
      mode: input.mode,
      target: input.target,
      thinkingOptionId: input.thinkingOptionId,
      history: input.history,
    });
  });

  server.handle(btwGetStateRpc, (input, { paseo }) => {
    reapOrphansOnce(paseo);
    return snapshotForAgent(input.agentId, getBtwSettings().defaultMode);
  });

  server.handle(btwCancelRpc, async (input, { paseo }) => {
    return cancelBtwTurn(paseo, input.agentId);
  });

  server.handle(btwClearRpc, async (input, { paseo }) => {
    return clearBtwSession(paseo, input.agentId);
  });

  server.handle(btwListModelsRpc, async (_input, { paseo }) => {
    return listAvailableBtwCatalog(paseo);
  });

  server.handle(btwSubscribe, (input, { push, signal, paseo }) => {
    reapOrphansOnce(paseo);
    const send = (snapshot: ReturnType<typeof snapshotForAgent>) => {
      if (signal.aborted) return;
      void push(snapshot).catch(() => {});
    };
    send(snapshotForAgent(input.agentId, getBtwSettings().defaultMode));
    const unsub = subscribeAgentSnapshot(input.agentId, send);
    signal.addEventListener("abort", () => unsub(), { once: true });
  });

  return () => {
    unsubscribeSettings();
    shutdownBtwRunner();
  };
}
