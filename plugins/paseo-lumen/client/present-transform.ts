import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import {
  isPresentArtifactToolName,
  presentKindSchema,
  tableFormatSchema,
  type PresentCardData,
  type PresentKind,
  type PresentTableFormat,
} from "../shared/present-contracts.ts";

type ToolCallTransformer = PluginTimelineTransformerContribution<"tool_call">["transform"];

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseKind(value: unknown): PresentKind | undefined {
  const parsed = presentKindSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseFormat(value: unknown): PresentTableFormat | undefined {
  const parsed = tableFormatSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function inferKindFromFields(fields: {
  kind?: PresentKind;
  path?: string;
  url?: string;
  format?: PresentTableFormat;
}): PresentKind {
  if (fields.kind) return fields.kind;
  if (fields.format) return "table";
  if (fields.url && !fields.path) return "link";
  const lower = (fields.path ?? "").toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".tab")) return "table";
  if (/\.(png|jpe?g|gif|webp|bmp|svg|ico)$/.test(lower)) return "image";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx")) return "markdown";
  return "file";
}

function extractStructuredContent(output: unknown): Record<string, unknown> | null {
  const obj = asRecord(output);
  if (!obj) return null;
  const nested =
    asRecord(obj.structuredContent) ??
    asRecord(obj.details) ??
    asRecord(asRecord(obj.result)?.structuredContent);
  return nested ?? obj;
}

function extractOutputText(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  const obj = asRecord(output);
  if (!obj) return undefined;
  if (typeof obj.text === "string") return obj.text;
  if (Array.isArray(obj.content)) {
    const texts = obj.content
      .map((entry) => {
        const rec = asRecord(entry);
        return rec?.type === "text" && typeof rec.text === "string" ? rec.text : "";
      })
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  return undefined;
}

function extractPathFromReceiptText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = text.match(/\(((?:\/|[A-Za-z]:\\)[^)\r\n]+)\)\s+to the user\.?/);
  return match?.[1]?.trim() || undefined;
}

function mapStatus(status: string): PresentCardData["status"] {
  if (status === "failed" || status === "error" || status === "cancelled") return "failed";
  if (status === "completed") return "completed";
  return "running";
}

export const transformPresentToolCall: ToolCallTransformer = ({ item }) => {
  if (item.type !== "tool_call" || !isPresentArtifactToolName(item.name)) {
    return undefined;
  }

  const detail = asRecord(item.detail);
  const input = asRecord(detail?.input);
  const output = extractStructuredContent(detail?.output);
  const receiptPath = extractPathFromReceiptText(extractOutputText(detail?.output));

  const path = asString(output?.path) ?? asString(input?.path) ?? receiptPath;
  const inlineContent =
    typeof input?.content === "string" && input.content.length > 0 ? input.content : undefined;
  const url = asString(output?.url) ?? asString(input?.url);
  const format = parseFormat(output?.format) ?? parseFormat(input?.format);
  const kind = inferKindFromFields({
    kind: parseKind(output?.kind) ?? parseKind(input?.kind),
    path,
    url,
    format,
  });
  const title =
    asString(output?.title) ??
    asString(input?.title) ??
    (path ? path.split(/[\\/]/).pop() ?? path : url ?? "Artifact");
  const caption = asString(output?.caption) ?? asString(input?.caption);
  const artifactId = asString(output?.artifactId);
  const status = mapStatus(item.status);
  const error = item.error ? String(item.error) : null;

  const data: PresentCardData = {
    ...(artifactId ? { artifactId } : {}),
    kind,
    title,
    ...(caption ? { caption } : {}),
    ...(path ? { path } : {}),
    ...(inlineContent !== undefined ? { inlineContent } : {}),
    ...(url ? { url } : {}),
    ...(format ? { format } : {}),
    status,
    ...(error ? { error } : {}),
  };

  return {
    items: [
      {
        type: "plugin" as const,
        kind: "paseo-present-card",
        version: 1,
        data,
      },
    ],
  };
};
