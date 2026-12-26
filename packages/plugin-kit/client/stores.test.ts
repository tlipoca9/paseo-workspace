import assert from "node:assert/strict";
import { test } from "node:test";
import { createActivityIndicatorReconciler, createSubscriptionStore } from "@paseo-ws/kit/client";

test("store publishes stable snapshots and disconnects exactly once", () => {
  const first = { value: 1 };
  const second = { value: 2 };
  let emit!: (value: typeof first) => void;
  let stops = 0;
  const store = createSubscriptionStore(first, (publish) => {
    emit = publish;
    return () => { stops++; };
  });
  const seen: number[] = [];
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot().value));
  assert.equal(store.getSnapshot(), first);
  emit(first);
  emit(second);
  assert.equal(store.getSnapshot(), second);
  unsubscribe();
  store.setSnapshot(first);
  store.subscribe(() => seen.push(0));
  store.dispose();
  store.dispose();
  emit(second);
  assert.deepEqual(seen, [2]);
  assert.equal(stops, 1);
  assert.equal(store.getSnapshot(), first);
});

test("a broken listener cannot interrupt other subscriptions", (t) => {
  const store = createSubscriptionStore(0);
  const log = t.mock.method(console, "error", () => {});
  store.subscribe(() => { throw new Error("unmounted"); });
  const listener = t.mock.fn();
  const remove = store.subscribe(listener);
  store.subscribe(listener);
  remove();
  store.setSnapshot(1);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(listener.mock.callCount(), 1);
});

test("a failed removal does not leak other workspace handles", (t) => {
  const log = t.mock.method(console, "error", () => {});
  const removed: string[] = [];
  const indicators = createActivityIndicatorReconciler({
    id: "jobs",
    describe: (label: string) => ({ label, tone: "running" }),
    addActivityIndicator: ({ workspaceId }) => ({
      update() {},
      remove() {
        removed.push(workspaceId);
        if (workspaceId === "a") throw new Error("disconnected");
      },
    }),
  });
  indicators.sync(new Map([["a", "first"], ["b", "second"]]));
  indicators.dispose();
  indicators.dispose();
  assert.deepEqual(removed, ["a", "b"]);
  assert.equal(log.mock.callCount(), 1);
});

test("indicators diff by workspace and semantic state, then remove each handle once", () => {
  const events: unknown[] = [];
  const indicators = createActivityIndicatorReconciler({
    id: "tasks",
    describe: (names: string[]) => ({
      panelId: "list", tone: names.length === 1 ? "running" : "attention", label: names.join(","),
    }),
    equal: (a, b) => a.length === b.length && a.every((name, i) => name === b[i]),
    addActivityIndicator(input) {
      events.push(input);
      return {
        update: (patch) => events.push([input.workspaceId, patch]),
        remove: () => events.push(input.workspaceId),
      };
    },
  });
  indicators.sync(new Map([["a", ["x"]], ["b", ["y"]]]));
  indicators.sync(new Map([["a", ["x"]], ["b", ["z"]]]));
  indicators.sync(new Map([["b", ["z", "w"]]]));
  indicators.dispose();
  indicators.dispose();
  indicators.sync(new Map([["c", []]]));
  assert.deepEqual(events, [
    { id: "tasks", workspaceId: "a", panelId: "list", tone: "running", label: "x" },
    { id: "tasks", workspaceId: "b", panelId: "list", tone: "running", label: "y" },
    ["b", { panelId: "list", tone: "running", label: "z" }],
    "a",
    ["b", { panelId: "list", tone: "attention", label: "z,w" }],
    "b",
  ]);
});
