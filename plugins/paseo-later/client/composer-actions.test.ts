import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginComposerFocusOptions } from "@getpaseo/plugin/client";
import type { LaterItem, LaterMutateData, LaterMutation } from "../shared/contracts.ts";
import {
  DIRECT_SEND_BUSY_MESSAGE,
  createDirectSendLock,
  isAgentIdleReady,
  parkCurrentDraft,
  sendLaterItem,
  stageToComposer,
  type AgentIdleState,
  type ComposerActionNotifyVariant,
  type ComposerSnapshot,
  type DirectSendOptions,
} from "./composer-actions.ts";

interface SetPromptCall {
  readonly snapshotIndex: number;
  readonly text: string;
}

interface FocusCall {
  readonly snapshotIndex: number;
  readonly options: PluginComposerFocusOptions | undefined;
}

interface MockComposerHarness {
  getComposer(): ComposerSnapshot | undefined;
  setCurrentPrompt(text: string): void;
  getCurrentPrompt(): string;
  setMounted(mounted: boolean): void;
  readonly snapshots: ComposerSnapshot[];
  readonly setPromptCalls: SetPromptCall[];
  readonly focusCalls: FocusCall[];
  readonly events: string[];
}

function createMockComposerHarness(options?: {
  initialPrompt?: string;
  mounted?: boolean;
  focusImpl?: (options?: PluginComposerFocusOptions) => Promise<void>;
}): MockComposerHarness {
  let currentPrompt = options?.initialPrompt ?? "";
  let mounted = options?.mounted ?? true;
  const snapshots: ComposerSnapshot[] = [];
  const setPromptCalls: SetPromptCall[] = [];
  const focusCalls: FocusCall[] = [];
  const events: string[] = [];

  return {
    getComposer(): ComposerSnapshot | undefined {
      if (!mounted) return undefined;
      const snapshotIndex = snapshots.length;
      const snapshot: ComposerSnapshot = Object.freeze({
        prompt: currentPrompt,
        setPrompt(text: string) {
          currentPrompt = text;
          setPromptCalls.push({ snapshotIndex, text });
          events.push(`setPrompt:${snapshotIndex}`);
        },
        focus(focusOptions?: PluginComposerFocusOptions) {
          focusCalls.push({ snapshotIndex, options: focusOptions });
          events.push(`focus:${snapshotIndex}`);
          if (options?.focusImpl) {
            return options.focusImpl(focusOptions);
          }
          return Promise.resolve();
        },
      });
      snapshots.push(snapshot);
      return snapshot;
    },
    setCurrentPrompt(text: string) {
      currentPrompt = text;
    },
    getCurrentPrompt() {
      return currentPrompt;
    },
    setMounted(value: boolean) {
      mounted = value;
    },
    snapshots,
    setPromptCalls,
    focusCalls,
    events,
  };
}

