import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const LATER_PILL_ID = "later";
export const MAX_TEXT_LENGTH = 4000;
export const MAX_ITEMS_PER_AGENT = 100;
export const MAX_AGENTS = 500;

const FORBIDDEN_AGENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const idSchema = z.string().min(1);

export const safeAgentIdSchema = z
  .string()
  .trim()
  .min(1, "agentId 不能为空")
  .refine((value) => !FORBIDDEN_AGENT_KEYS.has(value), "非法的 agentId");

export const itemTextSchema = z
  .string()
  .trim()
  .min(1, "待议内容不能为空")
  .max(MAX_TEXT_LENGTH, `待议内容不能超过 ${MAX_TEXT_LENGTH} 字`);

export const laterStatusSchema = z.enum(["open", "done"]);
export type LaterStatus = z.infer<typeof laterStatusSchema>;

export const laterItemSchema = z.object({
  id: idSchema,
  text: itemTextSchema,
  status: laterStatusSchema,
  order: z.number().finite(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  lastSentAt: z.string().min(1).nullable(),
});
export type LaterItem = z.infer<typeof laterItemSchema>;

const uniqueById = <T extends { id: string }>(items: readonly T[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

export const laterAgentItemsSchema = z
  .array(laterItemSchema)
  .max(MAX_ITEMS_PER_AGENT)
  .refine(uniqueById, "duplicate item id");

const rawSafeAgentsRecordSchema = z
  .custom<Record<string, z.input<typeof laterAgentItemsSchema>>>(
    (value): value is Record<string, z.input<typeof laterAgentItemsSchema>> =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.getOwnPropertyNames(value).every(
        (key) => key === key.trim() && isSafeAgentId(key),
      ),
    "非法的 agentId 键名",
  )
  .pipe(z.record(safeAgentIdSchema, laterAgentItemsSchema));

export const laterStateSchema = z.object({
  version: z.literal(1),
  agents: rawSafeAgentsRecordSchema.refine(
    (agents) => Object.keys(agents).length <= MAX_AGENTS,
    `待议文件会话数量超过上限（${MAX_AGENTS}）`,
  ),
  updatedAt: z.string().min(1),
});
export type LaterState = z.infer<typeof laterStateSchema>;

export const laterStoreSnapshotSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    state: laterStateSchema,
  }),
  z.object({
    status: z.literal("corrupted"),
    error: z.string().min(1),
    filePath: z.string().min(1),
  }),
]);
export type LaterStoreSnapshot = z.infer<typeof laterStoreSnapshotSchema>;

export const laterMutationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("add"),
    agentId: safeAgentIdSchema,
    text: itemTextSchema,
    idempotencyKey: z.string().min(1).max(128).optional(),
  }),
  z.object({
    type: z.literal("update"),
    agentId: safeAgentIdSchema,
    itemId: idSchema,
    text: itemTextSchema,
  }),
  z.object({
    type: z.literal("setStatus"),
    agentId: safeAgentIdSchema,
    itemId: idSchema,
    status: laterStatusSchema,
  }),
  z.object({
    type: z.literal("markSent"),
    agentId: safeAgentIdSchema,
    itemId: idSchema,
  }),
  z.object({
    type: z.literal("moveToTop"),
    agentId: safeAgentIdSchema,
    itemId: idSchema,
  }),
  z.object({
    type: z.literal("remove"),
    agentId: safeAgentIdSchema,
    itemId: idSchema,
  }),
  z.object({
    type: z.literal("clearDone"),
    agentId: safeAgentIdSchema,
  }),
]);
export type LaterMutation = z.infer<typeof laterMutationSchema>;

function result<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: z.string() }),
  ]);
}

export const laterMutateDataSchema = z.object({
  state: laterStateSchema,
  itemId: idSchema.optional(),
});
export type LaterMutateData = z.infer<typeof laterMutateDataSchema>;

export const laterSubscribe = defineSubscription({
  name: "later.watch",
  input: z.object({}),
  event: laterStoreSnapshotSchema,
});

export const laterMutateRpc = defineRpc({
  name: "later.mutate",
  input: laterMutationSchema,
  output: result(laterMutateDataSchema),
});
export type LaterMutateResult = z.infer<typeof laterMutateRpc.output>;

export function isSafeAgentId(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !FORBIDDEN_AGENT_KEYS.has(trimmed);
}

export function getAgentLaterItems(state: LaterState, agentId: string): readonly LaterItem[] {
  return Object.hasOwn(state.agents, agentId) ? state.agents[agentId]! : [];
}

export function getOpenLaterItems(items: readonly LaterItem[]): LaterItem[] {
  return items
    .filter((item) => item.status === "open")
    .sort((left, right) => {
      if (left.order !== right.order) return left.order - right.order;
      return left.createdAt.localeCompare(right.createdAt);
    });
}

export function getDoneLaterItems(items: readonly LaterItem[]): LaterItem[] {
  return items
    .filter((item) => item.status === "done")
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function countOpenLaterItems(state: LaterState, agentId: string): number {
  let count = 0;
  for (const item of getAgentLaterItems(state, agentId)) {
    if (item.status === "open") count += 1;
  }
  return count;
}

export function createIdempotencyKey(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID === "function") {
    return randomUUID.call(globalThis.crypto);
  }
  return `lk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}
