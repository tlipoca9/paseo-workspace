export interface DiffWordSegment {
  text: string;
  changed: boolean;
}

export interface StructuredDiffLine {
  type: "add" | "remove" | "context" | "hunk";
  text: string;
  oldLine?: number;
  newLine?: number;
  segments?: DiffWordSegment[];
}

export interface ComputedDiff {
  lines: StructuredDiffLine[];
  added: number;
  removed: number;
  unifiedText: string;
}

interface RawOp {
  type: "equal" | "remove" | "add";
  text: string;
  oldLine?: number;
  newLine?: number;
}

const DEFAULT_CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 250_000;
const MAX_WORD_LCS_CELLS = 16_000;
const MAX_WORD_PAIR_BLOCK = 8;
const MAX_TRUNCATED_TAIL_SHIFT = 120;
const WORD_TOKEN_RE = /[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]+/g;
const TRUNCATED_MARKER_RE = /(?:…|\.\.\.)\[truncated[^\]]*\]$/;

function slicesEqualWithContent(
  a: readonly string[],
  aStart: number,
  b: readonly string[],
  bStart: number,
  len: number,
): boolean {
  let hasNonEmpty = false;
  for (let i = 0; i < len; i += 1) {
    const line = a[aStart + i]!;
    if (line !== b[bStart + i]) return false;
    if (line.trim().length > 0) hasNonEmpty = true;
  }
  return hasNonEmpty;
}

/**
 * When Paseo's timeline truncator cuts both full-file `oldString` and `newString` at the
 * same character cap, any earlier insertion/deletion shifts the cut boundary by a few lines,
 * creating phantom deletions/additions at the `…[truncated XX KB]` tail. Drop the partial cut
 * line and realign shifted identical tail lines so only real edits appear.
 */
