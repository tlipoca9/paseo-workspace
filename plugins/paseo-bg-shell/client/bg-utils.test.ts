import { formatBytes, formatDuration } from "@paseo-ws/kit/shared";
import assert from "node:assert/strict";
import test from "node:test";
import {
  collectWorkspaceActivityIndicators,
  filterLogLines,
  formatCommandPreview,
  isSplitLayoutWidth,
  RECENT_ATTENTION_WINDOW_MS,
  resolveWorkspaceActivityIndicator,
  shortPath,
  SPLIT_LAYOUT_MIN_WIDTH,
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

test("resolveWorkspaceActivityIndicator omits running tasks and emits only 30m recent failed hints", () => {
  const nowMs = Date.parse("2026-12-21T01:00:00.000Z");
  const recentEndedAt = new Date(nowMs - 5 * 60 * 1000).toISOString();
  const staleEndedAt = new Date(nowMs - RECENT_ATTENTION_WINDOW_MS - 60_000).toISOString();

  assert.equal(resolveWorkspaceActivityIndicator([], nowMs), null);
  assert.equal(
    resolveWorkspaceActivityIndicator(
      [
        { status: "completed", exitCode: 0, startedAt: recentEndedAt, endedAt: recentEndedAt },
        { status: "killed", exitCode: null, startedAt: recentEndedAt, endedAt: recentEndedAt },
      ],
      nowMs,
    ),
    null,
  );
  // Running tasks are owned by server.activities and must NOT emit client activity indicators.
  assert.equal(
    resolveWorkspaceActivityIndicator(
      [
        { status: "running", exitCode: null, startedAt: recentEndedAt, endedAt: null },
        { status: "running", exitCode: null, startedAt: recentEndedAt, endedAt: null },
      ],
      nowMs,
    ),
    null,
  );
  // When both running and recent failed tasks exist, only the recent failed hint is emitted.
  assert.deepEqual(
    resolveWorkspaceActivityIndicator(
      [
        { status: "failed", exitCode: 1, startedAt: recentEndedAt, endedAt: recentEndedAt },
        { status: "running", exitCode: null, startedAt: recentEndedAt, endedAt: null },
      ],
      nowMs,
    ),
    { tone: "attention", count: 1 },
  );
  assert.deepEqual(
    resolveWorkspaceActivityIndicator(
      [
        { status: "completed", exitCode: 0, startedAt: recentEndedAt, endedAt: recentEndedAt },
        { status: "failed", exitCode: 2, startedAt: recentEndedAt, endedAt: recentEndedAt },
        { status: "timed_out", exitCode: null, startedAt: recentEndedAt, endedAt: recentEndedAt },
      ],
      nowMs,
    ),
    { tone: "attention", count: 2 },
  );
  assert.deepEqual(
    resolveWorkspaceActivityIndicator(
      [{ status: "completed", exitCode: 1, startedAt: recentEndedAt, endedAt: recentEndedAt }],
      nowMs,
    ),
    { tone: "attention", count: 1 },
  );
  assert.equal(
    resolveWorkspaceActivityIndicator(
      [{ status: "failed", exitCode: 1, startedAt: staleEndedAt, endedAt: staleEndedAt }],
      nowMs,
    ),
    null,
  );
});

test("collectWorkspaceActivityIndicators skips running tasks and decays failed hints after 30m", () => {
  const nowMs = Date.parse("2026-12-21T01:00:00.000Z");
  const recentEndedAt = new Date(nowMs - 5 * 60 * 1000).toISOString();

  // Running tasks produce an empty desired map (zero client addActivityIndicator registrations).
  const runningDesired = collectWorkspaceActivityIndicators(
    [
      {
        workspaceId: "ws-1",
        status: "running",
        exitCode: null,
        startedAt: recentEndedAt,
        endedAt: null,
      },
      {
        workspaceId: null,
        status: "failed",
        exitCode: 1,
        startedAt: recentEndedAt,
        endedAt: recentEndedAt,
      },
    ],
    nowMs,
  );
  assert.equal(runningDesired.size, 0);

  // Recent failed tasks produce an attention entry only for workspaces with recent failures.
  const mixedTasks = [
    {
      workspaceId: "ws-1",
      status: "failed" as const,
      exitCode: 1,
      startedAt: recentEndedAt,
      endedAt: recentEndedAt,
    },
    {
      workspaceId: "ws-1",
      status: "running" as const,
      exitCode: null,
      startedAt: recentEndedAt,
      endedAt: null,
    },
    {
      workspaceId: "ws-2",
      status: "running" as const,
      exitCode: null,
      startedAt: recentEndedAt,
      endedAt: null,
    },
  ];
  const mixedDesired = collectWorkspaceActivityIndicators(mixedTasks, nowMs);
  assert.deepEqual([...mixedDesired.entries()], [["ws-1", { tone: "attention", count: 1 }]]);

  // Once 30 minutes elapse, the failed hint expires and disappears from the desired map.
  const expiredDesired = collectWorkspaceActivityIndicators(
    mixedTasks,
    nowMs + RECENT_ATTENTION_WINDOW_MS,
  );
  assert.equal(expiredDesired.size, 0);
});

test("isSplitLayoutWidth switches at the 620px container threshold", () => {
  assert.equal(SPLIT_LAYOUT_MIN_WIDTH, 620);
  assert.equal(isSplitLayoutWidth(0), false);
  assert.equal(isSplitLayoutWidth(480), false);
  assert.equal(isSplitLayoutWidth(619), false);
  assert.equal(isSplitLayoutWidth(620), true);
  assert.equal(isSplitLayoutWidth(960), true);
});
