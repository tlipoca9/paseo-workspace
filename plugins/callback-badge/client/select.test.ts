import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deduplicateNestedCallbacks,
  deriveCallbackActivityIndicator,
  deriveWorkspaceActivityIndicators,
  groupSubscriptionsByWorkspace,
  type FinishSubscriptionItem,
  type WatchedChildSummary,
} from "./callbacks.ts";

function sub(
  overrides: Partial<FinishSubscriptionItem> &
    Pick<FinishSubscriptionItem, "id" | "callerAgentId" | "childAgentId">,
): FinishSubscriptionItem {
  return {
    callerWorkspaceId: "ws-1",
    pending: false,
    ...overrides,
  };
}

describe("groupSubscriptionsByWorkspace", () => {
  it("groups subscriptions by callerWorkspaceId and ignores items without workspace", () => {
    const grouped = groupSubscriptionsByWorkspace([
      sub({ id: "1", callerAgentId: "a1", callerWorkspaceId: "ws-1", childAgentId: "c1" }),
      sub({ id: "2", callerAgentId: "a2", callerWorkspaceId: undefined, childAgentId: "c2" }),
      sub({ id: "3", callerAgentId: "a1", callerWorkspaceId: "ws-1", childAgentId: "c3" }),
      sub({ id: "4", callerAgentId: "a3", callerWorkspaceId: "ws-2", childAgentId: "c4" }),
    ]);

    assert.equal(grouped.size, 2);
    assert.deepEqual(
      grouped.get("ws-1")?.map((item) => item.id),
      ["1", "3"],
    );
    assert.deepEqual(
      grouped.get("ws-2")?.map((item) => item.id),
      ["4"],
    );
  });
});

describe("deduplicateNestedCallbacks", () => {
  it("keeps parallel subagents in the same workspace", () => {
    const items = [
      sub({ id: "1", callerAgentId: "root", childAgentId: "child-1" }),
      sub({ id: "2", callerAgentId: "root", childAgentId: "child-2" }),
    ];
    assert.deepEqual(
      deduplicateNestedCallbacks(items).map((item) => item.id),
      ["1", "2"],
    );
  });

  it("collapses nested same-workspace delegations M -> S1 -> G1/G2 to top-level watches", () => {
    const items = [
      sub({ id: "1", callerAgentId: "root", childAgentId: "sub-1" }),
      sub({ id: "2", callerAgentId: "sub-1", childAgentId: "grand-1" }),
      sub({ id: "3", callerAgentId: "sub-1", childAgentId: "grand-2" }),
    ];
    assert.deepEqual(
      deduplicateNestedCallbacks(items).map((item) => item.id),
      ["1"],
    );
  });

  it("preserves cross-workspace delegations independently per workspace", () => {
    const grouped = groupSubscriptionsByWorkspace([
      sub({ id: "1", callerAgentId: "root", callerWorkspaceId: "ws-1", childAgentId: "sub-1" }),
      sub({ id: "2", callerAgentId: "sub-1", callerWorkspaceId: "ws-2", childAgentId: "grand-1" }),
    ]);

    assert.deepEqual(
      deduplicateNestedCallbacks(grouped.get("ws-1") ?? []).map((item) => item.id),
      ["1"],
    );
    assert.deepEqual(
      deduplicateNestedCallbacks(grouped.get("ws-2") ?? []).map((item) => item.id),
      ["2"],
    );
  });

  it("does not suppress a local caller when another watch targets a remote child with the same id", () => {
    const items = [
      sub({ id: "1", callerAgentId: "root", childAgentId: "shared-id", serverId: "remote-host" }),
      sub({ id: "2", callerAgentId: "shared-id", childAgentId: "local-child" }),
    ];
    assert.deepEqual(
      deduplicateNestedCallbacks(items).map((item) => item.id),
      ["1", "2"],
    );
  });

  it("falls back safely if a cycle exists between callers", () => {
    const items = [
      sub({ id: "1", callerAgentId: "a", childAgentId: "b" }),
      sub({ id: "2", callerAgentId: "b", childAgentId: "a" }),
    ];
    assert.deepEqual(
      deduplicateNestedCallbacks(items).map((item) => item.id),
      ["1", "2"],
    );
  });
});

