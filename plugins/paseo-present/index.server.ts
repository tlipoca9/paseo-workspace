import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadArtifactRpc, openArtifactRpc } from "./shared/contracts.ts";
import { ArtifactStore } from "./server/store.ts";
import { createPresentArtifactTool, PRESENT_SYSTEM_PROMPT } from "./server/tool.ts";

function launchDetached(command: string, args: string[]): void {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: process.platform === "win32",
  });
  child.on("error", () => {});
  child.unref();
}

function openTargetWithOs(target: string, mode: "open" | "reveal"): void {
  if (process.platform === "darwin") {
    launchDetached("open", mode === "reveal" ? ["-R", target] : [target]);
    return;
  }
  if (process.platform === "win32") {
    if (mode === "reveal") {
      launchDetached("explorer.exe", [`/select,${target}`]);
    } else {
      launchDetached("cmd.exe", ["/c", "start", "", target]);
    }
    return;
  }
  launchDetached("xdg-open", [mode === "reveal" ? dirname(target) : target]);
}

function appendSystemPrompt(existing: string[] | undefined, addition: string): string[] {
  const list = existing ? [...existing] : [];
  if (!list.includes(addition)) list.push(addition);
  return list;
}

export default function contribute(server: PluginServerContext) {
  const store = new ArtifactStore();
  const presentTool = createPresentArtifactTool(store);

  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    const alreadyRegistered = request.tools.some((tool) => tool.name === presentTool.name);
    return {
      ...request,
      tools: alreadyRegistered ? request.tools : [...request.tools, presentTool],
      appendSystemPrompt: appendSystemPrompt(request.appendSystemPrompt, PRESENT_SYSTEM_PROMPT),
    };
  });

  server.handle(loadArtifactRpc, async (input) => {
    return store.load(input);
  });

  server.handle(openArtifactRpc, async (input) => {
    if (input.url) {
      try {
        const parsed = new URL(input.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { ok: false, target: null, error: "Only http/https URLs can be opened." };
        }
        openTargetWithOs(parsed.toString(), "open");
        return { ok: true, target: parsed.toString(), error: null };
      } catch (error) {
        return {
          ok: false,
          target: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const resolved = await store.resolvePath({
      artifactId: input.artifactId,
      path: input.path,
      cwd: input.cwd,
    });
    if (!resolved) {
      return { ok: false, target: null, error: "Artifact path could not be resolved." };
    }
    try {
      const info = await stat(resolved);
      if (!info.isFile() && !info.isDirectory()) {
        return { ok: false, target: resolved, error: "Target is not a file or directory." };
      }
      openTargetWithOs(resolved, input.mode);
      return { ok: true, target: resolved, error: null };
    } catch (error) {
      return {
        ok: false,
        target: resolved,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return () => {
    removeHook();
  };
}
