import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BOARD_SCREEN_ID = "board";
const id = z.string().min(1);
const text = z.string();
const nullable = text.nullable();
export const columnAccentSchema = z.enum(["neutral", "blue", "amber", "violet", "green", "rose"]);
export type ColumnAccent = z.infer<typeof columnAccentSchema>;
const column = z.object({ id, title: id, color: columnAccentSchema });
const placement = z.object({
  columnId: id, order: z.number(), note: text, dueDate: nullable, updatedAt: text,
});
const topic = placement.extend({
  id, title: id, defaultProjectPath: nullable, workspaceIds: z.array(text),
  archived: z.boolean(), createdAt: text,
});
const uniqueById = <T extends { id: string }>(items: readonly T[]) =>
  new Set(items.map(item => item.id)).size === items.length;
export const boardStateSchema = z.object({
  version: z.literal(1), defaultColumnId: id,
  columns: column.array().min(1).refine(uniqueById, "duplicate column id"),
  topics: topic.array().refine(uniqueById, "duplicate topic id"),
  standalone: z.record(id, placement.extend({ workspaceId: id })), updatedAt: text,
});
export type BoardColumn = z.infer<typeof column>;
export type BoardTopic = z.infer<typeof topic>;
export type BoardState = z.infer<typeof boardStateSchema>;

const columnTitle = id.max(60).trim().min(1, "列标题不能为空");
const title = id.max(160).trim().min(1, "主题标题不能为空");
const workspaceId = text.trim().min(1).refine(value => value !== "__proto__");
const fields = {
  columnId: id.optional(), note: text.max(10_000).optional(), dueDate: nullable.optional(),
};
const defaultProjectPath = nullable.optional();
const color = columnAccentSchema.optional();
const cardKind = z.enum(["topic", "standalone"]);
const mutation = z.discriminatedUnion("type", [
  z.object({ type: z.literal("createColumn"), title: columnTitle, color }),
  z.object({ type: z.literal("updateColumn"), columnId: id, title: columnTitle.optional(), color }),
  z.object({ type: z.literal("deleteColumn"), columnId: id, fallbackColumnId: id.optional() }),
  z.object({ type: z.literal("reorderColumns"), columnIds: id.array().min(1) }),
  z.object({ type: z.literal("createTopic"), ...fields, title, defaultProjectPath,
    workspaceIds: workspaceId.array().optional() }),
  z.object({ type: z.literal("updateTopic"), ...fields, topicId: id, title: title.optional(),
    defaultProjectPath, archived: z.boolean().optional() }),
  z.object({ type: z.literal("deleteTopic"), topicId: id }),
  z.object({ type: z.literal("attachWorkspace"), topicId: id, workspaceId, defaultProjectPath }),
  z.object({ type: z.literal("detachWorkspace"), topicId: id, workspaceId }),
  z.object({ type: z.literal("promoteWorkspace"), ...fields, workspaceId, title, defaultProjectPath,
    additionalWorkspaceIds: workspaceId.array().optional() }),
  z.object({ type: z.literal("updateStandalone"), ...fields, workspaceId }),
  z.object({ type: z.literal("moveCard"), cardKind, id: workspaceId, targetColumnId: id,
    targetOrderKeys: id.array().optional() }),
  z.object({ type: z.literal("mergeCard"), sourceWorkspaceId: workspaceId, targetKind: cardKind,
    targetId: workspaceId, newTopicTitle: title.optional(), defaultProjectPath }),
]);
export type BoardMutation = z.infer<typeof mutation>;

function result<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: text }),
  ]);
}

export const boardSubscribe = defineSubscription({
  name: "board.watch", input: z.object({}), event: z.object({ state: boardStateSchema }),
});
export const boardMutateRpc = defineRpc({
  name: "board.mutate", input: mutation,
  output: result(z.object({ state: boardStateSchema, topicId: id.optional(), columnId: id.optional() })),
});
const searchHit = z.object({
  workspaceId: id, recap: nullable, snippet: nullable,
  matchSource: z.enum(["recent", "title", "timeline", "recap"]),
});
export type SessionSearchHit = z.infer<typeof searchHit>;

export const boardSearchSessionsRpc = defineRpc({
  name: "board.sessions.search",
  input: z.object({
    query: text.max(200), workspaceIds: id.array().optional(), limit: z.number().int().min(1).max(100),
  }),
  output: result(z.object({ items: searchHit.array(), saturated: z.boolean() })),
});

export function cardOrderKey(kind: "topic" | "standalone", id: string) {
  return `${kind}:${id}`;
}

export type Reorder = Extract<BoardMutation, { type: "reorderColumns" | "moveCard" }>;

export function nextOrder(state: BoardState, columnId: string) {
  const cards = [...state.topics.filter(t => !t.archived), ...Object.values(state.standalone)];
  return cards.reduce((max, c) => c.columnId === columnId ? Math.max(max, c.order) : max, -10) + 10;
}

// Apply to an isolated draft on both sides so optimistic previews follow the persisted order.
export function reorder(state: BoardState, action: Reorder, updatedAt: string) {
  if (action.type === "reorderColumns") {
    const byId = new Map(state.columns.map(c => [c.id, c]));
    const ids = new Set([...action.columnIds, ...byId.keys()]);
    state.columns = [...ids].flatMap(id => byId.get(id) ?? []);
    return;
  }
  const { id, targetColumnId, targetOrderKeys: keys } = action;
  const columnId = state.columns.find(c => c.id === targetColumnId)?.id ?? state.defaultColumnId;
  const claimed = new Set(state.topics.flatMap(t => t.workspaceIds));
  const standalone = (workspaceId: string, order: number) => {
    if (!workspaceId || workspaceId === "__proto__" || claimed.has(workspaceId)) {
      throw new Error("不能将已归属主题的会话移动为独立卡片");
    }
    if (!Object.hasOwn(state.standalone, workspaceId)) {
      state.standalone[workspaceId] = { workspaceId, columnId, order, updatedAt, note: "", dueDate: null };
    }
    return state.standalone[workspaceId]!;
  };
  const order = nextOrder(state, columnId);
  const moved = action.cardKind === "topic" ? state.topics.find(t => t.id === id) : standalone(id, order);
  if (!moved) throw new Error(`未找到主题：${id}`);
  Object.assign(moved, { columnId, updatedAt });
  if (!keys?.length) {
    moved.order = order;
    return;
  }

  const ranks = new Map<string, number>();
  keys.forEach((key, index) => {
    if (!ranks.has(key)) ranks.set(key, index * 10);
    if (key.startsWith("standalone:")) {
      const ws = key.slice("standalone:".length);
      if (!claimed.has(ws)) standalone(ws, index * 10);
    }
  });
  let tail = keys.length * 10;
  for (const card of [...state.topics, ...Object.values(state.standalone)]) {
    if (card.columnId !== columnId || ("archived" in card && card.archived)) continue;
    const key = "id" in card ? cardOrderKey("topic", card.id) : cardOrderKey("standalone", card.workspaceId);
    card.order = ranks.get(key) ?? (tail += 10);
  }
}
