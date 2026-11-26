import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeLineDiff, parseUnifiedDiffToStructured } from "./diff.ts";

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
