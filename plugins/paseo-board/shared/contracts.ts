import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BOARD_SCREEN_ID = "board";
export const BOT_SIDEBAR_ITEM_ID = "bot";
export const BOARD_SETTINGS_ID = "board-bot";
export const BOARD_TOPIC_CARD_KIND = "board-topic-card";
export const BOARD_BOT_ROLE_KEY = "paseo-board.role";
export const BOARD_TOPIC_ID_KEY = "paseo-board.topicId";
export const BOARD_TODO_LIMIT = 200;

const id = z.string().min(1);
const text = z.string();
const nullable = text.nullable();

export const modelProfileSchema = z.object({
  provider: z.string().trim().min(1, "provider 不能为空").refine(v => !v.includes("/"), "provider 不能包含 /"),
  model: z.string().trim().min(1, "model 不能为空"),
  thinkingOptionId: z.string().trim().min(1).nullable().default(null),
});
export type ModelProfile = z.infer<typeof modelProfileSchema>;

export const subagentModelProfileSchema = modelProfileSchema.extend({
  mode: z.enum(["default", "force"]).default("default"),
});
export type SubagentModelProfile = z.infer<typeof subagentModelProfileSchema>;

export function formatProviderModel(profile: Pick<ModelProfile, "provider" | "model">): string {
  return `${profile.provider.trim()}/${profile.model.trim()}`;
}

export const boardSettingsSchema = z.object({
  botModel: modelProfileSchema.nullable().default(null),
  defaultWorkerModel: modelProfileSchema.nullable().default(null),
  defaultSubagentModel: subagentModelProfileSchema.nullable().default(null),
  autoMoveOnWorkerTurn: z.boolean().default(true),
});
export type BoardSettings = z.infer<typeof boardSettingsSchema>;
export const BOARD_SETTINGS_DEFAULTS: BoardSettings = boardSettingsSchema.parse({});
export const boardSettings = defineSettings({
  id: BOARD_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: boardSettingsSchema,
});

export const columnAccentSchema = z.enum(["neutral", "blue", "amber", "violet", "green", "rose"]);
export type ColumnAccent = z.infer<typeof columnAccentSchema>;
const column = z.object({ id, title: id, color: columnAccentSchema });
const placement = z.object({
  columnId: id, order: z.number(), note: text, dueDate: nullable, updatedAt: text,
});

export const botSessionPointerSchema = z.object({
  workspaceId: id,
  agentId: id,
  projectId: id.nullable().default(null),
});
export type BotSessionPointer = z.infer<typeof botSessionPointerSchema>;

export const todoStatusSchema = z.enum(["pending", "triaged", "dismissed"]);
export type TodoStatus = z.infer<typeof todoStatusSchema>;

export const boardTodoSchema = z.object({
  id,
  text: z.string().trim().min(1).max(4_000),
  sourceWorkspaceId: nullable.default(null),
  sourceWorkspaceTitle: nullable.default(null),
  sourceProjectPath: nullable.default(null),
  status: todoStatusSchema,
  topicId: id.nullable().default(null),
  createdAt: text,
  updatedAt: text,
});
export type BoardTodo = z.infer<typeof boardTodoSchema>;

export const topicDispatchStatusSchema = z.enum(["idle", "queued", "dispatched", "needs_clarification"]);
export type TopicDispatchStatus = z.infer<typeof topicDispatchStatusSchema>;

export const topicDispatchStateSchema = z.object({
  status: topicDispatchStatusSchema,
  token: z.string().min(1).nullable().default(null),
  updatedAt: text,
});
export type TopicDispatchState = z.infer<typeof topicDispatchStateSchema>;

const topic = placement.extend({
  id, title: id, defaultProjectPath: nullable, workspaceIds: z.array(text),
  archived: z.boolean(), createdAt: text,
  workerModel: modelProfileSchema.nullable().default(null),
  subagentModel: subagentModelProfileSchema.nullable().default(null),
  dispatch: topicDispatchStateSchema.nullable().default(null),
  armedWorkspaceIds: z.array(id).default([]),
});
const uniqueById = <T extends { id: string }>(items: readonly T[]) =>
  new Set(items.map(item => item.id)).size === items.length;
