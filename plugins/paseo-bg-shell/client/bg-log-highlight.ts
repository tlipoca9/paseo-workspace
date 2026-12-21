export const BG_LOG_HIGHLIGHT_NAME = "bg-log-match";

const NO_HIGHLIGHT_ATTR = "data-bg-no-highlight";
const STYLE_ELEMENT_ID = "paseo-bg-shell-log-highlight-style";

export interface TextMatchRange {
  readonly start: number;
  readonly end: number;
}

export interface HighlightNodeLike {
  readonly nodeType: number;
  readonly data?: string;
  readonly childNodes: ArrayLike<HighlightNodeLike>;
  getAttribute?(name: string): string | null;
}

export interface HighlightRangeLike {
  setStart(node: HighlightNodeLike, offset: number): void;
  setEnd(node: HighlightNodeLike, offset: number): void;
}

export interface CssHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

export interface CssHighlightEnv {
  readonly cssHighlights?: CssHighlightRegistryLike;
  readonly HighlightCtor?: new (...ranges: unknown[]) => unknown;
  readonly createRange?: () => HighlightRangeLike;
  readonly ensureStyle?: (highlightName: string, backgroundColor: string, color?: string) => void;
}

/**
 * Finds all case-insensitive, non-overlapping match offsets of `query` in `text`.
 */
export function findTextMatchRanges(text: string, query: string): TextMatchRange[] {
  const needle = query.trim().toLowerCase();
  if (!needle || !text) return [];
  const haystack = text.toLowerCase();
  const ranges: TextMatchRange[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    ranges.push({ start: idx, end: idx + needle.length });
    cursor = idx + needle.length;
  }
  return ranges;
}

function isHighlightNode(value: unknown): value is HighlightNodeLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { nodeType?: unknown }).nodeType === "number" &&
    "childNodes" in value
  );
}

/**
 * Walks text nodes under `root` in document order (skipping nodes marked with
 * `data-bg-no-highlight="true"`) and collects highlight ranges without mutating DOM.
 */
export function collectHighlightRanges<R>(
  root: HighlightNodeLike,
  query: string,
  createRange: (node: HighlightNodeLike, start: number, end: number) => R,
): R[] {
  const needle = query.trim();
  if (!needle) return [];
  const ranges: R[] = [];

  const visit = (node: HighlightNodeLike) => {
    if (node.nodeType === 1 && node.getAttribute?.(NO_HIGHLIGHT_ATTR) === "true") {
      return;
    }
    if (node.nodeType === 3) {
      const text = node.data ?? "";
      for (const match of findTextMatchRanges(text, needle)) {
        ranges.push(createRange(node, match.start, match.end));
      }
      return;
    }
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child) visit(child);
    }
  };

  visit(root);
  return ranges;
}

interface GlobalWebHighlightHost {
  CSS?: { highlights?: CssHighlightRegistryLike };
  Highlight?: new (...ranges: unknown[]) => unknown;
  document?: {
    createRange?: () => HighlightRangeLike;
    getElementById?: (id: string) => { textContent: string | null } | null;
    createElement?: (tag: string) => { id: string; textContent: string | null };
    head?: { appendChild: (node: unknown) => void };
  };
}

function resolveDefaultEnv(): CssHighlightEnv {
  const g = globalThis as unknown as GlobalWebHighlightHost;
  const doc = g.document;
  return {
    cssHighlights: g.CSS?.highlights,
    HighlightCtor: g.Highlight,
    createRange: doc?.createRange ? () => doc.createRange!() : undefined,
    ensureStyle:
      doc?.head && doc.getElementById && doc.createElement
        ? (highlightName, backgroundColor, color) => {
            const rule = `::highlight(${highlightName}) { background-color: ${backgroundColor};${color ? ` color: ${color};` : ""} }`;
            let el = doc.getElementById!(STYLE_ELEMENT_ID);
            if (!el) {
              const created = doc.createElement!("style");
              created.id = STYLE_ELEMENT_ID;
              doc.head!.appendChild(created);
              el = created;
            }
            if (el.textContent !== rule) {
              el.textContent = rule;
            }
          }
        : undefined,
  };
}

export function clearLogHighlights(
  highlightName: string = BG_LOG_HIGHLIGHT_NAME,
  env?: CssHighlightEnv,
): void {
  const resolved = env ?? resolveDefaultEnv();
  try {
    resolved.cssHighlights?.delete(highlightName);
  } catch {
    // Ignore host highlight teardown errors.
  }
}

export function syncLogHighlights(input: {
  readonly container: unknown;
  readonly query: string;
  readonly highlightName?: string;
  readonly backgroundColor?: string;
  readonly textColor?: string;
  readonly env?: CssHighlightEnv;
}): { readonly supported: boolean; readonly matchCount: number } {
  const resolved = input.env ?? resolveDefaultEnv();
  const highlightName = input.highlightName ?? BG_LOG_HIGHLIGHT_NAME;

  if (!resolved.cssHighlights || !resolved.HighlightCtor || !resolved.createRange) {
    return { supported: false, matchCount: 0 };
  }

  const needle = input.query.trim();
  if (!needle || !isHighlightNode(input.container)) {
    resolved.cssHighlights.delete(highlightName);
    return { supported: true, matchCount: 0 };
  }

  const createRange = resolved.createRange;
  const ranges = collectHighlightRanges(input.container, needle, (node, start, end) => {
    const range = createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  });

  if (ranges.length === 0) {
    resolved.cssHighlights.delete(highlightName);
    return { supported: true, matchCount: 0 };
  }

  if (resolved.ensureStyle) {
    resolved.ensureStyle(
      highlightName,
      input.backgroundColor ?? "rgba(217, 119, 6, 0.28)",
      input.textColor,
    );
  }

  resolved.cssHighlights.set(highlightName, new resolved.HighlightCtor(...ranges));
  return { supported: true, matchCount: ranges.length };
}
