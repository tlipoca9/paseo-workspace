import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type {
  PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext,
} from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { PARENT_AGENT_ID_LABEL, SubagentModelNotAllowedError } from "./policy.ts";

type Create = "agent.create.before";
type CreateHandler = (event: PluginHookPayload<Create>, context: PluginHookContext) =>
  Promise<PluginHookResult<Create>>;

test("the create hook caches supported thinking options, refreshes a miss and skips blocked models", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "paseo-guard-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const info = t.mock.method(console, "log", () => {});
  const warning = t.mock.method(console, "warn", () => {});
  let create!: CreateHandler;
  const dispose = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "invalid" }),
      subscribe: () => () => {},
    }),
    addHook(name: string, handler: CreateHandler) {
      if (name === "agent.create.before") create = handler;
      return () => {};
    },
  } as unknown as PluginServerContext);
  t.after(dispose);
  let fetches = 0;
  const context = {
    paseo: {
      agents: { ref: () => ({ refresh: async () => ({ agent: { provider: "codex", model: "a" } }) }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, shownModels: ["b"] }] }),
        async listModels(provider: string) {
          assert.equal(provider, "codex");
          const ids = ++fetches === 1 ? ["a"] : ["a", "b"];
          return { models: ids.map(id => ({ id, thinkingOptions: [{ id: "Medium" }] })) };
        },
      },
    },
  } as unknown as PluginHookContext;
  const spawn = (model: string, thinkingOptionId?: string) => create({
    request: {
      labels: { [PARENT_AGENT_ID_LABEL]: "parent" }, workspaceId: "ws",
      config: { provider: "codex", cwd: "/tmp/work", model, thinkingOptionId },
    },
  }, context);
  assert.equal((await spawn("a"))?.config.thinkingOptionId, "Medium");
  assert.equal((await spawn("a"))?.config.thinkingOptionId, "Medium");
  assert.equal(fetches, 1);
  assert.equal(await spawn("b", "high"), undefined);
  assert.equal(fetches, 1);
  assert.equal((await spawn("b"))?.config.thinkingOptionId, "Medium");
  assert.equal(fetches, 2);
  await assert.rejects(spawn("blocked"), SubagentModelNotAllowedError);
  assert.equal(fetches, 2);
  assert.equal(info.mock.callCount(), 3);
  assert.deepEqual(JSON.parse(warning.mock.calls[0]!.arguments[0]), {
    event: "subagent_guard.model_not_allowed_blocked", parentAgentId: "parent",
    reason: "not_in_allowlist", parentProvider: "codex", parentModel: "a",
    requestedProvider: "codex", requestedModel: "blocked", allowedModels: ["b"],
  });
});
