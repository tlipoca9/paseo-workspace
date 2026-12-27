import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeLineDiff,
  countLineDiffChanges,
  countUnifiedDiffChanges,
  parseUnifiedDiffToStructured,
} from "./diff.ts";

describe("computeLineDiff", () => {
  it("folds unchanged lines in large files instead of showing full-file replacement", () => {
    const original = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const updated =
      Array.from({ length: 120 }, (_, i) => (i === 59 ? "line 60 updated" : `line ${i + 1}`)).join(
        "\n",
      ) + "\n";

    const diff = computeLineDiff(original, updated);
    assert.equal(diff.added, 1);
    assert.equal(diff.removed, 1);
    // 1 hunk header + 3 context before + 1 remove + 1 add + 3 context after = 9 lines
    assert.equal(diff.lines.length, 9);
    assert.equal(diff.lines[0]?.type, "hunk");
    assert.equal(diff.lines[0]?.text, "@@ -57,7 +57,7 @@");
    assert.equal(diff.lines[4]?.type, "remove");
    assert.equal(diff.lines[4]?.oldLine, 60);
    assert.equal(diff.lines[5]?.type, "add");
    assert.equal(diff.lines[5]?.newLine, 60);
  });

  it("splits distant changes into separate hunks with accurate line numbers", () => {
    const before = Array.from({ length: 40 }, (_, i) => `const v${i + 1} = ${i + 1};`);
    const after = [...before];
    after[4] = "const v5 = 500;";
    after[34] = "const v35 = 3500;";

    const diff = computeLineDiff(before.join("\n"), after.join("\n"));
    assert.equal(diff.added, 2);
    assert.equal(diff.removed, 2);
    const hunks = diff.lines.filter((l) => l.type === "hunk");
    assert.equal(hunks.length, 2);
    assert.match(hunks[0]!.text, /^@@ -2,\d+ \+2,\d+ @@$/);
    assert.match(hunks[1]!.text, /^@@ -32,\d+ \+32,\d+ @@$/);
  });

  it("attaches inline word-level segments for modified lines", () => {
    const diff = computeLineDiff(
      "export function fetchUser(id: string) {\n  return api.get(id);\n}",
      "export function fetchAccount(id: string) {\n  return api.get(id);\n}",
    );
    const rem = diff.lines.find((l) => l.type === "remove");
    const add = diff.lines.find((l) => l.type === "add");
    assert.ok(rem?.segments);
    assert.ok(add?.segments);
    assert.ok(rem!.segments!.some((s) => s.changed && s.text === "fetchUser"));
    assert.ok(add!.segments!.some((s) => s.changed && s.text === "fetchAccount"));
    assert.ok(add!.segments!.some((s) => !s.changed && s.text.includes("export function")));
  });

  it("eliminates phantom tail diffs caused by fixed-size daemon truncation on large files", () => {
    const baseLines = Array.from(
      { length: 80 },
      (_, i) => `            prop${i + 1}={value${i + 1}}`,
    );
    const updatedLines = [...baseLines];
    updatedLines.splice(15, 0, "            nearBottom,", "            isTimelineDetached,");

    const oldFull = baseLines.join("\n") + "\n";
    const newFull = updatedLines.join("\n") + "\n";
    const cap = 1600;
    const oldTrunc = `${oldFull.slice(0, cap)}…[truncated 33.5 KB]`;
    const newTrunc = `${newFull.slice(0, cap)}…[truncated 33.5 KB]`;

    const diff = computeLineDiff(oldTrunc, newTrunc);
    assert.equal(diff.added, 2);
    assert.equal(diff.removed, 0);
    assert.equal(diff.lines.filter((l) => l.type === "hunk").length, 1);
    assert.ok(!diff.unifiedText.includes("truncated"));
  });
});

