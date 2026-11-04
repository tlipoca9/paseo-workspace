import { test } from "node:test";
import assert from "node:assert/strict";
import { selectThrough, lastVisibleEntry } from "./selection.ts";

test("selecting through a visible record includes that record and excludes later records", () => {
  const entries = [{ id: "user" }, { id: "tool" }, { id: "answer" }];
  assert.deepEqual([...selectThrough(entries, 0)], ["user"]);
  assert.deepEqual([...selectThrough(entries, 1)], ["user", "tool"]);
  assert.deepEqual([...selectThrough(entries, 2)], ["user", "tool", "answer"]);
  assert.deepEqual([...selectThrough(entries, -1)], []);
  assert.deepEqual([...selectThrough([], 0)], []);
});

test("the cutoff follows visible geometry after a tool expands, including a partial last record", () => {
  const viewport = { top: 100, height: 300 };
  assert.equal(
    lastVisibleEntry(
      [
        { index: 0, top: 0, height: 100 },
        { index: 1, top: 100, height: 150 },
        { index: 2, top: 250, height: 200 },
        { index: 3, top: 450, height: 100 },
      ],
      viewport,
    ),
    2,
  );
  assert.equal(
    lastVisibleEntry(
      [
        { index: 1, top: 100, height: 600 },
        { index: 2, top: 700, height: 200 },
        { index: 3, top: 900, height: 100 },
      ],
      viewport,
    ),
    1,
  );
  assert.equal(
    lastVisibleEntry([{ index: 0, top: 400, height: 100 }], viewport),
    -1,
  );
});
