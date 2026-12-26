import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PRESENT_ARTIFACT_TOOL_NAME = "present_artifact";

export function isPresentArtifactToolName(name: string): boolean {
  const trimmed = name.trim();
  return /(?:^|[:_/.])present_artifact$/i.test(trimmed);
}

export const presentKindSchema = z.enum([
  "table",
  "markdown",
  "image",
  "html",
  "file",
  "link",
]);
export type PresentKind = z.output<typeof presentKindSchema>;

export const tableFormatSchema = z.enum(["csv", "tsv", "json"]);
export type PresentTableFormat = z.output<typeof tableFormatSchema>;

export const presentCardDataSchema = z.object({
  artifactId: z.string().optional(),
  kind: presentKindSchema,
  title: z.string(),
  caption: z.string().optional(),
  path: z.string().optional(),
  inlineContent: z.string().optional(),
  url: z.string().optional(),
  format: tableFormatSchema.optional(),
  status: z.enum(["running", "completed", "failed"]),
  error: z.string().nullable().optional(),
});
export type PresentCardData = z.output<typeof presentCardDataSchema>;

export const parsedTableSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  totalRows: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const loadArtifactRpc = defineRpc({
  name: "present.load",
  input: z.object({
    artifactId: z.string().optional(),
    path: z.string().optional(),
    cwd: z.string().optional(),
    kind: presentKindSchema,
    format: tableFormatSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable().optional(),
    resolvedPath: z.string().nullable().optional(),
    sizeBytes: z.number().int().nonnegative().nullable().optional(),
    mimeType: z.string().nullable().optional(),
    table: parsedTableSchema.nullable().optional(),
    text: z.string().nullable().optional(),
    truncated: z.boolean().optional(),
    dataUrl: z.string().nullable().optional(),
  }),
});

export type LoadRequest = z.infer<typeof loadArtifactRpc.input>;
export type Artifact = z.infer<typeof loadArtifactRpc.output>;
export type ParsedTable = z.infer<typeof parsedTableSchema>;

export const imageTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
};

export function inferKind(input: Partial<LoadRequest> & { url?: string }): PresentKind {
  if (input.kind) return input.kind;
  if (input.format) return "table";
  if (input.url && !input.path) return "link";
  const ext = input.path?.match(/\.([^.\/\\]+)$/)?.[1]?.toLowerCase() ?? "";
  if (/^(csv|tsv|tab|json)$/.test(ext)) return "table";
  if (Object.hasOwn(imageTypes, ext)) return "image";
  if (/^html?$/.test(ext)) return "html";
  if (/^(mdx?|markdown)$/.test(ext)) return "markdown";
  return "file";
}
