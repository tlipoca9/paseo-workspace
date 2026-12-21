import assert from "node:assert/strict";
import test from "node:test";
import {
  BG_LOG_HIGHLIGHT_NAME,
  clearLogHighlights,
  collectHighlightRanges,
  findTextMatchRanges,
  syncLogHighlights,
  type CssHighlightEnv,
  type HighlightNodeLike,
} from "./bg-log-highlight.ts";

function textNode(data: string): HighlightNodeLike {
  return { nodeType: 3, data, childNodes: [] };
}

function elementNode(
  children: HighlightNodeLike[],
  attrs: Record<string, string> = {},
): HighlightNodeLike {
  return {
    nodeType: 1,
    childNodes: children,
    getAttribute: (name: string) => attrs[name] ?? null,
  };
}

test("findTextMatchRanges locates all case-insensitive non-overlapping occurrences", () => {
  assert.deepEqual(findTextMatchRanges("hello world", ""), []);
  assert.deepEqual(findTextMatchRanges("hello world", "   "), []);
  assert.deepEqual(findTextMatchRanges("aaa", "aa"), [{ start: 0, end: 2 }]);
  assert.deepEqual(findTextMatchRanges("Error: fail and FAIL again", "fail"), [
    { start: 7, end: 11 },
    { start: 16, end: 20 },
  ]);
  assert.deepEqual(findTextMatchRanges("中文测试：错误与错误日志", "错误"), [
    { start: 5, end: 7 },
    { start: 8, end: 10 },
  ]);
});

test("collectHighlightRanges walks text nodes in order and skips excluded nodes without mutating DOM", () => {
  const lineNo = elementNode([textNode("12")], { "data-bg-no-highlight": "true" });
  const textA = textNode("PASS build");
  const textB = textNode("FAIL build 12");
  const root = elementNode([lineNo, elementNode([textA]), elementNode([textB])]);

  const ranges = collectHighlightRanges(root, "build", (node, start, end) => ({
    text: node.data,
    start,
    end,
  }));

  assert.deepEqual(ranges, [
    { text: "PASS build", start: 5, end: 10 },
    { text: "FAIL build 12", start: 5, end: 10 },
  ]);

  const numRanges = collectHighlightRanges(root, "12", (node, start, end) => ({
    text: node.data,
    start,
    end,
  }));
  assert.deepEqual(numRanges, [{ text: "FAIL build 12", start: 11, end: 13 }]);
});

test("syncLogHighlights degrades gracefully when CSS.highlights is unavailable", () => {
  const root = elementNode([textNode("ERROR something failed")]);
  const res = syncLogHighlights({
    container: root,
    query: "error",
    env: {},
  });
  assert.deepEqual(res, { supported: false, matchCount: 0 });
});

test("syncLogHighlights registers and clears native CSS.highlights ranges without DOM mutation", () => {
  const registry = new Map<string, unknown>();
  class FakeHighlight {
    readonly ranges: unknown[];
    constructor(...ranges: unknown[]) {
      this.ranges = ranges;
    }
  }
  const createdRanges: Array<{ node: HighlightNodeLike; start: number; end: number }> = [];
  const env: CssHighlightEnv = {
    cssHighlights: {
      set: (name, value) => {
        registry.set(name, value);
      },
      delete: (name) => {
        registry.delete(name);
      },
    },
    HighlightCtor: FakeHighlight,
    createRange: () => {
      const record = { node: textNode(""), start: 0, end: 0 };
      createdRanges.push(record);
      return {
        setStart(node: HighlightNodeLike, offset: number) {
          record.node = node;
          record.start = offset;
        },
        setEnd(_node: HighlightNodeLike, offset: number) {
          record.end = offset;
        },
      };
    },
  };

  const t1 = textNode("warn: retrying");
  const t2 = textNode("WARN: done");
  const root = elementNode([t1, t2]);

  const applied = syncLogHighlights({
    container: root,
    query: "warn",
    env,
  });

  assert.deepEqual(applied, { supported: true, matchCount: 2 });
  const highlight = registry.get(BG_LOG_HIGHLIGHT_NAME) as FakeHighlight | undefined;
  assert.ok(highlight instanceof FakeHighlight);
  assert.equal(highlight.ranges.length, 2);
  assert.deepEqual(createdRanges, [
    { node: t1, start: 0, end: 4 },
    { node: t2, start: 0, end: 4 },
  ]);
  // DOM tree untouched (still 2 direct text nodes, no <mark> elements injected).
  assert.equal(root.childNodes.length, 2);
  assert.equal(root.childNodes[0], t1);
  assert.equal(root.childNodes[1], t2);

  // Clearing query deletes the highlight entry.
  const cleared = syncLogHighlights({
    container: root,
    query: "   ",
    env,
  });
  assert.deepEqual(cleared, { supported: true, matchCount: 0 });
  assert.equal(registry.has(BG_LOG_HIGHLIGHT_NAME), false);

  // Direct clearLogHighlights also clears safely.
  registry.set(BG_LOG_HIGHLIGHT_NAME, new FakeHighlight());
  clearLogHighlights(BG_LOG_HIGHLIGHT_NAME, env);
  assert.equal(registry.has(BG_LOG_HIGHLIGHT_NAME), false);
});
