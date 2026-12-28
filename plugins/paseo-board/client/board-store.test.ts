import assert from "node:assert/strict";
import { it } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { BoardState } from "../shared/contracts.ts";
import { createInitialBoardState } from "../server/board-store.ts";
import { createBoardClientStore } from "./board-store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

type Workspace = { id: string; title: string; projectId: string; projectDisplayName: string };
type PageRequest = { subscribe?: object; filter?: { projectId?: string }; page: { cursor?: string } };
function setup(rpc: (...args: unknown[]) => unknown, refresh?: () => Promise<Workspace>,
  list?: (input: PageRequest) => Promise<unknown>,
  archive?: (id: string) => Promise<{ accepted?: boolean; error?: string }>) {
  const pending = deferred<{ entries: Workspace[]; pageInfo: { hasMore: boolean; nextCursor: string | null } }>();
  let watch!: (event: { state: BoardState }) => void;
  let change!: (event: { kind: "upsert"; workspace: Workspace } | { kind: "remove"; id: string }) => void;
  let releases = 0;
  let lists = 0;
  const released = deferred<void>();
  const client = {
    rpc,
    subscribe(_: unknown, __: unknown, onEvent: typeof watch) {
      watch = onEvent;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    paseo: {
      workspaces: {
        ref: () => ({ refresh }),
        subscribe(callback: typeof change) { change = callback; return () => {}; },
        async archive(id: string) { return archive ? archive(id) : { accepted: true }; },
        async list(input: PageRequest) {
          lists++;
          if (list) return list(input);
          return { ...await pending.promise, subscription: { async release() { releases++; released.resolve(); } } };
        },
      },
      projects: { async list() { return { projects: [] }; }, subscribe() { return () => {}; } },
    },
  };
  const store = createBoardClientStore(client as unknown as PluginClientContext);
  const initial = createInitialBoardState("2026-12-26T12:00:00.000Z");
  initial.topics.push({
    id: "a", columnId: "active", title: "Topic", note: "", workspaceIds: [], dueDate: null, order: 0,
    defaultProjectPath: null, archived: false, updatedAt: initial.updatedAt, createdAt: initial.updatedAt,
    workerModel: null, subagentModel: null, dispatch: null, armedWorkspaceIds: [],
  });
  watch({ state: initial });
  return { store, watch, initial, change, pending, released, releases: () => releases, lists: () => lists };
}

it("previews moves immediately and rolls back only the rejected action", async () => {
  const first = deferred<unknown>();
  const next = deferred<unknown>();
  const calls: unknown[] = [];
  const { store, watch, initial } = setup((_, action) => {
    calls.push(action);
    return calls.length === 1 ? first.promise : next.promise;
  });
  const move = store.mutate({ type: "moveCard", cardKind: "topic", id: "a", targetColumnId: "done" });
  const sort = store.mutate({ type: "reorderColumns", columnIds: ["review", "active"] });
  assert.equal(store.getSnapshot().state?.topics[0]?.columnId, "done");
  assert.equal(store.getSnapshot().state?.columns[0]?.id, "review");
  assert.equal(initial.topics[0]?.columnId, "active");
  const remote = structuredClone(initial);
  remote.updatedAt = "2026-12-26T12:01:00.000Z";
  remote.topics[0]!.title = "Concurrent edit";
  watch({ state: remote });
  first.resolve({ ok: false, error: "rejected", data: null });
  await assert.rejects(move, /rejected/);
  assert.equal(store.getSnapshot().state?.topics[0]?.columnId, "active");
  assert.equal(store.getSnapshot().state?.columns[0]?.id, "review");
  const confirmed = structuredClone(remote);
  confirmed.updatedAt = "2026-12-26T12:02:00.000Z";
  confirmed.columns.unshift(...confirmed.columns.splice(2, 1));
  confirmed.columns[0]!.title = "Renamed on server";
  next.resolve({ ok: true, error: null, data: { state: confirmed } });
  await sort;
  assert.deepEqual(calls, [
    { type: "moveCard", cardKind: "topic", id: "a", targetColumnId: "done", origin: "ui" },
    { type: "reorderColumns", columnIds: ["review", "active"] },
  ]);
  assert.equal(store.getSnapshot().state?.columns[0]?.title, "Renamed on server");
  watch({ state: initial });
  assert.equal(store.getSnapshot().state?.topics[0]?.title, "Concurrent edit");
  assert.equal(store.getSnapshot().state?.columns[0]?.id, "review");
  store.dispose();
});

it("retains updates and removals racing the subscribed page, without fetching further pages", async () => {
  const { store, change, pending, lists, releases } = setup(() => assert.fail());
  const ws = { id: "w", title: "old", projectId: "project", projectDisplayName: "P" };
  change({ kind: "upsert", workspace: { ...ws, title: "live" } });
  change({ kind: "remove", id: "gone" });
  const loaded = deferred<void>();
  store.subscribe(() => { if (store.getSnapshot().more) loaded.resolve(); });
  pending.resolve({ entries: [ws, { ...ws, id: "gone" }], pageInfo: { hasMore: true, nextCursor: "next" } });
  await loaded.promise;
  assert.deepEqual(store.getSnapshot().workspaces.map(w => w.title), ["live"]);
  assert.equal(lists(), 1);
  store.dispose();
  store.dispose();
  assert.equal(releases(), 1);
});

it("releases a late workspace subscription after disposal without notifying listeners", async () => {
  const { store, pending, releases, released } = setup(() => assert.fail());
  let count = 0;
  store.subscribe(() => { count++; });
  store.dispose();
  pending.resolve({ entries: [], pageInfo: { hasMore: false, nextCursor: null } });
  await released.promise;
  assert.equal(count, 0);
  assert.equal(releases(), 1);
});

it("retries a failed workspace lookup on the next board snapshot", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  let attempts = 0;
  const { store, watch, initial, pending } = setup(() => assert.fail(), async () => {
    if (!attempts++) throw new Error("connection lost");
    return { id: "w", title: "back", projectId: "project", projectDisplayName: "P" };
  });
  const state = structuredClone(initial);
  state.topics[0]!.workspaceIds = ["w"];
  watch({ state });
  const failed = deferred<void>();
  const recovered = deferred<void>();
  store.subscribe(() => {
    if (warnings.mock.callCount()) failed.resolve();
    if (store.getSnapshot().workspaces.length) recovered.resolve();
  });
  pending.resolve({ entries: [], pageInfo: { hasMore: false, nextCursor: null } });
  await failed.promise;
  watch({ state });
  await recovered.promise;
  assert.equal(attempts, 2);
  assert.deepEqual(store.getSnapshot().workspaces.map(ws => ws.title), ["back"]);
  store.dispose();
});

