import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type {
  LaterItem,
  LaterMutateResult,
  LaterMutation,
  LaterState,
  LaterStoreSnapshot,
} from "../shared/contracts.ts";
import {
  createLaterClientStore,
  type LaterClientStoreOptions,
  type LaterStoreScheduler,
} from "./later-store.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface ScheduledTask {
  readonly id: number;
  readonly delayMs: number;
  readonly runAt: number;
  readonly callback: () => void;
  cleared: boolean;
}

class FakeScheduler implements LaterStoreScheduler {
  now = 0;
  nextId = 1;
  readonly scheduledDelays: number[] = [];
  readonly tasks = new Map<number, ScheduledTask>();
  clearedCount = 0;

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.scheduledDelays.push(delayMs);
    this.tasks.set(id, {
      id,
      delayMs,
      runAt: this.now + delayMs,
      callback,
      cleared: false,
    });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    const task = this.tasks.get(id);
    if (task && !task.cleared) {
      task.cleared = true;
      this.clearedCount += 1;
      this.tasks.delete(id);
    }
  }

  pendingCount(): number {
    return this.tasks.size;
  }

  advanceBy(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextTask: ScheduledTask | null = null;
      for (const task of this.tasks.values()) {
        if (task.runAt <= target && (!nextTask || task.runAt < nextTask.runAt)) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      this.tasks.delete(nextTask.id);
      this.now = nextTask.runAt;
      nextTask.callback();
    }
    this.now = target;
  }
}

interface MockAgentRecord {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly background?: boolean;
  readonly archivedAt?: string | null;
  readonly status?: string;
}

interface MockAgentPage {
  readonly entries: readonly { readonly agent: MockAgentRecord }[];
  readonly pageInfo?: {
    readonly hasMore?: boolean;
    readonly nextCursor?: string | null;
  };
}

interface AgentObserver {
  snapshot?: (snap: MockAgentPage) => void;
  update?: (message: {
    readonly type: string;
    readonly payload:
      | { readonly kind: "remove"; readonly agentId: string }
      | { readonly kind: "upsert"; readonly agent: MockAgentRecord };
  }) => void;
  error?: (err: unknown) => void;
}

interface MockAgentSubscription {
  observer: AgentObserver | null;
  subscribeCalls: number;
  unsubscribeCalls: number;
  releaseCalls: number;
  subscribe(observer: AgentObserver): () => void;
  release(): Promise<void>;
}

function createMockAgentSubscription(options?: {
  onSubscribe?: (observer: AgentObserver, sub: MockAgentSubscription) => void;
}): MockAgentSubscription {
  const sub: MockAgentSubscription = {
    observer: null,
    subscribeCalls: 0,
    unsubscribeCalls: 0,
    releaseCalls: 0,
    subscribe(observer: AgentObserver) {
      sub.subscribeCalls += 1;
      sub.observer = observer;
      options?.onSubscribe?.(observer, sub);
      return () => {
        sub.unsubscribeCalls += 1;
      };
    },
    async release() {
      sub.releaseCalls += 1;
    },
  };
  return sub;
}

function makeAgent(
  id: string,
  workspaceId: string | null | undefined = "ws1",
  extra?: Partial<MockAgentRecord>,
): { readonly agent: MockAgentRecord } {
  return {
    agent: {
      id,
      workspaceId,
      background: false,
      archivedAt: null,
      ...extra,
    },
  };
}

function makeItem(id: string, overrides?: Partial<LaterItem>): LaterItem {
  return {
    id,
    text: `item-${id}`,
    status: "open",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastSentAt: null,
    ...overrides,
  };
}

function makeReadySnapshot(
  updatedAt: string,
  agents: Record<string, LaterItem[]> = {},
): Extract<LaterStoreSnapshot, { status: "ready" }> {
  const state: LaterState = {
    version: 1,
    agents,
    updatedAt,
  };
  return { status: "ready", state };
}

interface AgentsListCall {
  readonly options: Record<string, unknown>;
}

interface MockWatchHandle {
  readonly id: number;
  readonly signal: AbortSignal | undefined;
  readonly closed: boolean;
  readonly onClosedCalls: number;
  readonly unsubscribedCount: number;
  emit(event: LaterStoreSnapshot): void;
  close(closed?: { error?: Error }): void;
}

