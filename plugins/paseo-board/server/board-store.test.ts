import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { boardMutateRpc, cardOrderKey } from "../shared/contracts.ts";
import { BoardStore } from "./board-store.ts";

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
  const host = {
    handle({ name }: { name: string }, handler: (input: unknown, context?: unknown) => unknown) {
      handlers.set(name, handler);
    },
  };
  contribute(host as unknown as Parameters<typeof contribute>[0]);
  assert.deepEqual([...handlers.keys()].sort(), ["board.mutate", "board.sessions.search", "board.watch"]);
  const controller = new AbortController();
  const events: string[] = [];
  handlers.get(boardSubscribe.name)!({}, {
    signal: controller.signal,
    async push(data: unknown) { events.push(boardSubscribe.event.parse(data).state.updatedAt); },
  });
  assert.equal(events.length, 1);
  const mutate = async (input: unknown) => boardMutateRpc.output.parse(
    await handlers.get(boardMutateRpc.name)!(boardMutateRpc.input.parse(input)),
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
