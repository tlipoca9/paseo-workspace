/**
 * Lightweight, zero-dependency GFM Markdown parser returning a typed AST so
 * React renders every node directly without `dangerouslySetInnerHTML`.
 */

export type MdInline =
  | { type: "text"; text: string }
  | { type: "code"; code: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "del"; children: MdInline[] }
  | { type: "link"; label: string; href: string }
  | { type: "fileLink"; label: string; path: string }
  | { type: "image"; alt: string; src: string; localPath?: string };

export interface MdListItem {
  checked?: boolean;
  children: MdInline[];
  subBlocks?: MdBlock[];
}

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; children: MdInline[] }
  | { type: "paragraph"; lines: MdInline[][] }
  | { type: "code"; lang: string; code: string }
  | { type: "hr" }
  | { type: "blockquote"; blocks: MdBlock[] }
  | { type: "ul"; items: MdListItem[] }
  | { type: "ol"; start?: number; items: MdListItem[] }
  | {
      type: "table";
      headers: MdInline[][];
      alignments: Array<"left" | "center" | "right">;
      numericCols: boolean[];
      rows: MdInline[][][];
    };

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

function extractLocalFilePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7);
    if (/^localhost\//i.test(rest)) rest = rest.slice(9);
    try {
      rest = decodeURIComponent(rest);
    } catch {
      // Keep raw path if percent-decoding fails.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
      return rest.slice(1);
    }
    return rest || null;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  return null;
}

