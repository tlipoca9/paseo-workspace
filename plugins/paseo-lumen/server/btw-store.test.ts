import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_WARM_THREADS_PER_AGENT,
  buildBtwThreadSlotKey,
  findReusableThreadBySlot,
  findReusableWarmThread,
  listActiveTempAgentIds,
  registerBtwThread,
  removeBtwThread,
  resetBtwStoreForTests,
  snapshotForAgent,
  takeAllBtwThreads,
  type BtwThreadModePolicy,
  type BtwThreadRuntime,
} from "./btw-store.ts";

function makeThread(overrides: Partial<BtwThreadRuntime> & {
  tempAgentId: string;
  mainAgentId?: string;
  provider?: string;
  model?: string;
  thinkingOptionId?: string | null;
  modePolicy?: BtwThreadModePolicy;
  lastUsedAt?: number;
}): BtwThreadRuntime {
  const provider = overrides.provider ?? "antigravity";
  const model = overrides.model ?? "gemini-4-neon";
  const thinkingOptionId = overrides.thinkingOptionId === undefined ? "low" : overrides.thinkingOptionId;
  const modePolicy = overrides.modePolicy ?? "read-only";
  return {
    slotKey: buildBtwThreadSlotKey({ provider, model, thinkingOptionId, modePolicy }),
    tempAgentId: overrides.tempAgentId,
    mainAgentId: overrides.mainAgentId ?? "main-1",
    provider,
    model,
    mode: overrides.mode ?? (modePolicy === "chat-only" ? "chat-only" : "plan"),
    modePolicy,
    modeLabel: overrides.modeLabel ?? null,
    thinkingOptionId,
    thinkingLabel: overrides.thinkingLabel ?? "Low",
    busy: overrides.busy ?? false,
    lastSyncedSeq: overrides.lastSyncedSeq ?? 10,
    lastUsedAt: overrides.lastUsedAt ?? 1000,
    idleTimer: null,
    unsubscribeTimeline: null,
  };
}

test("warm thread pool keeps up to 2 slots alive and evicts oldest idle thread on 3rd distinct slot", () => {
  resetBtwStoreForTests();

  const planLow = makeThread({ tempAgentId: "tmp-plan-low", modePolicy: "read-only", lastUsedAt: 100 });
  const chatLow = makeThread({ tempAgentId: "tmp-chat-low", modePolicy: "chat-only", lastUsedAt: 200 });
  const planHigh = makeThread({
    tempAgentId: "tmp-plan-high",
    modePolicy: "read-only",
    thinkingOptionId: "high",
    lastUsedAt: 300,
  });

  assert.equal(MAX_WARM_THREADS_PER_AGENT, 2);
  assert.deepEqual(registerBtwThread("main-1", planLow), []);
  assert.deepEqual(registerBtwThread("main-1", chatLow), []);
  assert.equal(findReusableThreadBySlot("main-1", planLow.slotKey)?.tempAgentId, "tmp-plan-low");
  assert.equal(findReusableThreadBySlot("main-1", chatLow.slotKey)?.tempAgentId, "tmp-chat-low");

  const evicted = registerBtwThread("main-1", planHigh);
  assert.deepEqual(
    evicted.map((t) => t.tempAgentId),
    ["tmp-plan-low"],
  );
  assert.equal(findReusableThreadBySlot("main-1", planLow.slotKey), null);
  assert.equal(findReusableThreadBySlot("main-1", chatLow.slotKey)?.tempAgentId, "tmp-chat-low");
  assert.equal(findReusableThreadBySlot("main-1", planHigh.slotKey)?.tempAgentId, "tmp-plan-high");
  assert.deepEqual(listActiveTempAgentIds().sort(), ["tmp-chat-low", "tmp-plan-high"]);
});

test("findReusableWarmThread reuses any idle mode matching provider/model/thinking and skips busy threads", () => {
  resetBtwStoreForTests();

  const planLow = makeThread({ tempAgentId: "tmp-plan-low", modePolicy: "read-only", lastUsedAt: 500 });
  const execLowBusy = makeThread({
    tempAgentId: "tmp-exec-low",
    modePolicy: "execute",
    busy: true,
    lastUsedAt: 900,
  });
  registerBtwThread("main-1", planLow);
  registerBtwThread("main-1", execLowBusy);

  const reused = findReusableWarmThread("main-1", {
    provider: "antigravity",
    model: "gemini-4-neon",
    thinkingOptionId: "low",
  });
  assert.equal(reused?.tempAgentId, "tmp-plan-low");

  // Switching thinking level must NOT falsely match a low-thinking thread.
  const highMiss = findReusableWarmThread("main-1", {
    provider: "antigravity",
    model: "gemini-4-neon",
    thinkingOptionId: "high",
  });
  assert.equal(highMiss, null);

  // Removing one thread leaves the other intact.
  const removed = removeBtwThread("main-1", "tmp-plan-low");
  assert.equal(removed?.tempAgentId, "tmp-plan-low");
  assert.equal(snapshotForAgent("main-1").hasThread, true);

  const all = takeAllBtwThreads("main-1");
  assert.deepEqual(
    all.map((t) => t.tempAgentId),
    ["tmp-exec-low"],
  );
  assert.equal(snapshotForAgent("main-1").hasThread, false);
});
