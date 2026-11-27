import test from "node:test";
import assert from "node:assert/strict";
import { computeLineNumberGutterWidth, maxDiffLineNumber } from "./line-gutter.ts";

test("computeLineNumberGutterWidth keeps at least 3-digit width and expands for 4+ digits", () => {
  const w1 = computeLineNumberGutterWidth(9, 11, 10);
  const w3 = computeLineNumberGutterWidth(999, 11, 10);
  const w4 = computeLineNumberGutterWidth(1000, 11, 10);
  const w5 = computeLineNumberGutterWidth(12345, 11, 10);

  assert.equal(w1, w3);
  assert.ok(w4 > w3, `expected 4-digit gutter (${w4}) > 3-digit gutter (${w3})`);
  assert.ok(w5 > w4, `expected 5-digit gutter (${w5}) > 4-digit gutter (${w4})`);
  assert.ok(w4 - 10 >= 4 * 7.5, `expected 4-digit content width (${w4 - 10}) to fit 4 digits`);
});

test("computeLineNumberGutterWidth scales diff gutter width for 4+ digit line numbers", () => {
  const w3 = computeLineNumberGutterWidth(999, 10.5, 8);
  const w4 = computeLineNumberGutterWidth(2500, 10.5, 8);

  assert.ok(w4 > w3);
  assert.ok(w4 - 8 >= 4 * 7, `expected 4-digit diff content width (${w4 - 8}) to fit 4 digits`);
});

test("maxDiffLineNumber finds the highest displayed line number across add, remove, and context rows", () => {
  const max = maxDiffLineNumber([
    { type: "hunk", text: "@@ -998,4 +1002,4 @@" },
    { type: "context", text: "a", oldLine: 998, newLine: 1002 },
    { type: "remove", text: "b", oldLine: 999 },
    { type: "add", text: "c", newLine: 1205 },
  ]);
  assert.equal(max, 1205);
});
