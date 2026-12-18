import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundTaskManager, formatTerminalNotification, runShellBatch } from "./manager.ts";

test("runShellBatch executes independent commands concurrently and summarizes compactly", async () => {
  const res = await runShellBatch(
    [
      { label: "first", command: "echo hello-1" },
      { label: "second", command: "echo hello-2" },
    ],
    { cwd: process.cwd(), outputMode: "compact" },
  );

  assert.equal(res.anyFailed, false);
  assert.equal(res.results.length, 2);
  assert.ok(res.text.includes("[first] OK"));
  assert.ok(res.text.includes("hello-1"));
  assert.ok(res.text.includes("[second] OK"));
  assert.ok(res.text.includes("hello-2"));
});

test("runShellBatch flags failure and preserves error output", async () => {
  const res = await runShellBatch(
    [
      { label: "ok", command: "echo fine" },
      { label: "boom", command: "echo bad-detail >&2; exit 2" },
    ],
    { cwd: process.cwd(), outputMode: "compact" },
  );

  assert.equal(res.anyFailed, true);
  assert.ok(res.text.includes("[boom] FAIL (exit 2)"));
  assert.ok(res.text.includes("bad-detail"));
});

test("BackgroundTaskManager starts task, streams logs, and fires terminal notification", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-test-"));
  const manager = new BackgroundTaskManager(tmpDir);
  try {
    let notified = "";
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    const started = await manager.start({
      agentId: "agent-1",
      cwd: process.cwd(),
      name: "echo test",
      command: "echo line-a && echo line-b",
      onTerminal(snapshot) {
        notified = formatTerminalNotification(snapshot);
        resolveDone();
      },
    });

    assert.equal(started.status, "running");
    await done;

    assert.ok(notified);
    assert.ok(notified.includes("status: completed"));
    assert.ok(notified.includes(`taskId: ${started.id}`));

    const logs = await manager.readLogs("agent-1", started.id.slice(0, 4));
    assert.ok(logs.content.includes("line-a"));
    assert.ok(logs.content.includes("line-b"));
  } finally {
    manager.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("BackgroundTaskManager kills a running task cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-kill-"));
  const manager = new BackgroundTaskManager(tmpDir);
  try {
    let terminalStatus = "";
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    const started = await manager.start({
      agentId: "agent-2",
      cwd: process.cwd(),
      name: "long sleep",
      command: "sleep 30",
      onTerminal(snapshot) {
        terminalStatus = snapshot.status;
        resolveDone();
      },
    });

    manager.kill("agent-2", started.id);
    await done;
    assert.equal(terminalStatus, "killed");
  } finally {
    manager.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
