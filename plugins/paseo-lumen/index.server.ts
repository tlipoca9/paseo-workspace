import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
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
  cancelPromptAssist,
  clearBtwSession,
  getBtwSettings,
  listAvailableBtwCatalog,
  reapOrphansOnce,
  runPromptAssist,
  shutdownBtwRunner,
  startBtwQuestion,
  updateBtwSettings,
} from "./server/btw-runner";
import { snapshotForAgent, subscribeAgentSnapshot } from "./server/btw-store";
import { renderMermaidWithArchify, shutdownArchifyWorker } from "./server/mermaid-archify";
import { ArtifactStore, normalizeLocalPath } from "./server/present-store";
import { createPresentArtifactTool, PRESENT_SYSTEM_PROMPT } from "./server/present-tool";
import {
  inspectPathRpc,
  loadArtifactRpc,
  openArtifactRpc,
  renderMermaidRpc,
} from "./shared/present-contracts";
import { promptAssistCancelRpc, promptAssistRunRpc } from "./shared/prompt-assist-contracts";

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

function openWithShell(target: string, mode: "open" | "reveal"): void {
  const child =
    process.platform === "win32"
      ? mode === "reveal"
        ? spawn("explorer.exe", [`/select,${target}`], {
            detached: true,
            stdio: "ignore",
            windowsVerbatimArguments: true,
          })
        : spawn("cmd", ["/c", "start", "", target], {
            detached: true,
            stdio: "ignore",
          })
      : process.platform === "darwin"
        ? spawn("open", mode === "reveal" ? ["-R", target] : [target], {
            detached: true,
            stdio: "ignore",
          })
        : spawn("xdg-open", [mode === "reveal" ? dirname(target) : target], {
            detached: true,
            stdio: "ignore",
          });
  child.on("error", () => {});
  child.unref();
}

export default function contribute(server: PluginServerContext) {
  const artifactStore = new ArtifactStore();
  const presentTool = createPresentArtifactTool(artifactStore);

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    const alreadyAttached = request.tools.some((tool) => tool.name === presentTool.name);
    const existingPrompts = request.appendSystemPrompt ?? [];
    const hasPrompt = existingPrompts.includes(PRESENT_SYSTEM_PROMPT);
    if (alreadyAttached && hasPrompt) return;
    return {
      ...request,
      tools: alreadyAttached ? request.tools : [...request.tools, presentTool],
      appendSystemPrompt: hasPrompt
        ? existingPrompts
        : [...existingPrompts, PRESENT_SYSTEM_PROMPT],
    };
  });

  server.handle(loadArtifactRpc, async (input) => {
    return artifactStore.load({
      artifactId: input.artifactId,
      path: input.path,
      cwd: input.cwd,
      kind: input.kind,
      format: input.format,
    });
  });

  server.handle(inspectPathRpc, async (input) => {
    return artifactStore.inspectPath({
      path: input.path,
      cwd: input.cwd,
      workspaceRoot: input.workspaceRoot,
    });
  });

  server.handle(renderMermaidRpc, async (input) => {
    return renderMermaidWithArchify(input.code);
  });

  server.handle(openArtifactRpc, async (input) => {
    if (input.url && input.mode === "open") {
      if (!/^https?:\/\//i.test(input.url)) {
        return { ok: false, target: null, error: "Only http/https URLs can be opened." };
      }
      openWithShell(input.url, "open");
      return { ok: true, target: input.url, error: null };
    }
    const target = await artifactStore.resolvePath({
      artifactId: input.artifactId,
      path: input.path,
      cwd: input.cwd,
    });
    if (!target) {
      return { ok: false, target: null, error: "Target path could not be resolved." };
    }
    openWithShell(target, input.mode);
    return { ok: true, target, error: null };
  });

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
    const target = normalizeLocalPath(input.path, input.cwd);
    if (!target) return { revealed: null, error: "No path" };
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

  server.handle(promptAssistRunRpc, async (input, { paseo }) => {
    return runPromptAssist({
      paseo,
      agentId: input.agentId,
      draft: input.draft,
      kind: input.kind,
      tone: input.tone,
      target: input.target,
      thinkingOptionId: input.thinkingOptionId,
    });
  });

  server.handle(promptAssistCancelRpc, async (input, { paseo }) => {
    const canceled = await cancelPromptAssist(paseo, input.agentId);
    return { canceled };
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
    removeOpenHook();
    unsubscribeSettings();
    shutdownArchifyWorker();
    shutdownBtwRunner();
  };
}
