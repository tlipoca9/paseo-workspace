import type { PluginAttachmentItem } from "@getpaseo/plugin";

type Blocks = NonNullable<PluginAttachmentItem["previewBlocks"]>;
type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// WeCom appends routing metadata and a fallback title after the card JSON.
function jsonPrefix(source: string): { value: unknown; rest: string } | undefined {
  const input = source.trimStart();
  if (!input.startsWith("{")) return;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") depth++;
    else if (character === "}" || character === "]") {
      if (--depth === 0) {
        try {
          return { value: JSON.parse(input.slice(0, index + 1)), rest: input.slice(index + 1) };
        } catch {
          return;
        }
      }
    }
  }
}

function appendComponent(value: unknown, blocks: Blocks, depth = 0): boolean {
  if (!object(value) || depth > 16) return false;
  if (value.type === "column_layout" || value.type === "flex_layout") {
    return (
      Array.isArray(value.components) &&
      value.components.every((child) => appendComponent(child, blocks, depth + 1))
    );
  }
  if ((value.type === "markdown" || value.type === "text") && typeof value.text === "string") {
    blocks.push({ type: value.type, text: value.text });
    return true;
  }
  if (value.type === "button" && typeof value.text === "string") {
    const data =
      object(value.interaction) && object(value.interaction.data)
        ? value.interaction.data
        : undefined;
    const url = data?.url;
    let link: string | undefined;
    if (typeof url === "string") {
      try {
        if (["http:", "https:"].includes(new URL(url).protocol)) link = url;
      } catch {
        /* The action remains visible without an executable link. */
      }
    }
    blocks.push({ type: "action", label: value.text, ...(link ? { url: link } : {}) });
    return true;
  }
  return false;
}

export function messageCardBlocks(source: string): Blocks | undefined {
  const parsed = jsonPrefix(source);
  if (
    !parsed ||
    !object(parsed.value) ||
    parsed.value.msgtype !== "message" ||
    !Array.isArray(parsed.value.layouts)
  )
    return;
  const blocks: Blocks = [];
  if (!parsed.value.layouts.every((layout) => appendComponent(layout, blocks)) || !blocks.length)
    return;
  let trailing = parsed.rest;
  const metadata = jsonPrefix(trailing);
  if (
    metadata &&
    object(metadata.value) &&
    Object.keys(metadata.value).every((key) => key === "userid_mapping" || key === "user_data")
  )
    trailing = metadata.rest;
  const first = blocks.find((block) => block.type === "markdown" || block.type === "text");
  const title = first && "text" in first ? first.text.split("\n")[0].trim() : "";
  if (trailing.trim() && trailing.trim() !== title) blocks.push({ type: "text", text: trailing });
  return blocks;
}
