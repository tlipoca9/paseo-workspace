/**
 * Lightweight, zero-dependency GFM Markdown parser returning a typed AST so
 * React renders every node directly without `dangerouslySetInnerHTML`.
 */

export type MdInline =
  | { type: "text"; text: string }
  | { type: "code"; code: string }
  | { type: "math"; tex: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "del"; children: MdInline[] }
  | { type: "link"; label: string; children?: MdInline[]; href: string }
  | {
      type: "fileLink";
      label: string;
      children?: MdInline[];
      path: string;
      lineStart?: number;
      lineEnd?: number;
    }
  | { type: "image"; alt: string; src: string; localPath?: string };

export interface ParseInlineOptions {
  math?: boolean;
  images?: boolean;
  fileLinks?: boolean;
  autolinks?: boolean;
  allowLinks?: boolean;
}

export interface MdListItem {
  checked?: boolean;
  children: MdInline[];
  subBlocks?: MdBlock[];
}

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; children: MdInline[] }
  | { type: "paragraph"; lines: MdInline[][] }
  | { type: "code"; lang: string; code: string }
  | { type: "math"; tex: string }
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

interface LocalFileTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

function parseLineRangeFragment(fragment: string): { lineStart?: number; lineEnd?: number } {
  const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(fragment.trim());
  if (!m) return {};
  const start = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(start) || start <= 0) return {};
  if (!m[2]) return { lineStart: start };
  const end = Number.parseInt(m[2], 10);
  return Number.isFinite(end) && end >= start
    ? { lineStart: start, lineEnd: end }
    : { lineStart: start };
}

function splitPathAndLineSuffix(rawPath: string): LocalFileTarget {
  let clean = rawPath;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    const parsed = parseLineRangeFragment(clean.slice(hashIdx + 1));
    lineStart = parsed.lineStart;
    lineEnd = parsed.lineEnd;
    clean = clean.slice(0, hashIdx);
  }

  const queryIdx = clean.indexOf("?");
  if (queryIdx >= 0) {
    clean = clean.slice(0, queryIdx);
  }

  // Strip trailing :line(:col)?(-line(:col)?)? while preserving Windows drive prefixes (C:\).
  const hasDrive = /^[A-Za-z]:[\\/]/.test(clean);
  const head = hasDrive ? clean.slice(0, 2) : "";
  const tail = hasDrive ? clean.slice(2) : clean;
  const colonMatch = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(tail);
  if (colonMatch) {
    clean = head + tail.slice(0, colonMatch.index);
    if (lineStart === undefined) {
      const start = Number.parseInt(colonMatch[1]!, 10);
      if (Number.isFinite(start) && start > 0) {
        lineStart = start;
        if (colonMatch[2]) {
          const end = Number.parseInt(colonMatch[2], 10);
          if (Number.isFinite(end) && end >= start) {
            lineEnd = end;
          }
        }
      }
    }
  }

  return {
    path: clean,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
  };
}

function extractLocalFileTarget(raw: string): LocalFileTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;

  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7);
    if (/^localhost\//i.test(rest)) rest = rest.slice(9);
    const { path: rawPath, lineStart, lineEnd } = splitPathAndLineSuffix(rest);
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      // Keep raw path if percent-decoding fails.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
      decoded = decoded.slice(1);
    }
    if (!decoded) return null;
    return {
      path: decoded,
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
    };
  }

  // Reject protocol-relative URLs.
  if (trimmed.startsWith("//")) return null;

  const parsed = splitPathAndLineSuffix(trimmed);
  if (!parsed.path) return null;

  // Reject non-file URL schemes (javascript:, data:, vbscript:, mailto:, etc.) while allowing Windows drives.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(parsed.path) && !/^[A-Za-z]:[\\/]/.test(parsed.path)) {
    return null;
  }

  const isAbsoluteOrHome =
    parsed.path.startsWith("/") ||
    parsed.path === "~" ||
    parsed.path.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(parsed.path);
  const isRelativePath =
    parsed.path.startsWith("./") ||
    parsed.path.startsWith("../") ||
    parsed.path.includes("/") ||
    /\.[a-zA-Z0-9]{1,12}$/.test(parsed.path);

  return isAbsoluteOrHome || isRelativePath ? parsed : null;
}

