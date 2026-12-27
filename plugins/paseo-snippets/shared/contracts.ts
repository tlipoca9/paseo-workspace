import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SnippetScopeSchema = z.enum(["project", "global", "auto"]);
export type SnippetScope = z.infer<typeof SnippetScopeSchema>;

export const SnippetListItemSchema = z.object({
  /** Lowercased trimmed canonical snippet id (filename stem without `.md`). */
  id: z.string().min(1),
  title: z.string().min(1),
  keywords: z.array(z.string()),
  body: z.string().min(1),
  scope: SnippetScopeSchema,
});
export type SnippetListItem = z.infer<typeof SnippetListItemSchema>;

export const SnippetSearchInputSchema = z.object({
  query: z.string().max(200),
  workspaceId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
});
export type SnippetSearchInput = z.infer<typeof SnippetSearchInputSchema>;

export const SnippetRecordUseInputSchema = z.object({
  /** Lowercased trimmed canonical snippet id. */
  id: z.string().min(1),
});
export type SnippetRecordUseInput = z.infer<typeof SnippetRecordUseInputSchema>;

export const SnippetSaveInputSchema = z.object({
  /** Existing global snippet id when editing; omit to create a new global snippet. */
  id: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(120),
  keywords: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  body: z.string().trim().min(1).max(60_000),
});
export type SnippetSaveInput = z.infer<typeof SnippetSaveInputSchema>;

export const SnippetDeleteInputSchema = z.object({
  id: z.string().trim().min(1).max(120),
  /** Project repository snippets are read-only from the UI. */
  scope: z.enum(["global", "auto"]),
});
export type SnippetDeleteInput = z.infer<typeof SnippetDeleteInputSchema>;

export const SnippetPromoteInputSchema = z.object({
  /** Existing `_auto` snippet id to promote into global manual snippets. */
  id: z.string().trim().min(1).max(120),
});
export type SnippetPromoteInput = z.infer<typeof SnippetPromoteInputSchema>;

function result<T extends z.ZodType>(schema: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data: schema, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: z.string() }),
  ]);
}

export const snippetsSearchRpc = defineRpc({
  name: "snippets.search",
  input: SnippetSearchInputSchema,
  output: result(z.array(SnippetListItemSchema)),
});

export const snippetsRecordUseRpc = defineRpc({
  name: "snippets.record-use",
  input: SnippetRecordUseInputSchema,
  output: result(z.boolean()),
});

export const snippetsSaveRpc = defineRpc({
  name: "snippets.save",
  input: SnippetSaveInputSchema,
  output: result(SnippetListItemSchema),
});

export const snippetsDeleteRpc = defineRpc({
  name: "snippets.delete",
  input: SnippetDeleteInputSchema,
  output: result(z.boolean()),
});

export const snippetsPromoteRpc = defineRpc({
  name: "snippets.promote",
  input: SnippetPromoteInputSchema,
  output: result(SnippetListItemSchema),
});