function stripTruncatedTailArtifacts(
  oldLines: string[],
  newLines: string[],
): { oldLines: string[]; newLines: string[]; bothTruncated: boolean } {
  const oldTrunc = oldLines.length > 0 && TRUNCATED_MARKER_RE.test(oldLines[oldLines.length - 1]!);
  const newTrunc = newLines.length > 0 && TRUNCATED_MARKER_RE.test(newLines[newLines.length - 1]!);
  if (!oldTrunc || !newTrunc) {
    return { oldLines, newLines, bothTruncated: false };
  }

  let trimmedOld = oldLines.slice(0, -1);
  let trimmedNew = newLines.slice(0, -1);
  const anchorLen = Math.min(3, trimmedOld.length, trimmedNew.length);
  if (anchorLen >= 2) {
    const maxShift = Math.min(MAX_TRUNCATED_TAIL_SHIFT, Math.max(trimmedOld.length, trimmedNew.length));
    for (let k = 0; k <= maxShift; k += 1) {
      if (
        trimmedOld.length - k >= anchorLen &&
        slicesEqualWithContent(
          trimmedOld,
          trimmedOld.length - k - anchorLen,
          trimmedNew,
          trimmedNew.length - anchorLen,
          anchorLen,
        )
      ) {
        if (k > 0) trimmedOld = trimmedOld.slice(0, trimmedOld.length - k);
        break;
      }
      if (
        k > 0 &&
        trimmedNew.length - k >= anchorLen &&
        slicesEqualWithContent(
          trimmedNew,
          trimmedNew.length - k - anchorLen,
          trimmedOld,
          trimmedOld.length - anchorLen,
          anchorLen,
        )
      ) {
        trimmedNew = trimmedNew.slice(0, trimmedNew.length - k);
        break;
      }
    }
  }

  return { oldLines: trimmedOld, newLines: trimmedNew, bothTruncated: true };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lcsOps(
  before: string[],
  after: string[],
  oldBase: number,
  newBase: number,
): RawOp[] {
  const n = before.length;
  const m = after.length;
  if (n === 0) {
    return after.map((text, idx) => ({ type: "add", text, newLine: newBase + idx }));
  }
  if (m === 0) {
    return before.map((text, idx) => ({ type: "remove", text, oldLine: oldBase + idx }));
  }

  if (n * m > MAX_LCS_CELLS) {
    const out: RawOp[] = [];
    for (let i = 0; i < n; i += 1) {
      out.push({ type: "remove", text: before[i]!, oldLine: oldBase + i });
    }
    for (let j = 0; j < m; j += 1) {
      out.push({ type: "add", text: after[j]!, newLine: newBase + j });
    }
    return out;
  }

  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);

  for (let i = n - 1; i >= 0; i -= 1) {
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    const aLine = before[i];
    for (let j = m - 1; j >= 0; j -= 1) {
      if (aLine === after[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const ops: RawOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({
        type: "equal",
        text: before[i]!,
        oldLine: oldBase + i,
        newLine: newBase + j,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
      ops.push({ type: "remove", text: before[i]!, oldLine: oldBase + i });
      i += 1;
    } else {
      ops.push({ type: "add", text: after[j]!, newLine: newBase + j });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "remove", text: before[i]!, oldLine: oldBase + i });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "add", text: after[j]!, newLine: newBase + j });
    j += 1;
  }
  return ops;
}

function tokenizeWords(line: string): string[] {
  return line.match(WORD_TOKEN_RE) ?? [];
}

function mergeSegments(segments: DiffWordSegment[]): DiffWordSegment[] {
  const merged: DiffWordSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.changed === seg.changed) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

function computeWordPair(
  oldText: string,
  newText: string,
): { oldSegs: DiffWordSegment[]; newSegs: DiffWordSegment[] } | null {
  if (!oldText || !newText || oldText.length + newText.length > 1000) return null;
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);
  if (a.length === 0 || b.length === 0 || a.length * b.length > MAX_WORD_LCS_CELLS) {
    return null;
  }

  const n = a.length;
  const m = b.length;
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);

  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * cols;
    const next = (i + 1) * cols;
    const tok = a[i];
    for (let j = m - 1; j >= 0; j -= 1) {
      if (tok === b[j]) {
        dp[row + j] = dp[next + j + 1]! + 1;
      } else {
        const down = dp[next + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const commonTokens = dp[0]!;
  if (commonTokens === 0) return null;
  // Require meaningful similarity so completely rewritten lines don't flicker with scattered highlights.
  const commonChars = (() => {
    let i = 0;
    let j = 0;
    let chars = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        chars += a[i]!.length;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        i += 1;
      } else {
        j += 1;
      }
    }
    return chars;
  })();
  const minLen = Math.min(oldText.length, newText.length);
  if (minLen > 0 && commonChars / minLen < 0.25) return null;

  const oldSegs: DiffWordSegment[] = [];
  const newSegs: DiffWordSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      oldSegs.push({ text: a[i]!, changed: false });
      newSegs.push({ text: b[j]!, changed: false });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
      oldSegs.push({ text: a[i]!, changed: true });
      i += 1;
    } else {
      newSegs.push({ text: b[j]!, changed: true });
      j += 1;
    }
  }
  while (i < n) {
    oldSegs.push({ text: a[i]!, changed: true });
    i += 1;
  }
  while (j < m) {
    newSegs.push({ text: b[j]!, changed: true });
    j += 1;
  }

  const mergedOld = mergeSegments(oldSegs);
  const mergedNew = mergeSegments(newSegs);
  if (!mergedOld.some((s) => s.changed) && !mergedNew.some((s) => s.changed)) return null;
  return { oldSegs: mergedOld, newSegs: mergedNew };
}

export function attachWordHighlights(lines: StructuredDiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.type !== "remove") {
      i += 1;
      continue;
    }
    const remStart = i;
    while (i < lines.length && lines[i]!.type === "remove") i += 1;
    const remEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i]!.type === "add") i += 1;
    const addEnd = i;

    const remCount = remEnd - remStart;
    const addCount = addEnd - addStart;
    if (addCount === 0 || remCount > MAX_WORD_PAIR_BLOCK || addCount > MAX_WORD_PAIR_BLOCK) {
      continue;
    }
    const pairCount = Math.min(remCount, addCount);
    for (let k = 0; k < pairCount; k += 1) {
      const remLine = lines[remStart + k]!;
      const addLine = lines[addStart + k]!;
      const pair = computeWordPair(remLine.text, addLine.text);
      if (pair) {
        remLine.segments = pair.oldSegs;
        addLine.segments = pair.newSegs;
      }
    }
  }
}

function toUnifiedText(lines: StructuredDiffLine[]): string {
  return lines
    .map((line) => {
      if (line.type === "add") return `+${line.text}`;
      if (line.type === "remove") return `-${line.text}`;
      if (line.type === "hunk") return line.text;
      return ` ${line.text}`;
    })
    .join("\n");
}

/**
 * Computes a real line-level diff with hunk folding (`contextLines` lines around each
 * edit) and inline word-level change segments. Anchors equal file edges in O(N) first so
 * small edits in large files stay instantaneous and never look like full-file replacements.
 */
