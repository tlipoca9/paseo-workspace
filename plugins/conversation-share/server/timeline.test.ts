import { test } from "node:test";
import assert from "node:assert/strict";
import { capture, normalize } from "./timeline.ts";

type Agent = Parameters<typeof capture>[0];
type Page = Awaited<ReturnType<Agent["timeline"]["refetch"]>>;
const timestamp = "2026-11-04T12:00:00Z";
function page(sequences: number[], hasOlder = false): Page {
  return {
    epoch: "epoch-1",
    reset: false,
    staleCursor: false,
    gap: false,
    error: null,
    hasOlder,
    startCursor: { epoch: "epoch-1", seq: sequences[0] },
    agent: null,
    entries: sequences.map((seq) => ({
      seqStart: seq,
      seqEnd: seq,
      timestamp,
      item: { type: "user_message", text: `message-${seq}` },
    })),
  } as Page;
}
function source(pages: Page[]): Agent {
  let index = 0;
  return {
    timeline: {
      async refetch(options) {
        if (index) {
          assert.equal(options?.direction, "before");
          assert.ok(options?.cursor);
        }
        return pages[index++];
      },
    },
  } as Agent;
}

test("capture reads older pages, deduplicates overlap, and preserves chronological order", async () => {
  const snapshot = await capture(source([page([3, 4], true), page([1, 2, 3])]));
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.text),
    ["message-1", "message-2", "message-3", "message-4"],
  );
});
test("capture refuses inconsistent and stalled history rather than sharing an incomplete result", async () => {
  await assert.rejects(
    capture(source([page([2], true), { ...page([1]), epoch: "epoch-2" }])),
    /历史发生变化/,
  );
  await assert.rejects(
    capture(source([page([2], true), page([2], true)])),
    /分页未能继续/,
  );
  await assert.rejects(
    capture(source([{ ...page([1]), gap: true }])),
    /历史发生变化/,
  );
  await assert.rejects(capture(source([page([])])), /没有可分享/);
});
test("tool snapshots retain command, output, exit code, and failures", () => {
  const entry = normalize(
    {
      type: "tool_call",
      callId: "call",
      name: "exec",
      status: "failed",
      error: "permission denied",
      detail: {
        type: "shell",
        command: "go test ./...",
        cwd: "/work",
        output: "FAIL server",
        exitCode: 1,
      },
    },
    "1",
    timestamp,
  );
  assert.match(entry.input!, /go test/);
  assert.match(entry.output!, /FAIL server/);
  assert.match(entry.output!, /exit code: 1/);
  assert.match(entry.output!, /permission denied/);
});