describe("parseUnifiedDiffToStructured", () => {
  it("parses standard unified diffs with line numbers and word highlights", () => {
    const raw = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,3 @@",
      " const a = 1;",
      "-const mode = 'fast';",
      "+const mode = 'inspect';",
      " const b = 2;",
    ].join("\n");

    const parsed = parseUnifiedDiffToStructured(raw);
    assert.equal(parsed.added, 1);
    assert.equal(parsed.removed, 1);
    const rem = parsed.lines.find((l) => l.type === "remove");
    const add = parsed.lines.find((l) => l.type === "add");
    assert.equal(rem?.oldLine, 11);
    assert.equal(add?.newLine, 11);
    assert.ok(add?.segments?.some((s) => s.changed && s.text === "inspect"));
  });
});

it("distinguishes file headers from content that looks like a patch header", () => {
  const raw = "--- a/foo\r\n+++ b/foo\r\n@@ -9 +9 @@\r\n--- old\r\n+++ new\r\n";
  const result = parseUnifiedDiffToStructured(raw);
  assert.equal(result.added, 1);
  assert.equal(result.removed, 1);
  assert.equal(result.lines.find((l) => l.type === "add")?.text, "++ new");
  assert.equal(result.lines.find((l) => l.type === "remove")?.oldLine, 9);
});

it("bounds work for unrelated files while preserving common edges and line numbers", () => {
  const file = (label: string) =>
    ["same", ...Array.from({ length: 700 }, (_, i) => label + i), "end"].join("\n");
  const result = computeLineDiff(file("old"), file("new"));
  assert.equal(result.added, 700);
  assert.equal(result.removed, 700);
  assert.equal(result.lines[1]?.oldLine, 2);
  assert.equal(result.lines.at(-1)?.newLine, 701);
});

it("handles empty sides and normalizes line endings without losing blank lines", () => {
  assert.equal(computeLineDiff("", "x\n\n").added, 2);
  assert.equal(computeLineDiff("a\r\nb\r\n", "").removed, 2);
  assert.equal(computeLineDiff("a\r\n", "a\n").unifiedText, "");
});

it("keeps changes to the final newline visible in both directions", () => {
  for (const [before, after] of [
    ["a", "a\n"],
    ["a\r\n", "a"],
  ] as const) {
    const change = computeLineDiff(before, after);
    assert.equal(change.added, 1);
    assert.equal(change.removed, 1);
    assert.match(change.unifiedText, /\\ No newline at end of file/);
    assert.deepEqual(countLineDiffChanges(before, after), { added: 1, removed: 1 });
  }
});

it("countUnifiedDiffChanges and countLineDiffChanges match full diff counts without building structured lines", () => {
  const raw = "--- a/foo\r\n+++ b/foo\r\n@@ -9,2 +9,3 @@\r\n--- old\r\n+++ new\r\n+extra\r\n";
  const parsed = parseUnifiedDiffToStructured(raw);
  assert.deepEqual(countUnifiedDiffChanges(raw), { added: parsed.added, removed: parsed.removed });

  const multiFile = [
    "--- a/first.ts",
    "+++ b/first.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " const c = 4;",
    "--- a/second.ts",
    "+++ b/second.ts",
    "@@ -1,2 +1,2 @@",
    "-const x = 1;",
    "+const x = 2;",
    " const y = 3;",
  ].join("\n");
  const parsedMulti = parseUnifiedDiffToStructured(multiFile);
  assert.deepEqual(countUnifiedDiffChanges(multiFile), {
    added: parsedMulti.added,
    removed: parsedMulti.removed,
  });
  assert.deepEqual(countUnifiedDiffChanges(multiFile), { added: 2, removed: 2 });

  const file = (label: string) =>
    ["same", ...Array.from({ length: 700 }, (_, i) => label + i), "end"].join("\n");
  assert.deepEqual(countLineDiffChanges(file("old"), file("new")), { added: 700, removed: 700 });
  assert.deepEqual(countLineDiffChanges("a\r\n", "a\n"), { added: 0, removed: 0 });
});
