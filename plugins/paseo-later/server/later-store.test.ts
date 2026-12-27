import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import {
  MAX_AGENTS,
  MAX_ITEMS_PER_AGENT,
  MAX_TEXT_LENGTH,
  laterMutateRpc,
  laterSubscribe,
  type LaterItem,
  type LaterMutateResult,
  type LaterMutation,
  type LaterState,
  type LaterStoreSnapshot,
} from "../shared/contracts.ts";
import {
  LaterStore,
  createInitialLaterState,
  resolveDefaultLaterFilePath,
} from "./later-store.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-later-test-"));
  try {
    const result = fn(dir);
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true });
      });
    }
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function makeItem(overrides: Partial<LaterItem> & { id: string }): LaterItem {
  return {
    text: "待议内容",
    status: "open",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastSentAt: null,
    ...overrides,
  };
}

function writeStateFile(filePath: string, state: LaterState): void {
  writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

describe("LaterStore", () => {
  it("cold starts without creating directories or files, then persists atomically on add and reloads", () =>
    withTempDir((dir) => {
      const filePath = path.join(dir, "nested", "later.json");
      const store = new LaterStore(filePath);

      assert.equal(existsSync(filePath), false);
      assert.equal(existsSync(path.dirname(filePath)), false);

      const initial = store.getSnapshot();
      assert.equal(initial.status, "ready");
      assert.deepEqual(initial.state.agents, {});

      const added = store.mutate({ type: "add", agentId: "agent-1", text: "  补测边界用例  " });
      assert.ok(added.itemId?.startsWith("li_"));
      assert.equal(existsSync(filePath), true);
      assert.equal(added.state.agents["agent-1"]?.length, 1);
      assert.equal(added.state.agents["agent-1"]?.[0]?.text, "补测边界用例");
      assert.equal(added.state.agents["agent-1"]?.[0]?.order, 0);
      assert.equal(added.state.agents["agent-1"]?.[0]?.lastSentAt, null);

      const reloaded = new LaterStore(filePath);
      const reloadedSnap = reloaded.getSnapshot();
      assert.equal(reloadedSnap.status, "ready");
      assert.deepEqual(reloadedSnap.state, added.state);
    }));

  it("update trims text, preserves createdAt/order/lastSentAt, enforces length limits, and rejects missing targets", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "later.json"));
      const added = store.mutate({ type: "add", agentId: "agent-1", text: "初始内容" });
      const sent = store.mutate({ type: "markSent", agentId: "agent-1", itemId: added.itemId! });
      const before = sent.state.agents["agent-1"]![0]!;

      const updated = store.mutate({
        type: "update",
        agentId: "agent-1",
        itemId: added.itemId!,
        text: "  更新后的内容  ",
      });
      const after = updated.state.agents["agent-1"]![0]!;
      assert.equal(after.text, "更新后的内容");
      assert.equal(after.createdAt, before.createdAt);
      assert.equal(after.order, before.order);
      assert.equal(after.lastSentAt, before.lastSentAt);
      assert.ok(Date.parse(after.updatedAt) > Date.parse(before.updatedAt));

      // Exactly MAX_TEXT_LENGTH (4000) is allowed; 4001 and blank are rejected
      const exact4000 = "a".repeat(MAX_TEXT_LENGTH);
      const maxRes = store.mutate({
        type: "update",
        agentId: "agent-1",
        itemId: added.itemId!,
        text: `  ${exact4000}  `,
      });
      assert.equal(maxRes.state.agents["agent-1"]![0]!.text.length, MAX_TEXT_LENGTH);

      assert.throws(() =>
        store.mutate({
          type: "update",
          agentId: "agent-1",
          itemId: added.itemId!,
          text: "b".repeat(MAX_TEXT_LENGTH + 1),
        }),
      );
      assert.throws(() =>
        store.mutate({
          type: "update",
          agentId: "agent-1",
          itemId: added.itemId!,
          text: "   \n\t  ",
        }),
      );

      // Missing agentId or itemId throws
      assert.throws(() =>
        store.mutate({
          type: "update",
          agentId: "agent-missing",
          itemId: added.itemId!,
          text: "合法",
        }),
      );
      assert.throws(() =>
        store.mutate({
          type: "update",
          agentId: "agent-1",
          itemId: "li_missing",
          text: "合法",
        }),
      );
    }));

  it("setStatus handles open/done transitions, reopen ordering, open->open stability, and missing targets", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "later.json"));
      const a = store.mutate({ type: "add", agentId: "agent-1", text: "第一条" });
      const b = store.mutate({ type: "add", agentId: "agent-1", text: "第二条" });

      // open -> open keeps existing order
      const openAgain = store.mutate({
        type: "setStatus",
        agentId: "agent-1",
        itemId: a.itemId!,
        status: "open",
      });
      assert.equal(openAgain.state.agents["agent-1"]!.find((i) => i.id === a.itemId)?.order, 0);

      // open -> done
      const doneA = store.mutate({
        type: "setStatus",
        agentId: "agent-1",
        itemId: a.itemId!,
        status: "done",
      });
      assert.equal(
        doneA.state.agents["agent-1"]!.find((i) => i.id === a.itemId)?.status,
        "done",
      );

      // done -> open appends to end of current open items (maxOpenOrder + 10 = 20)
      const reopenedWithOpen = store.mutate({
        type: "setStatus",
        agentId: "agent-1",
        itemId: a.itemId!,
        status: "open",
      });
      const itemA = reopenedWithOpen.state.agents["agent-1"]!.find((i) => i.id === a.itemId)!;
      assert.equal(itemA.status, "open");
      assert.equal(itemA.order, 20);

      // done -> open when no other open items exist resets order to 0
      store.mutate({ type: "setStatus", agentId: "agent-1", itemId: a.itemId!, status: "done" });
      store.mutate({ type: "setStatus", agentId: "agent-1", itemId: b.itemId!, status: "done" });
      const reopenedAlone = store.mutate({
        type: "setStatus",
        agentId: "agent-1",
        itemId: a.itemId!,
        status: "open",
      });
      assert.equal(
        reopenedAlone.state.agents["agent-1"]!.find((i) => i.id === a.itemId)?.order,
        0,
      );

      // Missing agentId or itemId throws
      assert.throws(() =>
        store.mutate({
          type: "setStatus",
          agentId: "agent-missing",
          itemId: a.itemId!,
          status: "done",
        }),
      );
      assert.throws(() =>
        store.mutate({
          type: "setStatus",
          agentId: "agent-1",
          itemId: "li_missing",
          status: "done",
        }),
      );
    }));

  it("markSent records and advances lastSentAt without changing status, and rejects missing targets", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "later.json"));
      const added = store.mutate({ type: "add", agentId: "agent-1", text: "待发送" });

      const first = store.mutate({ type: "markSent", agentId: "agent-1", itemId: added.itemId! });
      const firstItem = first.state.agents["agent-1"]![0]!;
      assert.equal(firstItem.status, "open");
      assert.ok(firstItem.lastSentAt);

      const second = store.mutate({ type: "markSent", agentId: "agent-1", itemId: added.itemId! });
      const secondItem = second.state.agents["agent-1"]![0]!;
      assert.equal(secondItem.status, "open");
      assert.ok(secondItem.lastSentAt);
      assert.ok(Date.parse(secondItem.lastSentAt) > Date.parse(firstItem.lastSentAt));

      assert.throws(() =>
        store.mutate({ type: "markSent", agentId: "agent-missing", itemId: added.itemId! }),
      );
      assert.throws(() =>
        store.mutate({ type: "markSent", agentId: "agent-1", itemId: "li_missing" }),
      );
    }));

  it("moveToTop reorders open items, rejects done/missing items, and normalizes extreme orders without touching done items", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "later.json"));
      const a = store.mutate({ type: "add", agentId: "agent-1", text: "A" });
      const b = store.mutate({ type: "add", agentId: "agent-1", text: "B" });
      const c = store.mutate({ type: "add", agentId: "agent-1", text: "C" });

      // Normal moveToTop places target at minOpenOrder - 10
      const topped = store.mutate({ type: "moveToTop", agentId: "agent-1", itemId: c.itemId! });
      assert.equal(topped.state.agents["agent-1"]!.find((i) => i.id === c.itemId)?.order, -10);

      // Rejects done item and missing targets
      store.mutate({ type: "setStatus", agentId: "agent-1", itemId: a.itemId!, status: "done" });
      assert.throws(() =>
        store.mutate({ type: "moveToTop", agentId: "agent-1", itemId: a.itemId! }),
      );
      assert.throws(() =>
        store.mutate({ type: "moveToTop", agentId: "agent-missing", itemId: b.itemId! }),
      );
      assert.throws(() =>
        store.mutate({ type: "moveToTop", agentId: "agent-1", itemId: "li_missing" }),
      );

      // Normalization cases: negative overflow (-1e9), positive overflow (>1e9), extreme float (-1e20)
      const extremeCases: Array<{
        name: string;
        orders: [number, number, number];
      }> = [
        { name: "neg-overflow", orders: [-1e9, 5, 25] },
        { name: "pos-overflow", orders: [1e9 + 20, 1e9 + 30, 1e9 + 40] },
        { name: "float-precision-loss", orders: [-1e20, -1e19, 0] },
      ];

      for (const tc of extremeCases) {
        const extremePath = path.join(dir, `${tc.name}.json`);
        writeStateFile(extremePath, {
          version: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          agents: {
            "agent-1": [
              makeItem({ id: "li_1", order: tc.orders[0] }),
              makeItem({ id: "li_2", order: tc.orders[1] }),
              makeItem({ id: "li_3", order: tc.orders[2] }),
              makeItem({ id: "li_done", status: "done", order: -777 }),
            ],
          },
        });

        const extremeStore = new LaterStore(extremePath);
        const res = extremeStore.mutate({
          type: "moveToTop",
          agentId: "agent-1",
          itemId: "li_3",
        });
        const items = res.state.agents["agent-1"]!;
        assert.equal(items.find((i) => i.id === "li_3")?.order, 0, `${tc.name}: target at 0`);
        assert.equal(items.find((i) => i.id === "li_1")?.order, 10, `${tc.name}: first other at 10`);
        assert.equal(items.find((i) => i.id === "li_2")?.order, 20, `${tc.name}: second other at 20`);
        assert.equal(
          items.find((i) => i.id === "li_done")?.order,
          -777,
          `${tc.name}: done item untouched`,
        );
      }
    }));

  it("remove and clearDone are idempotent without writes or broadcasts and immediately reclaim empty buckets", () =>
    withTempDir((dir) => {
      const filePath = path.join(dir, "later.json");
      const store = new LaterStore(filePath);
      let notifications = 0;
      store.subscribe(() => {
        notifications += 1;
      });

      const initialSnap = store.getSnapshot();
      assert.equal(initialSnap.status, "ready");
      const initialUpdatedAt = initialSnap.state.updatedAt;

      // Cold-start no-op remove & clearDone do not create files, advance updatedAt, or notify
      const coldRemove = store.mutate({ type: "remove", agentId: "agent-1", itemId: "li_none" });
      const coldClear = store.mutate({ type: "clearDone", agentId: "agent-1" });
      assert.equal(existsSync(filePath), false);
      assert.equal(coldRemove.state.updatedAt, initialUpdatedAt);
      assert.equal(coldClear.state.updatedAt, initialUpdatedAt);
      assert.equal(notifications, 0);

      // Existing bucket no-ops
      const a = store.mutate({ type: "add", agentId: "agent-1", text: "A" });
      const b = store.mutate({ type: "add", agentId: "agent-1", text: "B" });
      assert.equal(notifications, 2);
      const beforeNoopUpdatedAt = b.state.updatedAt;

      const noopRemove = store.mutate({ type: "remove", agentId: "agent-1", itemId: "li_missing" });
      const noopClear = store.mutate({ type: "clearDone", agentId: "agent-1" });
      assert.equal(noopRemove.state.updatedAt, beforeNoopUpdatedAt);
      assert.equal(noopClear.state.updatedAt, beforeNoopUpdatedAt);
      assert.equal(notifications, 2);

      // Reclaim all-done bucket via clearDone
      store.mutate({ type: "setStatus", agentId: "agent-1", itemId: a.itemId!, status: "done" });
      store.mutate({ type: "setStatus", agentId: "agent-1", itemId: b.itemId!, status: "done" });
      const cleared = store.mutate({ type: "clearDone", agentId: "agent-1" });
      assert.equal(Object.hasOwn(cleared.state.agents, "agent-1"), false);

      // Reclaim single-item bucket via remove
      const c = store.mutate({ type: "add", agentId: "agent-2", text: "C" });
      const removed = store.mutate({ type: "remove", agentId: "agent-2", itemId: c.itemId! });
      assert.equal(Object.hasOwn(removed.state.agents, "agent-2"), false);
    }));

  it("enforces MAX_TEXT_LENGTH and MAX_ITEMS_PER_AGENT limits and recovers after remove or clearDone", () =>
    withTempDir((dir) => {
      const textStore = new LaterStore(path.join(dir, "text.json"));
      const ok4000 = textStore.mutate({
        type: "add",
        agentId: "agent-1",
        text: ` ${"x".repeat(MAX_TEXT_LENGTH)} `,
      });
      assert.equal(ok4000.state.agents["agent-1"]![0]!.text.length, MAX_TEXT_LENGTH);
      assert.throws(() =>
        textStore.mutate({
          type: "add",
          agentId: "agent-1",
          text: "x".repeat(MAX_TEXT_LENGTH + 1),
        }),
      );

      const limitPath = path.join(dir, "limit.json");
      const fullItems = Array.from({ length: MAX_ITEMS_PER_AGENT }, (_, index) =>
        makeItem({ id: `li_${index}`, order: index * 10 }),
      );
      writeStateFile(limitPath, {
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        agents: { "agent-full": fullItems },
      });

      const limitStore = new LaterStore(limitPath);
      assert.throws(() =>
        limitStore.mutate({ type: "add", agentId: "agent-full", text: "超出上限" }),
      );

      // Removing 1 item allows adding again
      limitStore.mutate({ type: "remove", agentId: "agent-full", itemId: "li_0" });
      const afterRemoveAdd = limitStore.mutate({
        type: "add",
        agentId: "agent-full",
        text: "删除后可再加",
      });
      assert.equal(afterRemoveAdd.state.agents["agent-full"]?.length, MAX_ITEMS_PER_AGENT);

      // Marking 1 item done and calling clearDone also allows adding again
      limitStore.mutate({
        type: "setStatus",
        agentId: "agent-full",
        itemId: "li_1",
        status: "done",
      });
      limitStore.mutate({ type: "clearDone", agentId: "agent-full" });
      const afterClearAdd = limitStore.mutate({
        type: "add",
        agentId: "agent-full",
        text: "清理完成后可再加",
      });
      assert.equal(afterClearAdd.state.agents["agent-full"]?.length, MAX_ITEMS_PER_AGENT);
    }));

  it("enforces MAX_AGENTS: evicts oldest all-done bucket by latest item timestamp, spares mixed buckets, and fails closed for new agents when all have open items", () =>
    withTempDir((dir) => {
      const evictPath = path.join(dir, "evict.json");
      const agents: Record<string, LaterItem[]> = {};
      for (let i = 0; i < MAX_AGENTS; i += 1) {
        agents[`agent-${i}`] = [
          makeItem({
            id: `li_${i}`,
            status: "open",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ];
      }

      // Mixed open+done bucket with the oldest timestamps overall: must NEVER be evicted
      agents["agent-0"] = [
        makeItem({ id: "li_mix_done", status: "done", updatedAt: "2020-01-01T00:00:00.000Z" }),
        makeItem({ id: "li_mix_open", status: "open", updatedAt: "2020-01-01T00:00:00.000Z" }),
      ];
      // Multi-item all-done bucket: oldest item is 2021, but latest updatedAt is 2025-12-01
      agents["agent-1"] = [
        makeItem({ id: "li_d1_old", status: "done", updatedAt: "2021-01-01T00:00:00.000Z" }),
        makeItem({ id: "li_d1_new", status: "done", updatedAt: "2025-12-01T00:00:00.000Z" }),
      ];
      // Single-item all-done bucket with latest updatedAt 2025-06-01 -> earlier than agent-1
      agents["agent-2"] = [
        makeItem({ id: "li_d2", status: "done", updatedAt: "2025-06-01T00:00:00.000Z" }),
      ];

      writeStateFile(evictPath, {
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        agents,
      });

      const store = new LaterStore(evictPath);

      // First new agent evicts agent-2 (2025-06-01), NOT agent-0 (mixed) or agent-1 (latest 2025-12-01)
      const firstNew = store.mutate({ type: "add", agentId: "agent-new-1", text: "新会话1" });
      assert.equal(Object.hasOwn(firstNew.state.agents, "agent-2"), false);
      assert.equal(Object.hasOwn(firstNew.state.agents, "agent-1"), true);
      assert.equal(Object.hasOwn(firstNew.state.agents, "agent-0"), true);
      assert.equal(Object.hasOwn(firstNew.state.agents, "agent-new-1"), true);

      // Second new agent evicts agent-1 (the remaining all-done bucket)
      const secondNew = store.mutate({ type: "add", agentId: "agent-new-2", text: "新会话2" });
      assert.equal(Object.hasOwn(secondNew.state.agents, "agent-1"), false);
      assert.equal(Object.hasOwn(secondNew.state.agents, "agent-0"), true);
      assert.equal(Object.keys(secondNew.state.agents).length, MAX_AGENTS);

      // Now all 500 agents have open items: adding to an existing agent still succeeds
      const existingAdd = store.mutate({
        type: "add",
        agentId: "agent-0",
        text: "已有会话继续新增",
      });
      assert.equal(existingAdd.state.agents["agent-0"]?.length, 3);

      // Adding a new agent fails closed and loses zero open items
      const beforeFail = store.getSnapshot();
      assert.throws(() =>
        store.mutate({ type: "add", agentId: "agent-overflow", text: "不应淘汰未完成" }),
      );
      assert.deepEqual(store.getSnapshot(), beforeFail);
    }));

  it("defends against prototype pollution on disk and mutations, while allowing safe Object.prototype keys like toString", () =>
    withTempDir((dir) => {
      // Disk files containing forbidden prototype keys enter corrupted lock state without overwriting
      for (const badKey of ["__proto__", "constructor", "prototype"]) {
        const badPath = path.join(dir, `bad-${badKey}.json`);
        const raw = `{"version":1,"updatedAt":"2026-01-01T00:00:00.000Z","agents":{"${badKey}":[]}}`;
        writeFileSync(badPath, raw, "utf8");

        const badStore = new LaterStore(badPath);
        assert.equal(badStore.getSnapshot().status, "corrupted");
        assert.throws(() => badStore.mutate({ type: "add", agentId: "agent-1", text: "x" }));
        assert.equal(readFileSync(badPath, "utf8"), raw);
      }

      // Direct mutations with forbidden or blank agentIds are rejected
      const store = new LaterStore(path.join(dir, "safe.json"));
      for (const invalidAgentId of ["__proto__", "constructor", "prototype", "", "   "]) {
        assert.throws(() =>
          store.mutate({ type: "add", agentId: invalidAgentId, text: "非法键" }),
        );
      }

      // Safe key colliding with Object.prototype ("toString") works across all mutations via Object.hasOwn
      const noopRemove = store.mutate({ type: "remove", agentId: "toString", itemId: "li_none" });
      assert.equal(Object.hasOwn(noopRemove.state.agents, "toString"), false);
      const noopClear = store.mutate({ type: "clearDone", agentId: "toString" });
      assert.equal(Object.hasOwn(noopClear.state.agents, "toString"), false);
      assert.throws(() =>
        store.mutate({ type: "update", agentId: "toString", itemId: "li_none", text: "x" }),
      );

      const first = store.mutate({ type: "add", agentId: "toString", text: "第一条" });
      const second = store.mutate({ type: "add", agentId: "toString", text: "第二条" });
      store.mutate({ type: "update", agentId: "toString", itemId: first.itemId!, text: "改过" });
      store.mutate({ type: "markSent", agentId: "toString", itemId: first.itemId! });
      const topped = store.mutate({ type: "moveToTop", agentId: "toString", itemId: second.itemId! });
      assert.equal(topped.state.agents["toString"]?.find((i) => i.id === second.itemId)?.order, -10);
      store.mutate({
        type: "setStatus",
        agentId: "toString",
        itemId: first.itemId!,
        status: "done",
      });
      const afterClear = store.mutate({ type: "clearDone", agentId: "toString" });
      assert.equal(afterClear.state.agents["toString"]?.length, 1);
      const afterRemove = store.mutate({
        type: "remove",
        agentId: "toString",
        itemId: second.itemId!,
      });
      assert.equal(Object.hasOwn(afterRemove.state.agents, "toString"), false);
    }));

  it("deduplicates add with bounded 200-entry FIFO idempotencyKey cache, isolates agents, allows recreate after remove, and does not cache failures", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "idem.json"));
      let notifications = 0;
      store.subscribe(() => {
        notifications += 1;
      });

      // Same (agentId, key) deduplicates without advancing updatedAt or broadcasting
      const first = store.mutate({
        type: "add",
        agentId: "agent-1",
        text: "只存一次",
        idempotencyKey: "shared-key",
      });
      const dup = store.mutate({
        type: "add",
        agentId: "agent-1",
        text: "只存一次",
        idempotencyKey: "shared-key",
      });
      assert.equal(dup.itemId, first.itemId);
      assert.equal(dup.state.agents["agent-1"]?.length, 1);
      assert.equal(dup.state.updatedAt, first.state.updatedAt);
      assert.equal(notifications, 1);

      // Different agentId with the same idempotencyKey is isolated
      const otherAgent = store.mutate({
        type: "add",
        agentId: "agent-2",
        text: "另一会话同 key",
        idempotencyKey: "shared-key",
      });
      assert.equal(otherAgent.state.agents["agent-2"]?.length, 1);
      assert.equal(notifications, 2);

      // Removing the item allows the same idempotencyKey to create a new item
      store.mutate({ type: "remove", agentId: "agent-1", itemId: first.itemId! });
      const recreated = store.mutate({
        type: "add",
        agentId: "agent-1",
        text: "删除后重建",
        idempotencyKey: "shared-key",
      });
      assert.notEqual(recreated.itemId, first.itemId);
      assert.equal(recreated.state.agents["agent-1"]?.length, 1);

      // Failed add (e.g. MAX_ITEMS_PER_AGENT reached) does not pollute idempotency cache
      const limitPath = path.join(dir, "idem-limit.json");
      writeStateFile(limitPath, {
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        agents: {
          "agent-full": Array.from({ length: MAX_ITEMS_PER_AGENT }, (_, index) =>
            makeItem({ id: `li_${index}`, order: index * 10 }),
          ),
        },
      });
      const limitStore = new LaterStore(limitPath);
      assert.throws(() =>
        limitStore.mutate({
          type: "add",
          agentId: "agent-full",
          text: "超限失败",
          idempotencyKey: "retry-after-fail",
        }),
      );
      limitStore.mutate({ type: "remove", agentId: "agent-full", itemId: "li_0" });
      const retried = limitStore.mutate({
        type: "add",
        agentId: "agent-full",
        text: "清理后重试成功",
        idempotencyKey: "retry-after-fail",
      });
      assert.ok(retried.itemId?.startsWith("li_"));
      assert.equal(retried.state.agents["agent-full"]?.length, MAX_ITEMS_PER_AGENT);

      // Bounded 200-entry FIFO eviction (hits do NOT refresh FIFO order)
      const fifoStore = new LaterStore(path.join(dir, "fifo.json"));
      const recorded: Array<{ agentId: string; key: string; itemId: string }> = [];
      for (let i = 0; i < 200; i += 1) {
        const agentId = `bucket-${Math.floor(i / 70)}`; // 70 + 70 + 60 = 200, all < MAX_ITEMS_PER_AGENT
        const key = `k-${i}`;
        const res = fifoStore.mutate({
          type: "add",
          agentId,
          text: `item ${i}`,
          idempotencyKey: key,
        });
        recorded.push({ agentId, key, itemId: res.itemId! });
      }

      // All 200 keys hit cache; hitting k-0 must NOT refresh its FIFO position
      for (const entry of recorded) {
        const hit = fifoStore.mutate({
          type: "add",
          agentId: entry.agentId,
          text: "duplicate",
          idempotencyKey: entry.key,
        });
        assert.equal(hit.itemId, entry.itemId);
      }
      assert.equal(fifoStore.getSnapshot().status, "ready");
      const countBefore201 =
        (fifoStore.getSnapshot() as Extract<LaterStoreSnapshot, { status: "ready" }>).state.agents[
          "bucket-0"
        ]!.length;
      assert.equal(countBefore201, 70);

      // Adding 201st distinct key evicts k-0 (oldest), while k-1 remains cached
      fifoStore.mutate({
        type: "add",
        agentId: "bucket-3",
        text: "item 200",
        idempotencyKey: "k-200",
      });

      // Verify k-1 still deduplicates BEFORE re-adding k-0 (which would evict k-1)
      const k1Hit = fifoStore.mutate({
        type: "add",
        agentId: recorded[1]!.agentId,
        text: "should still dedup",
        idempotencyKey: recorded[1]!.key,
      });
      assert.equal(k1Hit.itemId, recorded[1]!.itemId);
      assert.equal(k1Hit.state.agents["bucket-0"]?.length, 70);

      // Now verify k-0 was evicted and creates a new item
      const k0Recreated = fifoStore.mutate({
        type: "add",
        agentId: recorded[0]!.agentId,
        text: "recreated after FIFO eviction",
        idempotencyKey: recorded[0]!.key,
      });
      assert.notEqual(k0Recreated.itemId, recorded[0]!.itemId);
      assert.equal(k0Recreated.state.agents["bucket-0"]?.length, 71);
    }));

  it("enters corrupted lock state on bad JSON, schema violations, limit overflows, duplicate ids, or directory path and rejects all 7 mutations without altering disk bytes", () =>
    withTempDir((dir) => {
      const makeOverAgents = () => {
        const agents: Record<string, LaterItem[]> = {};
        for (let i = 0; i <= MAX_AGENTS; i += 1) {
          agents[`agent-${i}`] = [makeItem({ id: `li_${i}` })];
        }
        return JSON.stringify({ version: 1, updatedAt: "2026-01-01T00:00:00.000Z", agents });
      };

      const makeOverItems = () =>
        JSON.stringify({
          version: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          agents: {
            "agent-1": Array.from({ length: MAX_ITEMS_PER_AGENT + 1 }, (_, i) =>
              makeItem({ id: `li_${i}`, order: i * 10 }),
            ),
          },
        });

      const cases: Array<{ name: string; raw: string; match: RegExp }> = [
        { name: "invalid-json", raw: "{ not valid json !!!\x00", match: /JSON/ },
        {
          name: "wrong-version",
          raw: JSON.stringify({ version: 2, updatedAt: "2026-01-01T00:00:00.000Z", agents: {} }),
          match: /schema/,
        },
        { name: "over-max-agents", raw: makeOverAgents(), match: new RegExp(String(MAX_AGENTS)) },
        { name: "over-max-items", raw: makeOverItems(), match: /schema/ },
        {
          name: "duplicate-id",
          raw: JSON.stringify({
            version: 1,
            updatedAt: "2026-01-01T00:00:00.000Z",
            agents: {
              "agent-1": [makeItem({ id: "li_same" }), makeItem({ id: "li_same", order: 10 })],
            },
          }),
          match: /duplicate item id/,
        },
      ];

      const allSevenMutations: LaterMutation[] = [
        { type: "add", agentId: "agent-1", text: "x" },
        { type: "update", agentId: "agent-1", itemId: "li_1", text: "y" },
        { type: "setStatus", agentId: "agent-1", itemId: "li_1", status: "done" },
        { type: "markSent", agentId: "agent-1", itemId: "li_1" },
        { type: "moveToTop", agentId: "agent-1", itemId: "li_1" },
        { type: "remove", agentId: "agent-1", itemId: "li_1" },
        { type: "clearDone", agentId: "agent-1" },
      ];

      for (const tc of cases) {
        const filePath = path.join(dir, `${tc.name}.json`);
        const rawBytes = Buffer.from(tc.raw, "utf8");
        writeFileSync(filePath, rawBytes);

        const store = new LaterStore(filePath);
        const snap = store.getSnapshot();
        assert.equal(snap.status, "corrupted", tc.name);
        assert.equal(snap.filePath, filePath);
        assert.match(snap.error, tc.match);

        for (const mutation of allSevenMutations) {
          assert.throws(
            () => store.mutate(mutation),
            (err: unknown) => err instanceof Error && err.message.includes(filePath),
            `${tc.name}: ${mutation.type} must throw`,
          );
        }
        assert.equal(
          Buffer.compare(readFileSync(filePath), rawBytes),
          0,
          `${tc.name}: disk bytes must remain identical`,
        );
      }

      // Target path being a directory also enters corrupted lock state
      const dirAsFile = path.join(dir, "as-dir.json");
      mkdirSync(dirAsFile);
      const dirStore = new LaterStore(dirAsFile);
      const dirSnap = dirStore.getSnapshot();
      assert.equal(dirSnap.status, "corrupted");
      assert.equal(dirSnap.filePath, dirAsFile);
      assert.throws(() => dirStore.mutate({ type: "add", agentId: "agent-1", text: "x" }));
    }));

  it("rolls back in-memory state, skips broadcast, and cleans up temp files when atomic rename fails", () =>
    withTempDir((dir) => {
      const filePath = path.join(dir, "later.json");
      const store = new LaterStore(filePath);
      const before = store.getSnapshot();

      let notifications = 0;
      store.subscribe(() => {
        notifications += 1;
      });

      // Occupy the target path with a non-empty directory so renameSync fails reliably
      mkdirSync(filePath, { recursive: true });
      writeFileSync(path.join(filePath, "blocker"), "occupied", "utf8");

      assert.throws(() => store.mutate({ type: "add", agentId: "agent-1", text: "落盘应失败" }));

      assert.deepEqual(store.getSnapshot(), before);
      assert.equal(notifications, 0);
      const leftoverTemps = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
      assert.deepEqual(leftoverTemps, []);
    }));

  it("guarantees strictly monotonic updatedAt under rapid mutations and future-dated persisted state", () =>
    withTempDir((dir) => {
      const rapidStore = new LaterStore(path.join(dir, "rapid.json"));
      const initialSnap = rapidStore.getSnapshot();
      assert.equal(initialSnap.status, "ready");
      let prevTs = Date.parse(initialSnap.state.updatedAt);

      for (let i = 0; i < 20; i += 1) {
        const res = rapidStore.mutate({
          type: "add",
          agentId: "agent-1",
          text: `rapid-${i}`,
        });
        const nextTs = Date.parse(res.state.updatedAt);
        assert.ok(nextTs > prevTs, `iteration ${i}: ${nextTs} > ${prevTs}`);
        prevTs = nextTs;
      }

      const futurePath = path.join(dir, "future.json");
      writeStateFile(futurePath, {
        version: 1,
        updatedAt: "2099-01-01T00:00:00.000Z",
        agents: {},
      });
      const futureStore = new LaterStore(futurePath);
      const r1 = futureStore.mutate({ type: "add", agentId: "agent-1", text: "f1" });
      const r2 = futureStore.mutate({ type: "add", agentId: "agent-1", text: "f2" });
      const r3 = futureStore.mutate({ type: "add", agentId: "agent-1", text: "f3" });
      assert.equal(r1.state.updatedAt, "2099-01-01T00:00:00.001Z");
      assert.equal(r2.state.updatedAt, "2099-01-01T00:00:00.002Z");
      assert.equal(r3.state.updatedAt, "2099-01-01T00:00:00.003Z");
    }));

  it("isolates internal state from external mutations to getSnapshot, mutate results, and listener payloads", () =>
    withTempDir((dir) => {
      const store = new LaterStore(path.join(dir, "immut.json"));

      const secondListenerTexts: string[] = [];
      store.subscribe((snap) => {
        if (snap.status === "ready") {
          const item = snap.state.agents["agent-1"]?.[0];
          if (item) item.text = "tampered-by-listener-1";
          snap.state.agents["injected"] = [];
        }
      });
      store.subscribe((snap) => {
        if (snap.status === "ready") {
          secondListenerTexts.push(snap.state.agents["agent-1"]?.[0]?.text ?? "");
          assert.equal(Object.hasOwn(snap.state.agents, "injected"), false);
        }
      });

      const res = store.mutate({ type: "add", agentId: "agent-1", text: "原始文案" });
      assert.deepEqual(secondListenerTexts, ["原始文案"]);

      // Mutate returned mutate() result
      res.state.agents["agent-1"]![0]!.text = "tampered-by-mutate-result";
      res.state.agents["injected-2"] = [];

      // Mutate returned getSnapshot() result
      const snap = store.getSnapshot();
      assert.equal(snap.status, "ready");
      assert.equal(snap.state.agents["agent-1"]?.[0]?.text, "原始文案");
      assert.equal(Object.hasOwn(snap.state.agents, "injected"), false);
      assert.equal(Object.hasOwn(snap.state.agents, "injected-2"), false);

      snap.state.agents["agent-1"]![0]!.text = "tampered-by-snapshot";
      delete snap.state.agents["agent-1"];

      // Store internal state remains pristine
      const fresh = store.getSnapshot();
      assert.equal(fresh.status, "ready");
      assert.equal(fresh.state.agents["agent-1"]?.[0]?.text, "原始文案");
    }));

  it("isolates subscriber errors and resolves default file path from PASEO_HOME", () =>
    withTempDir((dir) => {
      const prev = process.env.PASEO_HOME;
      process.env.PASEO_HOME = dir;
      try {
        assert.equal(
          resolveDefaultLaterFilePath(),
          path.join(dir, "plugin-data", "paseo-later", "later.json"),
        );
      } finally {
        if (prev === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = prev;
      }

      const initial = createInitialLaterState("2026-01-01T00:00:00.000Z");
      assert.deepEqual(initial, {
        version: 1,
        agents: {},
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      const store = new LaterStore(path.join(dir, "sub.json"));
      const received: LaterStoreSnapshot[] = [];
      store.subscribe(() => {
        throw new Error("boom");
      });
      store.subscribe((snap) => {
        received.push(snap);
      });

      store.mutate({ type: "add", agentId: "agent-1", text: "广播测试" });
      assert.equal(received.length, 1);
      assert.equal(received[0]?.status, "ready");
    }));

  it("fails closed as corrupted when disk file contains untrimmed agentId keys", () =>
    withTempDir((dir) => {
      const filePath = path.join(dir, "untrimmed.json");
      const raw = JSON.stringify({
        version: 1,
        agents: {
          a1: [
            {
              id: "li_1",
              text: "first",
              status: "open",
              order: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSentAt: null,
            },
          ],
          " a1 ": [
            {
              id: "li_2",
              text: "second",
              status: "open",
              order: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSentAt: null,
            },
          ],
        },
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      writeFileSync(filePath, raw, "utf8");
      const store = new LaterStore(filePath);
      const snap = store.getSnapshot();
      assert.equal(snap.status, "corrupted");
      assert.throws(() => store.mutate({ type: "add", agentId: "a1", text: "blocked" }));
      assert.equal(readFileSync(filePath, "utf8"), raw);
    }));
});

describe("index.server.ts handlers", () => {
  function mountServer(paseoHome: string) {
    const prev = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    let watchHandler:
      | ((
          input: Record<string, never>,
          ctx: { push: (event: LaterStoreSnapshot) => Promise<void>; signal: AbortSignal },
        ) => void)
      | undefined;
    let mutateHandler: ((input: LaterMutation) => Promise<LaterMutateResult>) | undefined;

    const mockServer = {
      handle(def: unknown, handler: unknown) {
        if (def === laterSubscribe) {
          watchHandler = handler as typeof watchHandler;
        } else if (def === laterMutateRpc) {
          mutateHandler = handler as typeof mutateHandler;
        }
      },
    } as unknown as PluginServerContext;

    try {
      const dispose = contribute(mockServer);
      assert.ok(watchHandler, "later.watch should be registered");
      assert.ok(mutateHandler, "later.mutate should be registered");
      return { watchHandler, mutateHandler, dispose };
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
    }
  }

  it("pushes initial ready snapshot on later.watch and streams later.mutate updates until aborted", async () =>
    withTempDir(async (dir) => {
      const { watchHandler, mutateHandler, dispose } = mountServer(dir);
      const events: LaterStoreSnapshot[] = [];
      const controller = new AbortController();

      watchHandler(
        {},
        {
          push: async (event) => {
            events.push(event);
          },
          signal: controller.signal,
        },
      );

      assert.equal(events.length, 1);
      assert.equal(events[0]?.status, "ready");
      if (events[0]?.status === "ready") {
        assert.deepEqual(events[0].state.agents, {});
      }

      const res = await mutateHandler({
        type: "add",
        agentId: "agent-rpc",
        text: "通过 RPC 新增",
      });
      assert.equal(res.ok, true);
      assert.equal(events.length, 2);
      assert.equal(events[1]?.status, "ready");
      if (events[1]?.status === "ready") {
        assert.equal(events[1].state.agents["agent-rpc"]?.[0]?.text, "通过 RPC 新增");
      }

      controller.abort();
      await mutateHandler({
        type: "add",
        agentId: "agent-rpc",
        text: "断连后不再推送",
      });
      assert.equal(events.length, 2);
      dispose();
    }));

  it("pushes corrupted snapshot on later.watch and returns ok:false on later.mutate", async () =>
    withTempDir(async (dir) => {
      const filePath = path.join(dir, "plugin-data", "paseo-later", "later.json");
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, "{ broken", "utf8");

      const { watchHandler, mutateHandler, dispose } = mountServer(dir);
      const events: LaterStoreSnapshot[] = [];
      const controller = new AbortController();

      watchHandler(
        {},
        {
          push: async (event) => {
            events.push(event);
          },
          signal: controller.signal,
        },
      );

      assert.equal(events.length, 1);
      assert.equal(events[0]?.status, "corrupted");
      if (events[0]?.status === "corrupted") {
        assert.equal(events[0].filePath, filePath);
      }

      const res = await mutateHandler({
        type: "add",
        agentId: "agent-rpc",
        text: "损坏态拒绝写入",
      });
      assert.equal(res.ok, false);
      assert.equal(res.data, null);
      assert.ok(res.error?.includes(filePath));
      assert.equal(readFileSync(filePath, "utf8"), "{ broken");

      controller.abort();
      dispose();
    }));
});
