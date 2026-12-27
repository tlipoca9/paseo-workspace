import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  MAX_AGENTS,
  MAX_ITEMS_PER_AGENT,
  getOpenLaterItems,
  laterMutationSchema,
  laterStateSchema,
  type LaterItem,
  type LaterMutateData,
  type LaterMutation,
  type LaterState,
  type LaterStoreSnapshot,
} from "../shared/contracts.ts";

const MAX_IDEMPOTENCY_KEYS = 200;
const ORDER_STEP = 10;
const ORDER_NORMALIZE_THRESHOLD = 1e9;

type Listener = (snapshot: LaterStoreSnapshot) => void;

export function resolveDefaultLaterFilePath(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugin-data", "paseo-later", "later.json");
}

export function createInitialLaterState(updatedAt = new Date().toISOString()): LaterState {
  return {
    version: 1,
    agents: {},
    updatedAt,
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadSnapshot(filePath: string): LaterStoreSnapshot {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "ready", state: createInitialLaterState() };
    }
    return {
      status: "corrupted",
      error: `读取待议文件失败：${formatError(error)}`,
      filePath,
    };
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    return {
      status: "corrupted",
      error: `解析待议文件 JSON 失败：${formatError(error)}`,
      filePath,
    };
  }

  const parsed = laterStateSchema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const issuePath = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    const reason = issue ? `${issuePath}${issue.message}` : "invalid schema";
    return {
      status: "corrupted",
      error: `待议文件 schema 校验失败：${reason}`,
      filePath,
    };
  }

  return { status: "ready", state: parsed.data };
}

function nextOpenOrder(items: readonly LaterItem[]): number {
  let maxOrder: number | null = null;
  for (const item of items) {
    if (item.status !== "open") continue;
    if (maxOrder === null || item.order > maxOrder) {
      maxOrder = item.order;
    }
  }
  return maxOrder === null ? 0 : maxOrder + ORDER_STEP;
}

function minOpenOrder(items: readonly LaterItem[]): number {
  let minOrder: number | null = null;
  for (const item of items) {
    if (item.status !== "open") continue;
    if (minOrder === null || item.order < minOrder) {
      minOrder = item.order;
    }
  }
  return minOrder ?? 0;
}

function getBucketTimestamp(items: readonly LaterItem[]): number {
  if (items.length === 0) return -Infinity;
  let latest = -Infinity;
  for (const item of items) {
    const updated = Date.parse(item.updatedAt);
    const created = Date.parse(item.createdAt);
    const ts = Number.isFinite(updated) ? updated : Number.isFinite(created) ? created : 0;
    if (ts > latest) latest = ts;
  }
  return latest;
}

function findEvictableDoneAgent(agents: Record<string, LaterItem[]>): string | null {
  let candidateKey: string | null = null;
  let candidateTs = Infinity;

  for (const key of Object.keys(agents)) {
    const items = agents[key];
    if (!items) continue;
    if (!items.every((item) => item.status === "done")) continue;
    const ts = getBucketTimestamp(items);
    if (candidateKey === null || ts < candidateTs) {
      candidateKey = key;
      candidateTs = ts;
    }
  }

  return candidateKey;
}

function findItemOrThrow(
  agents: Record<string, LaterItem[]>,
  agentId: string,
  itemId: string,
): { items: LaterItem[]; item: LaterItem } {
  const items = Object.hasOwn(agents, agentId) ? agents[agentId] : undefined;
  const item = items?.find((entry) => entry.id === itemId);
  if (!items || !item) {
    throw new Error(`未找到待议项：${itemId}`);
  }
  return { items, item };
}

