import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytes, formatDuration, formatRelativeTime } from "@paseo-ws/kit/shared";

test("bytes preserve missing values and scale at binary boundaries", () => {
  assert.deepEqual([null, NaN, -1, 1023, 1024, 1536, 2 ** 20, 2 ** 30].map(formatBytes),
    ["", "0 B", "0 B", "1023 B", "1.0 KB", "1.5 KB", "1.00 MB", "1.00 GB"]);
});

test("duration clamps invalid input and pads minutes and seconds", () => {
  assert.deepEqual([NaN, -1, 59_999, 60_000, 61_999, 3_720_000].map(formatDuration),
    ["0s", "0s", "59s", "1m 00s", "1m 01s", "1h 02m"]);
});

test("relative time follows board thresholds, including local calendar dates", () => {
  const now = new Date(2025, 0, 21, 12).getTime();
  assert.equal(formatRelativeTime(null, now), "");
  const options = { justNow: "now", dateAfterDays: 1, formatDate: (date: Date) => String(date.getDate()) };
  assert.equal(formatRelativeTime(now, now, options), "now");
  assert.equal(formatRelativeTime(now - 86_400_000, now, options), "20");
  assert.deepEqual([-1, 0, 1, 60, 1440, 14 * 1440].map(m => formatRelativeTime(now - m * 60_000, now)),
    ["刚刚", "刚刚", "1m", "1h", "1d", "1/7"]);
});
