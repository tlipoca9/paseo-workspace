import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { Publications } from "./publications.ts";
import type { Snapshot, Summary } from "../shared/contracts.ts";

const snapshot: Snapshot = {
  schemaVersion: 1,
  title: "Share",
  entries: [{ id: "1", kind: "user", text: "Hello" }],
};
const summary: Summary = {
  id: "x".repeat(43),
  title: "Share",
  url: "https://example.com/s/x",
  createdAt: "2026-11-04T12:00:00Z",
  lastAccessedAt: "2026-11-04T12:00:00Z",
  entryCount: 1,
};

test("starting a slow publication returns immediately; polling and reopening retain progress and the result", async () => {
  let finish!: (value: Summary) => void;
  let calls = 0;
  const jobs = new Publications(async (_snapshot, _id, progress) => {
    calls++;
    progress({
      phase: "uploading",
      sentBytes: 64,
      totalBytes: 128,
      originalBytes: 256,
    });
    return new Promise<Summary>((resolve) => {
      finish = resolve;
    });
  });
  const job = jobs.start("agent", "request", snapshot);
  assert.equal(job.phase, "preparing");
  await setImmediate();
  assert.equal(jobs.status(job.id).sentBytes, 64);
  assert.equal(jobs.current("agent")?.id, job.id);
  assert.equal(jobs.start("agent", "request", snapshot).id, job.id);
  assert.equal(calls, 1);
  finish(summary);
  await setImmediate();
  assert.equal(jobs.status(job.id).phase, "completed");
  assert.deepEqual(jobs.status(job.id).result, summary);
  assert.equal(jobs.start("agent", "request", snapshot).id, job.id);
});

test("failed uploads retry with the same publication identity, without creating another share", async () => {
  const ids: string[] = [];
  const jobs = new Publications(async (_snapshot, id) => {
    ids.push(id);
    if (ids.length === 1) throw new Error("network interrupted");
    return summary;
  });
  const job = jobs.start("agent", "request", snapshot);
  await setImmediate();
  assert.equal(jobs.status(job.id).phase, "failed");
  assert.match(jobs.status(job.id).error!, /network interrupted/);
  jobs.retry(job.id);
  await setImmediate();
  assert.deepEqual(ids, [job.id, job.id]);
  assert.equal(jobs.status(job.id).phase, "completed");
});

test("cancellation aborts the upload; a later progress callback cannot revive it", async () => {
  let signal!: AbortSignal;
  let report!: (value: {
    phase: "uploading";
    sentBytes: number;
    totalBytes: number;
    originalBytes: number;
  }) => void;
  const jobs = new Publications(async (_snapshot, _id, progress, abort) => {
    signal = abort;
    report = progress;
    return new Promise<Summary>((_resolve, reject) =>
      abort.addEventListener("abort", () => reject(new Error("canceled")), {
        once: true,
      }),
    );
  });
  const job = jobs.start("agent", "request", snapshot);
  await setImmediate();
  jobs.cancel(job.id);
  assert.equal(signal.aborted, true);
  report({
    phase: "uploading",
    sentBytes: 100,
    totalBytes: 100,
    originalBytes: 200,
  });
  await setImmediate();
  assert.equal(jobs.status(job.id).phase, "canceled");
});

test("canceling and immediately retrying starts only the replacement upload", async () => {
  let calls = 0;
  const jobs = new Publications(async () => {
    calls++;
    return summary;
  });
  const job = jobs.start("agent", "first", snapshot);
  jobs.cancel(job.id);
  jobs.retry(job.id);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(jobs.status(job.id).phase, "completed");
});

test("retrying an older job returns the same conversation's active upload", async () => {
  const jobs = new Publications(async () => new Promise<Summary>(() => {}));
  const old = jobs.start("agent", "first", snapshot);
  jobs.cancel(old.id);
  const active = jobs.start("agent", "second", snapshot);
  assert.equal(jobs.retry(old.id).id, active.id);
  assert.equal(jobs.current("agent")?.id, active.id);
  jobs.close();
});
