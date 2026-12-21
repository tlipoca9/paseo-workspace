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

export const openArtifactRpc = defineRpc({
  name: "present.open",
  input: z.object({
    artifactId: z.string().optional(),
    path: z.string().optional(),
    url: z.string().optional(),
    cwd: z.string().optional(),
    mode: z.enum(["open", "reveal"]),
  }),
  output: z.object({
    ok: z.boolean(),
    target: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  }),
});

export const inspectPathRpc = defineRpc({
  name: "present.inspect_path",
  input: z.object({
    path: z.string(),
    cwd: z.string().optional(),
    workspaceRoot: z.string().optional(),
  }),
  output: z.object({
    exists: z.boolean(),
    kind: z.enum(["file", "directory", "missing"]),
    absolutePath: z.string().nullable(),
    workspaceRelativePath: z.string().nullable(),
  }),
});

export const mermaidRenderEngineSchema = z.enum([
  "archify",
  "archify-chart",
  "fallback",
]);
export type MermaidRenderEngine = z.output<typeof mermaidRenderEngineSchema>;

export const renderMermaidRpc = defineRpc({
  name: "present.render_mermaid",
  input: z.object({
    code: z.string().min(1).max(65536),
  }),
  output: z.object({
    ok: z.boolean(),
    engine: mermaidRenderEngineSchema,
    diagramType: z.string().optional(),
    svg: z.string().optional(),
    styles: z.string().optional(),
    scopeClass: z.string().optional(),
    bareLanes: z.boolean().optional(),
    singleLane: z.boolean().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    reason: z.string().optional(),
  }),
});
export type RenderMermaidOutput = z.output<typeof renderMermaidRpc.output>;
