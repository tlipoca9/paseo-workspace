import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import type {
  PluginComposer,
  PluginWorkspaceCommandContext,
} from "@getpaseo/plugin/client";
import { boardTodoAddRpc } from "../shared/contracts.ts";
import { createTodoSlashCommand } from "./todo-command.ts";

function makeWorkspace(overrides?: Partial<PluginWorkspaceSnapshot>): PluginWorkspaceSnapshot {
  return {
    id: "ws-1",
    name: "feat-login",
    title: "Login Flow",
    projectRootPath: "/repo/app",
    ...overrides,
  } as PluginWorkspaceSnapshot;
}

function makeComposer() {
  const prompts: string[] = [];
  const composer = {
    context: "agent" as const,
    prompt: "",
    setPrompt(text: string) {
      prompts.push(text);
    },
  } as unknown as PluginComposer;
  return { composer, prompts };
}

describe("createTodoSlashCommand", () => {
  it("submits trimmed todo with workspace metadata and idempotencyKey", async () => {
    const command = createTodoSlashCommand({ createIdempotencyKey: () => "idem-1" });
    assert.equal(command.name, "todo");
    assert.equal(command.context, "workspace");

    const rpcCalls: Array<{ contract: unknown; input: unknown }> = [];
    const { composer, prompts } = makeComposer();

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace(),
      composers: () => [composer],
      rpc: async (contract: unknown, input: unknown) => {
        rpcCalls.push({ contract, input });
        return { ok: true, data: { todoId: "todo_1", state: {} }, error: null };
      },
    } as unknown as PluginWorkspaceCommandContext;

    await command.onSubmit({ ...ctx, args: "  优化登录页性能  " });

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]?.contract, boardTodoAddRpc);
    assert.deepEqual(rpcCalls[0]?.input, {
      text: "优化登录页性能",
      sourceWorkspaceId: "ws-1",
      sourceWorkspaceTitle: "Login Flow",
      sourceProjectPath: "/repo/app",
      idempotencyKey: "idem-1",
    });
    assert.deepEqual(prompts, []);
  });

  it("falls back to workspace.name when workspace.title is null", async () => {
    const command = createTodoSlashCommand({ createIdempotencyKey: () => "idem-2" });
    const capturedInputs: Array<Record<string, unknown>> = [];

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace({ title: null, name: "fallback-name" }),
      composers: () => [],
      rpc: async (_contract: unknown, input: Record<string, unknown>) => {
        capturedInputs.push(input);
        return { ok: true, data: { todoId: "todo_2", state: {} }, error: null };
      },
    } as unknown as PluginWorkspaceCommandContext;

    await command.onSubmit({ ...ctx, args: "Write docs" });
    assert.equal(capturedInputs[0]?.sourceWorkspaceTitle, "fallback-name");
  });

  it("rejects empty or whitespace-only args without calling rpc", async () => {
    const command = createTodoSlashCommand();
    let rpcCalled = false;
    const { composer, prompts } = makeComposer();

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace(),
      composers: () => [composer],
      rpc: async () => {
        rpcCalled = true;
        return { ok: true, data: null, error: null };
      },
    } as unknown as PluginWorkspaceCommandContext;

    await assert.rejects(async () => {
      await command.onSubmit({ ...ctx, args: "   " });
    }, /请输入待办内容/);
    assert.equal(rpcCalled, false);
    assert.deepEqual(prompts, []);
  });

  it("restores /todo ${args} on synchronously captured composer when RPC returns ok: false", async () => {
    const command = createTodoSlashCommand({ createIdempotencyKey: () => "idem-3" });
    const { composer, prompts } = makeComposer();
    let focusedComposerAvailable = true;

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace(),
      composers: (selector: { focused?: boolean }) => {
        assert.deepEqual(selector, { focused: true });
        return focusedComposerAvailable ? [composer] : [];
      },
      rpc: async () => {
        // Simulate Paseo blurring/clearing the focused composer while RPC is in flight.
        focusedComposerAvailable = false;
        return { ok: false, data: null, error: "待办队列已满" };
      },
    } as unknown as PluginWorkspaceCommandContext;

    await assert.rejects(
      async () => {
        await command.onSubmit({ ...ctx, args: "保留原始输入  " });
      },
      /待办队列已满/,
    );
    assert.deepEqual(prompts, ["/todo 保留原始输入  "]);
  });

  it("restores /todo ${args} on synchronously captured composer when RPC throws", async () => {
    const command = createTodoSlashCommand({ createIdempotencyKey: () => "idem-4" });
    const { composer, prompts } = makeComposer();

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace(),
      composers: () => [composer],
      rpc: async () => {
        throw new Error("network timeout");
      },
    } as unknown as PluginWorkspaceCommandContext;

    await assert.rejects(async () => {
      await command.onSubmit({ ...ctx, args: "检查缓存" });
    }, /network timeout/);
    assert.deepEqual(prompts, ["/todo 检查缓存"]);
  });

  it("degrades cleanly when composers({ focused: true }) returns [] (e.g. draft composer)", async () => {
    const command = createTodoSlashCommand({ createIdempotencyKey: () => "idem-5" });

    const ctx = {
      context: "workspace",
      workspace: makeWorkspace(),
      composers: () => [],
      rpc: async () => ({ ok: false, data: null, error: "服务不可用" }),
    } as unknown as PluginWorkspaceCommandContext;

    await assert.rejects(async () => {
      await command.onSubmit({ ...ctx, args: "草稿测试" });
    }, /服务不可用/);
  });
});
