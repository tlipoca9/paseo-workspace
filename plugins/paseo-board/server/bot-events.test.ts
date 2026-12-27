import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHookEvents, PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  BOARD_SETTINGS_DEFAULTS,
  type BoardMutation,
  type BoardSettings,
  type BoardTopicCardData,
} from "../shared/contracts.ts";
import { BoardStore } from "./board-store.ts";
import { createBotEventCoordinator } from "./bot-events.ts";

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeAgent(
  overrides?: Partial<PluginHookEvents["agent.turn.after"]["agent"]>,
): PluginHookEvents["agent.turn.after"]["agent"] {
  return {
    id: "ag-worker-1",
    workspaceId: "ws-worker-1",
    parentAgentId: null,
    provider: "claude",
    cwd: "/repo/app",
    title: "Worker 1",
    background: false,
    metadata: {},
    ...overrides,
  };
}

function makePermissionRequest(
  overrides?: Partial<PluginHookEvents["agent.permission.before"]["request"]>,
): PluginHookEvents["agent.permission.before"]["request"] {
  return {
    id: "perm-1",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    title: "Run tests",
    description: "Execute npm test",
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<BoardSettings>;
  todoDebounceMs?: number;
  dispatchDebounceMs?: number;
  dedupLimit?: number;
  timelineEntries?: Array<{ turnId: string | null; item: Record<string, unknown> }>;
  timelineError?: Error;
  sendToBotError?: Error | null;
  appendBotCardError?: Error | null;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-bot-events-test-"));
  const file = path.join(dir, "board.json");
  const store = new BoardStore(file);

  let currentSettings: BoardSettings = { ...BOARD_SETTINGS_DEFAULTS, ...options?.settings };
  let sendToBotError: Error | null = options?.sendToBotError ?? null;
  let appendBotCardError: Error | null = options?.appendBotCardError ?? null;
  let timelineEntries = options?.timelineEntries ?? [
    { turnId: "turn-1", item: { type: "assistant_message", text: "Done refactoring auth." } },
  ];
  let timelineError: Error | null = options?.timelineError ?? null;

  const events: string[] = [];
  const sentMessages: string[] = [];
  const appendedCards: Array<{ cardId: string; data: BoardTopicCardData; botAgentId?: string }> = [];
  const refetchCalls: Array<{ agentId: string; opts: unknown }> = [];

  const botSession = {
    async sendToBot(_paseo: PluginServerPaseoApi, text: string) {
      events.push("sendToBot");
      if (sendToBotError) throw sendToBotError;
      sentMessages.push(text);
      return {
        workspaceId: "ws-bot",
        agentId: "ag-bot",
        projectId: "proj-bot",
        created: false,
      };
    },
    async appendBotCard(
      _paseo: PluginServerPaseoApi,
      cardId: string,
      data: BoardTopicCardData,
      botAgentId?: string,
    ) {
      events.push("appendBotCard");
      if (appendBotCardError) throw appendBotCardError;
      appendedCards.push({ cardId, data, botAgentId });
    },
  };

  const paseo = {
    agents: {
      ref: (agentId: string) => ({
        timeline: {
          refetch: async (opts: unknown) => {
            refetchCalls.push({ agentId, opts });
            if (timelineError) throw timelineError;
            return { entries: timelineEntries };
          },
        },
      }),
    },
  } as unknown as PluginServerPaseoApi;

  const coordinator = createBotEventCoordinator({
    store,
    getSettings: () => currentSettings,
    botSession,
    todoDebounceMs: options?.todoDebounceMs ?? 25,
    dispatchDebounceMs: options?.dispatchDebounceMs ?? 30,
    dedupLimit: options?.dedupLimit ?? 200,
  });

  function mutateAndNotify(action: BoardMutation) {
    const before = store.getState();
    const result = store.mutate(action);
    coordinator.onBoardMutation({ before, after: result.state, action, paseo });
    return result;
  }

  return {
    dir,
    file,
    store,
    paseo,
    botSession,
    coordinator,
    events,
    sentMessages,
    appendedCards,
    refetchCalls,
    mutateAndNotify,
    setSettings(next: BoardSettings) { currentSettings = next; },
    setSendToBotError(err: Error | null) { sendToBotError = err; },
    setAppendBotCardError(err: Error | null) { appendBotCardError = err; },
    setTimelineEntries(entries: Array<{ turnId: string | null; item: Record<string, unknown> }>) {
      timelineEntries = entries;
    },
    setTimelineError(err: Error | null) { timelineError = err; },
    cleanup() {
      coordinator.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("createBotEventCoordinator", () => {
  it("persists /todo synchronously, coalesces bursts, skips triaged, and supports retry", async () => {
    const h = createHarness({ todoDebounceMs: 30 });
    try {
      const first = h.coordinator.handleTodoAdd(
        {
          text: "Add dark mode toggle",
          sourceWorkspaceId: "ws-1",
          sourceWorkspaceTitle: "UI Work",
          sourceProjectPath: "/repo/ui",
        },
        h.paseo,
      );
      // Persisted synchronously before async wakeup.
      assert.equal(h.store.getState().todos.length, 1);
      assert.equal(h.sentMessages.length, 0);

      const second = h.coordinator.handleTodoAdd(
        { text: "Fix login redirect", sourceProjectPath: "/repo/auth" },
        h.paseo,
      );
      assert.equal(h.store.getState().todos.length, 2);

      // Triage the first todo before debounce fires -> should be skipped.
      h.store.mutate({
        type: "triageTodo",
        todoIds: [first.todoId],
        action: "create_topic",
        title: "Dark mode",
      });

      await sleep(60);

      assert.equal(h.sentMessages.length, 1);
      assert.doesNotMatch(h.sentMessages[0]!, new RegExp(first.todoId));
      assert.match(h.sentMessages[0]!, new RegExp(second.todoId));
      assert.match(h.sentMessages[0]!, /Fix login redirect/);

      // Second todo is now inFlight; calling handleTodoRetry clears inFlight and re-wakes Bot.
      const retryRes = h.coordinator.handleTodoRetry({ todoId: second.todoId }, h.paseo);
      assert.equal(retryRes.queued, 1);
      await sleep(10);
      assert.equal(h.sentMessages.length, 2);

      // Retrying an already-triaged todo returns queued: 0 and sends nothing.
      const triagedRetry = h.coordinator.handleTodoRetry({ todoId: first.todoId }, h.paseo);
      assert.equal(triagedRetry.queued, 0);
      await sleep(10);
      assert.equal(h.sentMessages.length, 2);
    } finally {
      h.cleanup();
    }
  });

  it("clears inFlightTodoIds on sendToBot error so a later retry succeeds", async () => {
    const h = createHarness({ todoDebounceMs: 20, sendToBotError: new Error("bot offline") });
    try {
      const added = h.coordinator.handleTodoAdd({ text: "Retryable task" }, h.paseo);
      await sleep(50);
      assert.equal(h.sentMessages.length, 0);

      // Bot recovers; another add or retry should deliver the earlier pending todo too.
      h.setSendToBotError(null);
      const retry = h.coordinator.handleTodoRetry({}, h.paseo);
      assert.equal(retry.queued, 1);
      await sleep(20);
      assert.equal(h.sentMessages.length, 1);
      assert.match(h.sentMessages[0]!, new RegExp(added.todoId));
    } finally {
      h.cleanup();
    }
  });

  it("triggers cancelable drag-dispatch ONLY on origin=ui non-active -> active with dispatchToken and effective models", async () => {
    const h = createHarness({
      dispatchDebounceMs: 35,
      settings: {
        defaultWorkerModel: { provider: "claude", model: "claude-sonnet-4-6", thinkingOptionId: "high" },
        defaultSubagentModel: { provider: "codex", model: "gpt-5.4", thinkingOptionId: null, mode: "default" },
      },
    });
    try {
      const created = h.store.mutate({
        type: "createTopic",
        title: "Refactor auth",
        columnId: "backlog",
        note: "Split middleware cleanly",
        defaultProjectPath: "/repo/app",
        workerModel: { provider: "claude", model: "claude-opus-4-6", thinkingOptionId: "max" },
      });
      const topicId = created.topicId!;

      // origin="bot" must NOT trigger drag-dispatch.
      h.mutateAndNotify({
        type: "moveCard",
        cardKind: "topic",
        id: topicId,
        targetColumnId: "active",
        origin: "bot",
      });
      await sleep(60);
      assert.equal(h.sentMessages.length, 0);

      // Move back to backlog, then drag via origin="ui" -> should schedule and fire.
      h.mutateAndNotify({
        type: "moveCard",
        cardKind: "topic",
        id: topicId,
        targetColumnId: "backlog",
        origin: "ui",
      });
      h.mutateAndNotify({
        type: "moveCard",
        cardKind: "topic",
        id: topicId,
        targetColumnId: "active",
        origin: "ui",
      });

      await sleep(70);

      assert.equal(h.sentMessages.length, 1);
      const topic = h.store.getState().topics.find(t => t.id === topicId)!;
      assert.equal(topic.dispatch?.status, "queued");
      assert.ok(topic.dispatch?.token);
      assert.match(h.sentMessages[0]!, new RegExp(topicId));
      assert.match(h.sentMessages[0]!, new RegExp(topic.dispatch.token!));
      assert.match(h.sentMessages[0]!, /claude\/claude-opus-4-6/);
      assert.match(h.sentMessages[0]!, /codex\/gpt-5\.4/);
      assert.match(h.sentMessages[0]!, /\/repo\/app/);
    } finally {
      h.cleanup();
    }
  });

  it("cancels pending drag-dispatch when dragged back, archived, or workspace attached, and clears dispatch on sendToBot failure", async () => {
    const h = createHarness({ dispatchDebounceMs: 40 });
    try {
      const t1 = h.store.mutate({ type: "createTopic", title: "Bounce back", columnId: "backlog" }).topicId!;
      h.mutateAndNotify({ type: "moveCard", cardKind: "topic", id: t1, targetColumnId: "active", origin: "ui" });
      await sleep(10);
      h.mutateAndNotify({ type: "moveCard", cardKind: "topic", id: t1, targetColumnId: "backlog", origin: "ui" });

      const t2 = h.store.mutate({ type: "createTopic", title: "Has worker", columnId: "backlog" }).topicId!;
      h.mutateAndNotify({ type: "moveCard", cardKind: "topic", id: t2, targetColumnId: "active", origin: "ui" });
      await sleep(10);
      h.mutateAndNotify({ type: "attachWorkspace", topicId: t2, workspaceId: "ws-manual" });

      const t3 = h.store.mutate({ type: "createTopic", title: "Archived fast", columnId: "backlog" }).topicId!;
      h.mutateAndNotify({ type: "updateTopic", topicId: t3, columnId: "active", origin: "ui" });
      await sleep(10);
      h.mutateAndNotify({ type: "updateTopic", topicId: t3, archived: true, origin: "ui" });

      await sleep(80);
      assert.equal(h.sentMessages.length, 0);

      // sendToBot failure rolls back dispatch from "queued" to null.
      h.setSendToBotError(new Error("Bot unavailable"));
      const t4 = h.store.mutate({ type: "createTopic", title: "Send fails", columnId: "backlog" }).topicId!;
      h.mutateAndNotify({ type: "moveCard", cardKind: "topic", id: t4, targetColumnId: "active", origin: "ui" });
      await sleep(80);
      assert.equal(h.store.getState().topics.find(t => t.id === t4)?.dispatch, null);
    } finally {
      h.cleanup();
    }
  });

  it("handles worker permission requests: filters, deduplicates, moves active->waiting, keeps armed, and sends before appending card", async () => {
    const h = createHarness({ dedupLimit: 2 });
    try {
      h.store.mutate({ type: "setBotSession", bot: { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" } });
      const topicId = h.store.mutate({
        type: "createTopic",
        title: "Deploy service",
        columnId: "active",
        workspaceIds: ["ws-worker-1"],
      }).topicId!;
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-worker-1" });

      // Ignored cases: background, subagent, Bot itself.
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent({ background: true }), request: makePermissionRequest({ id: "p-bg" }) },
        h.paseo,
      );
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent({ parentAgentId: "ag-parent" }), request: makePermissionRequest({ id: "p-sub" }) },
        h.paseo,
      );
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent({ id: "ag-bot", workspaceId: "ws-bot" }), request: makePermissionRequest({ id: "p-bot" }) },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 0);

      // Valid armed worker permission request with very long description.
      const longDesc = "x".repeat(450);
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent(), request: makePermissionRequest({ id: "p-1", title: "Approve", description: longDesc }) },
        h.paseo,
      );

      assert.deepEqual(h.events, ["sendToBot", "appendBotCard"]);
      assert.equal(h.sentMessages.length, 1);
      assert.equal(h.appendedCards.length, 1);
      assert.equal(h.appendedCards[0]?.cardId, `topic-perm:${topicId}:p-1`);
      assert.equal(h.appendedCards[0]?.data.eventKind, "permission");
      assert.equal(h.appendedCards[0]?.data.status, "needs_input");
      assert.equal(h.appendedCards[0]?.data.columnId, "waiting");
      assert.ok((h.appendedCards[0]?.data.summary?.length ?? 0) <= 300);

      // Topic moved to waiting and workspace remains armed.
      const updated = h.store.getState().topics.find(t => t.id === topicId)!;
      assert.equal(updated.columnId, "waiting");
      assert.deepEqual(updated.armedWorkspaceIds, ["ws-worker-1"]);

      // Move back to active and send duplicate p-1 -> deduplicated!
      h.store.mutate({ type: "moveCard", cardKind: "topic", id: topicId, targetColumnId: "active", origin: "bot" });
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent(), request: makePermissionRequest({ id: "p-1" }) },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 1);

      // Bounded FIFO dedup (limit 2): p-2 and p-3 evict p-1 so p-1 can pass again if ever re-seen.
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent(), request: makePermissionRequest({ id: "p-2" }) },
        h.paseo,
      );
      h.store.mutate({ type: "moveCard", cardKind: "topic", id: topicId, targetColumnId: "active", origin: "bot" });
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent(), request: makePermissionRequest({ id: "p-3" }) },
        h.paseo,
      );
      h.store.mutate({ type: "moveCard", cardKind: "topic", id: topicId, targetColumnId: "active", origin: "bot" });
      await h.coordinator.handleWorkerPermissionBefore(
        { agent: makeAgent(), request: makePermissionRequest({ id: "p-1" }) },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 4);
    } finally {
      h.cleanup();
    }
  });

  it("handles durable one-shot worker turn reporting across simulated plugin reload, waiting->review recovery, truncation, and non-fatal card append", async () => {
    const h = createHarness();
    try {
      const topicId = h.store.mutate({
        type: "createTopic",
        title: "Build pipeline",
        columnId: "waiting", // Simulates paused on permission -> moved to waiting -> user approved -> turn completes
        workspaceIds: ["ws-worker-1"],
      }).topicId!;
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-worker-1" });

      // Simulate plugin reload: brand-new BoardStore + BotEventCoordinator over persisted board.json.
      const reloadedStore = new BoardStore(h.file);
      h.setAppendBotCardError(new Error("timeline unavailable"));
      h.setTimelineEntries([
        { turnId: "other-turn", item: { type: "assistant_message", text: "Wrong turn text" } },
        { turnId: "turn-99", item: { type: "assistant_message", text: "A".repeat(750) } },
      ]);
      const reloaded = createBotEventCoordinator({
        store: reloadedStore,
        getSettings: () => BOARD_SETTINGS_DEFAULTS,
        botSession: h.botSession,
      });

      await assert.doesNotReject(() =>
        reloaded.handleWorkerTurnAfter(
          { agent: makeAgent(), turnId: "turn-99", outcome: { kind: "completed" } },
          h.paseo,
        ),
      );

      // sendToBot called strictly before appendBotCard, and append error was non-fatal.
      assert.deepEqual(h.events, ["sendToBot", "appendBotCard"]);
      assert.equal(h.sentMessages.length, 1);
      assert.doesNotMatch(h.sentMessages[0]!, /Wrong turn text/);
      assert.ok(h.sentMessages[0]!.includes("A".repeat(100)));
      // Summary line truncated to <= 600 chars.
      const summaryLine = h.sentMessages[0]!.split("\n").find(l => l.startsWith("- 摘要："))!;
      assert.ok(summaryLine.slice("- 摘要：".length).length <= 600);

      // Disarmed atomically and moved to review.
      const afterTopic = reloadedStore.getState().topics.find(t => t.id === topicId)!;
      assert.deepEqual(afterTopic.armedWorkspaceIds, []);
      assert.equal(afterTopic.columnId, "review");

      // Subsequent manual turn on the same worker stays 100% silent.
      await reloaded.handleWorkerTurnAfter(
        { agent: makeAgent(), turnId: "turn-100", outcome: { kind: "completed" } },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 1);

      reloaded.dispose();
    } finally {
      h.cleanup();
    }
  });

  it("handles canceled turns, failed turns, sibling armed workers, and timeline refetch failures", async () => {
    const h = createHarness({ timelineError: new Error("refetch failed") });
    try {
      const topicId = h.store.mutate({
        type: "createTopic",
        title: "Multi-worker topic",
        columnId: "active",
        workspaceIds: ["ws-1", "ws-2"],
      }).topicId!;
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-1" });
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-2" });

      // ws-1 completes while ws-2 is still armed -> stays in active (does not prematurely move to review).
      await h.coordinator.handleWorkerTurnAfter(
        { agent: makeAgent({ workspaceId: "ws-1" }), turnId: "t-1", outcome: { kind: "completed" } },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 1);
      assert.equal(h.appendedCards.length, 1);
      assert.equal(h.appendedCards[0]?.cardId, `topic-turn:${topicId}:t-1`);
      assert.equal(h.appendedCards[0]?.data.summary, "Worker 已完成本轮执行");
      assert.equal(h.store.getState().topics.find(t => t.id === topicId)?.columnId, "active");

      // ws-2 fails -> moves to waiting with fallback error summary.
      await h.coordinator.handleWorkerTurnAfter(
        {
          agent: makeAgent({ id: "ag-2", workspaceId: "ws-2" }),
          turnId: "t-2",
          outcome: { kind: "failed", error: { message: "Out of memory" } },
        },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 2);
      assert.equal(h.store.getState().topics.find(t => t.id === topicId)?.columnId, "waiting");
      assert.equal(h.appendedCards[1]?.data.status, "failed");
      assert.equal(h.appendedCards[1]?.data.summary, "Out of memory");

      // Canceled turn disarms without messaging Bot.
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-1" });
      await h.coordinator.handleWorkerTurnAfter(
        {
          agent: makeAgent({ workspaceId: "ws-1" }),
          turnId: "t-3",
          outcome: { kind: "canceled", reason: "user_stopped" },
        },
        h.paseo,
      );
      assert.equal(h.sentMessages.length, 2);
      assert.deepEqual(h.store.getState().topics.find(t => t.id === topicId)?.armedWorkspaceIds, []);
    } finally {
      h.cleanup();
    }
  });

  it("handles workspace.archive.after for worker and Bot workspaces, and dispose() cancels pending timers", async () => {
    const h = createHarness({ todoDebounceMs: 40, dispatchDebounceMs: 40 });
    try {
      h.store.mutate({ type: "setBotSession", bot: { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" } });
      const topicId = h.store.mutate({
        type: "createTopic",
        title: "Archive test",
        columnId: "active",
        workspaceIds: ["ws-worker-1"],
      }).topicId!;
      h.store.mutate({ type: "armWorker", topicId, workspaceId: "ws-worker-1" });
      h.store.mutate({
        type: "updateTopic",
        topicId,
        origin: "bot",
        dispatch: { status: "dispatched", token: null, updatedAt: new Date().toISOString() },
      });

      h.coordinator.handleWorkspaceArchiveAfter({
        workspace: {
          id: "ws-worker-1",
          projectId: "proj-1",
          cwd: "/repo/app",
          name: "Worker 1",
          archivedAt: new Date().toISOString(),
          untrusted: false,
          metadata: {},
        },
      });

      const afterTopic = h.store.getState().topics.find(t => t.id === topicId)!;
      assert.deepEqual(afterTopic.armedWorkspaceIds, []);
      assert.equal(afterTopic.dispatch, null);

      // Archiving Bot workspace clears state.bot.
      h.coordinator.handleWorkspaceArchiveAfter({
        workspace: {
          id: "ws-bot",
          projectId: "proj-bot",
          cwd: "/bot",
          name: "Bot",
          archivedAt: new Date().toISOString(),
          untrusted: false,
          metadata: {},
        },
      });
      assert.equal(h.store.getState().bot, null);

      // Schedule both timers, then dispose() before they fire -> zero messages sent.
      h.coordinator.handleTodoAdd({ text: "Should not wake after dispose" }, h.paseo);
      const t2 = h.store.mutate({ type: "createTopic", title: "Disposed drag", columnId: "backlog" }).topicId!;
      h.mutateAndNotify({ type: "moveCard", cardKind: "topic", id: t2, targetColumnId: "active", origin: "ui" });
      h.coordinator.dispose();

      await sleep(80);
      assert.equal(h.sentMessages.length, 0);
    } finally {
      h.cleanup();
    }
  });
});
