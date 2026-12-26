import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import {
  inferKind, isPresentArtifactToolName, presentKindSchema, tableFormatSchema, type PresentCardData,
} from "../shared/contracts.ts";

type Transformer = PluginTimelineTransformerContribution<"tool_call">;
type Item = Parameters<Transformer["transform"]>[0]["item"];
type Fields = Record<string, unknown>;

function record(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function string(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function argumentsFor(item: Item, details: Fields) {
  const input = record(details.input);
  if (isPresentArtifactToolName(item.name)) return input;
  const name = item.name.toLowerCase();
  const tool = string(input.ToolName ?? input.toolName);
  const title = string(record(record(item).metadata).title) ?? "";
  if ((name === "call_mcp_tool" || input.providerIdentifier) && tool) {
    return isPresentArtifactToolName(tool)
      ? record(input.Arguments ?? input.arguments ?? input.args) : undefined;
  }
  if (name === "call_mcp_tool" && [string(details.command), title].some(label => {
    const match = label?.match(/^MCP Tool\s+(.+)$/i);
    return match && isPresentArtifactToolName(match[1]!);
  })) return {};
  if (name === "other" && isPresentArtifactToolName(title.replace(/^[\w.-]+:\s*/, ""))) {
    return record(input.args ?? input);
  }
}

function outputText(raw: unknown) {
  const output = record(raw);
  if (Array.isArray(output.content)) {
    return output.content.map(part => string(record(part).text)).filter(Boolean).join("\n");
  }
  return string(raw) ?? string(output.text) ?? "";
}

export const transformPresentToolCall: Transformer["transform"] = ({ item }) => {
  const detail = record(item.detail);
  const input = argumentsFor(item, detail);
  if (!input) return;
  const raw = record(detail.output);
  const output = record(raw.structuredContent ?? raw.details ?? record(raw.result).structuredContent ?? raw);
  const text = outputText(detail.output);
  const receipt = text.match(/^Presented (\w+) "([\s\S]+)"(?: \((.+)\))? to the user\.?$/i);
  const target = receipt?.[3];
  const external = target && /^https?:\/\//i.test(target);
  const url = string(output.url) ?? (external ? target : undefined) ?? string(input.url);
  const path = string(output.path) ?? (external ? undefined : target) ?? string(input.path);
  const format = tableFormatSchema.safeParse(output.format ?? input.format).data;
  const specified = presentKindSchema.safeParse(output.kind ?? input.kind ?? receipt?.[1]).data;
  const kind = inferKind({ kind: specified, path, url, format });
  const title = string(output.title) ?? string(input.title) ?? receipt?.[2] ?? path?.split(/[\\/]/).pop() ?? url ?? "Artifact";
  const artifactId = string(output.artifactId);
  const caption = string(output.caption ?? input.caption);
  const inlineContent = typeof input.content === "string" ? input.content : undefined;
  const failed = ["failed", "cancelled", "error"].includes(item.status) || raw.isError === true;
  const error = string(item.error) ?? string(record(item.error).message);
  const data: PresentCardData = {
    kind, title, status: failed ? "failed" : item.status === "completed" ? "completed" : "running",
    ...(path && { path }), ...(url && { url }), ...(format && { format }), ...(caption && { caption }),
    ...(artifactId && { artifactId }), ...(inlineContent && { inlineContent }),
    ...(failed && { error: error && error !== "Tool failed" ? error : text || "Presentation failed" }),
    ...(!failed && text && !receipt && !path && !url && !inlineContent && !artifactId && { error: text }),
  };
  return { items: [{ type: "plugin", kind: "paseo-present-card", version: 1, data }] };
};

export const presentTransformer: Transformer = {
  id: "present-artifact",
  query: { itemType: "tool_call" },
  priority: 100,
  transform: transformPresentToolCall,
};