function extractLocalFilePath(raw: string): string | null {
  return extractLocalFileTarget(raw)?.path ?? null;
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

const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const UNICODE_PUNCT_RE = /^[\p{P}\p{S}]$/u;
const CJK_CHAR_RE = /^[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]$/;
const CJK_PUNCT_RE =
  /^[\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2014\u2018\u2019\u201C\u201D\u2026]$/;
const BARE_URL_RE =
  /^https?:\/\/[^\s<>"'`\uFF08\uFF09\u3002\uFF0C\uFF1B\uFF01\uFF1F\u3001]+/i;

function isAsciiPunctuation(ch: string): boolean {
  return ch !== "" && ASCII_PUNCT_RE.test(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === "" || /\s/.test(ch);
}

function isPunctuation(ch: string): boolean {
  return ch !== "" && UNICODE_PUNCT_RE.test(ch);
}

function isCjkChar(ch: string): boolean {
  return ch !== "" && CJK_CHAR_RE.test(ch);
}

function isCjkPunct(ch: string): boolean {
  return ch !== "" && CJK_PUNCT_RE.test(ch);
}

function isLikelyCurrencySpan(tex: string): boolean {
  // Reject prose sandwiched between two currency figures like "$100 to $200" or "$200，".
  if (/[\\^_{}=<>+\-*/]/.test(tex)) return false;
  return /^\d[\d,.]*(?:\s+[a-zA-Z]|[\s,，。；：、（）\u4e00-\u9fff])/.test(tex);
}

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (/[.,;:!?'"\]*~]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "_" && url.endsWith("__")) {
      trailing = "__" + trailing;
      url = url.slice(0, -2);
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

function countRun(raw: string, start: number, ch: string): number {
  let end = start;
  while (end < raw.length && raw[end] === ch) end++;
  return end - start;
}

function findClosingBackticks(raw: string, from: number, tickLen: number): number {
  let i = from;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "\n") return -1;
    if (ch === "`") {
      const run = countRun(raw, i, "`");
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function parseInlineMath(raw: string, start: number): { tex: string; end: number } | null {
  if (raw[start] !== "$" || raw[start + 1] === "$") return null;
  const next = raw[start + 1];
  if (!next || /\s/.test(next) || next === "\n") return null;

  let j = start + 1;
  while (j < raw.length) {
    const ch = raw[j]!;
    if (ch === "\n") return null;
    if (ch === "\\" && j + 1 < raw.length && raw[j + 1] !== "\n") {
      j += 2;
      continue;
    }
    if (ch === "$") {
      if (j === start + 1) return null;
      if (/\s/.test(raw[j - 1]!)) return null;
      if (j + 1 < raw.length && /\d/.test(raw[j + 1]!)) return null;
      const tex = raw.slice(start + 1, j);
      if (isLikelyCurrencySpan(tex)) return null;
      return { tex, end: j + 1 };
    }
    j++;
  }
  return null;
}

function parseBracketLink(
  raw: string,
  openBracket: number,
): { rawLabel: string; dest: string; end: number } | null {
  let i = openBracket + 1;
  let bracketDepth = 0;
  let closeBracket = -1;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "\n") return null;
    if (ch === "\\" && i + 1 < raw.length && raw[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const tickLen = countRun(raw, i, "`");
      const closeTick = findClosingBackticks(raw, i + tickLen, tickLen);
      i = closeTick >= 0 ? closeTick + tickLen : i + tickLen;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
      bracketDepth--;
    }
    i++;
  }
  if (closeBracket < 0 || raw[closeBracket + 1] !== "(") return null;

  let j = closeBracket + 2;
  while (j < raw.length && (raw[j] === " " || raw[j] === "\t")) j++;
  if (j >= raw.length) return null;

  let dest = "";
  if (raw[j] === "<") {
    j++;
    const destStart = j;
    while (j < raw.length && raw[j] !== ">" && raw[j] !== "\n") {
      if (raw[j] === "\\" && j + 1 < raw.length) {
        j += 2;
        continue;
      }
      j++;
    }
    if (j >= raw.length || raw[j] !== ">") return null;
    dest = raw.slice(destStart, j);
    j++;
  } else {
    const destStart = j;
    let parenDepth = 0;
    while (j < raw.length) {
      const ch = raw[j]!;
      if (ch === "\n" || ch === " " || ch === "\t") break;
      if (ch === "\\" && j + 1 < raw.length && isAsciiPunctuation(raw[j + 1]!)) {
        j += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      j++;
    }
    dest = raw.slice(destStart, j);
  }

  if (!dest) return null;

  // Optional quoted title inside (...) before closing ')'.
  while (j < raw.length && (raw[j] === " " || raw[j] === "\t")) j++;
  if (j < raw.length && (raw[j] === '"' || raw[j] === "'")) {
    const quote = raw[j]!;
    j++;
    while (j < raw.length && raw[j] !== quote && raw[j] !== "\n") {
      if (raw[j] === "\\" && j + 1 < raw.length) {
        j += 2;
        continue;
      }
      j++;
    }
    if (j >= raw.length || raw[j] !== quote) return null;
    j++;
    while (j < raw.length && (raw[j] === " " || raw[j] === "\t")) j++;
  }

  if (raw[j] !== ")") return null;
  return {
    rawLabel: raw.slice(openBracket + 1, closeBracket),
    dest,
    end: j + 1,
  };
}

interface DelimState {
  id: number;
  marker: "*" | "_" | "~";
  count: number;
  origCount: number;
  canOpen: boolean;
  canClose: boolean;
  active: boolean;
}

interface InlineListNode {
  kind: "node" | "delim";
  node?: MdInline;
  delim?: DelimState;
  prev: InlineListNode | null;
  next: InlineListNode | null;
  prevDelim: InlineListNode | null;
  nextDelim: InlineListNode | null;
}

function appendInlineMerged(out: MdInline[], node: MdInline): void {
  if (node.type === "text") {
    if (!node.text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += node.text;
      return;
    }
  }
  out.push(node);
}

/**
 * Two-phase CommonMark-precedence inline parser:
 *   1. Scan atomic higher-precedence spans left-to-right (escapes, code spans,
 *      inline math, images, links, bare autolinks) and delimiter runs.
 *   2. Resolve emphasis/strikethrough delimiters via a CommonMark delimiter stack
 *      with CJK-friendly flanking rules.
 */
export function parseInline(raw: string, options: ParseInlineOptions = {}): MdInline[] {
  if (!raw) return [];
  const useMath = options.math ?? true;
  const useImages = options.images ?? true;
  const useFileLinks = options.fileLinks ?? true;
  const useAutolinks = options.autolinks ?? true;
  const allowLinks = options.allowLinks ?? true;

  const state: {
    head: InlineListNode | null;
    tail: InlineListNode | null;
    delimHead: InlineListNode | null;
    delimTail: InlineListNode | null;
  } = {
    head: null,
    tail: null,
    delimHead: null,
    delimTail: null,
  };
  let nextDelimId = 0;

  const appendListNode = (item: InlineListNode): void => {
    item.prev = state.tail;
    item.next = null;
    if (state.tail) {
      state.tail.next = item;
    } else {
      state.head = item;
    }
    state.tail = item;
  };

  const pushNode = (node: MdInline): void => {
    if (node.type === "text") {
      if (!node.text) return;
      if (state.tail && state.tail.kind === "node" && state.tail.node?.type === "text") {
        state.tail.node.text += node.text;
        return;
      }
    }
    appendListNode({
      kind: "node",
      node,
      prev: null,
      next: null,
      prevDelim: null,
      nextDelim: null,
    });
  };

  const pushText = (text: string): void => {
    pushNode({ type: "text", text });
  };

  const pushDelim = (
    marker: "*" | "_" | "~",
    count: number,
    canOpen: boolean,
    canClose: boolean,
  ): void => {
    const item: InlineListNode = {
      kind: "delim",
      delim: {
        id: nextDelimId++,
        marker,
        count,
        origCount: count,
        canOpen,
        canClose,
        active: true,
      },
      prev: null,
      next: null,
      prevDelim: state.delimTail,
      nextDelim: null,
    };
    appendListNode(item);
    if (state.delimTail) {
      state.delimTail.nextDelim = item;
    } else {
      state.delimHead = item;
    }
    state.delimTail = item;
  };

  const len = raw.length;
  let i = 0;
  while (i < len) {
    const ch = raw[i]!;

    // 1. Backslash escape of ASCII punctuation.
    if (ch === "\\") {
      if (i + 1 < len && isAsciiPunctuation(raw[i + 1]!)) {
        pushText(raw[i + 1]!);
        i += 2;
      } else {
        pushText("\\");
        i++;
      }
      continue;
    }

    // 2. Inline code span (CommonMark exact-length backtick matching).
    if (ch === "`") {
      const tickLen = countRun(raw, i, "`");
      const closePos = findClosingBackticks(raw, i + tickLen, tickLen);
      if (closePos >= 0) {
        let code = raw.slice(i + tickLen, closePos);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        pushNode({ type: "code", code });
        i = closePos + tickLen;
      } else {
        pushText("`".repeat(tickLen));
        i += tickLen;
      }
      continue;
    }

    // 3. Inline LaTeX math ($...$), skipping $$ runs.
    if (ch === "$") {
      if (raw[i + 1] === "$") {
        pushText("$$");
        i += 2;
        continue;
      }
      if (useMath) {
        const math = parseInlineMath(raw, i);
        if (math) {
          pushNode({ type: "math", tex: math.tex });
          i = math.end;
          continue;
        }
      }
      pushText("$");
      i++;
      continue;
    }

    // 4. Markdown image ![alt](src).
    if (useImages && ch === "!" && raw[i + 1] === "[") {
      const parsed = parseBracketLink(raw, i + 1);
      if (parsed) {
        const img = sanitizeImageSrc(parsed.dest);
        if (img) {
          pushNode({
            type: "image",
            alt: parsed.rawLabel,
            src: img.src,
            localPath: img.localPath,
          });
          i = parsed.end;
          continue;
        }
        pushText(raw.slice(i, parsed.end));
        i = parsed.end;
        continue;
      }
      pushText("!");
      i++;
      continue;
    }

    // 5. Markdown link [label](href) or file link.
    if (allowLinks && ch === "[") {
      const parsed = parseBracketLink(raw, i);
      if (parsed && parsed.rawLabel.length > 0) {
        const href = sanitizeHref(parsed.dest);
        const fileTarget = !href && useFileLinks ? extractLocalFileTarget(parsed.dest) : null;
        if (href) {
          const children = parseInline(parsed.rawLabel, { ...options, allowLinks: false });
          pushNode({ type: "link", label: parsed.rawLabel, children, href });
          i = parsed.end;
          continue;
        }
        if (fileTarget) {
          const children = parseInline(parsed.rawLabel, { ...options, allowLinks: false });
          pushNode({
            type: "fileLink",
            label: parsed.rawLabel,
            children,
            path: fileTarget.path,
            ...(fileTarget.lineStart !== undefined ? { lineStart: fileTarget.lineStart } : {}),
            ...(fileTarget.lineEnd !== undefined ? { lineEnd: fileTarget.lineEnd } : {}),
          });
          i = parsed.end;
          continue;
        }
        pushText(raw.slice(i, parsed.end));
        i = parsed.end;
        continue;
      }
      pushText("[");
      i++;
      continue;
    }

    // 6. Bare http(s):// autolink.
    if (
      allowLinks &&
      useAutolinks &&
      (ch === "h" || ch === "H") &&
      !(i > 0 && /[A-Za-z0-9]/.test(raw[i - 1]!))
    ) {
      const urlMatch = BARE_URL_RE.exec(raw.slice(i));
      if (urlMatch) {
        const { url } = trimTrailingUrlPunctuation(urlMatch[0]);
        const minLen = url.toLowerCase().startsWith("https://") ? 8 : 7;
        if (url.length > minLen) {
          pushNode({ type: "link", label: url, href: url });
          i += url.length;
          continue;
        }
      }
    }

    // 7. Emphasis & strikethrough delimiter runs (*, __, ~~).
    if (ch === "*" || ch === "_" || ch === "~") {
      const count = countRun(raw, i, ch);
      if ((ch === "~" && count !== 2) || (ch === "_" && count < 2)) {
        pushText(ch.repeat(count));
        i += count;
        continue;
      }
      const beforeChar = i > 0 ? raw[i - 1]! : "";
      const afterChar = i + count < len ? raw[i + count]! : "";
      const beforeWs = isWhitespace(beforeChar);
      const afterWs = isWhitespace(afterChar);
      const beforePunct = isPunctuation(beforeChar);
      const afterPunct = isPunctuation(afterChar);
      const beforeCjk = isCjkChar(beforeChar) || isCjkPunct(beforeChar);
      const afterCjk = isCjkChar(afterChar) || isCjkPunct(afterChar);

      const leftFlanking =
        !afterWs && (!afterPunct || beforeWs || beforePunct || beforeCjk || isCjkPunct(afterChar));
      const rightFlanking =
        !beforeWs &&
        (!beforePunct || afterWs || afterPunct || afterCjk || isCjkPunct(beforeChar));

      let canOpen: boolean;
      let canClose: boolean;
      if (ch === "_") {
        // Underscore forbids ASCII intraword emphasis (e.g. a__b__c).
        canOpen = leftFlanking && (!rightFlanking || beforePunct || beforeCjk);
        canClose = rightFlanking && (!leftFlanking || afterPunct || afterCjk);
      } else {
        canOpen = leftFlanking;
        canClose = rightFlanking;
      }

      if (canOpen || canClose) {
        pushDelim(ch, count, canOpen, canClose);
      } else {
        pushText(ch.repeat(count));
      }
      i += count;
      continue;
    }

    // 8. Plain text run up to next potentially significant character.
    let end = i + 1;
    while (end < len) {
      const c = raw[end]!;
      if (
        c === "\\" ||
        c === "`" ||
        c === "$" ||
        c === "!" ||
        c === "[" ||
        c === "*" ||
        c === "_" ||
        c === "~" ||
        ((c === "h" || c === "H") && allowLinks && useAutolinks)
      ) {
        break;
      }
      end++;
    }
    pushText(raw.slice(i, end));
    i = end;
  }

  // Phase 2: Resolve delimiter stack (CommonMark §6.2 process_emphasis).
  const unlinkDelim = (node: InlineListNode): void => {
    if (node.delim) node.delim.active = false;
    if (node.prevDelim) {
      node.prevDelim.nextDelim = node.nextDelim;
    } else if (state.delimHead === node) {
      state.delimHead = node.nextDelim;
    }
    if (node.nextDelim) {
      node.nextDelim.prevDelim = node.prevDelim;
    } else if (state.delimTail === node) {
      state.delimTail = node.prevDelim;
    }
    node.prevDelim = null;
    node.nextDelim = null;
  };

  const unlinkList = (node: InlineListNode): void => {
    if (node.prev) {
      node.prev.next = node.next;
    } else if (state.head === node) {
      state.head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else if (state.tail === node) {
      state.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  };

  const openersBottom = new Map<string, number>();
  let closer: InlineListNode | null = state.delimHead;

  while (closer) {
    const cDelim = closer.delim!;
    if (
      !cDelim.active ||
      !cDelim.canClose ||
      cDelim.count === 0 ||
      (cDelim.marker === "_" && cDelim.count < 2) ||
      (cDelim.marker === "~" && cDelim.count < 2)
    ) {
      closer = closer.nextDelim;
      continue;
    }

    const bottomKey = `${cDelim.marker}:${cDelim.origCount % 3}:${cDelim.canOpen ? 1 : 0}`;
    const bottomId = openersBottom.get(bottomKey) ?? -1;

    let opener: InlineListNode | null = closer.prevDelim;
    let matchedOpener: InlineListNode | null = null;

    while (opener && opener.delim!.id > bottomId) {
      const oDelim = opener.delim!;
      if (oDelim.active && oDelim.canOpen && oDelim.count > 0 && oDelim.marker === cDelim.marker) {
        if (oDelim.marker === "_" && oDelim.count < 2) {
          opener = opener.prevDelim;
          continue;
        }
        if (oDelim.marker === "~" && oDelim.count !== 2) {
          opener = opener.prevDelim;
          continue;
        }
        if (
          (oDelim.marker === "*" || oDelim.marker === "_") &&
          (oDelim.canClose || cDelim.canOpen) &&
          cDelim.origCount % 3 !== 0 &&
          (oDelim.origCount + cDelim.origCount) % 3 === 0
        ) {
          opener = opener.prevDelim;
          continue;
        }
        matchedOpener = opener;
        break;
      }
      opener = opener.prevDelim;
    }

    if (!matchedOpener) {
      openersBottom.set(bottomKey, closer.prevDelim ? closer.prevDelim.delim!.id : -1);
      const next: InlineListNode | null = closer.nextDelim;
      if (!cDelim.canOpen) {
        unlinkDelim(closer);
      }
      closer = next;
      continue;
    }

    const oDelim = matchedOpener.delim!;
    const useCount =
      oDelim.marker === "~" || oDelim.marker === "_"
        ? 2
        : oDelim.count >= 2 && cDelim.count >= 2
          ? 2
          : 1;
    const wrapperType: "strong" | "em" | "del" =
      oDelim.marker === "~" ? "del" : useCount === 2 ? "strong" : "em";

    const children: MdInline[] = [];
    let cur = matchedOpener.next;
    while (cur && cur !== closer) {
      const nextCur = cur.next;
      if (cur.kind === "delim") {
        unlinkDelim(cur);
        if (cur.delim!.count > 0) {
          appendInlineMerged(children, {
            type: "text",
            text: cur.delim!.marker.repeat(cur.delim!.count),
          });
        }
      } else if (cur.node) {
        appendInlineMerged(children, cur.node);
      }
      cur = nextCur;
    }

    const wrapped: InlineListNode = {
      kind: "node",
      node: { type: wrapperType, children },
      prev: matchedOpener,
      next: closer,
      prevDelim: null,
      nextDelim: null,
    };
    matchedOpener.next = wrapped;
    closer.prev = wrapped;

    oDelim.count -= useCount;
    cDelim.count -= useCount;

    if (oDelim.count === 0) {
      unlinkDelim(matchedOpener);
      unlinkList(matchedOpener);
    }

    if (cDelim.count === 0) {
      const next: InlineListNode | null = closer.nextDelim;
      unlinkDelim(closer);
      unlinkList(closer);
      closer = next;
    }
  }

  const out: MdInline[] = [];
  let cur: InlineListNode | null = state.head;
  while (cur) {
    if (cur.kind === "delim") {
      if (cur.delim!.count > 0) {
        appendInlineMerged(out, {
          type: "text",
          text: cur.delim!.marker.repeat(cur.delim!.count),
        });
      }
    } else if (cur.node) {
      appendInlineMerged(out, cur.node);
    }
    cur = cur.next;
  }
  return out;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^`~]*)$/;
const MATH_SINGLE_LINE_RE = /^\s*\$\$(.+?)\$\$\s*$/;
const MATH_OPEN_RE = /^\s*\$\$(.*)$/;
const MATH_CLOSE_RE = /^(.*?)\$\$\s*$/;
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
    if (ch === "`") {
      const tickLen = countRun(trimmed, i, "`");
      const closePos = findClosingBackticks(trimmed, i + tickLen, tickLen);
      if (closePos >= 0) {
        const end = closePos + tickLen;
        current += trimmed.slice(i, end).replace(/\\\|/g, "|");
        i = end - 1;
        continue;
      }
      current += "`".repeat(tickLen);
      i += tickLen - 1;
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

function findDisplayMathEnd(lines: string[], startIndex: number): number {
  const first = lines[startIndex]!;
  if (MATH_SINGLE_LINE_RE.test(first)) return startIndex;
  if (!MATH_OPEN_RE.test(first)) return -1;
  for (let j = startIndex + 1; j < lines.length; j++) {
    if (MATH_CLOSE_RE.test(lines[j]!)) return j;
  }
  return -1;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  return (
    line.trim() === "" ||
    FENCE_OPEN_RE.test(line) ||
    findDisplayMathEnd(lines, index) >= 0 ||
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

    const mathEnd = findDisplayMathEnd(lines, i);
    if (mathEnd >= 0) {
      let tex: string;
      if (mathEnd === i) {
        tex = (line.match(MATH_SINGLE_LINE_RE)?.[1] ?? "").trim();
      } else {
        const firstRest = (line.match(MATH_OPEN_RE)?.[1] ?? "").trim();
        const middle = lines.slice(i + 1, mathEnd);
        const lastRest = (lines[mathEnd]!.match(MATH_CLOSE_RE)?.[1] ?? "").trim();
        tex = [firstRest, ...middle, lastRest].filter((part) => part.length > 0).join("\n").trim();
      }
      if (tex) {
        blocks.push({ type: "math", tex });
      }
      i = mathEnd + 1;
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