it("loads a project outside the initial snapshot before restricting the content search", async () => {
  const target = { id: "selected", title: "ordinary", projectId: "target", projectDisplayName: "Target" };
  const { store } = setup((_, input) => {
    const { workspaceIds, limit } = input as { workspaceIds?: string[]; limit: number };
    const ids = workspaceIds ?? Array.from({ length: limit }, (_, i) => "other-" + i);
    const items = ids.map(workspaceId => ({ workspaceId, snippet: "尧民" }));
    return { ok: true, data: { items, saturated: ids.length === limit }, error: null };
  }, undefined, async ({ filter, subscribe }) => {
    if (subscribe) return {
      entries: [], pageInfo: { hasMore: true, nextCursor: "page2" }, subscription: { async release() {} },
    };
    assert.equal(filter?.projectId, "target");
    return { entries: [target], pageInfo: { hasMore: false } };
  });
  const loaded = deferred<void>();
  store.subscribe(() => { if (store.getSnapshot().more) loaded.resolve(); });
  await loaded.promise;
  assert.equal(store.getSnapshot().workspaces.length, 0);
  await store.loadProject("target");
  const candidates = store.getSnapshot().workspaces.filter(ws => ws.projectId === "target");
  const scoped = await store.searchSessions("尧民", candidates.map(ws => ws.id));
  assert.deepEqual(scoped.items.map(h => h.workspaceId), ["selected"]);
  store.dispose();
});

it("continues a saturated agent search using only the remaining workspace ids", async () => {
  const all = Array.from({ length: 101 }, (_, i) => String(i));
  const requests: string[][] = [];
  const { store } = setup((_, input) => {
    const { workspaceIds, limit } = input as { workspaceIds: string[]; limit: number };
    requests.push(workspaceIds);
    const items = workspaceIds.slice(0, limit).map(workspaceId => ({ workspaceId, snippet: "排查" }));
    return { ok: true, data: { items, saturated: items.length === limit } };
  });
  const first = await store.searchSessions("排查", all);
  assert.equal(first.items.length, 100);
  assert.ok(first.next);
  const second = await first.next();
  assert.deepEqual(second.items.map(h => h.workspaceId), ["100"]);
  assert.equal(second.next, undefined);
  assert.deepEqual(requests, [all, ["100"]]);
  store.dispose();
});

it("reports the initial live subscription failure and retries with a live request", async () => {
  const attempts: PageRequest[] = [];
  const { store } = setup(() => assert.fail(), undefined, async input => {
    attempts.push(input);
    if (attempts.length === 1) throw new Error("offline");
    return { entries: [], pageInfo: { hasMore: false }, subscription: { async release() {} } };
  });
  const failed = deferred<void>();
  store.subscribe(() => { if (store.getSnapshot().retryPage) failed.resolve(); });
  await failed.promise;
  assert.equal(store.getSnapshot().error, "offline");
  await store.loadPage();
  assert.equal(store.getSnapshot().retryPage, false);
  assert.equal(store.getSnapshot().error, null);
  assert.deepEqual(attempts.map(request => request.subscribe), [{}, {}]);
  store.dispose();
});

