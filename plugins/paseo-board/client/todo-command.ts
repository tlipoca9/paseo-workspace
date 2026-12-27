import type { PluginClientSlashCommandContribution } from "@getpaseo/plugin/client";
import { boardTodoAddRpc } from "../shared/contracts.ts";

export interface TodoSlashCommandOptions {
  createIdempotencyKey?: () => string;
}

function defaultIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `todo-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createTodoSlashCommand(
  options?: TodoSlashCommandOptions,
): Extract<PluginClientSlashCommandContribution<string>, { context: "workspace" }> {
  const createIdempotencyKey = options?.createIdempotencyKey ?? defaultIdempotencyKey;

  return {
    name: "todo",
    description: "记录待办并交给 Bot 整理进看板",
    argumentHint: "<想法或任务>",
    context: "workspace",
    async onSubmit({ args, workspace, composers, rpc }) {
      const text = args.trim();
      if (!text) {
        throw new Error("请输入待办内容，例如：/todo 优化登录页性能");
      }

      // Capture the focused composer synchronously before awaiting RPC because
      // Paseo clears/blurs the composer while onSubmit is pending.
      const composer = composers({ focused: true })[0];
      const restoreComposer = () => {
        try {
          composer?.setPrompt(`/todo ${args}`);
        } catch {
          // Ignore restore errors if the composer unmounted or is unavailable.
        }
      };

      let response;
      try {
        response = await rpc(boardTodoAddRpc, {
          text,
          sourceWorkspaceId: workspace.id,
          sourceWorkspaceTitle: workspace.title ?? workspace.name,
          sourceProjectPath: workspace.projectRootPath,
          idempotencyKey: createIdempotencyKey(),
        });
      } catch (error) {
        restoreComposer();
        throw error instanceof Error ? error : new Error(String(error));
      }

      if (!response.ok) {
        restoreComposer();
        throw new Error(response.error || "记录待办失败，请重试");
      }
    },
  };
}
