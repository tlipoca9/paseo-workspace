import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const entrySchema = z.object({
  id: z.string(),
  kind: z.enum(["user", "assistant", "tool", "reasoning", "note"]),
  text: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  input: z.string().optional(),
  output: z.string().optional(),
  timestamp: z.string().optional(),
  images: z
    .array(
      z.union([
        z.object({
          mimeType: z.enum([
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ]),
          data: z.string(),
        }),
        z.object({ error: z.string() }),
      ]),
    )
    .max(100)
    .optional(),
});
export type Entry = z.infer<typeof entrySchema>;
export type SnapshotImage = NonNullable<Entry["images"]>[number];
export const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  title: z.string().min(1).max(200),
  provider: z.string().optional(),
  entries: z.array(entrySchema).min(1).max(10000),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export const summarySchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string().url(),
  createdAt: z.string(),
  lastAccessedAt: z.string(),
  entryCount: z.number(),
});
export type Summary = z.infer<typeof summarySchema>;
export const publicationSchema = z.object({
  id: z.string(),
  phase: z.enum([
    "preparing",
    "uploading",
    "saving",
    "completed",
    "failed",
    "canceled",
  ]),
  sentBytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative(),
  originalBytes: z.number().nonnegative(),
  resumedBytes: z.number().nonnegative().optional(),
  completedChunks: z.number().int().nonnegative().optional(),
  totalChunks: z.number().int().nonnegative().optional(),
  startedAt: z.number(),
  entryCount: z.number(),
  imageCount: z.number(),
  result: summarySchema.optional(),
  error: z.string().optional(),
});
export type Publication = z.infer<typeof publicationSchema>;
const configSchema = z.object({ url: z.string(), hasToken: z.boolean() });
export const readConfig = defineRpc({
  name: "config.read",
  input: z.object({}),
  output: configSchema,
});
export const saveConfig = defineRpc({
  name: "config.save",
  input: z.object({ url: z.string(), token: z.string() }),
  output: configSchema,
});
export const statusSchema = z.object({
  service: z.literal("paseo-conversation-share"),
  apiVersion: z.literal(1),
  version: z.string(),
  idleRetentionSeconds: z.number().positive(),
});
export const testConnection = defineRpc({
  name: "connection.test",
  input: z.object({}),
  output: statusSchema,
});
export const preview = defineRpc({
  name: "share.preview",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ draftId: z.string(), snapshot: snapshotSchema }),
});
export const publish = defineRpc({
  name: "share.publish",
  input: z.object({
    requestId: z.string().min(1).max(200),
    draftId: z.string(),
    title: z.string().trim().min(1).max(200),
    entryIds: z.array(z.string()).min(1).max(10000),
  }),
  output: publicationSchema,
});
export const publicationStatus = defineRpc({
  name: "share.status",
  input: z.object({ id: z.string() }),
  output: publicationSchema,
});
export const currentPublication = defineRpc({
  name: "share.current",
  input: z.object({ agentId: z.string() }),
  output: publicationSchema.nullable(),
});
export const cancelPublication = defineRpc({
  name: "share.cancel",
  input: z.object({ id: z.string() }),
  output: publicationSchema,
});
export const retryPublication = defineRpc({
  name: "share.retry",
  input: z.object({ id: z.string() }),
  output: publicationSchema,
});
export const listSchema = z.object({
  shares: z.array(summarySchema),
  nextOffset: z.number().nullable(),
});
export const listShares = defineRpc({
  name: "share.list",
  input: z.object({ offset: z.number().int().min(0).default(0) }),
  output: listSchema,
});
export const deleteShare = defineRpc({
  name: "share.delete",
  input: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  output: z.object({ deleted: z.literal(true) }),
});
