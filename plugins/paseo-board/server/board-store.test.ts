import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BOARD_TODO_LIMIT, boardMutateRpc, boardSettingsSchema, boardTopicCardDataSchema,
  cardOrderKey, formatProviderModel, modelProfileSchema, subagentModelProfileSchema,
} from "../shared/contracts.ts";
import { BoardStore, findTopicByWorkspaceId, resolveDefaultBotDir } from "./board-store.ts";

function makeTempBoardPath(): { dir: string; filePath: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-board-test-"));
  return { dir, filePath: path.join(dir, "board.json") };
}

describe("BoardStore", () => {
  it("initializes default 5 workflow columns and persists changes atomically across reloads", () => {
    const { dir, filePath } = makeTempBoardPath();
    try {
      const store = new BoardStore(filePath);
      const initial = store.getState();
      assert.equal(initial.columns.length, 5);
      assert.equal(initial.defaultColumnId, "active");

      const { topicId } = store.mutate({ type: "createTopic",
        title: "给尧民 review 的",
        columnId: "review",
        note: "MR #225 和 zeroproxy !22",
        dueDate: "2026-12-25",
        workspaceIds: ["ws-1", "ws-2"],
      });

      const reloaded = new BoardStore(filePath);
      const state = reloaded.getState();
      assert.equal(state.topics.length, 1);
      assert.equal(state.topics[0]?.id, topicId);
      assert.equal(state.topics[0]?.columnId, "review");
      assert.deepEqual(state.topics[0]?.workspaceIds, ["ws-1", "ws-2"]);
      assert.equal(state.topics[0]?.dueDate, "2026-12-25");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces exclusive workspace ownership across topics and standalone placements", () => {
    const { dir, filePath } = makeTempBoardPath();
    try {
      const store = new BoardStore(filePath);
      store.mutate({ type: "updateStandalone", workspaceId: "ws-a", columnId: "backlog", note: "临时笔记" });
      const { topicId: topicA } = store.mutate({ type: "createTopic",
        title: "主题 A",
        columnId: "active",
        workspaceIds: ["ws-a"],
      });
      assert.equal(store.getState().standalone["ws-a"], undefined);

      const { topicId: topicB } = store.mutate({ type: "createTopic",
        title: "主题 B",
        columnId: "review",
      });
      store.mutate({ type: "attachWorkspace", topicId: topicB!, workspaceId: "ws-a" });

      const afterAttach = store.getState();
      assert.deepEqual(
        afterAttach.topics.find((t) => t.id === topicA)?.workspaceIds,
        [],
      );
      assert.deepEqual(
        afterAttach.topics.find((t) => t.id === topicB)?.workspaceIds,
        ["ws-a"],
      );

      store.mutate({ type: "detachWorkspace", topicId: topicB!, workspaceId: "ws-a" });
      const afterDetach = store.getState();
      assert.deepEqual(
        afterDetach.topics.find((t) => t.id === topicB)?.workspaceIds,
        [],
      );
      assert.equal(afterDetach.standalone["ws-a"], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("promotes standalone workspace to topic preserving column, note, dueDate and merges standalone cards", () => {
    const { dir, filePath } = makeTempBoardPath();
    try {
      const store = new BoardStore(filePath);
      store.mutate({ type: "updateStandalone",
        workspaceId: "ws-1",
        columnId: "waiting",
        note: "等客户确认",
        dueDate: "2026-12-28",
      });

      const { topicId } = store.mutate({ type: "mergeCard",
        sourceWorkspaceId: "ws-2",
        targetKind: "standalone",
        targetId: "ws-1",
        newTopicTitle: "给众安的交付",
        defaultProjectPath: "/repo/ags",
      });

      const state = store.getState();
      const topic = state.topics.find((t) => t.id === topicId);
      assert.ok(topic);
      assert.equal(topic.columnId, "waiting");
      assert.equal(topic.note, "等客户确认");
      assert.equal(topic.dueDate, "2026-12-28");
      assert.equal(topic.defaultProjectPath, "/repo/ags");
      assert.deepEqual(topic.workspaceIds, ["ws-1", "ws-2"]);
      assert.equal(state.standalone["ws-1"], undefined);
      assert.equal(state.standalone["ws-2"], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates cards to fallback column on column delete and prevents deleting last column", () => {
    const { dir, filePath } = makeTempBoardPath();
    try {
      const store = new BoardStore(filePath);
      const { columnId } = store.mutate({ type: "createColumn", title: "待发布", color: "rose" });
      assert.ok(columnId);
      store.mutate({ type: "createTopic", title: "发布任务", columnId });
      store.mutate({ type: "updateStandalone", workspaceId: "ws-rel", columnId });

      store.mutate({ type: "deleteColumn", columnId, fallbackColumnId: "review" });
      const state = store.getState();
      assert.equal(
        state.columns.some((c) => c.id === columnId),
        false,
      );
      assert.equal(state.topics[0]?.columnId, "review");
      assert.equal(state.standalone["ws-rel"]?.columnId, "review");

      // Delete down to 1 column
      for (const col of state.columns.slice(1)) {
        store.mutate({ type: "deleteColumn", columnId: col.id });
      }
      assert.equal(store.getState().columns.length, 1);
      assert.throws(() => store.mutate({ type: "deleteColumn", columnId: store.getState().columns[0]!.id }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reorders mixed topic and standalone cards within a column", () => {
    const { dir, filePath } = makeTempBoardPath();
    try {
      const store = new BoardStore(filePath);
      const { topicId } = store.mutate({ type: "createTopic", title: "主题 1", columnId: "active" });
      store.mutate({ type: "moveCard",
        cardKind: "standalone",
        id: "ws-solo",
        targetColumnId: "active",
        targetOrderKeys: [
          cardOrderKey("standalone", "ws-solo"),
          cardOrderKey("topic", topicId!),
        ],
      });

      const state = store.getState();
      assert.ok(
        (state.standalone["ws-solo"]?.order ?? 999) <
          (state.topics.find((t) => t.id === topicId)?.order ?? 0),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("validates all public mutation limits and discriminants before dispatch", () => {
  const schema = boardMutateRpc.input;
  assert.deepEqual(schema.parse({ type: "createTopic", title: "  read  ", workspaceIds: [" a "] }),
    { type: "createTopic", title: "read", workspaceIds: ["a"] });
  for (const invalid of [
    { type: "invalid" }, { type: "createColumn", title: " " },
    { type: "updateColumn", columnId: "col", color: "orange" },
    { type: "createColumn", title: "x".repeat(61) }, { type: "reorderColumns", columnIds: [] },
    { type: "createTopic", title: "x".repeat(161) },
    { type: "updateTopic", topicId: "x", note: "x".repeat(10001) },
    { type: "attachWorkspace", topicId: "x", workspaceId: "" },
    { type: "moveCard", id: "a", cardKind: "invalid", targetColumnId: "review" },
    { type: "updateStandalone", workspaceId: "__proto__" },
  ]) assert.throws(() => schema.parse(invalid));
});

it("publishes only after atomic rename, keeping memory and subscribers unchanged on failure", t => {
  const { dir, filePath } = makeTempBoardPath();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new BoardStore(filePath);
  const initial = store.getState();
  const published: string[] = [];
  const stop = store.subscribe(state => {
    published.push(state.updatedAt);
    state.columns.length = 0;
  });
  mkdirSync(filePath);
  assert.throws(() => store.mutate({ type: "createTopic", title: "lost" }));
  assert.deepEqual(readdirSync(dir), ["board.json"]);
  assert.deepEqual(published, []);
  assert.deepEqual(store.getState(), initial);
  rmSync(filePath, { recursive: true });
  const result = store.mutate({ type: "createTopic", title: "saved" });
  assert.deepEqual(published, [result.state.updatedAt]);
  assert.deepEqual(new BoardStore(filePath).getState(), result.state);
  stop();
  result.state.topics.length = 0;
  assert.equal(store.getState().topics.length, 1);
});

it("normalizes legacy assignments on load and preserves partial reordering and topic edits", t => {
  const { dir, filePath } = makeTempBoardPath();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = new BoardStore(filePath);
  original.mutate({ type: "updateStandalone", workspaceId: "ws" });
  const { state, topicId } = original.mutate({ type: "createTopic", title: "topic" });
  assert.ok(topicId);
  state.defaultColumnId = "unknown";
  state.topics[0]!.workspaceIds = ["ws", "ws"];
  state.topics[0]!.columnId = "gone";
  writeFileSync(filePath, JSON.stringify(state));
  const store = new BoardStore(filePath);
  const normalized = store.getState();
  assert.equal(normalized.defaultColumnId, "backlog");
  assert.deepEqual(normalized.topics[0]?.workspaceIds, ["ws"]);
  assert.equal(normalized.topics[0]?.columnId, "backlog");
  assert.deepEqual(normalized.standalone, {});
  store.mutate({ type: "updateColumn", columnId: "done", color: "rose", title: "done!" });
  store.mutate({ type: "reorderColumns", columnIds: ["done", "none", "done", "active"] });
  assert.deepEqual(store.getState().columns.map(c => c.id), ["done", "active", "backlog", "review", "waiting"]);
  store.mutate({ type: "updateTopic", topicId, note: "memo", archived: true, dueDate: " 2026-12-27 " });
  store.mutate({ type: "mergeCard", targetKind: "topic", targetId: topicId, sourceWorkspaceId: "new" });
  const topic = new BoardStore(filePath).getState().topics[0]!;
  assert.equal(topic.note, "memo");
  assert.equal(topic.archived, true);
  assert.equal(topic.dueDate, "2026-12-27");
  assert.deepEqual(topic.workspaceIds, ["ws", "new"]);
  store.mutate({ type: "deleteTopic", topicId });
  assert.equal(store.getState().topics.length, 0);
});

it("publishes the initial snapshot and committed mutations, then stops on abort", async t => {
  const { dir } = makeTempBoardPath();
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const { default: contribute } = await import("../index.server.ts");
  const { boardSubscribe, boardSearchSessionsRpc } = await import("../shared/contracts.ts");
  const handlers = new Map<string, (input: unknown, context?: unknown) => unknown>();
  const hooks: string[] = [];
  const host = {
    handle({ name }: { name: string }, handler: (input: unknown, context?: unknown) => unknown) {
      handlers.set(name, handler);
    },
    registerSettings() {
      return {
        async read() { return { status: "ready", values: undefined }; },
        subscribe() { return () => {}; },
      };
    },
    addHook(event: string) {
      hooks.push(event);
      return () => {};
    },
  };
  const dispose = contribute(host as unknown as Parameters<typeof contribute>[0]);
  t.after(() => dispose?.());
  assert.deepEqual([...handlers.keys()].sort(), [
    "board.bot.open",
    "board.models.catalog",
    "board.mutate",
    "board.sessions.search",
    "board.todo.add",
    "board.todo.retry",
    "board.watch",
  ]);
  assert.deepEqual(hooks.sort(), [
    "agent.create.before",
    "agent.open.before",
    "agent.permission.before",
    "agent.turn.after",
    "workspace.archive.after",
  ]);
  const controller = new AbortController();
  const events: string[] = [];
  handlers.get(boardSubscribe.name)!({}, {
    signal: controller.signal,
    async push(data: unknown) { events.push(boardSubscribe.event.parse(data).state.updatedAt); },
  });
  assert.equal(events.length, 1);
  const mutate = async (input: unknown) => boardMutateRpc.output.parse(
    await handlers.get(boardMutateRpc.name)!(boardMutateRpc.input.parse(input), { paseo: {} }),
  );
  const created = await mutate({ type: "createTopic", title: "  中文  " });
  assert.ok(created.ok);
  assert.equal(created.data.state.topics[0]?.title, "中文");
  assert.equal(events[1], created.data.state.updatedAt);
  const failed = await mutate({ type: "deleteTopic", topicId: "gone" });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /gone/);
  assert.equal(events.length, 2);
  const result = await handlers.get(boardSearchSessionsRpc.name)!({ query: "词", limit: 50 }, {
    paseo: { sessions: { async search() { throw new Error("offline"); } } },
  });
  assert.deepEqual(boardSearchSessionsRpc.output.parse(result), { ok: false, data: null, error: "offline" });
  controller.abort();
  const deleted = await mutate({ type: "deleteTopic", topicId: created.data.topicId });
  assert.ok(deleted.ok);
  assert.equal(events.length, 2);
});

it("fails closed on corrupted, unknown-version, or duplicate-ID board files and makes detachWorkspace idempotent", () => {
  const { dir, filePath } = makeTempBoardPath();
  try {
    const corrupt = "{ not valid json";
    writeFileSync(filePath, corrupt);
    assert.throws(() => new BoardStore(filePath), /corrupted board file/i);
    assert.equal(readdirSync(dir).includes("board.json"), true);

    const futureSchema = JSON.stringify({ version: 99, topics: [{ id: "keep-me", title: "Important" }] });
    writeFileSync(filePath, futureSchema);
    assert.throws(() => new BoardStore(filePath), /incompatible board file/i);

    const dupColumns = JSON.stringify({
      version: 1, defaultColumnId: "active", updatedAt: "2026-12-26T00:00:00.000Z", topics: [], standalone: {},
      columns: [
        { id: "active", title: "A", color: "blue" },
        { id: "active", title: "B", color: "green" },
      ],
    });
    writeFileSync(filePath, dupColumns);
    assert.throws(() => new BoardStore(filePath), /duplicate column id/i);

    rmSync(filePath, { force: true });
    const store = new BoardStore(filePath);
    const { topicId } = store.mutate({ type: "createTopic", title: "T", workspaceIds: ["ws-x"] });
    store.mutate({ type: "detachWorkspace", topicId: topicId!, workspaceId: "ws-x" });
    store.mutate({ type: "updateStandalone", workspaceId: "ws-x", columnId: "review", note: "keep", dueDate: "2026-12-30" });
    // Replaying detachWorkspace must not wipe standalone card metadata.
    store.mutate({ type: "detachWorkspace", topicId: topicId!, workspaceId: "ws-x" });
    assert.equal(store.getState().standalone["ws-x"]?.note, "keep");
    assert.equal(store.getState().standalone["ws-x"]?.dueDate, "2026-12-30");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Board Bot contracts and BoardStore extensions", () => {
  it("validates strict modelProfileSchema, subagentModelProfileSchema, settings, and topic card schemas", () => {
    const profile = modelProfileSchema.parse({ provider: " claude ", model: " claude-sonnet-4-5 " });
    assert.deepEqual(profile, { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: null });
    assert.equal(formatProviderModel(profile), "claude/claude-sonnet-4-5");

    const subagent = subagentModelProfileSchema.parse({
      provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium",
    });
    assert.deepEqual(subagent, {
      provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium", mode: "default",
    });

    for (const invalid of [
      { provider: "", model: "m" },
      { provider: "claude/sonnet", model: "m" },
      { provider: "claude", model: "" },
      { provider: "claude", model: "   " },
      { provider: "claude", model: null },
      { provider: "claude", model: "m", thinkingOptionId: "  " },
    ]) {
      assert.throws(() => modelProfileSchema.parse(invalid));
    }

    assert.deepEqual(boardSettingsSchema.parse({}), {
      botModel: null,
      defaultWorkerModel: null,
      defaultSubagentModel: null,
      autoMoveOnWorkerTurn: true,
    });

    const card = boardTopicCardDataSchema.parse({
      topicId: "topic_1", title: "Fix auth", columnId: "active", eventKind: "dispatch",
    });
    assert.equal(card.workspaceId, null);
    assert.equal(card.eventKind, "dispatch");
  });

  it("loads legacy v1 board.json files without bot/todos/model/dispatch/armed fields losslessly", t => {
    const { dir, filePath } = makeTempBoardPath();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const legacy = {
      version: 1,
      defaultColumnId: "active",
      updatedAt: "2026-12-20T00:00:00.000Z",
      columns: [
        { id: "backlog", title: "待办", color: "neutral" },
        { id: "active", title: "进行中", color: "blue" },
      ],
      topics: [
        {
          id: "topic_legacy",
          title: "Legacy Topic",
          columnId: "active",
          order: 0,
          note: "keep this note",
          dueDate: "2026-12-31",
          defaultProjectPath: "/repo/app",
          workspaceIds: ["ws-legacy"],
          archived: false,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      standalone: {},
    };
    writeFileSync(filePath, JSON.stringify(legacy));

    const store = new BoardStore(filePath);
    const state = store.getState();
    assert.equal(state.bot, null);
    assert.deepEqual(state.todos, []);
    const topic = state.topics[0]!;
    assert.equal(topic.title, "Legacy Topic");
    assert.equal(topic.note, "keep this note");
    assert.equal(topic.workerModel, null);
    assert.equal(topic.subagentModel, null);
    assert.equal(topic.dispatch, null);
    assert.deepEqual(topic.armedWorkspaceIds, []);
  });

  it("supports setBotSession, findTopicByWorkspaceId, and resolveDefaultBotDir", t => {
    const { dir, filePath } = makeTempBoardPath();
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    t.after(() => {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    });

    assert.equal(resolveDefaultBotDir(), path.join(dir, "plugins", "paseo-board", "bot"));
    const store = new BoardStore(filePath);
    store.mutate({
      type: "setBotSession",
      bot: { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" },
    });
    assert.deepEqual(store.getState().bot, {
      workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot",
    });

    const { topicId } = store.mutate({
      type: "createTopic",
      title: "Worker Topic",
      columnId: "active",
      workspaceIds: ["ws-1"],
      workerModel: { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: "high" },
      subagentModel: { provider: "codex", model: "gpt-5.4", thinkingOptionId: null, mode: "force" },
    });
    assert.equal(store.findTopicByWorkspaceId("ws-1")?.id, topicId);
    assert.equal(findTopicByWorkspaceId(store.getState(), "ws-1")?.workerModel?.model, "claude-sonnet-4-5");
    assert.equal(findTopicByWorkspaceId(store.getState(), "ws-1")?.subagentModel?.mode, "force");

    store.mutate({ type: "updateTopic", topicId: topicId!, archived: true });
    assert.equal(store.findTopicByWorkspaceId("ws-1"), undefined);
    assert.equal(store.findTopicByWorkspaceId("ws-1", { includeArchived: true })?.id, topicId);
  });

  it("deduplicates addTodo by idempotencyKey and enforces bounded 200-item todo pruning", t => {
    const { dir, filePath } = makeTempBoardPath();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BoardStore(filePath);

    let notifications = 0;
    store.subscribe(() => { notifications++; });

    const first = store.mutate({
      type: "addTodo",
      text: "  修复登录超时  ",
      sourceWorkspaceId: "ws-src",
      sourceWorkspaceTitle: "auth",
      sourceProjectPath: "/repo/auth",
      idempotencyKey: "key-1",
    });
    assert.ok(first.todoId);
    assert.equal(notifications, 1);

    const duplicate = store.mutate({
      type: "addTodo",
      text: "修复登录超时",
      idempotencyKey: "key-1",
    });
    assert.equal(duplicate.todoId, first.todoId);
    assert.equal(notifications, 1);
    assert.equal(store.getState().todos.length, 1);

    // Dismiss the first todo so it becomes the oldest prunable entry.
    store.mutate({ type: "triageTodo", todoIds: [first.todoId!], action: "dismiss" });

    // Fill up to BOARD_TODO_LIMIT with pending todos.
    for (let i = 1; i < BOARD_TODO_LIMIT; i++) {
      store.mutate({ type: "addTodo", text: `pending-${i}` });
    }
    assert.equal(store.getState().todos.length, BOARD_TODO_LIMIT);

    // Next addTodo prunes the dismissed entry and succeeds.
    const added = store.mutate({ type: "addTodo", text: "after-prune" });
    assert.ok(added.todoId);
    assert.equal(store.getState().todos.length, BOARD_TODO_LIMIT);
    assert.equal(store.getState().todos.some(todo => todo.id === first.todoId), false);

    // Now all 200 are pending; adding another fails closed.
    assert.throws(() => store.mutate({ type: "addTodo", text: "overflow" }), /200/);
  });

  it("applies triageTodo atomically for create_topic, append_topic, and dismiss, and supports removeTodo", t => {
    const { dir, filePath } = makeTempBoardPath();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BoardStore(filePath);

    const t1 = store.mutate({ type: "addTodo", text: "重构缓存", sourceProjectPath: "/repo/cache" });
    const t2 = store.mutate({ type: "addTodo", text: "补单测" });
    const t3 = store.mutate({ type: "addTodo", text: "误操作记录" });

    // Atomic failure when any todoId is missing leaves state untouched.
    assert.throws(() => store.mutate({
      type: "triageTodo",
      todoIds: [t1.todoId!, "todo_missing"],
      action: "create_topic",
      title: "Should Fail",
    }), /todo_missing/);
    assert.equal(store.getState().topics.length, 0);
    assert.equal(store.getState().todos.find(todo => todo.id === t1.todoId)?.status, "pending");

    // create_topic defaults to backlog and inherits sourceProjectPath.
    const created = store.mutate({
      type: "triageTodo",
      todoIds: [t1.todoId!],
      action: "create_topic",
      title: "缓存重构",
    });
    assert.ok(created.topicId);
    const createdTopic = store.getState().topics.find(topic => topic.id === created.topicId)!;
    assert.equal(createdTopic.columnId, "backlog");
    assert.equal(createdTopic.note, "重构缓存");
    assert.equal(createdTopic.defaultProjectPath, "/repo/cache");
    assert.equal(store.getState().todos.find(todo => todo.id === t1.todoId)?.status, "triaged");
    assert.equal(store.getState().todos.find(todo => todo.id === t1.todoId)?.topicId, created.topicId);

    // append_topic appends to note and marks triaged.
    store.mutate({
      type: "triageTodo",
      todoIds: [t2.todoId!],
      action: "append_topic",
      topicId: created.topicId!,
    });
    assert.equal(
      store.getState().topics.find(topic => topic.id === created.topicId)?.note,
      "重构缓存\n\n补单测",
    );
    assert.equal(store.getState().todos.find(todo => todo.id === t2.todoId)?.status, "triaged");

    // dismiss + removeTodo
    store.mutate({ type: "triageTodo", todoIds: [t3.todoId!], action: "dismiss" });
    assert.equal(store.getState().todos.find(todo => todo.id === t3.todoId)?.status, "dismissed");
    store.mutate({ type: "removeTodo", todoId: t3.todoId! });
    assert.equal(store.getState().todos.some(todo => todo.id === t3.todoId), false);
  });

  it("manages armWorker/disarmWorker, detachWorkspace cleanup, and dispatch clearing on leave/archive", t => {
    const { dir, filePath } = makeTempBoardPath();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BoardStore(filePath);

    const { topicId } = store.mutate({
      type: "createTopic",
      title: "Dispatch Topic",
      columnId: "active",
      workspaceIds: ["ws-1"],
    });
    store.mutate({
      type: "updateTopic",
      topicId: topicId!,
      dispatch: { status: "dispatched", token: null, updatedAt: "2026-12-27T00:00:00.000Z" },
      origin: "bot",
    });
    store.mutate({ type: "armWorker", topicId: topicId!, workspaceId: "ws-1" });
    assert.deepEqual(store.getState().topics[0]?.armedWorkspaceIds, ["ws-1"]);

    // Arming an unattached workspace fails closed.
    assert.throws(() => store.mutate({ type: "armWorker", topicId: topicId!, workspaceId: "ws-other" }));

    // detachWorkspace disarms and resets dispatch when last workspace detaches.
    store.mutate({ type: "detachWorkspace", topicId: topicId!, workspaceId: "ws-1" });
    assert.deepEqual(store.getState().topics[0]?.armedWorkspaceIds, []);
    assert.equal(store.getState().topics[0]?.dispatch, null);

    // Moving out of active via moveCard clears queued / needs_clarification dispatch.
    store.mutate({
      type: "updateTopic",
      topicId: topicId!,
      dispatch: { status: "queued", token: "tok-1", updatedAt: "2026-12-27T00:01:00.000Z" },
    });
    store.mutate({
      type: "moveCard",
      cardKind: "topic",
      id: topicId!,
      targetColumnId: "backlog",
      origin: "ui",
    });
    assert.equal(store.getState().topics[0]?.dispatch, null);

    // Moving back to active, setting needs_clarification, then moving out via updateTopic clears it.
    store.mutate({ type: "updateTopic", topicId: topicId!, columnId: "active" });
    store.mutate({
      type: "updateTopic",
      topicId: topicId!,
      dispatch: { status: "needs_clarification", token: null, updatedAt: "2026-12-27T00:02:00.000Z" },
    });
    store.mutate({ type: "updateTopic", topicId: topicId!, columnId: "waiting" });
    assert.equal(store.getState().topics[0]?.dispatch, null);

    // Archiving while in active clears queued dispatch.
    store.mutate({ type: "updateTopic", topicId: topicId!, columnId: "active" });
    store.mutate({
      type: "updateTopic",
      topicId: topicId!,
      dispatch: { status: "queued", token: "tok-2", updatedAt: "2026-12-27T00:03:00.000Z" },
    });
    store.mutate({ type: "updateTopic", topicId: topicId!, archived: true });
    assert.equal(store.getState().topics[0]?.dispatch, null);
  });
});
