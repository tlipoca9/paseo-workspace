import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SidePromptRunner } from "./side-runner.ts";
import { btwSubscribe, defaults, type Turn } from "../shared/contracts.ts";

const ask = { agentId: "main", kind: "ask", question: "question" } as const;
const suggest = { agentId: "main", kind: "suggest", tone: "balanced" } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type Configuration = {
  background: boolean;
  config: { provider: string; modeId: string; thinkingOptionId: string; options?: object; mcpServers?: object };
};

function setup(t: TestContext) {
  const configs: Configuration[] = [];
  const prompts: string[] = [];
  const archived: string[] = [];
  const permissions: string[] = [];
  let modelFetches = 0;
  let subscriptions = 0;
  const created = deferred<void>();
  const firstRun = deferred<void>();
  const calls = {
    beforeCreate: Promise.resolve(),
    expired: false,
    answer: async () => ({ status: "idle", lastMessage: "answer" }),
  };
  let seq = 1;
  const main = {
    refresh: async () => ({ agent: {
      workspaceId: "w", provider: "codex", model: "gpt", currentModeId: "plan", thinkingOptionId: "high",
    } }),
    timeline: { refetch: async () => ({ entries: Array.from({ length: seq++ }, (_, i) =>
      ({ seq: i, item: { type: "user_message", text: "entry" + i } })) }) },
  };
  const archive = (id: string) => async () => { archived.push(id); };
  const paseo = {
    providers: {
      listModes: async (provider: string) => {
        const plan = { id: "plan", label: "Plan" };
        return { modes: provider === "unknown" ? [] : provider === "planner" ? [plan] : [plan, { id: "ask", label: "Ask" }] };
      },
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => {
        modelFetches++;
        return { models: ["gpt", "other/nested"].map(id => ({
          id, label: id, thinkingOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }],
        })) };
      },
    },
    agents: {
      list: async () => ({ entries: [
        { agent: { id: "old", background: true, labels: { paseoBtw: "ephemeral" } } },
        { agent: { id: "user", background: false, labels: { paseoBtw: "ephemeral" } } },
        { agent: { id: "other", background: true, labels: {} } },
      ], pageInfo: { hasMore: false } }),
      ref: (id: string) => id === "main" ? main : { archive: archive(id) },
    },
    workspaces: { ref: () => ({ agents: {
      async create(input: Configuration) {
        const id = "side" + configs.push(input);
        created.resolve();
        await calls.beforeCreate;
        let emit!: (value: unknown) => void;
        return {
          id, archive: archive(id), refresh: async () => calls.expired ? null : { agent: { status: "idle" } },
          timeline: { subscribe(fn: typeof emit) {
            emit = fn;
            subscriptions++;
            return Object.assign(() => { subscriptions--; }, { ready: Promise.resolve() });
          } },
          respondToPermission: async ({ response }: { response: { behavior: string } }) => permissions.push(response.behavior),
          async run(prompt: string) {
            prompts.push(prompt);
            firstRun.resolve();
            emit({ event: { type: "permission_requested", request: { id: "p" } } });
            emit({ event: { type: "timeline", item: { type: "assistant_message", text: "ans" } } });
            return calls.answer();
          },
        };
      },
    } }) },
  };
  const runner = new SidePromptRunner(paseo as never);
  t.after(() => runner.dispose());
  function finished(id: string) {
    const pending = deferred<Turn>();
    const off = runner.store.subscribe("main", snapshot => {
      const state = btwSubscribe.event.parse(snapshot);
      const turn = [...state.turns, state.assist].find(item => item?.id === id);
      if (turn && turn.status !== "running") pending.resolve(turn);
    });
    return pending.promise.finally(off);
  }
  return { runner, configs, prompts, archived, permissions, calls, created, firstRun, finished,
    subscriptions: () => subscriptions, fetches: () => modelFetches };
}

test("reaps only owned background agents, reuses a warm thread and syncs only new context", async t => {
  const f = setup(t);
  const { runner } = f;
  await runner.catalog();
  const first = await f.finished(runner.start(ask));
  assert.equal(first.cache, "cold");
  assert.equal(first.answer, "answer");
  assert.deepEqual(f.archived, ["old"]);
  assert.equal(f.configs[0]?.config.modeId, "plan");
  assert.equal(f.configs[0]?.config.thinkingOptionId, "low");
  assert.equal(f.configs[0]?.background, true);
  const next = await f.finished(runner.start(ask));
  assert.equal(next.cache, "warm");
  assert.equal(f.configs.length, 1);
  assert.equal(f.fetches(), 1);
  assert.match(f.prompts[1]!, /entry1/);
  assert.doesNotMatch(f.prompts[1]!, /entry0/);
  assert.equal(f.subscriptions(), 0);
  runner.control({ agentId: "main", channel: "ask", action: "clear" });
  assert.deepEqual(f.archived, ["old", "side1"]);
  assert.deepEqual(runner.store.snapshot("main").turns, []);
});

