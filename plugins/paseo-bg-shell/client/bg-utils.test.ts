import assert from "node:assert/strict";
import test from "node:test";
import {
  filterLogLines,
  formatBytes,
  formatCommandPreview,
  formatDuration,
  resolveComposerPillState,
  resolveWorkspaceBadgeState,
  shortPath,
  stripAnsi,
} from "./bg-utils.ts";

test("stripAnsi strips CSI, SGR, and OSC escape sequences while normalizing CRLF", () => {
  const dirty = "\x1b[32mPASS\x1b[0m \x1b[1;34mpkg/foo\x1b[0m\r\n\x1b]0;window title\x07done\r\n";
  assert.equal(stripAnsi(dirty), "PASS pkg/foo\ndone\n");
});

test("formatDuration formats seconds, padded minutes, and hours consistently", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(45_200), "45s");
  assert.equal(formatDuration(68_000), "1m 08s");
  assert.equal(formatDuration(4_852_833), "1h 20m");
});

test("formatBytes formats B, KB, and MB cleanly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(20_367), "19.9 KB");
  assert.equal(formatBytes(1_572_864), "1.50 MB");
});

test("formatCommandPreview skips leading shell comments and counts extra lines", () => {
  const preview = formatCommandPreview("#!/usr/bin/env bash\n# monitor loop\nfor i in $(seq 10); do\n  echo $i\ndone\n");
  assert.equal(preview.firstLine, "for i in $(seq 10); do");
  assert.equal(preview.extraLines, 4);
  assert.equal(preview.totalLines, 5);
});

test("shortPath condenses long paths to the final two segments", () => {
  assert.equal(shortPath("/Users/tlipoca9/code/git.woa.com/finofliu/closure/"), "finofliu/closure");
  assert.equal(shortPath("/tmp/work"), "/tmp/work");
});

test("filterLogLines preserves 1-based line numbers and strips ANSI before matching", () => {
  const raw = "\x1b[32mPASS\x1b[0m alpha\n\x1b[31mFAIL\x1b[0m beta\nPASS gamma\n";
  const all = filterLogLines(raw, "");
  assert.equal(all.filtering, false);
  assert.equal(all.totalLines, 3);
  assert.deepEqual(
    all.lines.map((l) => [l.lineNo, l.text]),
    [
      [1, "PASS alpha"],
      [2, "FAIL beta"],
      [3, "PASS gamma"],
    ],
  );

  const filtered = filterLogLines(raw, "fail");
  assert.equal(filtered.filtering, true);
  assert.equal(filtered.totalLines, 3);
  assert.equal(filtered.matchedCount, 1);
  assert.deepEqual(filtered.lines, [{ lineNo: 2, text: "FAIL beta" }]);
});

test("resolveWorkspaceBadgeState only surfaces running tasks and ignores historical failures", () => {
  assert.equal(resolveWorkspaceBadgeState([]), null);
  assert.equal(
    resolveWorkspaceBadgeState([
      { status: "completed" },
      { status: "failed" },
      { status: "interrupted" },
      { status: "timed_out" },
      { status: "killed" },
    ]),
    null,
  );
  assert.deepEqual(
    resolveWorkspaceBadgeState([
      { status: "failed" },
      { status: "running" },
      { status: "interrupted" },
      { status: "running" },
    ]),
    { runningCount: 2 },
  );
});

test("resolveComposerPillState highlights running tasks and stays neutral for finished history", () => {
  assert.equal(resolveComposerPillState([]), null);
  assert.deepEqual(
    resolveComposerPillState([
      { status: "failed" },
      { status: "interrupted" },
      { status: "completed" },
    ]),
    { kind: "tasks", count: 3 },
  );
  assert.deepEqual(
    resolveComposerPillState([
      { status: "failed" },
      { status: "running" },
      { status: "completed" },
    ]),
    { kind: "running", count: 1 },
  );
});
