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
  const job = jobs.start("agent", "request", snapshot, "https://example.com");
  assert.equal(job.phase, "preparing");
  await setImmediate();
  assert.equal(jobs.status(job.id).sentBytes, 64);
  assert.equal(jobs.current("agent")?.id, job.id);
  assert.equal(jobs.start("agent", "request", snapshot, "https://example.com").id, job.id);
  assert.equal(calls, 1);
  finish(summary);
  await setImmediate();
  assert.equal(jobs.status(job.id).phase, "completed");
  assert.deepEqual(jobs.status(job.id).result, summary);
  assert.equal(jobs.start("agent", "request", snapshot, "https://example.com").id, job.id);
});

test("failed uploads retry with the same publication identity, without creating another share", async () => {
  const ids: string[] = [];
  const jobs = new Publications(async (_snapshot, id) => {
    ids.push(id);
    if (ids.length === 1) throw new Error("network interrupted");
    return summary;
  });
  const job = jobs.start("agent", "request", snapshot, "https://example.com");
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
  const job = jobs.start("agent", "request", snapshot, "https://example.com");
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
  const job = jobs.start("agent", "first", snapshot, "https://example.com");
  jobs.cancel(job.id);
  jobs.retry(job.id);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(jobs.status(job.id).phase, "completed");
});

test("retrying an older job returns the same conversation's active upload", async () => {
  const jobs = new Publications(async () => new Promise<Summary>(() => {}));
  const old = jobs.start("agent", "first", snapshot, "https://example.com");
  jobs.cancel(old.id);
  const active = jobs.start("agent", "second", snapshot, "https://example.com");
  assert.equal(jobs.retry(old.id).id, active.id);
  assert.equal(jobs.current("agent")?.id, active.id);
  jobs.close();
});

test("late progress and completion from a canceled attempt cannot replace the retry", async () => {
  const attempts: Array<{ finish: (result: Summary) => void; progress: () => void }> = [];
  const jobs = new Publications((_snapshot, _id, report) => new Promise(resolve => {
    attempts.push({
      finish: resolve,
      progress: () => report({ phase: "uploading", sentBytes: 32, totalBytes: 64, originalBytes: 80 }),
    });
  }));
  const first = jobs.start("agent", "first", snapshot, "https://example.com");
  await setImmediate();
  jobs.cancel(first.id);
  const retry = jobs.retry(first.id);
  await setImmediate();
  attempts[0].progress();
  attempts[0].finish(summary);
  await setImmediate();
  assert.deepEqual(jobs.status(first.id), retry);
  attempts[1].finish({ ...summary, title: "Replacement" });
  await setImmediate();
  assert.equal(jobs.current("agent")?.result?.title, "Replacement");
});

test("starts and retries share the two upload limit and retain the latest eight jobs", () => {
  const jobs = new Publications(async () => new Promise<Summary>(() => {}));
  const first = jobs.start("agent-0", "first", snapshot, "https://example.com");
  jobs.cancel(first.id);
  const active = jobs.start("agent-1", "first", snapshot, "https://example.com");
  const second = jobs.start("agent-2", "first", snapshot, "https://example.com");
  assert.throws(() => jobs.retry(first.id), /已有 2 个/);
  assert.throws(() => jobs.start("agent-3", "first", snapshot, "https://example.com"), /已有 2 个/);
  jobs.cancel(second.id);
  for (let n = 0; n < 7; n++) jobs.cancel(jobs.start("agent-2", String(n), snapshot, "https://example.com").id);
  assert.equal(jobs.current("agent-0"), null);
  assert.equal(jobs.current("agent-1")?.id, active.id);
  jobs.close();
});

test("a canceled attempt retains capacity until its compression or request settles", async () => {
  const finish: Array<() => void> = [];
  const jobs = new Publications(() => new Promise(resolve => finish.push(() => resolve(summary))));
  const first = jobs.start("a", "a", snapshot, "https://example.com");
  jobs.start("b", "b", snapshot, "https://example.com");
  await setImmediate();
  jobs.cancel(first.id);
  assert.throws(() => jobs.retry(first.id), /已有 2 个/);
  assert.throws(() => jobs.start("c", "c", snapshot, "https://example.com"), /已有 2 个/);
  finish[0]();
  await setImmediate();
  assert.equal(jobs.retry(first.id).id, first.id);
  await setImmediate();
  assert.equal(finish.length, 3);
  finish[1]();
  finish[2]();
  jobs.close();
});
