export function selectThrough(
  entries: readonly { id: string }[],
  index: number,
): Set<string> {
  return new Set(
    entries.slice(0, Math.max(0, index + 1)).map((entry) => entry.id),
  );
}

export function lastVisibleEntry(
  rows: readonly { index: number; top: number; height: number }[],
  viewport: { top: number; height: number },
) {
  return rows.reduce(
    (last, row) =>
      row.height > 0 &&
      row.top < viewport.top + viewport.height &&
      row.top + row.height > viewport.top
        ? Math.max(last, row.index)
        : last,
    -1,
  );
}