function makeMutateData(itemId?: string): LaterMutateData {
  return {
    state: {
      version: 1,
      agents: {},
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    itemId,
  };
}

function makeItem(text: string): LaterItem {
  return Object.freeze({
    id: "item-1",
    text,
    status: "open",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastSentAt: null,
  });
}

describe("parkCurrentDraft", () => {
  it("returns empty without mutating or clearing when composer is unavailable or whitespace-only", async () => {
    const mutations: LaterMutation[] = [];
    const mutate = async (mutation: LaterMutation): Promise<LaterMutateData> => {
      mutations.push(mutation);
      return makeMutateData("item-1");
    };

    const unmounted = createMockComposerHarness({ mounted: false });
    const unmountedResult = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => unmounted.getComposer(),
      mutate,
    });
    assert.deepEqual(unmountedResult, { status: "empty" });
    assert.equal(mutations.length, 0);
    assert.equal(unmounted.setPromptCalls.length, 0);

    const blank = createMockComposerHarness({ initialPrompt: "   \n\t  " });
    const blankResult = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => blank.getComposer(),
      mutate,
    });
    assert.deepEqual(blankResult, { status: "empty" });
    assert.equal(mutations.length, 0);
    assert.equal(blank.setPromptCalls.length, 0);
    assert.equal(blank.getCurrentPrompt(), "   \n\t  ");
  });

  it("trims text, sends idempotencyKey, re-reads fresh snapshot, and clears via latest snapshot", async () => {
    const harness = createMockComposerHarness({ initialPrompt: "  check timeout bug \n" });
    const mutations: LaterMutation[] = [];

    const result = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => harness.getComposer(),
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData("item-42");
      },
    });

    assert.deepEqual(result, {
      status: "parked",
      itemId: "item-42",
      cleared: true,
      text: "check timeout bug",
    });

    assert.equal(mutations.length, 1);
    const addMutation = mutations[0]!;
    assert.equal(addMutation.type, "add");
    assert.equal(addMutation.agentId, "agent-1");
    assert.equal(addMutation.text, "check timeout bug");
    assert.equal(typeof addMutation.idempotencyKey, "string");
    assert.ok((addMutation.idempotencyKey ?? "").length > 0);

    // Must have called getComposer() twice and cleared via the latest snapshot (index 1)
    assert.equal(harness.snapshots.length, 2);
    assert.notEqual(harness.snapshots[0], harness.snapshots[1]);
    assert.deepEqual(harness.setPromptCalls, [{ snapshotIndex: 1, text: "" }]);
    assert.equal(harness.getCurrentPrompt(), "");

    // Explicit idempotencyKey passthrough
    harness.setCurrentPrompt("follow-up task");
    const explicitMutations: LaterMutation[] = [];
    await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => harness.getComposer(),
      idempotencyKey: "custom-key-123",
      mutate: async (mutation) => {
        explicitMutations.push(mutation);
        return makeMutateData("item-43");
      },
    });
    assert.equal(explicitMutations.length, 1);
    assert.equal(explicitMutations[0]!.type, "add");
    if (explicitMutations[0]!.type === "add") {
      assert.equal(explicitMutations[0]!.idempotencyKey, "custom-key-123");
    }
  });

  it("does not clear composer when user edits prompt during RPC (even adding a single space)", async () => {
    const harness = createMockComposerHarness({ initialPrompt: "initial draft" });

    const result = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => harness.getComposer(),
      mutate: async () => {
        // User types a single trailing space while RPC is in flight
        harness.setCurrentPrompt("initial draft ");
        return makeMutateData("item-99");
      },
    });

    assert.deepEqual(result, {
      status: "parked",
      itemId: "item-99",
      cleared: false,
      text: "initial draft",
    });
    assert.equal(harness.snapshots.length, 2);
    assert.equal(harness.snapshots[0]!.prompt, "initial draft");
    assert.equal(harness.snapshots[1]!.prompt, "initial draft ");
    assert.equal(harness.setPromptCalls.length, 0);
    assert.equal(harness.getCurrentPrompt(), "initial draft ");

    // Also verify when user replaces text with completely different content
    const harness2 = createMockComposerHarness({ initialPrompt: "old draft" });
    const result2 = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => harness2.getComposer(),
      mutate: async () => {
        harness2.setCurrentPrompt("new draft typed during rpc");
        return makeMutateData("item-100");
      },
    });
    assert.equal(result2.status, "parked");
    if (result2.status === "parked") {
      assert.equal(result2.cleared, false);
    }
    assert.equal(harness2.setPromptCalls.length, 0);
    assert.equal(harness2.getCurrentPrompt(), "new draft typed during rpc");
  });

  it("returns cleared: false without throwing when composer unmounts during RPC", async () => {
    const harness = createMockComposerHarness({ initialPrompt: "draft before unmount" });

    const result = await parkCurrentDraft({
      agentId: "agent-1",
      getComposer: () => harness.getComposer(),
      mutate: async () => {
        harness.setMounted(false);
        return makeMutateData("item-7");
      },
    });

    assert.deepEqual(result, {
      status: "parked",
      itemId: "item-7",
      cleared: false,
      text: "draft before unmount",
    });
    assert.equal(harness.snapshots.length, 1);
    assert.equal(harness.setPromptCalls.length, 0);
  });

  it("rethrows RPC error and never clears composer", async () => {
    const harness = createMockComposerHarness({ initialPrompt: "keep this draft" });
    const boom = new Error("rpc failed");

    await assert.rejects(
      () =>
        parkCurrentDraft({
          agentId: "agent-1",
          getComposer: () => harness.getComposer(),
          mutate: async () => {
            throw boom;
          },
        }),
      (err) => err === boom,
    );

    assert.equal(harness.setPromptCalls.length, 0);
    assert.equal(harness.getCurrentPrompt(), "keep this draft");
  });
});