export function computeLineDiff(
  oldText: string,
  newText: string,
  contextLines = DEFAULT_CONTEXT_LINES,
): ComputedDiff {
  const { oldLines, newLines, bothTruncated } = stripTruncatedTailArtifacts(
    splitLines(oldText),
    splitLines(newText),
  );

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const middleOps = lcsOps(
    oldLines.slice(prefix, oldEnd),
    newLines.slice(prefix, newEnd),
    prefix + 1,
    prefix + 1,
  );

  // Build full op list only around needed leading/trailing context for clean hunk assembly.
  const fullOps: RawOp[] = [];
  const leadingStart = Math.max(0, prefix - contextLines);
  for (let i = leadingStart; i < prefix; i += 1) {
    fullOps.push({ type: "equal", text: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }
  for (const op of middleOps) {
    fullOps.push(op);
  }
  const trailingCount = Math.min(oldLines.length - oldEnd, contextLines);
  for (let i = 0; i < trailingCount; i += 1) {
    fullOps.push({
      type: "equal",
      text: oldLines[oldEnd + i]!,
      oldLine: oldEnd + i + 1,
      newLine: newEnd + i + 1,
    });
  }

  let added = 0;
  let removed = 0;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < fullOps.length; idx += 1) {
    const op = fullOps[idx]!;
    if (op.type === "add") {
      added += 1;
      changeIndices.push(idx);
    } else if (op.type === "remove") {
      removed += 1;
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    if (bothTruncated) {
      return {
        lines: [{ type: "hunk", text: "@@ edit occurred past timeline truncation limit @@" }],
        added: 0,
        removed: 0,
        unifiedText: "",
      };
    }
    return { lines: [], added: 0, removed: 0, unifiedText: "" };
  }

  // Group change indices into merged hunk ranges with `contextLines` padding.
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(fullOps.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const lines: StructuredDiffLine[] = [];
  for (const hunk of hunks) {
    const slice = fullOps.slice(hunk.start, hunk.end + 1);
    const firstOld = slice.find((op) => op.oldLine !== undefined)?.oldLine ?? 1;
    const firstNew = slice.find((op) => op.newLine !== undefined)?.newLine ?? 1;
    const oldSpan = slice.filter((op) => op.type !== "add").length;
    const newSpan = slice.filter((op) => op.type !== "remove").length;
    lines.push({
      type: "hunk",
      text: `@@ -${firstOld},${oldSpan} +${firstNew},${newSpan} @@`,
    });
    for (const op of slice) {
      lines.push({
        type: op.type === "equal" ? "context" : op.type,
        text: op.text,
        oldLine: op.oldLine,
        newLine: op.newLine,
      });
    }
  }

  attachWordHighlights(lines);
  return {
    lines,
    added,
    removed,
    unifiedText: toUnifiedText(lines),
  };
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/**
 * Parses an existing unified diff into structured lines with real line numbers,
 * accurate +/- counts, and inline word-level highlights.
 */
export function parseUnifiedDiffToStructured(unifiedDiff: string): ComputedDiff {
  const rawLines = unifiedDiff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const lines: StructuredDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let oldLine: number | undefined;
  let newLine: number | undefined;

  for (const raw of rawLines) {
    if (raw.startsWith("diff --git ") || raw.startsWith("index ")) {
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      continue;
    }
    if (raw.startsWith("@@")) {
      const m = HUNK_HEADER_RE.exec(raw);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      lines.push({ type: "hunk", text: raw });
      continue;
    }
    if (raw.startsWith("+")) {
      added += 1;
      lines.push({
        type: "add",
        text: raw.slice(1),
        newLine,
      });
      if (newLine !== undefined) newLine += 1;
      continue;
    }
    if (raw.startsWith("-")) {
      removed += 1;
      lines.push({
        type: "remove",
        text: raw.slice(1),
        oldLine,
      });
      if (oldLine !== undefined) oldLine += 1;
      continue;
    }
    if (raw.startsWith("\\ No newline")) {
      continue;
    }
    const text = raw.startsWith(" ") ? raw.slice(1) : raw;
    lines.push({
      type: "context",
      text,
      oldLine,
      newLine,
    });
    if (oldLine !== undefined) oldLine += 1;
    if (newLine !== undefined) newLine += 1;
  }

  attachWordHighlights(lines);
  return {
    lines,
    added,
    removed,
    unifiedText: unifiedDiff,
  };
}
