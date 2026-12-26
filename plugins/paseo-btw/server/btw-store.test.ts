import assert from "node:assert/strict";
import test from "node:test";
import { BtwStore } from "./btw-store.ts";

test("snapshots isolate channels, keep a bounded history, and unsubscribe cleanly", () => {
  const store = new BtwStore();
  const lengths: number[] = [];
  const off = store.subscribe("a", snapshot => lengths.push(snapshot.turns.length));
  for (let i = 0; i < 22; i++) {
    const turn = store.begin({ kind: "ask", agentId: "a", question: String(i) });
    store.update("a", { ...turn, status: "done" });
  }
  assert.equal(lengths[0], 0);
  assert.equal(lengths.at(-1), 20);
  assert.equal(store.snapshot("a").turns[0]?.question, "2");
  off();
  store.begin({ kind: "suggest", agentId: "a", tone: "balanced" });
  store.clear("a", "ask");
  assert.equal(store.snapshot("a").assist?.kind, "suggest");
  assert.equal(store.snapshot("a").turns.length, 0);
  assert.equal(store.snapshot("other").assist, undefined);
  assert.equal(lengths.at(-1), 20);
});

test("completed and cleared turns cannot be resurrected by a late stream", () => {
  const store = new BtwStore();
  const turn = store.begin({ kind: "ask", agentId: "main", question: "test" });
  store.update("main", { ...turn, status: "canceled" });
  store.update("main", { ...turn, answer: "stale" });
  assert.equal(store.snapshot("main").turns[0]?.status, "canceled");
  store.clear("main", "ask");
  store.update("main", turn);
  assert.deepEqual(store.snapshot("main").turns, []);
});