describe("deriveCallbackActivityIndicator", () => {
  it("returns null when there are no visible subscriptions or all callers are background agents", () => {
    assert.equal(deriveCallbackActivityIndicator([]), null);
    assert.equal(
      deriveCallbackActivityIndicator([sub({ id: "1", callerAgentId: "bg-1", childAgentId: "c1" })], {
        backgroundCallerIds: new Set(["bg-1"]),
      }),
      null,
    );
  });

  it("emits running tone and preserves counts when waiting cleanly or child snapshots are unavailable", () => {
    const state = deriveCallbackActivityIndicator([
      sub({ id: "1", callerAgentId: "root", childAgentId: "child-1" }),
      sub({ id: "2", callerAgentId: "root", childAgentId: "child-2", pending: true }),
    ]);

    assert.deepEqual(state, {
      count: 2,
      tone: "running",
      childNames: [],
    });
  });

  it("emits attention tone when a nested grandchild needs attention while keeping deduplicated count", () => {
    const watchedChildrenById = new Map<string, WatchedChildSummary>([
      ["sub-1", { id: "sub-1", title: "  Investigator  ", needsAttention: false }],
      ["grand-1", { id: "grand-1", title: "DB Probe", needsAttention: true }],
    ]);

    const state = deriveCallbackActivityIndicator(
      [
        sub({ id: "1", callerAgentId: "root", childAgentId: "sub-1" }),
        sub({ id: "2", callerAgentId: "sub-1", childAgentId: "grand-1" }),
      ],
      { watchedChildrenById },
    );

    assert.deepEqual(state, {
      count: 1,
      tone: "attention",
      childNames: ["Investigator"],
    });
  });

  it("ignores local child lookup for remote cross-host subscriptions and deduplicates child names", () => {
    const watchedChildrenById = new Map<string, WatchedChildSummary>([
      ["child-a", { id: "child-a", title: "Worker", needsAttention: false }],
      ["child-b", { id: "child-b", title: "Worker", needsAttention: false }],
      ["remote-id", { id: "remote-id", title: "Local Collision", needsAttention: true }],
    ]);

    const state = deriveCallbackActivityIndicator(
      [
        sub({ id: "1", callerAgentId: "root", childAgentId: "child-a" }),
        sub({ id: "2", callerAgentId: "root", childAgentId: "child-b" }),
        sub({ id: "3", callerAgentId: "root", childAgentId: "remote-id", serverId: "srv-2" }),
      ],
      { watchedChildrenById },
    );

    assert.deepEqual(state, {
      count: 3,
      tone: "running",
      childNames: ["Worker"],
    });
  });
});

describe("deriveWorkspaceActivityIndicators", () => {
  it("derives per-workspace tones and omits workspaces with only background callers", () => {
    const byWorkspace = groupSubscriptionsByWorkspace([
      sub({ id: "1", callerAgentId: "root-1", callerWorkspaceId: "ws-1", childAgentId: "c1" }),
      sub({ id: "2", callerAgentId: "root-2", callerWorkspaceId: "ws-2", childAgentId: "c2" }),
      sub({ id: "3", callerAgentId: "bg-3", callerWorkspaceId: "ws-3", childAgentId: "c3" }),
    ]);

    const watchedChildrenById = new Map<string, WatchedChildSummary>([
      ["c1", { id: "c1", title: "Build", needsAttention: false }],
      ["c2", { id: "c2", title: "Deploy", needsAttention: true }],
    ]);

    const indicators = deriveWorkspaceActivityIndicators(byWorkspace, {
      backgroundCallerIds: new Set(["bg-3"]),
      watchedChildrenById,
    });

    assert.deepEqual([...indicators.keys()], ["ws-1", "ws-2"]);
    assert.deepEqual(indicators.get("ws-1"), {
      count: 1,
      tone: "running",
      childNames: ["Build"],
    });
    assert.deepEqual(indicators.get("ws-2"), {
      count: 1,
      tone: "attention",
      childNames: ["Deploy"],
    });
    assert.equal(indicators.has("ws-3"), false);
  });
});