it("optimistically removes an archived workspace and restores it if archiving fails", async () => {
  let failArchive = false;
  const archived: string[] = [];
  const { store, pending } = setup(() => assert.fail(), undefined, undefined, async id => {
    archived.push(id);
    if (failArchive) return { accepted: false, error: "worktree busy" };
    return { accepted: true };
  });
  const loaded = deferred<void>();
  store.subscribe(() => { if (store.getSnapshot().workspaces.length === 2) loaded.resolve(); });
  pending.resolve({
    entries: [
      { id: "w1", title: "Cron 1", projectId: "p1", projectDisplayName: "dotfiles" },
      { id: "w2", title: "Cron 2", projectId: "p1", projectDisplayName: "dotfiles" },
    ],
    pageInfo: { hasMore: false, nextCursor: null },
  });
  await loaded.promise;

  await store.archiveWorkspace("w1");
  assert.deepEqual(archived, ["w1"]);
  assert.deepEqual(store.getSnapshot().workspaces.map(w => w.id), ["w2"]);

  failArchive = true;
  await assert.rejects(store.archiveWorkspace("w2"), /worktree busy/);
  assert.deepEqual(store.getSnapshot().workspaces.map(w => w.id), ["w2"]);
  store.dispose();
});

it("filters Bot project out of projects snapshot and auto-tags UI mutations with origin", async () => {
  const calls: unknown[] = [];
  const { store, watch, initial, pending } = setup((_, action) => {
    calls.push(action);
    const next = structuredClone(initial);
    next.updatedAt = "2026-12-26T12:05:00.000Z";
    return Promise.resolve({ ok: true, error: null, data: { state: next } });
  });

  const loaded = deferred<void>();
  store.subscribe(() => { if (store.getSnapshot().workspaces.length === 2) loaded.resolve(); });
  pending.resolve({
    entries: [
      { id: "ws-bot", title: "Bot", projectId: "proj-bot", projectDisplayName: "bot" },
      { id: "ws-app", title: "App", projectId: "proj-app", projectDisplayName: "app" },
    ],
    pageInfo: { hasMore: false, nextCursor: null },
  });
  await loaded.promise;
  assert.deepEqual(store.getSnapshot().projects.map(p => p.projectId), ["proj-app", "proj-bot"]);

  // Once state.bot arrives, Bot project is filtered out of snapshot.projects.
  const withBot = structuredClone(initial);
  withBot.updatedAt = "2026-12-26T12:01:00.000Z";
  withBot.bot = { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" };
  watch({ state: withBot });
  assert.equal(store.getSnapshot().botWorkspaceId, "ws-bot");
  assert.equal(store.getSnapshot().botProjectId, "proj-bot");
  assert.deepEqual(store.getSnapshot().projects.map(p => p.projectId), ["proj-app"]);

  await store.mutate({ type: "updateTopic", topicId: "a", columnId: "review" });
  await store.mutate({ type: "updateTopic", topicId: "a", columnId: "done", origin: "bot" });
  assert.deepEqual(calls, [
    { type: "updateTopic", topicId: "a", columnId: "review", origin: "ui" },
    { type: "updateTopic", topicId: "a", columnId: "done", origin: "bot" },
  ]);
  store.dispose();
});

it("hydrates state.bot.workspaceId even when Bot workspace is outside the first workspaces page", async () => {
  const hydrated = deferred<void>();
  let refreshed = 0;
  const { store, watch, initial, pending } = setup(
    () => Promise.resolve({ ok: true, error: null, data: { state: initial } }),
    async () => {
      refreshed += 1;
      return { id: "ws-bot-442", title: "Bot", projectId: "proj-bot", projectDisplayName: "bot" };
    },
  );
  store.subscribe(() => {
    if (store.getSnapshot().workspaces.some(ws => ws.id === "ws-bot-442")) hydrated.resolve();
  });

  pending.resolve({
    entries: [{ id: "ws-1", title: "First", projectId: "proj-app", projectDisplayName: "app" }],
    pageInfo: { hasMore: true, nextCursor: "page-2" },
  });
  await Promise.resolve();

  const withBot = structuredClone(initial);
  withBot.updatedAt = "2026-12-26T12:02:00.000Z";
  withBot.bot = { workspaceId: "ws-bot-442", agentId: "ag-bot", projectId: "proj-bot" };
  watch({ state: withBot });

  await hydrated.promise;
  assert.equal(refreshed, 1);
  assert.equal(store.getSnapshot().botWorkspaceId, "ws-bot-442");
  assert.equal(store.getSnapshot().workspaces.some(ws => ws.id === "ws-bot-442"), true);
  assert.deepEqual(store.getSnapshot().projects.map(p => p.projectId), ["proj-app"]);
  store.dispose();
});