function createTestHarness(options?: {
  listHandler?: (call: AgentsListCall, callIndex: number) => Promise<unknown>;
  rpcHandler?: (mutation: LaterMutation) => Promise<LaterMutateResult>;
  subscribeHandler?: (callIndex: number, handle: MockWatchHandle) => void;
  storeOptions?: LaterClientStoreOptions;
  useSingleArg?: boolean;
}) {
  const scheduler = new FakeScheduler();
  const listCalls: AgentsListCall[] = [];
  const watchHandles: MockWatchHandle[] = [];
  let watchSubscribeCalls = 0;
  let watchUnsubscribed = 0;

  const client = {
    paseo: {
      agents: {
        list: (callOptions: Record<string, unknown>) => {
          const index = listCalls.length;
          const record: AgentsListCall = { options: callOptions };
          listCalls.push(record);
          if (options?.listHandler) {
            return options.listHandler(record, index);
          }
          return new Promise(() => {});
        },
      },
    },
    rpc: async (_def: unknown, input: LaterMutation) => {
      if (options?.rpcHandler) {
        return options.rpcHandler(input);
      }
      return {
        ok: true,
        data: {
          state: {
            version: 1,
            agents: {},
            updatedAt: "2026-01-01T00:00:10.000Z",
          },
        },
        error: null,
      } satisfies LaterMutateResult;
    },
    subscribe: (
      _def: unknown,
      _input: unknown,
      onEvent: (event: LaterStoreSnapshot) => void,
      subOptions?: { signal?: AbortSignal; onClosed?: (closed: { error?: Error }) => void },
    ) => {
      const callIndex = watchSubscribeCalls;
      watchSubscribeCalls += 1;
      let isClosed = false;
      let onClosedCalls = 0;
      let handleUnsubscribed = 0;

      const handle: MockWatchHandle = {
        id: callIndex,
        signal: subOptions?.signal,
        get closed() {
          return isClosed;
        },
        get onClosedCalls() {
          return onClosedCalls;
        },
        get unsubscribedCount() {
          return handleUnsubscribed;
        },
        emit(event: LaterStoreSnapshot) {
          if (isClosed) return;
          onEvent(event);
        },
        close(closed: { error?: Error } = {}) {
          if (isClosed) return;
          isClosed = true;
          onClosedCalls += 1;
          subOptions?.onClosed?.(closed);
        },
      };

      watchHandles.push(handle);
      options?.subscribeHandler?.(callIndex, handle);

      return () => {
        handleUnsubscribed += 1;
        watchUnsubscribed += 1;
      };
    },
  } as unknown as Pick<PluginClientContext, "paseo" | "rpc" | "subscribe">;

  const store = options?.useSingleArg
    ? createLaterClientStore(client)
    : createLaterClientStore(client, {
        scheduler,
        ...options?.storeOptions,
      });

  let emitCount = 0;
  const unsub = store.subscribe(() => {
    emitCount += 1;
  });

  const latestWatch = (): MockWatchHandle => {
    const handle = watchHandles.at(-1);
    assert.ok(handle, "later.watch handle should be registered");
    return handle;
  };

  return {
    store,
    scheduler,
    listCalls,
    watchHandles,
    latestWatch,
    getWatchSubscribeCalls: () => watchSubscribeCalls,
    getEmitCount: () => emitCount,
    resetEmitCount: () => {
      emitCount = 0;
    },
    emitWatch: (event: LaterStoreSnapshot) => {
      latestWatch().emit(event);
    },
    emitWatchClosed: (closed: { error?: Error } = {}) => {
      latestWatch().close(closed);
    },
    getWatchSignal: () => latestWatch().signal,
    getWatchUnsubscribed: () => watchUnsubscribed,
    dispose: () => {
      unsub();
      store.dispose();
    },
  };
}