describe("stageToComposer", () => {
  it("replaces empty or whitespace-only composer, closes before focus, does not notify or mutate item", async () => {
    for (const initialPrompt of ["", "   \n"]) {
      const harness = createMockComposerHarness({ initialPrompt });
      const item = makeItem("review PR #42");
      const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
      const copied: string[] = [];

      const result = await stageToComposer({
        item,
        getComposer: () => harness.getComposer(),
        close: () => {
          harness.events.push("close");
        },
        copyText: async (text) => {
          copied.push(text);
        },
        notify: (message, variant) => {
          notifications.push({ message, variant });
        },
      });

      assert.deepEqual(result, {
        outcome: "replaced",
        nextPrompt: "review PR #42",
      });
      assert.equal(harness.getCurrentPrompt(), "review PR #42");
      assert.equal(notifications.length, 0);
      assert.equal(copied.length, 0);
      assert.equal(item.status, "open");
      assert.deepEqual(harness.events, ["setPrompt:0", "close", "focus:0"]);
      assert.deepEqual(harness.focusCalls, [
        {
          snapshotIndex: 0,
          options: {
            selection: {
              start: "review PR #42".length,
              end: "review PR #42".length,
            },
          },
        },
      ]);
    }
  });

  it("appends non-destructively to non-empty composer, notifies, closes before focus, and preserves item", async () => {
    const harness = createMockComposerHarness({ initialPrompt: "existing draft  \n\n" });
    const item = makeItem("also check logs");
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];

    const result = await stageToComposer({
      item,
      getComposer: () => harness.getComposer(),
      close: () => {
        harness.events.push("close");
      },
      copyText: async () => {
        assert.fail("copyText should not be called when composer is available");
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
        harness.events.push("notify");
      },
    });

    const expectedNext = "existing draft\n\nalso check logs";
    assert.deepEqual(result, {
      outcome: "appended",
      nextPrompt: expectedNext,
    });
    assert.equal(harness.getCurrentPrompt(), expectedNext);
    assert.deepEqual(notifications, [{ message: "已追加到当前草稿", variant: "info" }]);
    assert.equal(item.status, "open");
    assert.deepEqual(harness.events, ["setPrompt:0", "notify", "close", "focus:0"]);
    assert.deepEqual(harness.focusCalls, [
      {
        snapshotIndex: 0,
        options: {
          selection: {
            start: expectedNext.length,
            end: expectedNext.length,
          },
        },
      },
    ]);
  });

  it("swallows focus rejection without producing an unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const harness = createMockComposerHarness({
        initialPrompt: "",
        focusImpl: () => Promise.reject(new Error("focus failed")),
      });
      const item = makeItem("focus test");

      const result = await stageToComposer({
        item,
        getComposer: () => harness.getComposer(),
        close: () => {},
        copyText: async () => {},
      });

      assert.deepEqual(result, {
        outcome: "replaced",
        nextPrompt: "focus test",
      });

      // Flush microtasks and timers to ensure no unhandledRejection fires
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("falls back to copyText and notifies when composer is unavailable", async () => {
    const harness = createMockComposerHarness({ mounted: false });
    const item = makeItem("copy fallback item");
    const copied: string[] = [];
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    let closed = false;

    const result = await stageToComposer({
      item,
      getComposer: () => harness.getComposer(),
      close: () => {
        closed = true;
      },
      copyText: async (text) => {
        copied.push(text);
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.deepEqual(result, { outcome: "copied" });
    assert.deepEqual(copied, ["copy fallback item"]);
    assert.deepEqual(notifications, [
      { message: "当前输入框不可用，已复制待议内容到剪贴板", variant: "info" },
    ]);
    assert.equal(closed, false);
    assert.equal(item.status, "open");
  });

  it("returns copy_failed and notifies error when composer is unavailable and copyText rejects", async () => {
    const harness = createMockComposerHarness({ mounted: false });
    const item = makeItem("copy fails item");
    const copyError = new Error("clipboard denied");
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    let closed = false;

    const result = await stageToComposer({
      item,
      getComposer: () => harness.getComposer(),
      close: () => {
        closed = true;
      },
      copyText: async () => {
        throw copyError;
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.deepEqual(result, { outcome: "copy_failed", error: copyError });
    assert.deepEqual(notifications, [{ message: "当前输入框不可用且复制失败", variant: "error" }]);
    assert.equal(closed, false);
    assert.equal(item.status, "open");
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("isAgentIdleReady", () => {
  it("evaluates full status and attentionReason state matrix", () => {
    assert.equal(isAgentIdleReady(null), false);
    assert.equal(isAgentIdleReady(undefined), false);

    assert.equal(isAgentIdleReady({ status: "idle", attentionReason: null }), true);
    assert.equal(isAgentIdleReady({ status: "idle", attentionReason: "finished" }), true);
    assert.equal(isAgentIdleReady({ status: "idle", attentionReason: "permission" }), false);
    assert.equal(isAgentIdleReady({ status: "idle", attentionReason: "error" }), false);

    const nonIdleStatuses: ReadonlyArray<AgentIdleState["status"]> = [
      "running",
      "initializing",
      "error",
      "closed",
    ];
    const reasons: ReadonlyArray<AgentIdleState["attentionReason"]> = [
      null,
      "finished",
      "permission",
      "error",
    ];

    for (const status of nonIdleStatuses) {
      for (const attentionReason of reasons) {
        assert.equal(
          isAgentIdleReady({ status, attentionReason }),
          false,
          `expected false for status=${status} attentionReason=${String(attentionReason)}`,
        );
      }
    }
  });
});

describe("createDirectSendLock", () => {
  it("publishes new immutable Set snapshots and notifies subscribers only on actual state transitions", () => {
    const lock = createDirectSendLock();
    const observedSnapshots: ReadonlySet<string>[] = [];

    const initialSnapshot = lock.getSnapshot();
    assert.equal(initialSnapshot.size, 0);
    assert.equal(lock.has("agent-1"), false);

    const unsubscribe = lock.subscribe(() => {
      observedSnapshots.push(lock.getSnapshot());
    });

    // Releasing an absent agent is a no-op (same snapshot ref, zero notifications)
    lock.release("agent-1");
    assert.equal(lock.getSnapshot(), initialSnapshot);
    assert.equal(observedSnapshots.length, 0);

    // Acquiring publishes a new Set snapshot and notifies listeners
    assert.equal(lock.acquire("agent-1"), true);
    const afterAcquire = lock.getSnapshot();
    assert.notEqual(afterAcquire, initialSnapshot);
    assert.equal(initialSnapshot.has("agent-1"), false);
    assert.equal(afterAcquire.has("agent-1"), true);
    assert.equal(lock.has("agent-1"), true);
    assert.equal(observedSnapshots.length, 1);
    assert.equal(observedSnapshots[0], afterAcquire);

    // Duplicate acquire returns false without changing snapshot ref or notifying
    assert.equal(lock.acquire("agent-1"), false);
    assert.equal(lock.getSnapshot(), afterAcquire);
    assert.equal(observedSnapshots.length, 1);

    // Independent agent can be acquired concurrently
    assert.equal(lock.acquire("agent-2"), true);
    const afterSecondAcquire = lock.getSnapshot();
    assert.notEqual(afterSecondAcquire, afterAcquire);
    assert.equal(afterSecondAcquire.has("agent-1"), true);
    assert.equal(afterSecondAcquire.has("agent-2"), true);
    assert.equal(observedSnapshots.length, 2);

    // Releasing agent-1 publishes a new Set snapshot while keeping agent-2 locked
    lock.release("agent-1");
    const afterRelease = lock.getSnapshot();
    assert.notEqual(afterRelease, afterSecondAcquire);
    assert.equal(afterRelease.has("agent-1"), false);
    assert.equal(afterRelease.has("agent-2"), true);
    assert.equal(observedSnapshots.length, 3);

    // Unsubscribed listener receives no further notifications
    unsubscribe();
    lock.release("agent-2");
    assert.equal(lock.has("agent-2"), false);
    assert.equal(observedSnapshots.length, 3);
  });

  it("notifies a listener that resubscribes mid-flight when send fails or markSent fails", async () => {
    // Case 1: Popover unmounts and remounts while send() is in-flight, then send() rejects
    {
      const inFlightLock = createDirectSendLock();
      const sendDeferred = createDeferred<void>();
      let firstSubscriberEvents = 0;
      const unsubFirst = inFlightLock.subscribe(() => {
        firstSubscriberEvents += 1;
      });

      const pendingSend = sendLaterItem({
        agentId: "agent-remount-send-fail",
        item: { id: "item-1", text: "fail during send" },
        agent: { status: "idle", attentionReason: null },
        inFlightLock,
        send: async () => {
          await sendDeferred.promise;
        },
        close: () => {},
        mutate: async () => makeMutateData(),
      });

      assert.equal(inFlightLock.has("agent-remount-send-fail"), true);
      assert.equal(firstSubscriberEvents, 1);

      // Simulate Popover unmount -> remount mid-flight
      unsubFirst();
      const remountedStates: boolean[] = [];
      const unsubRemounted = inFlightLock.subscribe(() => {
        remountedStates.push(inFlightLock.getSnapshot().has("agent-remount-send-fail"));
      });
      // Remounted Popover immediately sees locked state via getSnapshot()
      assert.equal(inFlightLock.getSnapshot().has("agent-remount-send-fail"), true);

      sendDeferred.reject(new Error("network drop"));
      const result = await pendingSend;
      assert.equal(result.outcome, "send_failed");
      assert.deepEqual(remountedStates, [false]);
      assert.equal(firstSubscriberEvents, 1);
      unsubRemounted();
    }

    // Case 2: Popover unmounts and remounts while markSent is in-flight, then markSent rejects
    {
      const inFlightLock = createDirectSendLock();
      const markDeferred = createDeferred<LaterMutateData>();
      const warnings: unknown[] = [];

      const pendingSend = sendLaterItem({
        agentId: "agent-remount-mark-fail",
        item: { id: "item-2", text: "fail during markSent" },
        agent: { status: "idle", attentionReason: null },
        inFlightLock,
        send: async () => {},
        close: () => {},
        mutate: async () => markDeferred.promise,
        warn: (_message, error) => {
          warnings.push(error);
        },
      });

      // Wait a microtask so send() resolves and execution pauses inside mutate(markSent)
      await Promise.resolve();
      assert.equal(inFlightLock.getSnapshot().has("agent-remount-mark-fail"), true);

      // Simulate newly mounted Popover subscribing while markSent is still pending
      const remountedStates: boolean[] = [];
      const unsubRemounted = inFlightLock.subscribe(() => {
        remountedStates.push(inFlightLock.getSnapshot().has("agent-remount-mark-fail"));
      });

      markDeferred.reject(new Error("disk write failed"));
      const result = await pendingSend;
      assert.deepEqual(result, { outcome: "sent", markedSent: false });
      assert.deepEqual(remountedStates, [false]);
      assert.equal(warnings.length, 1);
      assert.equal(inFlightLock.has("agent-remount-mark-fail"), false);
      unsubRemounted();
    }
  });
});

describe("sendLaterItem", () => {
  it("sends with activeTurnBehavior queue when idle, orders send -> close -> mutate(markSent), and releases lock", async () => {
    const events: string[] = [];
    const sendCalls: Array<{ text: string; options: DirectSendOptions }> = [];
    const mutations: LaterMutation[] = [];
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    const agentId = "agent-idle-success";
    const inFlightLock = createDirectSendLock();

    const result = await sendLaterItem({
      agentId,
      item: { id: "item-10", text: "deploy canary now" },
      agent: { status: "idle", attentionReason: "finished" },
      inFlightLock,
      send: async (text, options) => {
        assert.equal(inFlightLock.has(agentId), true);
        sendCalls.push({ text, options });
        events.push("send");
      },
      close: () => {
        events.push("close");
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        events.push(`mutate:${mutation.type}`);
        return makeMutateData("item-10");
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.deepEqual(result, { outcome: "sent", markedSent: true });
    assert.deepEqual(sendCalls, [
      { text: "deploy canary now", options: { activeTurnBehavior: "queue" } },
    ]);
    assert.deepEqual(mutations, [
      { type: "markSent", agentId, itemId: "item-10" },
    ]);
    assert.deepEqual(events, ["send", "close", "mutate:markSent"]);
    assert.equal(notifications.length, 0);
    assert.equal(inFlightLock.has(agentId), false);
    assert.equal(inFlightLock.getSnapshot().size, 0);
  });

  it("warns and still marks sent when close throws after send succeeds", async () => {
    const closeError = new Error("popover already unmounted");
    const warnings: Array<{ message: string; error: unknown }> = [];
    const mutations: LaterMutation[] = [];
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    const inFlightLock = createDirectSendLock();

    const result = await sendLaterItem({
      agentId: "agent-close-throws",
      item: { id: "item-11", text: "check metrics" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async () => {},
      close: () => {
        throw closeError;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData("item-11");
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
      warn: (message, error) => {
        warnings.push({ message, error });
      },
    });

    assert.deepEqual(result, { outcome: "sent", markedSent: true });
    assert.equal(mutations.length, 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.error, closeError);
    assert.equal(notifications.length, 0);
    assert.equal(inFlightLock.has("agent-close-throws"), false);
  });

  it("blocks send when agent is busy, awaiting permission, errored, or missing without polluting lock", async () => {
    const nonReadyAgents: ReadonlyArray<AgentIdleState | null | undefined> = [
      null,
      undefined,
      { status: "running", attentionReason: null },
      { status: "initializing", attentionReason: null },
      { status: "idle", attentionReason: "permission" },
      { status: "idle", attentionReason: "error" },
      { status: "error", attentionReason: "error" },
      { status: "closed", attentionReason: null },
    ];

    for (const [index, agent] of nonReadyAgents.entries()) {
      const inFlightLock = createDirectSendLock();
      const agentId = `agent-not-idle-${index}`;
      let sendCount = 0;
      let closeCount = 0;
      let mutateCount = 0;
      let lockNotifications = 0;
      inFlightLock.subscribe(() => {
        lockNotifications += 1;
      });
      const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];

      const result = await sendLaterItem({
        agentId,
        item: { id: "item-1", text: "hold on" },
        agent,
        inFlightLock,
        send: async () => {
          sendCount += 1;
        },
        close: () => {
          closeCount += 1;
        },
        mutate: async () => {
          mutateCount += 1;
          return makeMutateData();
        },
        notify: (message, variant) => {
          notifications.push({ message, variant });
        },
      });

      assert.deepEqual(result, { outcome: "not_idle" });
      assert.equal(sendCount, 0);
      assert.equal(closeCount, 0);
      assert.equal(mutateCount, 0);
      assert.deepEqual(notifications, [
        { message: DIRECT_SEND_BUSY_MESSAGE, variant: "warning" },
      ]);
      assert.equal(inFlightLock.has(agentId), false);
      assert.equal(inFlightLock.getSnapshot().size, 0);
      assert.equal(lockNotifications, 0);
    }
  });

  it("enforces per-agent in-flight lock, isolates different agents, and releases lock after settle", async () => {
    const inFlightLock = createDirectSendLock();
    const firstSendDeferred = createDeferred<void>();
    const secondAgentDeferred = createDeferred<void>();
    const sendCalls: Array<{ agentId: string; text: string }> = [];
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    let closeCount = 0;
    const mutations: LaterMutation[] = [];

    const firstPromise = sendLaterItem({
      agentId: "agent-a",
      item: { id: "item-a1", text: "first message" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async (text) => {
        sendCalls.push({ agentId: "agent-a", text });
        await firstSendDeferred.promise;
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData();
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.equal(inFlightLock.has("agent-a"), true);
    assert.equal(inFlightLock.has("agent-b"), false);

    // Same agent, same item while in-flight
    const duplicateSameItem = await sendLaterItem({
      agentId: "agent-a",
      item: { id: "item-a1", text: "first message" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async (text) => {
        sendCalls.push({ agentId: "agent-a", text });
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData();
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    // Same agent, different item while in-flight
    const duplicateOtherItem = await sendLaterItem({
      agentId: "agent-a",
      item: { id: "item-a2", text: "second message" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async (text) => {
        sendCalls.push({ agentId: "agent-a", text });
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData();
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.deepEqual(duplicateSameItem, { outcome: "in_flight" });
    assert.deepEqual(duplicateOtherItem, { outcome: "in_flight" });
    assert.equal(sendCalls.length, 1);
    assert.equal(closeCount, 0);
    assert.equal(mutations.length, 0);
    assert.equal(notifications.length, 0);

    // Different agent concurrently is NOT blocked
    const otherAgentPromise = sendLaterItem({
      agentId: "agent-b",
      item: { id: "item-b1", text: "other agent message" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async (text) => {
        sendCalls.push({ agentId: "agent-b", text });
        await secondAgentDeferred.promise;
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData();
      },
    });

    assert.equal(inFlightLock.has("agent-b"), true);
    assert.deepEqual(sendCalls, [
      { agentId: "agent-a", text: "first message" },
      { agentId: "agent-b", text: "other agent message" },
    ]);

    firstSendDeferred.resolve();
    secondAgentDeferred.resolve();
    const [firstResult, otherResult] = await Promise.all([firstPromise, otherAgentPromise]);

    assert.deepEqual(firstResult, { outcome: "sent", markedSent: true });
    assert.deepEqual(otherResult, { outcome: "sent", markedSent: true });
    assert.equal(inFlightLock.has("agent-a"), false);
    assert.equal(inFlightLock.has("agent-b"), false);

    // Subsequent send on agent-a succeeds after lock release
    const followUpResult = await sendLaterItem({
      agentId: "agent-a",
      item: { id: "item-a2", text: "second message" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async (text) => {
        sendCalls.push({ agentId: "agent-a", text });
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async (mutation) => {
        mutations.push(mutation);
        return makeMutateData();
      },
    });

    assert.deepEqual(followUpResult, { outcome: "sent", markedSent: true });
    assert.equal(sendCalls.length, 3);
    assert.equal(inFlightLock.has("agent-a"), false);
  });

  it("handles send failure without closing or mutating, notifies error, and releases lock for retry", async () => {
    const inFlightLock = createDirectSendLock();
    const sendError = new Error("daemon disconnected");
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];
    let closeCount = 0;
    let mutateCount = 0;

    const failedResult = await sendLaterItem({
      agentId: "agent-fail",
      item: { id: "item-f1", text: "retry me" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async () => {
        assert.equal(inFlightLock.has("agent-fail"), true);
        throw sendError;
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async () => {
        mutateCount += 1;
        return makeMutateData();
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
    });

    assert.deepEqual(failedResult, { outcome: "send_failed", error: sendError });
    assert.equal(closeCount, 0);
    assert.equal(mutateCount, 0);
    assert.deepEqual(notifications, [
      { message: "发送失败：daemon disconnected", variant: "error" },
    ]);
    assert.equal(inFlightLock.has("agent-fail"), false);

    // Lock was released in finally, so a subsequent attempt can proceed
    const retryResult = await sendLaterItem({
      agentId: "agent-fail",
      item: { id: "item-f1", text: "retry me" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async () => {},
      close: () => {
        closeCount += 1;
      },
      mutate: async () => {
        mutateCount += 1;
        return makeMutateData();
      },
    });

    assert.deepEqual(retryResult, { outcome: "sent", markedSent: true });
    assert.equal(closeCount, 1);
    assert.equal(mutateCount, 1);
    assert.equal(inFlightLock.has("agent-fail"), false);
  });

  it("handles markSent failure without retrying send, closes, warns, notifies warning, and returns markedSent: false", async () => {
    const inFlightLock = createDirectSendLock();
    const markError = new Error("disk full");
    let sendCount = 0;
    let closeCount = 0;
    const warnings: Array<{ message: string; error: unknown }> = [];
    const notifications: Array<{ message: string; variant?: ComposerActionNotifyVariant }> = [];

    const result = await sendLaterItem({
      agentId: "agent-mark-fail",
      item: { id: "item-m1", text: "already delivered" },
      agent: { status: "idle", attentionReason: null },
      inFlightLock,
      send: async () => {
        sendCount += 1;
      },
      close: () => {
        closeCount += 1;
      },
      mutate: async () => {
        throw markError;
      },
      notify: (message, variant) => {
        notifications.push({ message, variant });
      },
      warn: (message, error) => {
        warnings.push({ message, error });
      },
    });

    assert.deepEqual(result, { outcome: "sent", markedSent: false });
    assert.equal(sendCount, 1);
    assert.equal(closeCount, 1);
    assert.deepEqual(warnings, [
      {
        message: "paseo-later: direct send succeeded but markSent failed",
        error: markError,
      },
    ]);
    assert.deepEqual(notifications, [
      {
        message: "消息已发送，但更新“已发送”标记失败",
        variant: "warning",
      },
    ]);
    assert.equal(inFlightLock.has("agent-mark-fail"), false);
  });
});
