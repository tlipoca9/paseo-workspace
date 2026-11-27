import type { StructuredDiffLine } from "./diff";

/**
 * Computes the pixel width of a right-aligned monospace line-number gutter so
 * 4+ digit line numbers never wrap onto a second line.
 */
export function computeLineNumberGutterWidth(
  maxLineNumber: number,
  fontSize: number,
  paddingRight: number,
  minDigits = 3,
): number {
  const safeMax = Number.isFinite(maxLineNumber) ? Math.max(1, Math.floor(maxLineNumber)) : 1;
  const digits = Math.max(minDigits, String(safeMax).length);
  const digitWidth = Math.ceil(fontSize * 0.65);
  return digits * digitWidth + paddingRight + 2;
}

export function maxDiffLineNumber(diffLines: readonly StructuredDiffLine[]): number {
  let max = 0;
  for (const row of diffLines) {
    if (row.type === "hunk") continue;
    const lineNum = row.type === "remove" ? row.oldLine : (row.newLine ?? row.oldLine);
    if (lineNum !== undefined && lineNum > max) max = lineNum;
  }
  return max;
}
