import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const text = z.string();
const image = z.object({
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]), data: text,
});
export const entrySchema = z.object({
  id: text, kind: z.enum(["user", "assistant", "tool", "reasoning", "note"]),
  text: text.optional(), name: text.optional(), status: text.optional(),
  input: text.optional(), output: text.optional(), timestamp: text.optional(),
  images: z.array(z.union([image, z.object({ error: text })])).max(100).optional(),
});
export type Entry = z.infer<typeof entrySchema>;
export type SnapshotImage = NonNullable<Entry["images"]>[number];
const title = text.min(1).max(200);
export const snapshotSchema = z.object({
  schemaVersion: z.literal(1), title, provider: text.optional(), entries: z.array(entrySchema).min(1).max(10000),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export const summarySchema = z.object({
  id: text, title: text, url: text.url(), createdAt: text, lastAccessedAt: text, entryCount: z.number(),
});
export type Summary = z.infer<typeof summarySchema>;
const bytes = z.number().nonnegative();
export const publicationSchema = z.object({
  id: text, phase: z.enum(["preparing", "uploading", "saving", "completed", "failed", "canceled"]),
  sentBytes: bytes, totalBytes: bytes, originalBytes: bytes, resumedBytes: bytes.optional(),
  completedChunks: bytes.int().optional(), totalChunks: bytes.int().optional(),
  startedAt: z.number(), entryCount: z.number(), imageCount: z.number(),
  result: summarySchema.optional(), error: text.optional(),
});
export type Publication = z.infer<typeof publicationSchema>;

const empty = z.object({});
const byId = z.object({ id: text });
const config = z.object({ url: text, hasToken: z.boolean() });
export const statusSchema = z.object({
  service: z.literal("paseo-conversation-share"), apiVersion: z.literal(1),
  version: text, idleRetentionSeconds: z.number().positive(),
});
export const listSchema = z.object({ shares: z.array(summarySchema), nextOffset: z.number().nullable() });

function result<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: text }),
  ]);
}

export const readConfig = defineRpc({ name: "config.read", input: empty, output: result(config) });
export const saveConfig = defineRpc({
  name: "config.save", input: z.object({ url: text, token: text }), output: result(config),
});
export const testConnection = defineRpc({ name: "connection.test", input: empty, output: result(statusSchema) });
export const listShares = defineRpc({
  name: "share.list", input: z.object({ offset: z.number().int().min(0).default(0) }), output: result(listSchema),
});
export const deleteShare = defineRpc({
  name: "share.delete", input: z.object({ id: text.regex(/^[A-Za-z0-9_-]{43}$/) }),
  output: result(z.object({ deleted: z.literal(true) })),
});
export const preview = defineRpc({
  name: "share.preview", input: z.object({ agentId: text.min(1) }),
  output: z.object({ draftId: text, snapshot: snapshotSchema }),
});
export const publish = defineRpc({
  name: "share.publish",
  input: z.object({
    requestId: text.min(1).max(200), draftId: text, title: text.trim().pipe(title),
    entryIds: z.array(text).min(1).max(10000),
  }),
  output: publicationSchema,
});
export const publicationStatus = defineRpc({ name: "share.status", input: byId, output: publicationSchema });
export const cancelPublication = defineRpc({ name: "share.cancel", input: byId, output: publicationSchema });
export const retryPublication = defineRpc({ name: "share.retry", input: byId, output: publicationSchema });
export const currentPublication = defineRpc({
  name: "share.current", input: z.object({ agentId: text }), output: publicationSchema.nullable(),
});