function sanitizeImageSrc(raw: string): { src: string; localPath?: string } | null {
  const trimmed = raw.trim();
  if (/^(?:https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i.test(trimmed)) {
    return { src: trimmed };
  }
  const localPath = extractLocalFilePath(trimmed);
  if (localPath) {
    return { src: `file://${encodeURI(localPath)}`, localPath };
  }
  return null;
}

const INLINE_TOKEN_SOURCE =
  "(`[^`\\n]+`|!\\[[^\\]]*\\]\\([^)\\s]+\\)|\\[[^\\]]+\\]\\([^)\\s]+\\)|https?:\\/\\/[^\\s<>\"'\\uFF08\\uFF09\\u3002\\uFF0C\\uFF1B\\uFF01\\uFF1F\\u3001]+|\\*\\*[^*\\n]+\\*\\*|__[^_\\n]+__|~~[^~\\n]+~~|\\*[^*\\n]+\\*)";

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (/[.,;:!?'"\]]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const openCount = (url.match(/\(/g) ?? []).length;
      const closeCount = (url.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

export function parseInline(raw: string): MdInline[] {
  if (!raw) return [];
  const out: MdInline[] = [];
  const re = new RegExp(INLINE_TOKEN_SOURCE, "g");
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(raw)) !== null) {
    if (match.index > cursor) {
      out.push({ type: "text", text: raw.slice(cursor, match.index) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      out.push({ type: "code", code: token.slice(1, -1) });
    } else if (token.startsWith("![")) {
      const m = token.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      const img = m ? sanitizeImageSrc(m[2]!) : null;
      if (m && img) {
        out.push({ type: "image", alt: m[1] ?? "", src: img.src, localPath: img.localPath });
      } else {
        out.push({ type: "text", text: token });
      }
    } else if (token.startsWith("[")) {
      const m = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const href = m ? sanitizeHref(m[2]!) : null;
      const localPath = m && !href ? extractLocalFilePath(m[2]!) : null;
      if (m && href) {
        out.push({ type: "link", label: m[1]!, href });
      } else if (m && localPath) {
        out.push({ type: "fileLink", label: m[1]!, path: localPath });
      } else {
        out.push({ type: "text", text: token });
      }
    } else if (/^https?:\/\//i.test(token)) {
      const { url, trailing } = trimTrailingUrlPunctuation(token);
      if (url) {
        out.push({ type: "link", label: url, href: url });
      }
      if (trailing) {
        out.push({ type: "text", text: trailing });
      }
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      out.push({ type: "strong", children: parseInline(token.slice(2, -2)) });
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      out.push({ type: "del", children: parseInline(token.slice(2, -2)) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      out.push({ type: "em", children: parseInline(token.slice(1, -1)) });
    } else {
      out.push({ type: "text", text: token });
    }
    cursor = match.index + token.length;
  }

  if (cursor < raw.length) {
    out.push({ type: "text", text: raw.slice(cursor) });
  }
  return out;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^`~]*)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^(#{1,4})\s+(\S.*?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const UL_RE = /^\s*[-*+]\s+/;
const OL_RE = /^\s*\d+[.)]\s+/;
const TASK_RE = /^\[( |x|X)\]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(sepLine: string): Array<"left" | "center" | "right"> {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!;
  const sep = lines[index + 1]!;
  if (!header.includes("|") || !TABLE_SEP_RE.test(sep)) return false;
  return splitTableRow(header).length >= 2;
}

function isNumericCell(raw: string): boolean {
  const clean = raw.replace(/[`*,%$¥€£\s]/g, "");
  if (!clean) return false;
  return /^[+-]?\d+(?:\.\d+)?(?:[kKmMbB]|ms|s|%)?$/.test(clean);
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  return (
    line.trim() === "" ||
    FENCE_OPEN_RE.test(line) ||
    HR_RE.test(line) ||
    HEADING_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    isTableStart(lines, index)
  );
}

export function parseArtifactMarkdown(source: string): MdBlock[] {
  if (!source) return [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const fenceChar = marker[0]!;
      const closeRe = new RegExp(`^\\s*\\${fenceChar}{${marker.length},}\\s*$`);
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({
        type: "code",
        lang: lang.replace(/[^a-zA-Z0-9_+#.-]/g, "").slice(0, 24) || "text",
        code: codeLines.join("\n").replace(/\n$/, ""),
      });
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, children: parseInline(headingMatch[2]!) });
      i++;
      continue;
    }

    if (isTableStart(lines, i)) {
      const rawHeaders = splitTableRow(lines[i]!);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rawRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        rawRows.push(splitTableRow(lines[i]!));
        i++;
      }
      const colCount = rawHeaders.length;
      const numericCols = rawHeaders.map((_, colIdx) => {
        if (rawRows.length === 0) return false;
        let nonEmpty = 0;
        let numeric = 0;
        for (const row of rawRows) {
          const val = (row[colIdx] ?? "").trim();
          if (!val || val === "-" || val === "—") continue;
          nonEmpty++;
          if (isNumericCell(val)) numeric++;
        }
        return nonEmpty > 0 && numeric === nonEmpty;
      });
      blocks.push({
        type: "table",
        headers: rawHeaders.map((h) => parseInline(h)),
        alignments,
        numericCols,
        rows: rawRows.map((row) =>
          Array.from({ length: colCount }, (_, idx) => parseInline(row[idx] ?? "")),
        ),
      });
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(BLOCKQUOTE_RE, ""));
        i++;
      }
      blocks.push({ type: "blockquote", blocks: parseArtifactMarkdown(quoteLines.join("\n")) });
      continue;
    }

    if (UL_RE.test(line)) {
      const baseIndent = (line.match(/^(\s*)/)?.[1] ?? "").length;
      const items: MdListItem[] = [];
      while (i < lines.length && UL_RE.test(lines[i]!)) {
        const itemIndent = (lines[i]!.match(/^(\s*)/)?.[1] ?? "").length;
        if (itemIndent > baseIndent) break;
        const body = lines[i]!.replace(UL_RE, "");
        const task = body.match(TASK_RE);
        const item: MdListItem = task
          ? { checked: task[1]!.toLowerCase() === "x", children: parseInline(task[2]!) }
          : { children: parseInline(body) };
        i++;
        const nestedLines: string[] = [];
        while (i < lines.length) {
          const next = lines[i]!;
          if (next.trim() === "") break;
          const nextIndent = (next.match(/^(\s*)/)?.[1] ?? "").length;
          if (nextIndent > baseIndent && (UL_RE.test(next) || OL_RE.test(next))) {
            nestedLines.push(next.slice(Math.min(nextIndent, baseIndent + 2)));
            i++;
          } else {
            break;
          }
        }
        if (nestedLines.length > 0) {
          item.subBlocks = parseArtifactMarkdown(nestedLines.join("\n"));
        }
        items.push(item);
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    if (OL_RE.test(line)) {
      const baseIndent = (line.match(/^(\s*)/)?.[1] ?? "").length;
      const startMatch = line.match(/^\s*(\d+)[.)]\s+/);
      const startNum = startMatch ? Number.parseInt(startMatch[1]!, 10) : 1;
      const items: MdListItem[] = [];
      while (i < lines.length && OL_RE.test(lines[i]!)) {
        const itemIndent = (lines[i]!.match(/^(\s*)/)?.[1] ?? "").length;
        if (itemIndent > baseIndent) break;
        const item: MdListItem = { children: parseInline(lines[i]!.replace(OL_RE, "")) };
        i++;
        const nestedLines: string[] = [];
        while (i < lines.length) {
          const next = lines[i]!;
          if (next.trim() === "") break;
          const nextIndent = (next.match(/^(\s*)/)?.[1] ?? "").length;
          if (nextIndent > baseIndent && (UL_RE.test(next) || OL_RE.test(next))) {
            nestedLines.push(next.slice(Math.min(nextIndent, baseIndent + 2)));
            i++;
          } else {
            break;
          }
        }
        if (nestedLines.length > 0) {
          item.subBlocks = parseArtifactMarkdown(nestedLines.join("\n"));
        }
        items.push(item);
      }
      blocks.push({ type: "ol", ...(startNum !== 1 ? { start: startNum } : {}), items });
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push({
      type: "paragraph",
      lines: paraLines.map((l) => parseInline(l)),
    });
  }

  return blocks;
}