function createUniqueItemId(items: readonly LaterItem[]): string {
  const existingIds = new Set(items.map((entry) => entry.id));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `li_${randomBytes(6).toString("hex")}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  throw new Error("无法生成唯一待议项 ID");
}

interface ApplyMutationResult {
  changed: boolean;
  itemId?: string;
}

function applyMutation(
  state: LaterState,
  mutation: LaterMutation,
  now: string,
): ApplyMutationResult {
  switch (mutation.type) {
    case "add": {
      const hasBucket = Object.hasOwn(state.agents, mutation.agentId);
      if (!hasBucket) {
        if (Object.keys(state.agents).length >= MAX_AGENTS) {
          const evictKey = findEvictableDoneAgent(state.agents);
          if (evictKey === null) {
            throw new Error(
              `已达到最大会话数量上限（${MAX_AGENTS}），且没有可淘汰的全完成会话，请先清理部分已完成或不需要的待议项`,
            );
          }
          delete state.agents[evictKey];
        }
        state.agents[mutation.agentId] = [];
      }

      const items = state.agents[mutation.agentId]!;
      if (items.length >= MAX_ITEMS_PER_AGENT) {
        throw new Error(
          `当前会话待议项已达上限（${MAX_ITEMS_PER_AGENT} 条），请先清理已完成项`,
        );
      }

      const itemId = createUniqueItemId(items);
      items.push({
        id: itemId,
        text: mutation.text,
        status: "open",
        order: nextOpenOrder(items),
        createdAt: now,
        updatedAt: now,
        lastSentAt: null,
      });
      return { changed: true, itemId };
    }

    case "update": {
      const { item } = findItemOrThrow(state.agents, mutation.agentId, mutation.itemId);
      item.text = mutation.text;
      item.updatedAt = now;
      return { changed: true, itemId: item.id };
    }

    case "setStatus": {
      const { items, item } = findItemOrThrow(state.agents, mutation.agentId, mutation.itemId);
      if (item.status === "done" && mutation.status === "open") {
        item.order = nextOpenOrder(items);
      }
      item.status = mutation.status;
      item.updatedAt = now;
      return { changed: true, itemId: item.id };
    }

    case "markSent": {
      const { item } = findItemOrThrow(state.agents, mutation.agentId, mutation.itemId);
      item.lastSentAt = now;
      item.updatedAt = now;
      return { changed: true, itemId: item.id };
    }

    case "moveToTop": {
      const { items, item } = findItemOrThrow(state.agents, mutation.agentId, mutation.itemId);
      if (item.status === "done") {
        throw new Error("已完成的待议项不能置顶");
      }
      const nextOrder = minOpenOrder(items) - ORDER_STEP;
      if (!Number.isFinite(nextOrder) || Math.abs(nextOrder) > ORDER_NORMALIZE_THRESHOLD) {
        const others = getOpenLaterItems(items).filter((entry) => entry.id !== item.id);
        item.order = 0;
        others.forEach((openItem, index) => {
          openItem.order = (index + 1) * ORDER_STEP;
        });
      } else {
        item.order = nextOrder;
      }
      item.updatedAt = now;
      return { changed: true, itemId: item.id };
    }

    case "remove": {
      if (!Object.hasOwn(state.agents, mutation.agentId)) {
        return { changed: false };
      }
      const items = state.agents[mutation.agentId]!;
      const nextItems = items.filter((entry) => entry.id !== mutation.itemId);
      if (nextItems.length === 0) {
        delete state.agents[mutation.agentId];
        return { changed: true };
      }
      if (nextItems.length === items.length) {
        return { changed: false };
      }
      state.agents[mutation.agentId] = nextItems;
      return { changed: true };
    }

    case "clearDone": {
      if (!Object.hasOwn(state.agents, mutation.agentId)) {
        return { changed: false };
      }
      const items = state.agents[mutation.agentId]!;
      const remaining = items.filter((entry) => entry.status !== "done");
      if (remaining.length === 0) {
        delete state.agents[mutation.agentId];
        return { changed: true };
      }
      if (remaining.length === items.length) {
        return { changed: false };
      }
      state.agents[mutation.agentId] = remaining;
      return { changed: true };
    }
  }
}

export class LaterStore {
  private readonly filePath: string;
  private readonly listeners = new Set<Listener>();
  private readonly idempotencyCache = new Map<string, string>();
  private snapshot: LaterStoreSnapshot;

  constructor(filePath = resolveDefaultLaterFilePath()) {
    this.filePath = filePath;
    this.snapshot = loadSnapshot(filePath);
  }

  getSnapshot(): LaterStoreSnapshot {
    return structuredClone(this.snapshot);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  mutate(rawMutation: LaterMutation): LaterMutateData {
    if (this.snapshot.status === "corrupted") {
      throw new Error(
        `待议文件已损坏，拒绝覆写 ${this.snapshot.filePath}：${this.snapshot.error}`,
      );
    }

    const mutation = laterMutationSchema.parse(rawMutation);
    const currentState = this.snapshot.state;

    const idempotencyCacheKey =
      mutation.type === "add" && mutation.idempotencyKey !== undefined
        ? JSON.stringify([mutation.agentId, mutation.idempotencyKey])
        : null;

    if (idempotencyCacheKey !== null) {
      const cachedItemId = this.idempotencyCache.get(idempotencyCacheKey);
      if (cachedItemId !== undefined) {
        const existingItems = Object.hasOwn(currentState.agents, mutation.agentId)
          ? currentState.agents[mutation.agentId]
          : undefined;
        if (existingItems?.some((entry) => entry.id === cachedItemId)) {
          return {
            state: structuredClone(currentState),
            itemId: cachedItemId,
          };
        }
      }
    }

    const nextState = structuredClone(currentState);
    const now = new Date(
      Math.max(Date.now(), (Date.parse(nextState.updatedAt) || 0) + 1),
    ).toISOString();
    nextState.updatedAt = now;

    const { changed, itemId } = applyMutation(nextState, mutation, now);
    if (!changed) {
      return { state: structuredClone(currentState) };
    }

    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(nextState, null, 2)}\n`, {
        flag: "wx",
        encoding: "utf8",
      });
      renameSync(tempPath, this.filePath);
    } finally {
      rmSync(tempPath, { force: true });
    }

    this.snapshot = { status: "ready", state: nextState };

    if (idempotencyCacheKey !== null && itemId !== undefined) {
      if (this.idempotencyCache.has(idempotencyCacheKey)) {
        this.idempotencyCache.delete(idempotencyCacheKey);
      }
      this.idempotencyCache.set(idempotencyCacheKey, itemId);
      while (this.idempotencyCache.size > MAX_IDEMPOTENCY_KEYS) {
        const oldestKey = this.idempotencyCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.idempotencyCache.delete(oldestKey);
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(this.getSnapshot());
      } catch (error) {
        console.warn("LaterStore subscriber failed", error);
      }
    }

    return itemId !== undefined
      ? { state: structuredClone(nextState), itemId }
      : { state: structuredClone(nextState) };
  }
}
