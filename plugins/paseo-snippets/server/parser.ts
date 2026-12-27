import path from "node:path";

export const MAX_SNIPPET_BYTES = 64 * 1024;

export interface ParsedSnippet {
  id: string;
  title: string;
  body: string;
  keywords: string[];
}

export interface SerializeSnippetInput {
  title: string;
  keywords?: readonly string[];
  body: string;
}

const FENCE_RE = /^---[ \t]*$/;
const NEEDS_QUOTING_CHARS_RE = /[:,[\]#"'\\\x00-\x1f\x7f]/;
const YAML_SPECIAL_LEADING_RE = /^[-?{}&*!|>%@`]/;

function formatFrontmatterScalar(value: string): string {
  if (
    value.length === 0 ||
    /^\s|\s$/.test(value) ||
    NEEDS_QUOTING_CHARS_RE.test(value) ||
    YAML_SPECIAL_LEADING_RE.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeSnippetMarkdown(input: SerializeSnippetInput): string {
  const lines: string[] = ["---", `title: ${formatFrontmatterScalar(input.title)}`];
  const validKeywords = (input.keywords ?? []).filter((kw) => kw.trim().length > 0);
  if (validKeywords.length > 0) {
    lines.push(`keywords: [${validKeywords.map(formatFrontmatterScalar).join(", ")}]`);
  }
  const normalizedBody = input.body.replace(/\r\n/g, "\n").trim();
  lines.push("---", "", normalizedBody);
  return `${lines.join("\n")}\n`;
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // Fallback for hand-written double-quoted strings with non-JSON escapes
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitCommaRespectingQuotes(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      current += ch;
      if (quote === '"' && ch === "\\") {
        const next = input[i + 1];
        if (next !== undefined) {
          current += next;
          i += 1;
        }
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.length > 0 || parts.length > 0) {
    parts.push(current);
  }
  return parts;
}

function parseInlineKeywords(rawVal: string): string[] {
  const trimmed = rawVal.trim();
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;

  const result: string[] = [];
  for (const part of splitCommaRespectingQuotes(inner)) {
    const item = stripOuterQuotes(part);
    if (item.trim().length > 0) {
      result.push(item);
    }
  }
  return result;
}

export function parseSnippetMarkdown(
  raw: string,
  filename: string,
  options?: { warn?: (message: string) => void },
): ParsedSnippet | null {
  const warn = options?.warn ?? ((message: string) => console.warn(message));

  if (Buffer.byteLength(raw, "utf8") > MAX_SNIPPET_BYTES) {
    warn(`Skipping snippet "${filename}": exceeds max size of ${MAX_SNIPPET_BYTES} bytes.`);
    return null;
  }

  const base = path.basename(filename);
  const stem = base.replace(/\.md$/i, "");
  const id = stem.trim().toLowerCase();
  if (id.length === 0) {
    warn(`Skipping snippet "${filename}": empty snippet id.`);
    return null;
  }

  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let rawTitle: string | undefined;
  const keywords: string[] = [];
  let rawBody: string;

  if (lines[0] !== undefined && FENCE_RE.test(lines[0])) {
    let closingIndex = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line !== undefined && FENCE_RE.test(line)) {
        closingIndex = i;
        break;
      }
    }

    if (closingIndex === -1) {
      warn(`Skipping snippet "${filename}": unclosed frontmatter fence.`);
      return null;
    }

    const frontmatterLines = lines.slice(1, closingIndex);
    rawBody = lines.slice(closingIndex + 1).join("\n");

    let activeBlock: "keywords" | "unknown" | null = null;

    for (const line of frontmatterLines) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }

      const isIndented = /^[ \t]+/.test(line);
      if (isIndented) {
        if (activeBlock === "keywords") {
          const itemMatch = /^-[ \t]+(.*)$/.exec(trimmed);
          if (itemMatch !== null && itemMatch[1] !== undefined) {
            const item = stripOuterQuotes(itemMatch[1]);
            if (item.trim().length > 0) {
              keywords.push(item);
            }
          }
        }
        continue;
      }

      if (activeBlock === "keywords") {
        const flushItemMatch = /^-[ \t]+(.*)$/.exec(trimmed);
        if (flushItemMatch !== null && flushItemMatch[1] !== undefined) {
          const item = stripOuterQuotes(flushItemMatch[1]);
          if (item.trim().length > 0) {
            keywords.push(item);
          }
          continue;
        }
      }

      activeBlock = null;
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) {
        continue;
      }

      const key = line.slice(0, colonIdx).trim();
      const rawVal = line.slice(colonIdx + 1).trim();

      if (key === "title") {
        rawTitle = stripOuterQuotes(rawVal);
      } else if (key === "keywords") {
        if (rawVal.length === 0) {
          activeBlock = "keywords";
        } else {
          keywords.push(...parseInlineKeywords(rawVal));
        }
      } else {
        activeBlock = "unknown";
      }
    }
  } else {
    rawBody = normalized;
  }

  const body = rawBody.trim();
  if (body.length === 0) {
    warn(`Skipping snippet "${filename}": empty body.`);
    return null;
  }

  const title = rawTitle !== undefined && rawTitle.trim().length > 0 ? rawTitle : id;

  return { id, title, body, keywords };
}