test("resolves model IDs containing slashes, follows thinking and seeds replacement with prior answers", async t => {
  const { runner, finished, configs, prompts, archived } = setup(t);
  await finished(runner.start(ask));
  runner.settings = { ...defaults, defaultTarget: "codex/other/nested", defaultThinking: "follow" };
  await finished(runner.start(ask));
  assert.equal(configs[1]?.config.provider, "codex/other/nested");
  assert.equal(configs[1]?.config.thinkingOptionId, "high");
  assert.match(prompts[1]!, /Q: question\nA: answer/);
  assert.ok(archived.includes("side1"));
});

test("suggestions and rewrites share a text-only session isolated from questions", async t => {
  const { runner, calls, permissions, configs, finished } = setup(t);
  await finished(runner.start(ask));
  calls.answer = async () => ({ status: "idle", lastMessage: '{"candidates":[{"title":"A","prompt":"Next"}]}' });
  const result = await finished(runner.start(suggest));
  assert.equal(result.candidates[0]?.prompt, "Next");
  assert.equal(configs[1]?.config.modeId, "ask");
  assert.deepEqual(configs[1]?.config.options, { sandbox_mode: "read-only" });
  assert.deepEqual(configs[1]?.config.mcpServers, {});
  assert.deepEqual(permissions, ["deny", "deny"]);
  calls.answer = async () => ({ status: "idle", lastMessage: '{"refinedPrompt":"Better"}' });
  const rewrite = await finished(runner.start({ ...suggest, kind: "optimize", draft: "change" }));
  assert.equal(rewrite.cache, "warm");
  assert.equal(rewrite.candidates[0]?.prompt, "Better");
  assert.equal(runner.store.snapshot("main").turns.length, 1);
});

test("cancel during creation archives the late handle without sending a prompt", async t => {
  const { runner, calls, created, archived, prompts, finished } = setup(t);
  const gate = deferred<void>();
  calls.beforeCreate = gate.promise;
  const turnId = runner.start(ask);
  await created.promise;
  runner.control({ channel: "ask", agentId: "main", action: "cancel", turnId });
  gate.resolve();
  assert.equal((await finished(turnId)).status, "canceled");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(archived, ["old", "side1"]);
  assert.deepEqual(prompts, []);
});

test("replacing a pending question ignores a late completion and stale cancellation", async t => {
  const { runner, calls, firstRun, subscriptions, finished } = setup(t);
  const gate = deferred<{ status: string; lastMessage: string }>();
  calls.answer = () => gate.promise;
  const old = runner.start(ask);
  await firstRun.promise;
  calls.answer = async () => ({ status: "idle", lastMessage: "answer 2" });
  const next = runner.start(ask);
  assert.equal(runner.control({ channel: "ask", agentId: "main", action: "cancel", turnId: old }), false);
  assert.equal((await finished(next)).answer, "answer 2");
  gate.resolve({ status: "idle", lastMessage: "stale" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runner.store.snapshot("main").turns[0]?.status, "canceled");
  assert.equal(subscriptions(), 0);
});

test("timeouts release subscriptions and evict failed threads", async t => {
  const { runner, calls, archived, subscriptions, finished } = setup(t);
  calls.answer = async () => ({ status: "timeout", lastMessage: "" });
  const result = await finished(runner.start(ask));
  assert.equal(result.status, "error");
  assert.match(result.error!, /timeout/);
  assert.deepEqual(archived, ["old", "side1"]);
  assert.equal(subscriptions(), 0);
});

test("idle timer and shutdown archive warm agents exactly once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, finished, archived } = setup(t);
  await finished(runner.start(ask));
  t.mock.timers.tick(defaults.idleArchiveMinutes * 60_000);
  assert.deepEqual(archived, ["old", "side1"]);
  await finished(runner.start(ask));
  runner.dispose();
  runner.dispose();
  assert.deepEqual(archived, ["old", "side1", "side2"]);
});

test("restricted requests cannot fall back to an unconfirmed provider mode", async t => {
  const { runner, configs, finished } = setup(t);
  const result = await finished(runner.start({ ...suggest, target: "unknown/gpt" }));
  assert.equal(result.status, "error");
  assert.match(result.error!, /Cannot confirm read-only/);
  assert.equal(configs.length, 0);
});

test("an explicit chat-only request never silently degrades to plan", async t => {
  const { runner, configs, finished } = setup(t);
  const result = await finished(runner.start({ ...ask, target: "planner/gpt", mode: "chat-only" }));
  assert.equal(result.status, "error");
  assert.match(result.error!, /Cannot confirm chat-only/);
  assert.equal(configs.length, 0);
});

test("an expired warm handle is replaced before sending the next question", async t => {
  const { runner, calls, configs, prompts, finished } = setup(t);
  await finished(runner.start(ask));
  calls.expired = true;
  const next = await finished(runner.start(ask));
  assert.equal(next.cache, "cold");
  assert.equal(configs.length, 2);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /A: answer/);
});
