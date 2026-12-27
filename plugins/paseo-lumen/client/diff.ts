import { diffWordsWithSpace, structuredPatch } from "diff";

export interface StructuredDiffLine {
  type: "add" | "remove" | "context" | "hunk";
  text: string;
  oldLine?: number;
  newLine?: number;
  segments?: { text: string; changed: boolean }[];
}

function highlightPairs(lines: StructuredDiffLine[]) {
  for (let end = 0; end < lines.length;) {
    if (lines[end]?.type !== "remove") {
      end++;
      continue;
    }
    const start = end;
    while (lines[end]?.type === "remove") end++;
    const middle = end;
    while (lines[end]?.type === "add") end++;
    if (end - start > 16) continue;
    for (let i = 0; i < Math.min(middle - start, end - middle); i++) {
      const old = lines[start + i]!;
      const next = lines[middle + i]!;
      if (old.text.length + next.text.length > 4000) continue;
      const parts = diffWordsWithSpace(old.text, next.text, { maxEditLength: 128 });
      if (!parts) continue;
      old.segments = parts
        .filter((p) => !p.added)
        .map((p) => ({ text: p.value, changed: p.removed }));
      next.segments = parts
        .filter((p) => !p.removed)
        .map((p) => ({ text: p.value, changed: p.added }));
    }
  }
}

function walkUnifiedDiff(
  unifiedText: string,
  onLine?: (line: StructuredDiffLine) => void,
): { added: number; removed: number } {
  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;
  let remaining = 0;
  for (const raw of unifiedText.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      remaining = Number(header[2] ?? 1) + Number(header[4] ?? 1);
      if (onLine) onLine({ type: "hunk", text: raw });
      continue;
    }
    if (!remaining && /^(---|\+\+\+)\s/.test(raw)) continue;
    if (raw.startsWith("+")) {
      if (onLine) onLine({ type: "add", text: raw.slice(1), newLine: newLine++ });
      added++;
      remaining = Math.max(0, remaining - 1);
    } else if (raw.startsWith("-")) {
      if (onLine) onLine({ type: "remove", text: raw.slice(1), oldLine: oldLine++ });
      removed++;
      remaining = Math.max(0, remaining - 1);
    } else if (raw.startsWith(" ")) {
      if (onLine) onLine({ type: "context", text: raw.slice(1), oldLine: oldLine++, newLine: newLine++ });
      remaining = Math.max(0, remaining - 2);
    } else if (raw) {
      if (onLine) onLine({ type: "hunk", text: raw });
    }
  }
  return { added, removed };
}

export function countUnifiedDiffChanges(unifiedText: string): { added: number; removed: number } {
  return walkUnifiedDiff(unifiedText);
}

export function parseUnifiedDiffToStructured(unifiedText: string) {
  const lines: StructuredDiffLine[] = [];
  const { added, removed } = walkUnifiedDiff(unifiedText, (line) => lines.push(line));
  highlightPairs(lines);
  return { lines, added, removed, unifiedText };
}

function splitLines(text: string) {
  return text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
}

// A fixed byte cap cuts both versions mid-line, often at different line numbers.
function alignTruncatedTails(a: string[], b: string[]) {
  const marker = /(?:…|\.\.\.)\[truncated[^\]]*\]$/;
  if (!marker.test(a.at(-1) ?? "") || !marker.test(b.at(-1) ?? "")) return;
  a.pop();
  b.pop();
  const size = Math.min(3, a.length, b.length);
  if (size < 2) return;
  for (let shift = 0; shift <= 120; shift++) {
    for (const [long, short] of [
      [a, b],
      [b, a],
    ] as const) {
      const end = long.length - shift;
      if (end < size) continue;
      const tail = long.slice(end - size, end);
      if (tail.some((s) => s.trim()) && tail.every((s, i) => s === short.at(i - size))) {
        long.length = end;
        return;
      }
    }
  }
}

export function countLineDiffChanges(before: string, after: string): { added: number; removed: number } {
  const a = splitLines(before);
  const b = splitLines(after);
  alignTruncatedTails(a, b);
  const endingChanged = before.endsWith("\n") !== after.endsWith("\n");
  const full = (lines: string[], source: string) => {
    const newline = endingChanged && !source.endsWith("\n") ? "" : "\n";
    return lines.length ? lines.join("\n") + newline : "";
  };
  const patch = structuredPatch("", "", full(a, before), full(b, after), "", "", {
    context: 3,
    maxEditLength: 512,
  });
  if (!patch) {
    let start = 0;
    let end = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    return {
      removed: a.length - start - end,
      added: b.length - start - end,
    };
  }
  let added = 0;
  let removed = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}

export function computeLineDiff(before: string, after: string) {
  const a = splitLines(before),
    b = splitLines(after);
  alignTruncatedTails(a, b);
  const endingChanged = before.endsWith("\n") !== after.endsWith("\n");
  const full = (lines: string[], source: string) => {
    const newline = endingChanged && !source.endsWith("\n") ? "" : "\n";
    return lines.length ? lines.join("\n") + newline : "";
  };
  const patch = structuredPatch("", "", full(a, before), full(b, after), "", "", {
    context: 3,
    maxEditLength: 512,
  });
  // Bound edit-distance work on unrelated files. Preserve common edges on fallback.
  if (!patch) {
    let start = 0,
      end = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    const old = a.slice(start, a.length - end),
      next = b.slice(start, b.length - end);
    return parseUnifiedDiffToStructured(
      [
        `@@ -${start + 1},${old.length} +${start + 1},${next.length} @@`,
        ...old.map((line) => "-" + line),
        ...next.map((line) => "+" + line),
      ].join("\n"),
    );
  }
  return parseUnifiedDiffToStructured(
    patch.hunks
      .flatMap((h) => [
        `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
        ...h.lines,
      ])
      .join("\n"),
  );
}