export const boardStateSchema = z.object({
  version: z.literal(1), defaultColumnId: id,
  columns: column.array().min(1).refine(uniqueById, "duplicate column id"),
  topics: topic.array().refine(uniqueById, "duplicate topic id"),
  standalone: z.record(id, placement.extend({ workspaceId: id })), updatedAt: text,
  bot: botSessionPointerSchema.nullable().default(null),
  todos: boardTodoSchema.array().max(BOARD_TODO_LIMIT).refine(uniqueById, "duplicate todo id").default([]),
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
export const mutationOriginSchema = z.enum(["ui", "bot"]);
export type MutationOrigin = z.infer<typeof mutationOriginSchema>;
const origin = mutationOriginSchema.optional();
const todoInputFields = {
  text: z.string().trim().min(1, "待办内容不能为空").max(4_000),
  sourceWorkspaceId: nullable.optional(),
  sourceWorkspaceTitle: nullable.optional(),
  sourceProjectPath: nullable.optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
};

const mutation = z.discriminatedUnion("type", [
  z.object({ type: z.literal("createColumn"), title: columnTitle, color }),
  z.object({ type: z.literal("updateColumn"), columnId: id, title: columnTitle.optional(), color }),
  z.object({ type: z.literal("deleteColumn"), columnId: id, fallbackColumnId: id.optional() }),
  z.object({ type: z.literal("reorderColumns"), columnIds: id.array().min(1) }),
  z.object({ type: z.literal("createTopic"), ...fields, title, defaultProjectPath,
    workspaceIds: workspaceId.array().optional(),
    workerModel: modelProfileSchema.nullable().optional(),
    subagentModel: subagentModelProfileSchema.nullable().optional() }),
  z.object({ type: z.literal("updateTopic"), ...fields, topicId: id, title: title.optional(),
    defaultProjectPath, archived: z.boolean().optional(),
    workerModel: modelProfileSchema.nullable().optional(),
    subagentModel: subagentModelProfileSchema.nullable().optional(),
    dispatch: topicDispatchStateSchema.nullable().optional(), origin }),
  z.object({ type: z.literal("deleteTopic"), topicId: id }),
  z.object({ type: z.literal("attachWorkspace"), topicId: id, workspaceId, defaultProjectPath }),
  z.object({ type: z.literal("detachWorkspace"), topicId: id, workspaceId }),
  z.object({ type: z.literal("promoteWorkspace"), ...fields, workspaceId, title, defaultProjectPath,
    additionalWorkspaceIds: workspaceId.array().optional() }),
  z.object({ type: z.literal("updateStandalone"), ...fields, workspaceId }),
  z.object({ type: z.literal("moveCard"), cardKind, id: workspaceId, targetColumnId: id,
    targetOrderKeys: id.array().optional(), origin }),
  z.object({ type: z.literal("mergeCard"), sourceWorkspaceId: workspaceId, targetKind: cardKind,
    targetId: workspaceId, newTopicTitle: title.optional(), defaultProjectPath }),
  z.object({ type: z.literal("setBotSession"), bot: botSessionPointerSchema.nullable() }),
  z.object({ type: z.literal("addTodo"), ...todoInputFields }),
  z.object({ type: z.literal("triageTodo"), todoIds: id.array().min(1),
    action: z.enum(["create_topic", "append_topic", "dismiss"]),
    topicId: id.optional(), title: title.optional(), note: text.max(10_000).optional(),
    defaultProjectPath, columnId: id.optional() }),
  z.object({ type: z.literal("removeTodo"), todoId: id }),
  z.object({ type: z.literal("armWorker"), topicId: id, workspaceId }),
  z.object({ type: z.literal("disarmWorker"), topicId: id, workspaceId }),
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
  output: result(z.object({
    state: boardStateSchema, topicId: id.optional(), columnId: id.optional(), todoId: id.optional(),
  })),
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

export const boardBotOpenRpc = defineRpc({
  name: "board.bot.open",
  input: z.object({ reset: z.boolean().optional() }),
  output: result(z.object({ workspaceId: id, agentId: id, created: z.boolean() })),
});

export const boardTodoAddRpc = defineRpc({
  name: "board.todo.add",
  input: z.object(todoInputFields),
  output: result(z.object({ todoId: id, state: boardStateSchema })),
});

export const boardTodoRetryRpc = defineRpc({
  name: "board.todo.retry",
  input: z.object({ todoId: id.optional() }),
  output: result(z.object({ queued: z.number().int().nonnegative() })),
});

export const modelCatalogThinkingOptionSchema = z.object({
  id,
  label: text,
  description: text.optional(),
  isDefault: z.boolean().optional(),
});
export type ModelCatalogThinkingOption = z.infer<typeof modelCatalogThinkingOptionSchema>;

export const modelCatalogModelSchema = z.object({
  id,
  label: text,
  isDefault: z.boolean().optional(),
  defaultThinkingOptionId: id.optional(),
  thinkingOptions: modelCatalogThinkingOptionSchema.array().default([]),
});
export type ModelCatalogModel = z.infer<typeof modelCatalogModelSchema>;

export const modelCatalogProviderSchema = z.object({
  provider: id,
  label: text,
  models: modelCatalogModelSchema.array(),
  shownModels: id.array(),
  subagentModels: modelCatalogModelSchema.array(),
});
export type ModelCatalogProvider = z.infer<typeof modelCatalogProviderSchema>;

export const boardModelsCatalogRpc = defineRpc({
  name: "board.models.catalog",
  input: z.object({}),
  output: result(modelCatalogProviderSchema.array()),
});

export const boardTopicCardEventKindSchema = z.enum([
  "triage", "dispatch", "turn", "permission", "clarification",
]);
export type BoardTopicCardEventKind = z.infer<typeof boardTopicCardEventKindSchema>;

export const boardTopicCardDataSchema = z.object({
  topicId: id,
  title: id,
  columnId: id,
  columnTitle: text.optional(),
  workspaceId: id.nullable().default(null),
  status: text.optional(),
  summary: text.optional(),
  eventKind: boardTopicCardEventKindSchema,
});
export type BoardTopicCardData = z.infer<typeof boardTopicCardDataSchema>;

export function cardOrderKey(kind: "topic" | "standalone", id: string) {
  return `${kind}:${id}`;
}

export type Reorder = Extract<BoardMutation, { type: "reorderColumns" | "moveCard" }>;

export function nextOrder(state: BoardState, columnId: string) {
  const cards = [...state.topics.filter(t => !t.archived), ...Object.values(state.standalone)];
  return cards.reduce((max, c) => c.columnId === columnId ? Math.max(max, c.order) : max, -10) + 10;
}

export function isPendingDispatchStatus(status?: TopicDispatchStatus | null): boolean {
  return status === "queued" || status === "needs_clarification";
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
  const wasActive = moved.columnId === "active";
  Object.assign(moved, { columnId, updatedAt });
  if (action.cardKind === "topic" && wasActive && columnId !== "active" && "dispatch" in moved &&
      isPendingDispatchStatus(moved.dispatch?.status)) {
    moved.dispatch = null;
  }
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
