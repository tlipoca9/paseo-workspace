import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readdir, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BackgroundTaskManager,
  deliverTerminalNotification,
  formatTerminalNotification,
  resolveNotificationTurnBehavior,
  type BgTaskSnapshot,
  type NotificationAgentSnapshot,
} from "./manager.ts";

function waitForStatus(
  manager: BackgroundTaskManager,
  taskId: string,
  predicate: (task: BgTaskSnapshot) => boolean,
  timeoutMs = 5000,
): Promise<BgTaskSnapshot> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const hit = manager.listAll().find((t) => t.id === taskId);
      if (hit && predicate(hit)) {
        cleanup();
        resolve(hit);
        return true;
      }
      return false;
    };

    const unsub = manager.subscribe(() => {
      check();
    });
    const timer = setTimeout(() => {
      cleanup();
      const cur = manager.listAll().find((t) => t.id === taskId);
      reject(new Error(`Timed out waiting for task ${taskId}; current status=${cur?.status}`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      unsub();
    };

    check();
  });
}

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

    await done;

    assert.ok(notified);
    assert.ok(notified.includes("status: completed"));
    assert.ok(notified.includes(`taskId: ${started.id}`));

    const logs = await manager.readLogs("agent-1", started.id.slice(0, 4));
    assert.ok(logs.content.includes("line-a"));
    assert.ok(logs.content.includes("line-b"));
  } finally {
    manager.dispose({ terminateRunning: true });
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
    manager.dispose({ terminateRunning: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("running tasks survive plugin/Paseo restart, reattach cleanly, and can be killed after restart", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-survive-"));
  const manager1 = new BackgroundTaskManager(tmpDir);
  let manager2: BackgroundTaskManager | null = null;
  try {
    const started = await manager1.start({
      agentId: "agent-3",
      workspaceId: "ws-closure",
      cwd: process.cwd(),
      name: "live monitor",
      command: "echo boot-ok; sleep 30",
    });
    assert.equal(started.status, "running");
    assert.equal(started.workspaceId, "ws-closure");

    // Simulate plugin reload or Paseo restart: dispose() detaches without killing running jobs.
    manager1.dispose();

    // New manager starts up and seamlessly reattaches to the live detached supervisor.
    manager2 = new BackgroundTaskManager(tmpDir);
    const restored = manager2.listAll();
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.id, started.id);
    assert.equal(restored[0]?.status, "running");
    assert.equal(restored[0]?.reattached, true);
    assert.equal(restored[0]?.workspaceId, "ws-closure");

    // Logs written by the detached task remain readable after restart.
    const logs = await manager2.readLogs("agent-3", started.id);
    assert.ok(logs.content.includes("boot-ok"));

    // Killing the reattached task works identically after restart.
    manager2.kill("agent-3", started.id);
    const killed = await waitForStatus(manager2, started.id, (t) => t.status !== "running");
    assert.equal(killed.status, "killed");

    const removed = manager2.dismiss({ taskId: started.id });
    assert.equal(removed, 1);
    assert.equal(manager2.listAll().length, 0);
  } finally {
    manager2?.dispose({ terminateRunning: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("tasks finishing while Paseo is offline record true exit status and replay missed notification once", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-offline-"));
  const manager1 = new BackgroundTaskManager(tmpDir);
  let manager2: BackgroundTaskManager | null = null;
  let manager3: BackgroundTaskManager | null = null;
  try {
    const started = await manager1.start({
      agentId: "agent-offline",
      workspaceId: "ws-offline",
      cwd: process.cwd(),
      name: "finish while down",
      command: "sleep 0.25 && echo done-while-offline",
      notifyOnCompletion: true,
    });
    assert.equal(started.status, "running");

    // Plugin goes offline before the task finishes.
    manager1.dispose();

    // Wait for the detached command to finish while Paseo is down.
    await new Promise((r) => setTimeout(r, 600));

    // Plugin starts back up: reads exit.json and captures exact completed state.
    manager2 = new BackgroundTaskManager(tmpDir);
    const restored = manager2.listAll()[0];
    assert.equal(restored?.id, started.id);
    assert.equal(restored?.status, "completed");
    assert.equal(restored?.exitCode, 0);

    const logs = await manager2.readLogs("agent-offline", started.id);
    assert.ok(logs.content.includes("done-while-offline"));

    // Binding the Paseo notifier replays the missed completion notification exactly once.
    const delivered: string[] = [];
    let resolveDelivered: () => void = () => {};
    const deliveredPromise = new Promise<void>((r) => {
      resolveDelivered = r;
    });
    manager2.setTerminalNotifier(async (snap) => {
      delivered.push(`${snap.id}:${snap.status}`);
      resolveDelivered();
    });
    await deliveredPromise;
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(delivered, [`${started.id}:completed`]);
    manager2.dispose();

    // Subsequent restart must NOT re-deliver the already delivered notification.
    manager3 = new BackgroundTaskManager(tmpDir);
    const replayAttempt: string[] = [];
    manager3.setTerminalNotifier(async (snap) => {
      replayAttempt.push(snap.id);
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(replayAttempt, []);
  } finally {
    manager2?.dispose({ terminateRunning: true });
    manager3?.dispose({ terminateRunning: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("detached supervisor enforces timeoutSeconds independently across restart and supports rerun", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-timeout-"));
  const manager1 = new BackgroundTaskManager(tmpDir);
  let manager2: BackgroundTaskManager | null = null;
  try {
    const started = await manager1.start({
      agentId: "agent-timeout",
      cwd: process.cwd(),
      name: "bounded sleep",
      command: "sleep 30",
      timeoutSeconds: 1,
      notifyOnCompletion: false,
    });

    manager1.dispose();
    await new Promise((r) => setTimeout(r, 1400));

    manager2 = new BackgroundTaskManager(tmpDir);
    const timedOut = await waitForStatus(manager2, started.id, (t) => t.status !== "running");
    assert.equal(timedOut.status, "timed_out");

    // Re-run creates a fresh task with identical command and metadata.
    const quick = await manager2.start({
      agentId: "agent-timeout",
      cwd: process.cwd(),
      name: "rerun target",
      command: "echo rerun-ok",
      notifyOnCompletion: false,
    });
    await waitForStatus(manager2, quick.id, (t) => t.status === "completed");

    const rerun = await manager2.rerunById(quick.id);
    assert.notEqual(rerun.id, quick.id);
    assert.equal(rerun.name, "rerun target");
    assert.equal(rerun.command, "echo rerun-ok");
    const rerunDone = await waitForStatus(manager2, rerun.id, (t) => t.status === "completed");
    assert.equal(rerunDone.exitCode, 0);
  } finally {
    manager2?.dispose({ terminateRunning: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("unexpected SIGKILL of supervisor and child without exit sentinel classifies as interrupted without blaming Paseo restart", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bg-shell-sigkill-"));
  const manager1 = new BackgroundTaskManager(tmpDir);
  let manager2: BackgroundTaskManager | null = null;
  try {
    const started = await manager1.start({
      agentId: "agent-sigkill",
      cwd: process.cwd(),
      name: "abrupt vanish",
      command: "sleep 30",
      notifyOnCompletion: false,
    });
    assert.ok(started.runnerPid);
    assert.ok(started.pid);

    manager1.dispose();

    // Simulate host crash / external SIGKILL on both child group and supervisor (no exit.json).
    try {
      process.kill(-started.pid, "SIGKILL");
    } catch {
      // Child group already terminated.
    }
    try {
      process.kill(started.runnerPid, "SIGKILL");
    } catch {
      // Supervisor already terminated.
    }

    await new Promise((r) => setTimeout(r, 150));

    manager2 = new BackgroundTaskManager(tmpDir);
    const restored = manager2.listAll()[0];
    assert.equal(restored?.id, started.id);
    assert.equal(restored?.status, "interrupted");
    assert.equal(restored?.note, "unexpectedExit");
    assert.doesNotMatch(restored?.note ?? "", /Paseo\/plugin restart/i);
  } finally {
    manager2?.dispose({ terminateRunning: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveNotificationTurnBehavior prefers steer and guards pending permissions and non-steerable running providers", () => {
  for (const provider of ["pi", "codex", "antigravity", "claude", "opencode", "omp"]) {
    assert.equal(
      resolveNotificationTurnBehavior({ status: "running", provider, pendingPermissions: [] }),
      "steer",
      `${provider} running should steer`,
    );
    assert.equal(
      resolveNotificationTurnBehavior({ status: "idle", provider, pendingPermissions: [] }),
      "steer",
      `${provider} idle should steer`,
    );
  }

  // Non-steerable providers (e.g. Cursor ACP) steer when idle, queue when running to avoid replacing the turn.
  assert.equal(
    resolveNotificationTurnBehavior({ status: "idle", provider: "cursor", pendingPermissions: [] }),
    "steer",
  );
  assert.equal(
    resolveNotificationTurnBehavior({
      status: "running",
      provider: "cursor",
      pendingPermissions: [],
    }),
    "queue",
  );

  // Pending permission/question prompts must not be auto-dismissed by a non-agent direct steer.
  assert.equal(
    resolveNotificationTurnBehavior({
      status: "running",
      provider: "pi",
      pendingPermissions: [{ id: "perm-1" }],
    }),
    "queue",
  );

  // Missing snapshot defaults to steer.
  assert.equal(resolveNotificationTurnBehavior(null), "steer");
  assert.equal(resolveNotificationTurnBehavior(undefined), "steer");
});

test("deliverTerminalNotification sends steer by default and respects refresh fallback", async () => {
  const sampleTask: BgTaskSnapshot = {
    id: "abcd1234",
    agentId: "agent-steer-test",
    workspaceId: "ws-1",
    name: "build check",
    command: "npm run build",
    cwd: "/tmp",
    status: "completed",
    pid: 12345,
    exitCode: 0,
    signal: null,
    startedAt: "2026-12-19T00:00:00.000Z",
    endedAt: "2026-12-19T00:00:05.000Z",
    durationMs: 5000,
    logPath: "/tmp/abcd1234.log",
    notifyOnCompletion: true,
    note: null,
  };

  const sent: Array<{ agentId: string; text: string; behavior?: string }> = [];
  const makeClient = (refreshImpl: () => Promise<{ agent?: NotificationAgentSnapshot | null } | null>) => ({
    agents: {
      ref(agentId: string) {
        return {
          refresh: refreshImpl,
          async send(text: string, options?: { activeTurnBehavior?: "steer" | "queue" | "interrupt" }) {
            sent.push({ agentId, text, behavior: options?.activeTurnBehavior });
          },
        };
      },
    },
  });

  // Running Pi agent -> steer
  const b1 = await deliverTerminalNotification(
    makeClient(async () => ({ agent: { status: "running", provider: "pi", pendingPermissions: [] } })),
    sampleTask,
  );
  assert.equal(b1, "steer");
  assert.equal(sent.at(-1)?.behavior, "steer");
  assert.ok(sent.at(-1)?.text.includes("<background-task-notification>"));
  assert.ok(sent.at(-1)?.text.includes("taskId: abcd1234"));

  // Refresh throws -> still defaults to steer
  const b2 = await deliverTerminalNotification(
    makeClient(async () => {
      throw new Error("transient refresh error");
    }),
    sampleTask,
  );
  assert.equal(b2, "steer");
  assert.equal(sent.at(-1)?.behavior, "steer");

  // Pending permission -> queue to preserve unanswered prompt
  const b3 = await deliverTerminalNotification(
    makeClient(async () => ({
      agent: { status: "running", provider: "pi", pendingPermissions: [{ id: "q-1" }] },
    })),
    sampleTask,
  );
  assert.equal(b3, "queue");
  assert.equal(sent.at(-1)?.behavior, "queue");
});

test("agent tools reject another agent's tasks while drawer logs allow bounded head and tail reads", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-scope-"));
  const manager = new BackgroundTaskManager(dir);
  t.after(async () => {
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });
  const { id } = await manager.start({
    agentId: "owner", name: "sample", command: "printf abcdef", cwd: dir, notifyOnCompletion: false,
  });
  await waitForStatus(manager, id, task => task.status === "completed");
  assert.throws(() => manager.kill("other", id), { code: "unknownTask" });
  await assert.rejects(manager.readLogs("other", id), { code: "unknownTask" });
  assert.throws(() => manager.kill(undefined, id), { code: "alreadyFinished" });
  assert.equal((await manager.readLogs("owner", id, { maxBytes: 3, tail: false })).content, "abc");
  const tail = await manager.readLogs(undefined, id, { maxBytes: 3 });
  assert.equal(tail.content, "def");
  assert.equal(tail.totalBytes, 6);
  assert.equal(tail.truncated, true);
  assert.equal(manager.dismiss({ agentId: "other", taskId: id }), 0);
});

test("a synchronous notifier failure can be retried without duplicate successful delivery", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-retry-"));
  const manager = new BackgroundTaskManager(dir);
  t.after(async () => {
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });
  let attempts = 0;
  manager.setTerminalNotifier(() => {
    if (++attempts === 1) throw new Error("offline");
  });
  const { id } = await manager.start({ agentId: "owner", name: "notify", command: "true", cwd: dir });
  await waitForStatus(manager, id, t => t.status === "completed");
  manager.flushPendingNotifications();
  manager.flushPendingNotifications();
  await Promise.resolve();
  assert.equal(manager.listAll()[0]?.notificationDelivered, true);
  assert.equal(attempts, 2);
});

test("an unwritable state path blocks start before spawn and leaves failed dismissals visible", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-state-"));
  const file = path.join(dir, "state.json");
  const manager = new BackgroundTaskManager(dir);
  t.after(async () => {
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });
  const input = { agentId: "owner", name: "example", command: "true", cwd: dir };
  const { id } = await manager.start(input);
  await waitForStatus(manager, id, task => task.status === "completed");
  await rename(file, file + ".backup");
  await mkdir(file);
  assert.throws(() => manager.dismiss({ taskId: id }), { code: "operationFailed" });
  assert.equal(manager.getStatus("owner")[0]?.id, id);
  const files = await readdir(dir);
  await assert.rejects(manager.start({ ...input, command: "touch launched" }), { code: "operationFailed" });
  assert.deepEqual(await readdir(dir), files);
  assert.equal(manager.listAll().length, 1);
  assert.equal((await readdir(dir)).some(f => f.endsWith(".spec.json") || f.endsWith(".tmp")), false);
});

test("sparse historical records retain the interrupted reason without replaying notifications", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-legacy-"));
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ tasks: [{
    id: "abc123", agentId: "owner", name: "legacy", command: "true", logPath: path.join(dir, "abc123.log"),
    note: "Exited unexpectedly without reporting status (host reboot or SIGKILL)",
  }] }));
  const manager = new BackgroundTaskManager(dir);
  t.after(async () => {
    manager.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const task = manager.getStatus("owner")[0];
  assert.equal(task?.note, "unexpectedExit");
  assert.equal(task?.notificationDelivered, true);
});
