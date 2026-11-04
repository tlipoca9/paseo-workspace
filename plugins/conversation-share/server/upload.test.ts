import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { randomBytes, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Connection } from "./connection.ts";
import type { Snapshot, Summary } from "../shared/contracts.ts";
import type { UploadProgress } from "./publications.ts";

async function receiver(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "share-transfer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = "a".repeat(43);
  const snapshot: Snapshot = {
    schemaVersion: 1,
    title: "Upload",
    entries: [
      {
        id: "1",
        kind: "assistant",
        text: randomBytes(3 * 1024 * 1024).toString("base64"),
      },
    ],
  };
  const result: Summary = {
    id,
    title: "Upload",
    url: `http://example.com/s/${id}`,
    createdAt: "2026-11-04T12:00:00Z",
    lastAccessedAt: "2026-11-04T12:00:00Z",
    entryCount: 1,
  };
  const chunks = new Map<number, Buffer>();
  const attempts = new Map<number, number>();
  const state = {
    failAfterFirst: false,
    holdCompletion: false,
    active: 0,
    maxActive: 0,
  };
  let finish!: () => void;
  let finalizing!: () => void;
  const arrived = new Promise<void>((resolve) => {
    finalizing = resolve;
  });
  const server = createServer(async (req, res) => {
    assert.equal(
      req.headers.authorization,
      "Bearer test-token-with-more-than-24-characters",
    );
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const body = Buffer.concat(parts);
    if (req.url === `/api/v1/uploads/${id}`) {
      assert.equal(req.method, "PUT");
      res.end(
        JSON.stringify({
          ...JSON.parse(body.toString()),
          chunkSize: 1024 * 1024,
          received: [...chunks.keys()],
        }),
      );
    } else if (req.url === `/api/v1/uploads/${id}/complete`) {
      assert.equal(req.method, "POST");
      const packed = Buffer.concat(
        [...chunks].sort(([a], [b]) => a - b).map(([, data]) => data),
      );
      assert.deepEqual(JSON.parse(gunzipSync(packed).toString()), snapshot);
      finish = () => res.end(JSON.stringify(result));
      finalizing();
      if (!state.holdCompletion) finish();
    } else {
      assert.equal(req.method, "PUT");
      assert.match(req.url!, new RegExp(`/api/v1/uploads/${id}/chunks/\\d+$`));
      const index = Number(req.url!.split("/").at(-1));
      assert.equal(
        req.headers["x-content-sha256"],
        createHash("sha256").update(body).digest("hex"),
      );
      assert.ok(body.length <= 1024 * 1024);
      attempts.set(index, (attempts.get(index) || 0) + 1);
      state.maxActive = Math.max(state.maxActive, ++state.active);
      const fail = state.failAfterFirst && index > 0;
      await delay(15);
      state.active--;
      if (fail) {
        res.writeHead(503);
        res.end();
      } else {
        chunks.set(index, body);
        res.writeHead(204);
        res.end();
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connection = new Connection(join(dir, "config.json"));
  await connection.save({
    url: `http://127.0.0.1:${address.port}`,
    token: "test-token-with-more-than-24-characters",
  });
  t.after(() => connection.close());
  return {
    connection,
    id,
    snapshot,
    result,
    state,
    chunks,
    attempts,
    arrived,
    finish: () => finish(),
  };
}

test("uploads lossless gzip chunks with bounded concurrency, confirmed progress, and waits for finalization", async (t) => {
  const f = await receiver(t);
  f.state.holdCompletion = true;
  const progress: UploadProgress[] = [];
  let completed = false;
  const pending = f.connection
    .upload(
      f.snapshot,
      f.id,
      (value) => progress.push(value),
      new AbortController().signal,
    )
    .then((result) => {
      completed = true;
      return result;
    });
  await f.arrived;
  assert.equal(completed, false);
  assert.equal(f.state.maxActive, 3);
  assert.equal(progress[0].phase, "preparing");
  assert.equal(progress.at(-1)?.phase, "saving");
  assert.equal(progress.at(-1)?.sentBytes, progress.at(-1)?.totalBytes);
  assert.equal(progress.at(-1)?.completedChunks, f.chunks.size);
  assert.ok(
    progress.every(
      (value, index) =>
        value.sentBytes >= (progress[index - 1]?.sentBytes || 0),
    ),
  );
  f.finish();
  assert.deepEqual(await pending, f.result);
});

test("an interrupted upload retries only missing chunks and retains its public link identity", async (t) => {
  const f = await receiver(t);
  f.state.failAfterFirst = true;
  await assert.rejects(
    f.connection.upload(
      f.snapshot,
      f.id,
      () => {},
      new AbortController().signal,
    ),
    /HTTP 503/,
  );
  assert.deepEqual([...f.chunks.keys()], [0]);
  assert.equal(f.attempts.get(0), 1);
  assert.equal(f.attempts.get(1), 3);
  f.state.failAfterFirst = false;
  const progress: UploadProgress[] = [];
  assert.deepEqual(
    await f.connection.upload(
      f.snapshot,
      f.id,
      (value) => progress.push(value),
      new AbortController().signal,
    ),
    f.result,
  );
  assert.equal(f.attempts.get(0), 1);
  const resumed = progress.find((value) => value.phase === "uploading")!;
  assert.equal(resumed.resumedBytes, 1024 * 1024);
  assert.equal(resumed.sentBytes, resumed.resumedBytes);
});
