import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FinishSubscriptionItem } from "./callbacks.ts";
import { createCallbackStore, type FinishSubscriptionsSource } from "./callbacks.ts";

function sub(
  id: string,
  workspaceId: string,
  childAgentId: string,
  overrides: Partial<FinishSubscriptionItem> = {},
): FinishSubscriptionItem {
  return {
    id,
    callerAgentId: `caller-${workspaceId}`,
    callerWorkspaceId: workspaceId,
    childAgentId,
    pending: false,
    ...overrides,
  };
}

describe("createCallbackStore", () => {
  it("stays empty when finishSubscriptions API is unavailable", () => {
    const store = createCallbackStore(undefined);
    const snapshot = store.getWorkspaceSubscriptions("ws-1");
    assert.deepEqual(snapshot, []);
    assert.equal(store.getWorkspaceSubscriptions("ws-1"), snapshot);
    store.dispose();
  });

  it("handles synchronous unsupported-host errors cleanly", () => {
    const unsupported: FinishSubscriptionsSource = {
      subscribe() {
        throw new Error("Update the host to observe finish subscriptions.");
      },
    };
    const store = createCallbackStore(unsupported);
    assert.deepEqual(store.getWorkspaceSubscriptions("ws-1"), []);
    store.dispose();
  });

  it("preserves per-workspace array references for unchanged workspaces and skips identical updates", () => {
    const handlers: {
      emit?: (items: FinishSubscriptionItem[]) => void;
      onError?: (error: unknown) => void;
    } = {};
    let unsubscribed = 0;

    const source: FinishSubscriptionsSource = {
      subscribe(listener, options) {
        handlers.emit = listener;
        handlers.onError = options?.onError;
        return () => {
          unsubscribed += 1;
        };
      },
    };

    const store = createCallbackStore(source);
    let notifications = 0;
    const stopListening = store.subscribe(() => {
      notifications += 1;
    });

    handlers.emit?.([sub("1", "ws-1", "c1"), sub("2", "ws-2", "c2")]);
    assert.equal(notifications, 1);
    const ws1Before = store.getWorkspaceSubscriptions("ws-1");
    const ws2Before = store.getWorkspaceSubscriptions("ws-2");
    assert.equal(ws1Before.length, 1);
    assert.equal(ws2Before.length, 1);

    // Identical redelivery produces zero notifications.
    handlers.emit?.([sub("1", "ws-1", "c1"), sub("2", "ws-2", "c2")]);
    assert.equal(notifications, 1);

    // Updating ws-2 preserves ws-1 array identity.
    handlers.emit?.([sub("1", "ws-1", "c1"), sub("2", "ws-2", "c2", { pending: true })]);
    assert.equal(notifications, 2);
    assert.equal(store.getWorkspaceSubscriptions("ws-1"), ws1Before);
    assert.notEqual(store.getWorkspaceSubscriptions("ws-2"), ws2Before);
    assert.equal(store.getWorkspaceSubscriptions("ws-2")[0]?.pending, true);

    // Error clears cached subscriptions and notifies once.
    handlers.onError?.(new Error("disconnected"));
    assert.equal(notifications, 3);
    assert.deepEqual(store.getWorkspaceSubscriptions("ws-1"), []);
    handlers.onError?.(new Error("still disconnected"));
    assert.equal(notifications, 3);

    stopListening();
    store.dispose();
    store.dispose();
    assert.equal(unsubscribed, 1);

    // Updates after dispose are ignored.
    handlers.emit?.([sub("3", "ws-1", "c3")]);
    assert.deepEqual(store.getWorkspaceSubscriptions("ws-1"), []);
  });
});
