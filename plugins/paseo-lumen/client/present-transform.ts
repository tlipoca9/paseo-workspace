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
type ToolCallTransformItem = Parameters<ToolCallTransformer>[0]["item"];

const MCP_TOOL_COMMAND_RE = /^MCP\s+Tool\s+(.+)$/i;
const COLON_MCP_TITLE_RE = /^[a-zA-Z0-9._-]+:\s*(.+)$/;
const RECEIPT_WITH_TARGET_RE =
  /^Presented\s+(table|markdown|image|html|file|link)\s+"([\s\S]+)"\s+\(((?:\/|[A-Za-z]:\\|https?:\/\/)[^\r\n]+)\)\s+to the user\.?$/i;
const RECEIPT_WITHOUT_TARGET_RE =
  /^Presented\s+(table|markdown|image|html|file|link)\s+"([\s\S]+)"\s+to the user\.?$/i;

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

interface ParsedReceipt {
  kind?: PresentKind;
  title?: string;
  path?: string;
  url?: string;
}

function parseReceiptText(text: string | undefined): ParsedReceipt {
  if (!text) return {};
  const trimmed = text.trim();
  const withTarget = RECEIPT_WITH_TARGET_RE.exec(trimmed);
  if (withTarget) {
    const kind = parseKind(withTarget[1]?.toLowerCase());
    const title = asString(withTarget[2]);
    const target = asString(withTarget[3]);
    const isUrl = target ? /^https?:\/\//i.test(target) : false;
    return {
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(target && isUrl ? { url: target } : {}),
      ...(target && !isUrl ? { path: target } : {}),
    };
  }
  const withoutTarget = RECEIPT_WITHOUT_TARGET_RE.exec(trimmed);
  if (withoutTarget) {
    const kind = parseKind(withoutTarget[1]?.toLowerCase());
    const title = asString(withoutTarget[2]);
    return {
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
    };
  }
  const fallbackPath = extractPathFromReceiptText(trimmed);
  return fallbackPath ? { path: fallbackPath } : {};
}

function extractErrorMessage(error: unknown): string | null {
  if (!error) return null;
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const rec = asRecord(error);
  if (rec) {
    const msg = asString(rec.message) ?? asString(rec.error) ?? asString(rec.text);
    if (msg) return msg;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

interface ResolvedPresentCall {
  detail: Record<string, unknown> | null;
  input: Record<string, unknown> | null;
}

function resolvePresentToolCall(item: ToolCallTransformItem): ResolvedPresentCall | null {
  if (item.type !== "tool_call") return null;

  const rawName = item.name.trim();
  const lowerName = rawName.toLowerCase();
  const detail = asRecord(item.detail);
  const detailInput = asRecord(detail?.input);
  const metaTitle = asString(asRecord((item as { metadata?: unknown }).metadata)?.title);

  // Direct and namespaced MCP calls (present_artifact, mcp__paseo__present_artifact,
  // mcp_paseo_present_artifact, paseo:present_artifact, paseo.present_artifact, paseo/present_artifact).
  if (isPresentArtifactToolName(rawName)) {
    return { detail, input: detailInput };
  }

  // Antigravity lazy MCP wrapper (`call_mcp_tool`), either structured `{ ServerName, ToolName, Arguments }`
  // or degraded by ACP `kind="execute"` into `{ type: "shell", command: "MCP Tool present_artifact", output }`.
  if (lowerName === "call_mcp_tool") {
    const wrappedToolName = asString(detailInput?.ToolName) ?? asString(detailInput?.toolName);
    if (wrappedToolName && isPresentArtifactToolName(wrappedToolName)) {
      const wrappedArgs =
        asRecord(detailInput?.Arguments) ?? asRecord(detailInput?.arguments) ?? null;
      return { detail, input: wrappedArgs };
    }

    const command = asString(detail?.command);
    const commandMatch = command ? MCP_TOOL_COMMAND_RE.exec(command) : null;
    if (commandMatch?.[1] && isPresentArtifactToolName(commandMatch[1])) {
      return { detail, input: null };
    }

    const titleMatch = metaTitle ? MCP_TOOL_COMMAND_RE.exec(metaTitle) : null;
    if (titleMatch?.[1] && isPresentArtifactToolName(titleMatch[1])) {
      return { detail, input: null };
    }
  }

  // Cursor ACP MCP wrapper (`{ providerIdentifier, toolName, args }` or pending `metadata.title`).
  const cursorToolName = asString(detailInput?.toolName);
  if (
    asString(detailInput?.providerIdentifier) &&
    cursorToolName &&
    isPresentArtifactToolName(cursorToolName)
  ) {
    return { detail, input: asRecord(detailInput?.args) ?? null };
  }

  if (lowerName === "other" && metaTitle) {
    const colonMatch = COLON_MCP_TITLE_RE.exec(metaTitle);
    if (colonMatch?.[1] && isPresentArtifactToolName(colonMatch[1])) {
      return { detail, input: asRecord(detailInput?.args) ?? detailInput };
    }
  }

  return null;
}

export function isPresentArtifactToolCall(item: ToolCallTransformItem): boolean {
  return resolvePresentToolCall(item) !== null;
}

function mapStatus(status: string): PresentCardData["status"] {
  if (status === "failed" || status === "error" || status === "cancelled") return "failed";
  if (status === "completed") return "completed";
  return "running";
}

export const transformPresentToolCall: ToolCallTransformer = ({ item }) => {
  const resolved = resolvePresentToolCall(item);
  if (!resolved) {
    return undefined;
  }

  const { detail, input } = resolved;
  const output = extractStructuredContent(detail?.output);
  const outputText = extractOutputText(detail?.output);
  const receipt = parseReceiptText(outputText);

  const path = asString(output?.path) ?? asString(input?.path) ?? receipt.path;
  const inlineContent =
    typeof input?.content === "string" && input.content.length > 0 ? input.content : undefined;
  const url = asString(output?.url) ?? asString(input?.url) ?? receipt.url;
  const format = parseFormat(output?.format) ?? parseFormat(input?.format);
  const kind = inferKindFromFields({
    kind: parseKind(output?.kind) ?? parseKind(input?.kind) ?? receipt.kind,
    path,
    url,
    format,
  });
  const title =
    asString(output?.title) ??
    asString(input?.title) ??
    receipt.title ??
    (path ? path.split(/[\\/]/).pop() ?? path : url ?? "Artifact");
  const caption = asString(output?.caption) ?? asString(input?.caption);
  const artifactId = asString(output?.artifactId);
  const status = mapStatus(item.status);
  const rawError = extractErrorMessage(item.error);
  const trimmedOutput = asString(outputText);
  const hasPayloadTarget = Boolean(artifactId || path || url || inlineContent !== undefined);
  const error =
    (status === "failed" && rawError === "Tool failed" && trimmedOutput ? trimmedOutput : rawError) ??
    (status === "failed" ? trimmedOutput ?? null : null) ??
    (status === "completed" &&
    !hasPayloadTarget &&
    trimmedOutput &&
    !/^Presented\s+/i.test(trimmedOutput)
      ? trimmedOutput
      : null);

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
