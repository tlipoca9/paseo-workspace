import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  PluginAgentActivities,
  PluginAgentActivityInput,
} from "@getpaseo/plugin/server";
import { bindServerActivities } from "./activity-sync.ts";
import {
  BackgroundTaskManager,
  deliverTerminalNotification,
  type BgTaskSnapshot,
  type NotificationDeliveryClient,
} from "./manager.ts";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockActivities() {
  const upserts: PluginAgentActivityInput[] = [];
  const removals: Array<{ agentId: string; id: string }> = [];
  const clearedAgents: string[] = [];
  const active = new Map<string, PluginAgentActivityInput>();
  const removeWaiters = new Map<string, Array<() => void>>();

  const activities: PluginAgentActivities = {
    upsert(input) {
      upserts.push(input);
      active.set(`${input.agentId}:${input.id}`, input);
      return {
        update(patch) {
          const prev = active.get(`${input.agentId}:${input.id}`);
          if (prev) active.set(`${input.agentId}:${input.id}`, { ...prev, ...patch });
        },
        remove() {
          activities.remove(input.agentId, input.id);
        },
      };
    },
    remove(agentId, id) {
      removals.push({ agentId, id });
      active.delete(`${agentId}:${id}`);
      const key = `${agentId}:${id}`;
      const waiters = removeWaiters.get(key);
      if (waiters) {
        removeWaiters.delete(key);
        for (const fn of waiters) fn();
      }
    },
    clearAgent(agentId) {
      clearedAgents.push(agentId);
      for (const key of [...active.keys()]) {
        if (key.startsWith(`${agentId}:`)) active.delete(key);
      }
    },
  };

  function waitForRemove(agentId: string, id: string, timeoutMs = 5000): Promise<void> {
    if (removals.some((r) => r.agentId === agentId && r.id === id)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const key = `${agentId}:${id}`;
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for activities.remove(${agentId}, ${id})`)),
        timeoutMs,
      );
      const list = removeWaiters.get(key) ?? [];
      list.push(() => {
        clearTimeout(timer);
        resolve();
      });
      removeWaiters.set(key, list);
    });
  }

  return { activities, upserts, removals, clearedAgents, active, waitForRemove };
}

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
    const unsub = manager.subscribe(() => { check(); });
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for task ${taskId}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      unsub();
    };
    check();
  });
}

test("wakesAgent task awaits deliverTerminalNotification before calling server.activities.remove", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-order-"));
  const manager = new BackgroundTaskManager(dir);
  const mock = createMockActivities();
  const stopSync = bindServerActivities(manager, mock.activities);
  t.after(async () => {
    stopSync();
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const events: string[] = [];
  const sendStarted = createDeferred<void>();
  const sendRelease = createDeferred<void>();

  const paseo: NotificationDeliveryClient = {
    agents: {
      ref() {
        return {
          async notify() {
            events.push("send:start");
            sendStarted.resolve();
            await sendRelease.promise;
            events.push("send:resolved");
          },
        };
      },
    },
  };

  const origRemove = mock.activities.remove.bind(mock.activities);
  mock.activities.remove = (agentId, id) => {
    events.push(`remove:${agentId}:${id}`);
    origRemove(agentId, id);
  };

  manager.setTerminalNotifier(async (task) => {
    await deliverTerminalNotification(paseo, task);
  });

  const started = await manager.start({
    agentId: "agent-order",
    workspaceId: "ws-1",
    cwd: dir,
    name: "  fast   build  ",
    command: "echo done",
    notifyOnCompletion: true,
  });

  assert.equal(mock.upserts.length, 1);
  assert.equal(mock.upserts[0]?.id, started.id);
  assert.equal(mock.upserts[0]?.agentId, "agent-order");
  assert.equal(mock.upserts[0]?.state, "running");
  assert.equal(mock.upserts[0]?.label, "fast build");
  assert.equal(mock.upserts[0]?.wakesAgent, true);
  assert.equal(mock.upserts[0]?.countsAsRunning, true);
  assert.equal(typeof mock.upserts[0]?.onStop, "function");

  await waitForStatus(manager, started.id, (task) => task.status === "completed");
  await sendStarted.promise;

  // Give microtasks and timers a chance to run; remove MUST NOT fire before ref.send resolves.
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(mock.removals, []);
  assert.equal(mock.active.size, 1);

  sendRelease.resolve();
  await mock.waitForRemove("agent-order", started.id);

  assert.deepEqual(events, [
    "send:start",
    "send:resolved",
    `remove:agent-order:${started.id}`,
  ]);
  assert.equal(mock.active.size, 0);
});

test("wakesAgent task keeps activity across transient failure retries and removes only after abandonment", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-reject-"));
  const manager = new BackgroundTaskManager(dir, { retryIntervalMs: 25, maxNotifyAttempts: 2 });
  const mock = createMockActivities();
  const stopSync = bindServerActivities(manager, mock.activities);
  t.after(async () => {
    stopSync();
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const firstAttemptStarted = createDeferred<void>();
  const firstAttemptRelease = createDeferred<void>();
  let attempts = 0;

  const paseo: NotificationDeliveryClient = {
    agents: {
      ref() {
        return {
          async notify() {
            attempts += 1;
            if (attempts === 1) {
              firstAttemptStarted.resolve();
              await firstAttemptRelease.promise;
            }
            throw new Error("daemon notify failed");
          },
        };
      },
    },
  };

  manager.setTerminalNotifier(async (task) => {
    await deliverTerminalNotification(paseo, task);
  });

  const started = await manager.start({
    agentId: "agent-reject",
    cwd: dir,
    name: "failing notify",
    command: "echo boom",
    notifyOnCompletion: true,
  });

  await waitForStatus(manager, started.id, (task) => task.status === "completed");
  await firstAttemptStarted.promise;
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(mock.removals, []);
  assert.equal(mock.active.size, 1);

  // Release first attempt -> retry is scheduled, activity stays active until maxNotifyAttempts exhausted.
  firstAttemptRelease.resolve();
  await mock.waitForRemove("agent-reject", started.id);
  assert.equal(attempts, 2);
  assert.equal(mock.removals.length, 1);
  assert.equal(mock.active.size, 0);
  const finalSnap = manager.listAll().find((x) => x.id === started.id);
  assert.equal(finalSnap?.notificationAbandoned, true);
});

test("silent tasks remove immediately while unbound notifying tasks preserve wakesAgent until notifier delivers", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-silent-"));
  const manager = new BackgroundTaskManager(dir);
  const mock = createMockActivities();
  const stopSync = bindServerActivities(manager, mock.activities);
  t.after(async () => {
    stopSync();
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const silent = await manager.start({
    agentId: "agent-silent",
    cwd: dir,
    name: "silent job",
    command: "echo quiet",
    notifyOnCompletion: false,
  });

  await waitForStatus(manager, silent.id, (task) => task.status === "completed");
  await mock.waitForRemove("agent-silent", silent.id);
  assert.equal(mock.upserts[0]?.wakesAgent, false);

  // notifyOnCompletion: true with no bound notifier MUST hold wakesAgent=true until notifier binds & delivers!
  const unbound = await manager.start({
    agentId: "agent-unbound",
    cwd: dir,
    name: "unbound job",
    command: "echo unbound",
    notifyOnCompletion: true,
  });

  await waitForStatus(manager, unbound.id, (task) => task.status === "completed");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mock.active.size, 1);
  assert.equal(mock.active.get(`agent-unbound:${unbound.id}`)?.wakesAgent, true);

  let delivered = false;
  manager.setTerminalNotifier(async () => {
    delivered = true;
  });
  await mock.waitForRemove("agent-unbound", unbound.id);
  assert.equal(delivered, true);
  assert.equal(mock.active.size, 0);
});

test("cold-start reconcile publishes running tasks AND undelivered notifying offline tasks, ignoring silent offline tasks", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-cold-"));
  const manager1 = new BackgroundTaskManager(dir);
  let manager2: BackgroundTaskManager | null = null;
  let stopSync: (() => void) | null = null;
  t.after(async () => {
    stopSync?.();
    manager2?.dispose({ terminateRunning: true });
    manager1.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const liveTask = await manager1.start({
    agentId: "agent-live",
    cwd: dir,
    name: "live task",
    command: "sleep 30",
    notifyOnCompletion: true,
  });
  const offlineCompleted = await manager1.start({
    agentId: "agent-done",
    cwd: dir,
    name: "offline done",
    command: "sleep 0.1 && echo ok",
    notifyOnCompletion: true,
  });
  const offlineFailed = await manager1.start({
    agentId: "agent-fail",
    cwd: dir,
    name: "offline fail",
    command: "sleep 0.1 && exit 2",
    notifyOnCompletion: false,
  });

  manager1.dispose();
  await new Promise((r) => setTimeout(r, 400));

  manager2 = new BackgroundTaskManager(dir);
  const mock = createMockActivities();
  stopSync = bindServerActivities(manager2, mock.activities);

  assert.deepEqual(
    mock.upserts.map((entry) => ({
      id: entry.id,
      agentId: entry.agentId,
      state: entry.state,
      wakesAgent: entry.wakesAgent,
    })).sort((a, b) => a.agentId.localeCompare(b.agentId)),
    [
      { id: offlineCompleted.id, agentId: "agent-done", state: "running", wakesAgent: true },
      { id: liveTask.id, agentId: "agent-live", state: "running", wakesAgent: true },
    ],
  );
  assert.equal(mock.upserts.some((e) => e.id === offlineFailed.id), false);

  // Once daemonReady binds the notifier, offlineCompleted delivers and removes its waking activity.
  manager2.setTerminalNotifier(async () => {});
  await mock.waitForRemove("agent-done", offlineCompleted.id);
  assert.equal(mock.active.size, 1);

  // Disposing the sync bridge cleans up all remaining published activities.
  stopSync();
  stopSync = null;
  assert.equal(mock.active.size, 0);
});

test("onStop kills running task and is idempotent if task already finished", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-stop-"));
  const manager = new BackgroundTaskManager(dir);
  const mock = createMockActivities();
  const stopSync = bindServerActivities(manager, mock.activities);
  t.after(async () => {
    stopSync();
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const started = await manager.start({
    agentId: "agent-stop",
    cwd: dir,
    name: "x".repeat(150),
    command: "sleep 30",
    notifyOnCompletion: false,
  });

  const entry = mock.upserts[0];
  assert.ok(entry?.onStop);
  assert.equal(entry.label.length, 120);

  await entry.onStop();
  const killed = await waitForStatus(manager, started.id, (task) => task.status !== "running");
  assert.equal(killed.status, "killed");
  await mock.waitForRemove("agent-stop", started.id);

  // Calling onStop again after completion is a safe no-op.
  await entry.onStop();
});

test("bindServerActivities safely handles undefined activities and invalid agentId", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bg-shell-act-guard-"));
  const manager = new BackgroundTaskManager(dir);
  const noopDispose = bindServerActivities(manager, undefined);
  const mock = createMockActivities();
  const stopSync = bindServerActivities(manager, mock.activities);
  t.after(async () => {
    noopDispose();
    stopSync();
    manager.dispose({ terminateRunning: true });
    await rm(dir, { recursive: true, force: true });
  });

  const blankAgentTask = await manager.start({
    agentId: "   ",
    cwd: dir,
    name: "blank agent",
    command: "echo skip",
    notifyOnCompletion: false,
  });
  await waitForStatus(manager, blankAgentTask.id, (task) => task.status === "completed");
  assert.deepEqual(mock.upserts, []);
  assert.deepEqual(mock.removals, []);
});