describe("createLaterClientStore", () => {
  it("accepts default single-argument construction", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      useSingleArg: true,
      listHandler: async () => ({ subscription: sub }),
    });

    await flushMicrotasks();

    assert.equal(harness.listCalls.length, 1);
    assert.deepEqual(
      {
        subscribe: harness.listCalls[0]!.options.subscribe,
        scope: harness.listCalls[0]!.options.scope,
        page: harness.listCalls[0]!.options.page,
      },
      {
        subscribe: {},
        scope: "active",
        page: { limit: 200 },
      },
    );
    assert.ok(harness.listCalls[0]!.options.signal instanceof AbortSignal);
    assert.equal(sub.subscribeCalls, 1);

    harness.dispose();
    assert.equal(sub.unsubscribeCalls, 1);
    assert.equal(sub.releaseCalls, 1);
    assert.equal(harness.getWatchUnsubscribed(), 1);
    assert.equal(harness.getWatchSignal()?.aborted, true);
  });

  it("filters background, archived, and workspace-less agents from snapshot and updates", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async () => ({ subscription: sub }),
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [
        makeAgent("a-valid", "ws1"),
        makeAgent("a-bg", "ws1", { background: true }),
        makeAgent("a-archived", "ws1", { archivedAt: "2026-01-01T00:00:00.000Z" }),
        makeAgent("a-no-ws", null),
        makeAgent("a-empty-ws", ""),
      ],
      pageInfo: { hasMore: false },
    });

    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a-valid"]);

    // Live upsert turning an active agent into archived removes it
    sub.observer?.update?.({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: { id: "a-valid", workspaceId: "ws1", archivedAt: "2026-01-02T00:00:00.000Z" },
      },
    });
    assert.equal(harness.store.getSnapshot().activeAgents.size, 0);

    harness.dispose();
  });

  it("performs multi-page mark-and-sweep without flickering existing agents and sweeps removed ones at end", async () => {
    const sub = createMockAgentSubscription();
    const page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return page2.promise;
      },
    });
    await flushMicrotasks();

    // Initial state has a1, a2, a3
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1"), makeAgent("a2", "ws1"), makeAgent("a3", "ws1")],
      pageInfo: { hasMore: false },
    });
    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a1", "a2", "a3"]);

    // Reconnect snapshot page 1 only has a1, with page 2 pending
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "cursor-2" },
    });

    // Zero flicker: a2 and a3 remain present until pagination finishes
    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a1", "a2", "a3"]);
    assert.equal(harness.listCalls.length, 2);
    assert.deepEqual(
      {
        scope: harness.listCalls[1]!.options.scope,
        page: harness.listCalls[1]!.options.page,
      },
      {
        scope: "active",
        page: { limit: 200, cursor: "cursor-2" },
      },
    );
    assert.equal("subscribe" in harness.listCalls[1]!.options, false);

    // Page 2 finishes with a2 and hasMore: false -> a3 is swept
    page2.resolve({
      entries: [makeAgent("a2", "ws2")],
      pageInfo: { hasMore: false },
    });
    await flushMicrotasks();

    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a1", "a2"]);
    assert.equal(harness.store.getSnapshot().activeAgents.get("a2")?.workspaceId, "ws2");

    harness.dispose();
  });

  it("skips sweep when remaining page fetch fails", async () => {
    const sub = createMockAgentSubscription();
    const page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return page2.promise;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1"), makeAgent("a-old", "ws1")],
      pageInfo: { hasMore: false },
    });

    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });

    page2.reject(new Error("network timeout"));
    await flushMicrotasks();

    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a1", "a-old"]);
    harness.dispose();
  });

  it("skips sweep when reaching 10-page cap with hasMore still true", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        // index 1..9 correspond to pages 2..10
        const pageNum = index + 1;
        return {
          entries: [makeAgent(`p${pageNum}`, "ws1")],
          pageInfo: { hasMore: true, nextCursor: `c${pageNum + 1}` },
        } satisfies MockAgentPage;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("legacy-agent", "ws1")],
      pageInfo: { hasMore: false },
    });

    sub.observer?.snapshot?.({
      entries: [makeAgent("p1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });
    await flushMicrotasks(20);

    // 1 initial subscribe call + 9 paginated calls = 10 total pages (no 11th page)
    assert.equal(harness.listCalls.length, 10);
    assert.equal(harness.store.getSnapshot().activeAgents.has("legacy-agent"), true);
    assert.equal(harness.store.getSnapshot().activeAgents.has("p10"), true);

    harness.dispose();
  });

  it("sweeps stale agents when the 10th page completes with hasMore: false", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        const pageNum = index + 1;
        const isLast = pageNum === 10;
        return {
          entries: [makeAgent(`p${pageNum}`, "ws1")],
          pageInfo: isLast
            ? { hasMore: false }
            : { hasMore: true, nextCursor: `c${pageNum + 1}` },
        } satisfies MockAgentPage;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("stale-agent", "ws1")],
      pageInfo: { hasMore: false },
    });

    sub.observer?.snapshot?.({
      entries: [makeAgent("p1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });
    await flushMicrotasks(20);

    assert.equal(harness.listCalls.length, 10);
    assert.equal(harness.store.getSnapshot().activeAgents.has("stale-agent"), false);
    assert.equal(harness.store.getSnapshot().activeAgents.has("p10"), true);

    harness.dispose();
  });

  it("skips sweep when hasMore is true but nextCursor is missing, empty, or identical", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        // Page 2 returns same cursor as request ("c2") with hasMore: true
        return {
          entries: [makeAgent("a2", "ws1")],
          pageInfo: { hasMore: true, nextCursor: "c2" },
        } satisfies MockAgentPage;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1"), makeAgent("a-keep", "ws1")],
      pageInfo: { hasMore: false },
    });

    // Case 1: snapshot hasMore: true with missing cursor -> no page fetch, no sweep
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true },
    });
    assert.equal(harness.listCalls.length, 1);
    assert.equal(harness.store.getSnapshot().activeAgents.has("a-keep"), true);

    // Case 2: snapshot hasMore: true with whitespace cursor -> no page fetch, no sweep
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "   " },
    });
    assert.equal(harness.listCalls.length, 1);
    assert.equal(harness.store.getSnapshot().activeAgents.has("a-keep"), true);

    // Case 3: page 2 returns identical cursor "c2" with hasMore: true -> stops loop, no sweep
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });
    await flushMicrotasks(10);

    assert.equal(harness.listCalls.length, 2);
    assert.equal(harness.store.getSnapshot().activeAgents.has("a-keep"), true);
    assert.equal(harness.store.getSnapshot().activeAgents.has("a2"), true);

    harness.dispose();
  });

  it("blocks stale page backfill after live remove and protects live upsert and registerDiscoveredAgent from sweep", async () => {
    const sub = createMockAgentSubscription();
    const page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return page2.promise;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [
        makeAgent("a1", "ws1"),
        makeAgent("a-removed", "ws1"),
        makeAgent("a-existing-discovered", "ws1"),
        makeAgent("a-stale", "ws1"),
      ],
      pageInfo: { hasMore: false },
    });

    // Start new multi-page epoch
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });

    // Live remove during pagination
    sub.observer?.update?.({
      type: "agent_update",
      payload: { kind: "remove", agentId: "a-removed" },
    });
    assert.equal(harness.store.getSnapshot().activeAgents.has("a-removed"), false);

    // Live upsert during pagination
    sub.observer?.update?.({
      type: "agent_update",
      payload: { kind: "upsert", agent: { id: "a-live-upserted", workspaceId: "ws1" } },
    });

    // registerDiscoveredAgent during pagination (both brand-new and already-tracked)
    harness.store.registerDiscoveredAgent("a-new-discovered", "ws2");
    harness.store.registerDiscoveredAgent("a-existing-discovered", "ws1");

    // Page 2 arrives containing stale a-removed and finishing pagination
    page2.resolve({
      entries: [makeAgent("a-removed", "ws1"), makeAgent("a2", "ws1")],
      pageInfo: { hasMore: false },
    });
    await flushMicrotasks();

    const keys = [...harness.store.getSnapshot().activeAgents.keys()].sort();
    assert.deepEqual(keys, [
      "a-existing-discovered",
      "a-live-upserted",
      "a-new-discovered",
      "a1",
      "a2",
    ]);

    harness.dispose();
  });

  it("discards stale pagination responses from an earlier syncEpoch", async () => {
    const sub = createMockAgentSubscription();
    const epoch1Page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return epoch1Page2.promise;
      },
    });
    await flushMicrotasks();

    // Epoch 1 starts pagination
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });

    // Epoch 2 arrives and completes cleanly
    sub.observer?.snapshot?.({
      entries: [makeAgent("a2", "ws1")],
      pageInfo: { hasMore: false },
    });
    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a2"]);

    // Late Epoch 1 page 2 resolves and must be ignored completely
    epoch1Page2.resolve({
      entries: [makeAgent("a-old-epoch", "ws1")],
      pageInfo: { hasMore: false },
    });
    await flushMicrotasks();

    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a2"]);
    harness.dispose();
  });

  it("retries cold-start agents.list failures with bounded exponential backoff and resets after success", async () => {
    const subs: MockAgentSubscription[] = [];
    let attempt = 0;
    const harness = createTestHarness({
      // Empty retryDelaysMs should fall back to defaults [1000, 2000, 4000, 8000, 15000, 30000]
      storeOptions: { retryDelaysMs: [] },
      listHandler: async () => {
        attempt += 1;
        if (attempt <= 7) {
          throw new Error(`cold-start failure ${attempt}`);
        }
        const sub = createMockAgentSubscription();
        subs.push(sub);
        return { subscription: sub };
      },
    });

    const expectedDelays = [1000, 2000, 4000, 8000, 15000, 30000, 30000];
    for (const delay of expectedDelays) {
      await flushMicrotasks();
      assert.equal(harness.scheduler.scheduledDelays.at(-1), delay);
      harness.scheduler.advanceBy(delay);
    }
    await flushMicrotasks();

    assert.deepEqual(harness.scheduler.scheduledDelays, expectedDelays);
    assert.equal(subs.length, 1);
    assert.equal(harness.scheduler.pendingCount(), 0);

    // After a successful connection, a subsequent error resets backoff to 1000ms
    subs[0]!.observer?.error?.(new Error("reconnect lost"));
    assert.equal(subs[0]!.unsubscribeCalls, 1);
    assert.equal(subs[0]!.releaseCalls, 1);
    assert.equal(harness.scheduler.scheduledDelays.at(-1), 1000);

    harness.scheduler.advanceBy(1000);
    await flushMicrotasks();
    assert.equal(subs.length, 2);

    harness.dispose();
  });

  it("does not deadlock when subscription.subscribe throws synchronously or invokes error synchronously", async () => {
    const subs: MockAgentSubscription[] = [];
    let call = 0;
    const harness = createTestHarness({
      listHandler: async () => {
        call += 1;
        if (call === 1) {
          const throwingSub = createMockAgentSubscription({
            onSubscribe: () => {
              throw new Error("sync subscribe boom");
            },
          });
          subs.push(throwingSub);
          return { subscription: throwingSub };
        }
        if (call === 2) {
          const syncErrorSub = createMockAgentSubscription({
            onSubscribe: (observer) => {
              observer.error?.(new Error("sync observer error"));
            },
          });
          subs.push(syncErrorSub);
          return { subscription: syncErrorSub };
        }
        const healthySub = createMockAgentSubscription();
        subs.push(healthySub);
        return { subscription: healthySub };
      },
    });

    // Attempt 1: sync throw -> releases handle and schedules 1000ms retry
    await flushMicrotasks();
    assert.equal(subs.length, 1);
    assert.equal(subs[0]!.releaseCalls, 1);
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000]);

    // Attempt 2: sync observer.error -> releases handle, cleans up returned unsub, backs off to 2000ms
    harness.scheduler.advanceBy(1000);
    await flushMicrotasks();
    assert.equal(subs.length, 2);
    assert.equal(subs[1]!.releaseCalls, 1);
    assert.equal(subs[1]!.unsubscribeCalls, 1);
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000, 2000]);

    // Attempt 3: succeeds and receives snapshots normally
    harness.scheduler.advanceBy(2000);
    await flushMicrotasks();
    assert.equal(subs.length, 3);
    subs[2]!.observer?.snapshot?.({
      entries: [makeAgent("a-recovered", "ws1")],
      pageInfo: { hasMore: false },
    });
    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()], ["a-recovered"]);

    harness.dispose();
  });

  it("enforces connectInFlight single-flight lock and triggers early retry on later.watch event", async () => {
    const firstConnect = createDeferred<{ subscription: MockAgentSubscription }>();
    const secondConnect = createDeferred<{ subscription: MockAgentSubscription }>();
    let call = 0;
    const harness = createTestHarness({
      listHandler: () => {
        call += 1;
        return call === 1 ? firstConnect.promise : secondConnect.promise;
      },
    });

    assert.equal(harness.listCalls.length, 1);

    // While firstConnect is in flight, later.watch events must not spawn concurrent connects
    harness.emitWatch(makeReadySnapshot("2026-01-01T00:00:01.000Z"));
    harness.emitWatch(makeReadySnapshot("2026-01-01T00:00:02.000Z"));
    assert.equal(harness.listCalls.length, 1);

    // First connect fails -> schedules 1000ms retry timer
    firstConnect.reject(new Error("daemon starting"));
    await flushMicrotasks();
    assert.equal(harness.scheduler.pendingCount(), 1);
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000]);

    // later.watch event arrives while waiting on backoff -> cancels timer and retries immediately
    harness.emitWatch(makeReadySnapshot("2026-01-01T00:00:03.000Z"));
    assert.equal(harness.scheduler.pendingCount(), 0);
    assert.equal(harness.scheduler.clearedCount, 1);
    assert.equal(harness.listCalls.length, 2);

    const sub = createMockAgentSubscription();
    secondConnect.resolve({ subscription: sub });
    await flushMicrotasks();
    assert.equal(sub.subscribeCalls, 1);

    harness.dispose();
  });

  it("cancels retry timers, aborts signal, and releases late-resolving subscriptions on dispose", async () => {
    // Case A: dispose while backoff timer is pending
    const harnessA = createTestHarness({
      listHandler: async () => {
        throw new Error("offline");
      },
    });
    await flushMicrotasks();
    assert.equal(harnessA.scheduler.pendingCount(), 1);

    harnessA.dispose();
    assert.equal(harnessA.scheduler.pendingCount(), 0);
    assert.equal(harnessA.getWatchSignal()?.aborted, true);
    harnessA.scheduler.advanceBy(60_000);
    await flushMicrotasks();
    assert.equal(harnessA.listCalls.length, 1);

    // Case B: dispose while agents.list is still in flight, then late resolve releases subscription
    const pendingConnect = createDeferred<{ subscription: MockAgentSubscription }>();
    const harnessB = createTestHarness({
      listHandler: () => pendingConnect.promise,
    });
    harnessB.dispose();

    const lateSub = createMockAgentSubscription();
    pendingConnect.resolve({ subscription: lateSub });
    await flushMicrotasks();

    assert.equal(lateSub.subscribeCalls, 0);
    assert.equal(lateSub.releaseCalls, 1);
  });

  it("handles later.watch onClosed errors, out-of-order/equal updatedAt, corrupted recovery, and mutate semantics", async () => {
    let nextRpcResult: LaterMutateResult = {
      ok: true,
      data: {
        itemId: "li_1",
        state: {
          version: 1,
          agents: { a1: [makeItem("li_1", { text: "from rpc" })] },
          updatedAt: "2026-01-01T00:00:05.000Z",
        },
      },
      error: null,
    };

    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async () => ({ subscription: sub }),
      rpcHandler: async () => nextRpcResult,
    });
    await flushMicrotasks();

    // 1. Initial ready snapshot accepted
    harness.resetEmitCount();
    harness.emitWatch(
      makeReadySnapshot("2026-01-01T00:00:02.000Z", {
        a1: [makeItem("li_0", { status: "open" }), makeItem("li_d", { status: "done" })],
      }),
    );
    assert.equal(harness.store.getSnapshot().initialized, true);
    assert.equal(harness.store.getOpenCount("a1"), 1);
    assert.equal(harness.store.getOpenItems("a1").length, 1);
    assert.equal(harness.store.getDoneItems("a1").length, 1);
    assert.equal(harness.getEmitCount(), 1);

    // 2. Equal, older, and invalid updatedAt snapshots are skipped with zero emit when subscriptionError === null
    harness.resetEmitCount();
    harness.emitWatch(makeReadySnapshot("2026-01-01T00:00:02.000Z", {}));
    harness.emitWatch(makeReadySnapshot("2026-01-01T00:00:01.000Z", {}));
    harness.emitWatch(makeReadySnapshot("not-a-valid-date", {}));
    assert.equal(harness.getEmitCount(), 0);
    assert.equal(harness.store.getOpenCount("a1"), 1);

    // 3. onClosed with explicit error closes handle #0 permanently and schedules reconnect
    const firstHandle = harness.watchHandles[0]!;
    firstHandle.close({ error: new Error("stream dropped") });
    assert.equal(harness.store.getSnapshot().subscriptionError, "stream dropped");
    assert.equal(firstHandle.closed, true);
    assert.equal(firstHandle.unsubscribedCount, 1);
    assert.equal(harness.getEmitCount(), 1);
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000]);

    // Events pushed to the closed old handle are ignored and cannot clear subscriptionError
    harness.resetEmitCount();
    firstHandle.emit(makeReadySnapshot("2026-01-01T00:00:09.000Z", {}));
    assert.equal(harness.getEmitCount(), 0);
    assert.equal(harness.store.getSnapshot().subscriptionError, "stream dropped");

    // 4. mutate() updates ready state when newer, but does NOT clear subscriptionError
    const mutateRes = await harness.store.mutate({
      type: "add",
      agentId: "a1",
      text: "from rpc",
    });
    assert.equal(mutateRes.itemId, "li_1");
    assert.equal(harness.store.getOpenItems("a1")[0]?.id, "li_1");
    assert.equal(harness.store.getSnapshot().subscriptionError, "stream dropped");

    // 5. Advancing backoff creates handle #1; equal/older ready snapshot on handle #1 clears error only (no state rollback)
    harness.scheduler.advanceBy(1000);
    assert.equal(harness.watchHandles.length, 2);
    const secondHandle = harness.watchHandles[1]!;
    harness.resetEmitCount();
    secondHandle.emit(makeReadySnapshot("2026-01-01T00:00:03.000Z", {}));
    assert.equal(harness.getEmitCount(), 1);
    assert.equal(harness.store.getSnapshot().subscriptionError, null);
    assert.equal(harness.store.getOpenItems("a1")[0]?.id, "li_1");

    // 6. mutate() failure rejects and leaves state unchanged
    nextRpcResult = { ok: false, data: null, error: "store is locked" };
    await assert.rejects(
      () => harness.store.mutate({ type: "clearDone", agentId: "a1" }),
      /store is locked/,
    );
    assert.equal(harness.store.getOpenItems("a1")[0]?.id, "li_1");

    // 7. Corrupted snapshot switches state and clears open/done selectors; ready snapshot recovers even with older timestamp
    secondHandle.emit({
      status: "corrupted",
      error: "invalid JSON",
      filePath: "/tmp/later.json",
    });
    assert.equal(harness.store.getSnapshot().storeSnapshot.status, "corrupted");
    assert.equal(harness.store.getOpenCount("a1"), 0);
    assert.deepEqual(harness.store.getOpenItems("a1"), []);
    assert.deepEqual(harness.store.getDoneItems("a1"), []);

    secondHandle.emit(makeReadySnapshot("2026-01-01T00:00:00.000Z", {}));
    assert.equal(harness.store.getSnapshot().storeSnapshot.status, "ready");

    // 8. Valid updatedAt can recover from an unparseable current updatedAt
    secondHandle.emit({
      status: "corrupted",
      error: "reset",
      filePath: "/tmp/later.json",
    });
    secondHandle.emit(makeReadySnapshot("unparseable-current", {}));
    assert.equal(harness.store.getSnapshot().storeSnapshot.status, "ready");
    harness.resetEmitCount();
    secondHandle.emit(
      makeReadySnapshot("2026-01-01T00:00:01.000Z", { a1: [makeItem("li_recovered")] }),
    );
    assert.equal(harness.getEmitCount(), 1);
    assert.equal(harness.store.getOpenItems("a1")[0]?.id, "li_recovered");

    harness.dispose();
  });

  it("reconnects later.watch with bounded backoff after error close, clean close, sync throw, and sync close, and cleans up on dispose", async () => {
    const sub = createMockAgentSubscription();
    const harness = createTestHarness({
      listHandler: async () => ({ subscription: sub }),
      storeOptions: { retryDelaysMs: [1000, 2000, 4000] },
      subscribeHandler: (callIndex, handle) => {
        if (callIndex === 2) {
          throw new Error("sync watch subscribe failed");
        }
        if (callIndex === 3) {
          handle.close({ error: new Error("") });
        }
      },
    });
    await flushMicrotasks();

    assert.equal(harness.getWatchSubscribeCalls(), 1);
    assert.equal(harness.watchHandles.length, 1);

    // 1. Clean close (no error) sets default subscriptionError, releases handle #0, and schedules 1000ms retry
    const h0 = harness.watchHandles[0]!;
    h0.close({});
    // Duplicate close on already-closed handle is ignored
    h0.close({ error: new Error("duplicate close") });
    assert.equal(h0.onClosedCalls, 1);
    assert.equal(h0.unsubscribedCount, 1);
    assert.equal(harness.store.getSnapshot().subscriptionError, "later.watch subscription closed");
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000]);

    // 2. Retry #1 creates handle #1 with an isolated per-attempt AbortSignal; old attempt signal is aborted
    harness.scheduler.advanceBy(1000);
    assert.equal(harness.watchHandles.length, 2);
    const h1 = harness.watchHandles[1]!;
    assert.ok(h0.signal, "attempt 0 should receive an AbortSignal");
    assert.ok(h1.signal, "attempt 1 should receive an AbortSignal");
    assert.notEqual(h0.signal, h1.signal);
    assert.equal(h0.signal.aborted, true);
    assert.equal(h1.signal.aborted, false);
    h1.close({ error: new Error("daemon restarted") });
    assert.equal(h1.unsubscribedCount, 1);
    assert.equal(h1.signal.aborted, true);
    assert.equal(harness.store.getSnapshot().subscriptionError, "daemon restarted");
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000, 2000]);

    // 3. Retry #2 (callIndex 2) throws synchronously -> records error and backs off to 4000ms
    harness.scheduler.advanceBy(2000);
    assert.equal(harness.getWatchSubscribeCalls(), 3);
    assert.equal(harness.store.getSnapshot().subscriptionError, "sync watch subscribe failed");
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000, 2000, 4000]);

    // 4. Retry #3 (callIndex 3) closes synchronously with empty-message error -> falls back to default message, cleans up returned handle, caps at 4000ms
    harness.scheduler.advanceBy(4000);
    assert.equal(harness.getWatchSubscribeCalls(), 4);
    assert.equal(harness.watchHandles[3]!.unsubscribedCount, 1);
    assert.equal(harness.store.getSnapshot().subscriptionError, "later.watch subscription closed");
    assert.deepEqual(harness.scheduler.scheduledDelays, [1000, 2000, 4000, 4000]);

    // 5. Retry #4 (callIndex 4) succeeds; receiving an event clears subscriptionError and resets backoff to 1000ms
    harness.scheduler.advanceBy(4000);
    assert.equal(harness.getWatchSubscribeCalls(), 5);
    const h4 = harness.watchHandles[4]!;
    h4.emit(
      makeReadySnapshot("2026-01-01T00:00:10.000Z", {
        a1: [makeItem("li_synced")],
      }),
    );
    assert.equal(harness.store.getSnapshot().subscriptionError, null);
    assert.equal(harness.store.getOpenItems("a1")[0]?.id, "li_synced");

    // Closing h4 now schedules 1000ms (backoff was reset)
    h4.close({ error: new Error("dropped again") });
    assert.equal(h4.unsubscribedCount, 1);
    assert.equal(harness.scheduler.scheduledDelays.at(-1), 1000);
    assert.equal(harness.scheduler.pendingCount(), 1);

    // 6. dispose() cancels pending watch reconnect timer so advancing does not resubscribe
    harness.dispose();
    assert.equal(harness.scheduler.pendingCount(), 0);
    harness.scheduler.advanceBy(60_000);
    assert.equal(harness.getWatchSubscribeCalls(), 5);

    // 7. dispose() while a watch handle is active releases that current handle and aborts its signal
    const activeHarness = createTestHarness({
      listHandler: async () => ({ subscription: createMockAgentSubscription() }),
    });
    await flushMicrotasks();
    activeHarness.watchHandles[0]!.close({});
    activeHarness.scheduler.advanceBy(1000);
    assert.equal(activeHarness.watchHandles.length, 2);
    const currentHandle = activeHarness.watchHandles[1]!;
    assert.equal(currentHandle.unsubscribedCount, 0);
    assert.equal(currentHandle.signal?.aborted, false);

    activeHarness.dispose();
    assert.equal(currentHandle.unsubscribedCount, 1);
    assert.equal(currentHandle.signal?.aborted, true);
  });

  it("blocks stale page backfill after live upsert archives or untracks an agent during pagination", async () => {
    const sub = createMockAgentSubscription();
    const page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return page2.promise;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1"), makeAgent("a-archived-mid-page", "ws1")],
      pageInfo: { hasMore: false },
    });
    assert.deepEqual(
      [...harness.store.getSnapshot().activeAgents.keys()].sort(),
      ["a-archived-mid-page", "a1"],
    );

    // Start new multi-page epoch
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });

    // Live upsert archives a-archived-mid-page before page 2 returns
    sub.observer?.update?.({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: {
          id: "a-archived-mid-page",
          workspaceId: "ws1",
          archivedAt: "2026-01-02T00:00:00.000Z",
        },
      },
    });
    assert.equal(harness.store.getSnapshot().activeAgents.has("a-archived-mid-page"), false);

    // Late page 2 still contains the pre-archive active snapshot of a-archived-mid-page
    page2.resolve({
      entries: [makeAgent("a-archived-mid-page", "ws1"), makeAgent("a2", "ws1")],
      pageInfo: { hasMore: false },
    });
    await flushMicrotasks();

    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()].sort(), ["a1", "a2"]);
    harness.dispose();
  });

  it("avoids redundant emits on no-op agent_update events while preserving epoch tracking", async () => {
    const sub = createMockAgentSubscription();
    const page2 = createDeferred<MockAgentPage>();
    const harness = createTestHarness({
      listHandler: async (_call, index) => {
        if (index === 0) return { subscription: sub };
        return page2.promise;
      },
    });
    await flushMicrotasks();

    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1"), makeAgent("a2", "ws1")],
      pageInfo: { hasMore: false },
    });

    // Start new epoch where page 1 only has a1
    sub.observer?.snapshot?.({
      entries: [makeAgent("a1", "ws1")],
      pageInfo: { hasMore: true, nextCursor: "c2" },
    });

    const agentsRefBefore = harness.store.getSnapshot().activeAgents;
    harness.resetEmitCount();

    // No-op upsert for already-tracked a2 (e.g., status change only) -> zero emit, same Map reference, still marked seenInEpoch
    sub.observer?.update?.({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: { id: "a2", workspaceId: "ws1", status: "running" },
      },
    });
    // No-op remove for untracked agent a3 -> zero emit, same Map reference, still marked removedInEpoch
    sub.observer?.update?.({
      type: "agent_update",
      payload: { kind: "remove", agentId: "a3" },
    });
    // No-op upsert for untracked background agent -> zero emit, same Map reference
    sub.observer?.update?.({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: { id: "a-bg", workspaceId: "ws1", background: true },
      },
    });

    assert.equal(harness.getEmitCount(), 0);
    assert.equal(harness.store.getSnapshot().activeAgents, agentsRefBefore);

    // Page 2 arrives with a3 (which was removed while untracked) and omits a2 (which was no-op upserted)
    page2.resolve({
      entries: [makeAgent("a3", "ws1")],
      pageInfo: { hasMore: false },
    });
    await flushMicrotasks();

    // a2 survives sweep because no-op upsert recorded seenInEpoch; a3 is blocked because no-op remove recorded removedInEpoch
    assert.deepEqual([...harness.store.getSnapshot().activeAgents.keys()].sort(), ["a1", "a2"]);

    harness.dispose();
  });
});
