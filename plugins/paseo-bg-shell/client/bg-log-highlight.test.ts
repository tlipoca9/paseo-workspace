import assert from "node:assert/strict";
import test from "node:test";
import { filterLogLines, logPattern } from "./bg-utils.ts";

test("preserves non-overlapping matches and their original casing", () => {
  assert.deepEqual("aaa".split(logPattern("aa")!), ["", "aa", "a"]);
  assert.deepEqual("Fail and FAIL".split(logPattern("fail")!), ["", "Fail", " and ", "FAIL", ""]);
});

test("filters log content without matching line numbers or ANSI codes", () => {
  const { lines } = filterLogLines("\x1b[32mfoo\n12\n", "1");
  assert.deepEqual(lines, [{ lineNo: 2, text: "12" }]);
});

test("empty searches leave text unsplit", () => {
  assert.equal(logPattern("  "), null);
  assert.equal(logPattern(""), null);
});

test("matches literal regex punctuation, Chinese and adjacent matches", () => {
  const query = "[错误].*?()^$+|\\";
  assert.deepEqual(query.repeat(2).split(logPattern(query)!), ["", query, "", query, ""]);
});
