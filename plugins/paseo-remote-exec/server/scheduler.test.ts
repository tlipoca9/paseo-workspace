import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { REMOTE_EXEC_PROTOCOL_VERSION, type RemoteJobSnapshot } from "../shared/contracts.ts";
import {
  HostClientPool,
  HostConnectTimeoutError,
  MAX_ACTIVE_LEASES,
  MAX_WATCH_LEASES,
  RouteBudgetError,
  type SchedulerPaseoApi,
} from "./host-pool.ts";
import { LocalJobTracker } from "./local-tracker.ts";
import { classifyRemoteError, createRemoteExecTools } from "./tools.ts";

function makeJobSnapshot(overrides: Partial<RemoteJobSnapshot> = {}): RemoteJobSnapshot {
  return {
    jobId: "rjob_12345678",
    submitId: "sub_12345678",
    name: "go test",
    command: "go test ./...",
    syncMode: "none",
    repoKey: null,
    repoName: null,
    cwd: "/tmp",
    slotId: null,
    status: "running",
    queuePosition: null,
    owner: {
      clientServerId: "srv_local",
      clientLabel: "mac",
      agentId: "ag_1",
      agentTitle: null,
      workspaceId: null,
      workspaceTitle: null,
    },
    enqueuedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: 100,
    exitCode: null,
    signal: null,
    error: null,
    logBytes: 0,
    logTruncated: false,
    logEvicted: false,
    ...overrides,
  };
}

test("HostClientPool enforces 16-lease global cap, 8 watch leases, late-connect disposal, and resource_limit backoff", async () => {
  let peakLive = 0;
  let currentLive = 0;
  let disposedCount = 0;
  let lateResolve!: (client: SchedulerPaseoApi) => void;
  let resourceLimitFailures = 2;

  const fakePaseo = {
    hosts: {
      async client(serverId: string) {
        if (serverId === "srv_slow") {
          return new Promise<SchedulerPaseoApi>((resolve) => {
            lateResolve = resolve;
          });
        }
        if (serverId === "srv_limit" && resourceLimitFailures > 0) {
          resourceLimitFailures--;
          throw Object.assign(new Error("resource_limit"), { code: "resource_limit" });
        }
        currentLive++;
        peakLive = Math.max(peakLive, currentLive);
        let disposed = false;
        return {
          dispose: async () => {
            if (!disposed) {
              disposed = true;
              currentLive--;
              disposedCount++;
            }
          },
          plugins: {
            invokeRpc: async () => ({ ok: true }),
            observeRpc: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }),
          },
        } as unknown as SchedulerPaseoApi;
      },
    },
  } as unknown as SchedulerPaseoApi;

  const pool = new HostClientPool(fakePaseo, { connectTimeoutMs: 60 });
  try {
    // 1. Scan 35 hosts concurrently with concurrency 20 -> pool caps active leases at 16
    const hosts = Array.from({ length: 35 }, (_, i) => `srv_${i}`);
    let success = 0;
    let budgetErrors = 0;
    await Promise.all(
      hosts.map((id) =>
        pool
          .withEphemeralClient(id, Date.now() + 2000, async () => {
            await new Promise((r) => setTimeout(r, 15));
            success++;
          })
          .catch((err) => {
            if (err instanceof RouteBudgetError) budgetErrors++;
            else throw err;
          }),
      ),
    );
    assert.ok(peakLive <= MAX_ACTIVE_LEASES, `Peak live ${peakLive} exceeded ${MAX_ACTIVE_LEASES}`);
    assert.ok(success >= MAX_ACTIVE_LEASES);
    assert.equal(pool.activeLeaseCount, 0);

    // 2. Pin 8 watch leases -> 9th watch pin fails closed while interactive ephemeral still has 8 leases!
    const handles = [];
    for (let i = 0; i < MAX_WATCH_LEASES; i++) {
      handles.push(await pool.acquirePooled(`srv_watch_${i}`, { pinForWatch: true }));
    }
    await assert.rejects(
      () => pool.acquirePooled("srv_watch_overflow", { pinForWatch: true }),
      (err) => err instanceof RouteBudgetError,
    );
    await pool.withEphemeralClient("srv_interactive", Date.now() + 2000, async () => "ok");
    for (const h of handles) h.release();

    // 3. Timed-out hosts.client() holds lease until late resolve, then immediately disposes late client
    const leasesBefore = pool.activeLeaseCount;
    await assert.rejects(
      () => pool.withEphemeralClient("srv_slow", Date.now() + 500, async () => "never"),
      (err) => err instanceof HostConnectTimeoutError,
    );
    assert.equal(pool.activeLeaseCount, leasesBefore + 1);
    let lateDisposed = false;
    lateResolve({
      dispose: async () => {
        lateDisposed = true;
      },
    } as unknown as SchedulerPaseoApi);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lateDisposed, true);
    assert.equal(pool.activeLeaseCount, leasesBefore);

    // 4. resource_limit retries with backoff and succeeds once cleared
    const res = await pool.withEphemeralClient("srv_limit", Date.now() + 3000, async () => "recovered");
    assert.equal(res, "recovered");
  } finally {
    await pool.dispose();
    assert.equal(pool.activeLeaseCount, 0);
    assert.ok(disposedCount > 0);
  }
});

test("LocalJobTracker defers send until daemonReady, preserves pending_notify on shutdown errors, and uses job.fence deterministically", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-trk-"));
  const stateDir = path.join(root, "state");
  let resolveDaemonReady!: () => void;
  const daemonReady = new Promise<void>((r) => {
    resolveDaemonReady = r;
  });

  const sentMessages: Array<{ agentId: string; text: string; options: unknown }> = [];
  let sendError: Error | null = null;
  let fenceResponse: { ok: true; fenced: boolean; job: RemoteJobSnapshot | null } = {
    ok: true,
    fenced: true,
    job: null,
  };
  let statusResponse: RemoteJobSnapshot | null = makeJobSnapshot({
    jobId: "rjob_fastdone1",
    submitId: "sub_fastdone1",
    status: "succeeded",
    exitCode: 0,
  });

  const hostObservers: Array<{ update: (msg: unknown) => void }> = [];

  const fakeRemoteClient = {
    dispose: async () => {},
    plugins: {
      async invokeRpc(_pluginId: string, method: string) {
        if (method === "job.fence") return fenceResponse;
        if (method === "job.status") return { ok: true, jobs: statusResponse ? [statusResponse] : [] };
        if (method === "job.logs") return { ok: true, content: "ok tail\n", offset: 0, totalBytes: 8, truncated: false };
        return { ok: true };
      },
      observeRpc() {
        return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
      },
    },
  } as unknown as SchedulerPaseoApi;

  const fakePaseo = {
    hosts: {
      list: async () => ({ self: { serverId: "srv_local", label: "mac" }, hosts: [] }),
      observe: () => ({
        ready: Promise.resolve({ self: { serverId: "srv_local", label: "mac" }, hosts: [] }),
        subscribe(obs: { snapshot?: (s: unknown) => void; update: (m: unknown) => void }) {
          hostObservers.push(obs);
          obs.snapshot?.({ self: { serverId: "srv_local", label: "mac" }, hosts: [] });
        },
        release: async () => {},
      }),
      client: async () => fakeRemoteClient,
    },
    agents: {
      ref(agentId: string) {
        return {
          async send(text: string, options: unknown) {
            if (sendError) throw sendError;
            sentMessages.push({ agentId, text, options });
          },
        };
      },
    },
  } as unknown as SchedulerPaseoApi;

  const td1 = new AbortController();
  const pool1 = new HostClientPool(fakePaseo);
  const tracker1 = new LocalJobTracker({
    stateDir,
    paseo: fakePaseo,
    pool: pool1,
    teardownSignal: td1.signal,
    daemonReady,
    isStateLockHeld: () => true,
    waitForLockReady: () => Promise.resolve(),
    convergencePollMs: 60_000,
  });

  try {
    await tracker1.readyPromise;

    // 1. Submit a job that finishes immediately, BEFORE daemonReady resolves
    await tracker1.beginSubmit({
      submitId: "sub_fastdone1",
      serverId: "srv_r1",
      hostLabel: "linux-1",
      agentId: "ag_caller",
      name: "go-test",
      waitMode: "background",
    });
    await tracker1.markSubmitted("sub_fastdone1", statusResponse!);

    // Notification MUST be persisted in pending_notify and MUST NOT send before daemonReady!
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sentMessages.length, 0, "Must not send notification before daemonReady resolves");
    const persistedBefore = JSON.parse(await readFile(path.join(stateDir, "tracked-jobs.json"), "utf8"));
    assert.equal(persistedBefore.entries.length, 1);
    assert.equal(persistedBefore.entries[0].state, "pending_notify");
    assert.equal(persistedBefore.entries[0].notification.activeTurnBehavior, "queue");

    // 2. Simulate daemon shutdown error ("Agent message delivery is closed"):
    //    MUST preserve pending_notify untouched (attempts stays 0!)
    sendError = new Error("Agent message delivery is closed");
    resolveDaemonReady();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sentMessages.length, 0);
    const persistedAfterShutdownErr = JSON.parse(
      await readFile(path.join(stateDir, "tracked-jobs.json"), "utf8"),
    );
    assert.equal(persistedAfterShutdownErr.entries.length, 1);
    assert.equal(persistedAfterShutdownErr.entries[0].notification.attempts, 0);

    // 3. Restart tracker (simulating next cold boot) with healthy daemon -> delivers exact frozen payload!
    td1.abort();
    await tracker1.dispose();
    await pool1.dispose();

    sendError = null;
    const td2 = new AbortController();
    const pool2 = new HostClientPool(fakePaseo);
    const tracker2 = new LocalJobTracker({
      stateDir,
      paseo: fakePaseo,
      pool: pool2,
      teardownSignal: td2.signal,
      daemonReady: Promise.resolve(),
      isStateLockHeld: () => true,
      waitForLockReady: () => Promise.resolve(),
      convergencePollMs: 60_000,
    });
    await tracker2.readyPromise;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.agentId, "ag_caller");
    assert.deepEqual(sentMessages[0]!.options, {
      activeTurnBehavior: "queue",
      messageId: "remote-exec:notify:srv_r1:rjob_fastdone1",
    });

    // 4. Synchronous job.fence returning fenced:true removes entry without duplicate async notification!
    await tracker2.beginSubmit({
      submitId: "sub_sync_fence1",
      serverId: "srv_r1",
      hostLabel: "linux-1",
      agentId: "ag_caller",
      name: "fenced-sync",
      waitMode: "background",
    });
    fenceResponse = { ok: true, fenced: true, job: null };
    const fenceRes = await tracker2.reconcileSubmitting("sub_sync_fence1", { synchronousCaller: true });
    assert.equal(fenceRes.outcome, "fenced");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sentMessages.length, 1, "Synchronous fence must NOT send duplicate async notification");

    // 5. Background cold-start / online transition reconciliation of submitting entry via job.fence
    await tracker2.beginSubmit({
      submitId: "sub_bg_fence2",
      serverId: "srv_r2",
      hostLabel: "linux-2",
      agentId: "ag_caller",
      name: "fenced-bg",
      waitMode: "background",
    });
    // Trigger hosts.changed online event for srv_r2
    for (const obs of hostObservers) {
      obs.update({
        type: "hosts.changed",
        payload: {
          subscriptionId: "s1",
          directory: {
            self: { serverId: "srv_local", label: "mac" },
            hosts: [{ serverId: "srv_r2", label: "linux-2", status: "online" }],
          },
        },
      });
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1]!.text, /status="not_submitted"/);

    td2.abort();
    await tracker2.dispose();
    await pool2.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Wire error classification and protocolVersion fail-fast check in remote_run", async () => {
  assert.equal(
    classifyRemoteError(Object.assign(new Error("denied"), { code: "access_denied" })).runnerStatus,
    "permission_denied",
  );
  assert.equal(
    classifyRemoteError(
      Object.assign(new Error("Plugin is not available: paseo-remote-exec"), { code: "handler_error" }),
    ).runnerStatus,
    "plugin_missing",
  );
  assert.equal(
    classifyRemoteError(Object.assign(new Error("boom"), { code: "handler_error" })).runnerStatus,
    "rpc_error",
  );

  // Verify remote_run fails fast on protocolVersion mismatch before calling job.submit
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-proto-"));
  const td = new AbortController();
  let submitCalled = false;

  const fakeRemote = {
    dispose: async () => {},
    plugins: {
      async invokeRpc(_pluginId: string, method: string) {
        if (method === "runner.info") {
          return {
            ok: true,
            info: {
              protocolVersion: REMOTE_EXEC_PROTOCOL_VERSION + 99,
              pluginVersion: "9.0.0",
              runnerStatus: "ready",
              settingsStatus: "ready",
              settingsError: null,
            },
          };
        }
        if (method === "job.submit") submitCalled = true;
        return { ok: true };
      },
      observeRpc: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }),
    },
  } as unknown as SchedulerPaseoApi;

  const fakePaseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_local", label: "mac" },
        hosts: [{ serverId: "srv_mismatch", label: "future-box", status: "online" }],
      }),
      client: async () => fakeRemote,
    },
  } as unknown as SchedulerPaseoApi;

  const pool = new HostClientPool(fakePaseo);
  const tracker = new LocalJobTracker({
    stateDir: root,
    paseo: fakePaseo,
    pool,
    teardownSignal: td.signal,
    isStateLockHeld: () => true,
    waitForLockReady: () => Promise.resolve(),
  });

  try {
    await tracker.readyPromise;
    const tools = createRemoteExecTools({
      paseo: fakePaseo,
      pool,
      tracker,
      isStateLockHeld: () => true,
    });
    const runTool = tools.find((t) => t.name === "remote_run")!;
    const res = await runTool.execute(
      {
        host: "srv_mismatch",
        command: "echo hi",
        sync: "none",
        cwd: "/tmp",
        notifyOnCompletion: false,
      },
      {
        agent: { id: "ag_1", cwd: "/tmp" } as never,
        paseo: fakePaseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(res.isError, true);
    assert.match(res.text ?? "", /protocol_version_mismatch/);
    assert.equal(submitCalled, false, "job.submit must NOT be invoked on protocol mismatch");
  } finally {
    td.abort();
    await tracker.dispose();
    await pool.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("HostClientPool: dispose settles pending connects without leaking leases, and concurrent watch pins stay strictly within MAX_WATCH_LEASES", async () => {
  // 3A. dispose() while hosts.client() is pending rejects caller, frees lease, and disposes late client
  let resolveLate!: (c: SchedulerPaseoApi) => void;
  let lateDisposed = false;
  const fakePaseoA = {
    hosts: {
      client: () =>
        new Promise<SchedulerPaseoApi>((resolve) => {
          resolveLate = resolve;
        }),
    },
  } as unknown as SchedulerPaseoApi;

  const poolA = new HostClientPool(fakePaseoA, { connectTimeoutMs: 5_000 });
  const pendingCall = poolA.withEphemeralClient("srv_pending", Date.now() + 5_000, async () => "ok");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(poolA.activeLeaseCount, 1);

  await poolA.dispose();
  await assert.rejects(pendingCall, /HostClientPool is disposed/);
  assert.equal(poolA.activeLeaseCount, 0);

  resolveLate({
    dispose: async () => {
      lateDisposed = true;
    },
  } as unknown as SchedulerPaseoApi);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lateDisposed, true);
  assert.equal(poolA.activeLeaseCount, 0);

  // 3B. 10 concurrent acquirePooled({ pinForWatch: true }) never exceed MAX_WATCH_LEASES (8)
  const fakePaseoB = {
    hosts: {
      client: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { dispose: async () => {} } as unknown as SchedulerPaseoApi;
      },
    },
  } as unknown as SchedulerPaseoApi;
  const poolB = new HostClientPool(fakePaseoB);
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => poolB.acquirePooled(`srv_w_${i}`, { pinForWatch: true })),
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, MAX_WATCH_LEASES);
    assert.equal(rejected.length, 2);
    assert.equal(poolB.watchLeaseCount, MAX_WATCH_LEASES);
    for (const r of fulfilled) {
      if (r.status === "fulfilled") r.value.release();
    }
  } finally {
    await poolB.dispose();
  }
});

test("LocalJobTracker: concurrent watch creation deduplicates per host, overflow cursor never starves healthy hosts behind backoff hosts, and waitSeconds=0 terminal submit/fence suppresses duplicate async notification", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-b45-"));
  const td = new AbortController();

  try {
    // 4A. Concurrent markSubmitted on same host creates exactly 1 watch subscription and releases it cleanly
    let subsCreated = 0;
    let subsReleased = 0;
    const fakePaseo4a = {
      hosts: {
        client: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return {
            dispose: async () => {},
            plugins: {
              invokeRpc: async () => ({ ok: true, jobs: [makeJobSnapshot({ status: "running" })] }),
              observeRpc: () => {
                subsCreated += 1;
                return Object.assign(() => {}, {
                  ready: Promise.resolve(),
                  release: async () => {
                    subsReleased += 1;
                  },
                });
              },
            },
          } as unknown as SchedulerPaseoApi;
        },
      },
    } as unknown as SchedulerPaseoApi;

    const pool4a = new HostClientPool(fakePaseo4a);
    const tracker4a = new LocalJobTracker({
      stateDir: path.join(root, "4a"),
      paseo: fakePaseo4a,
      pool: pool4a,
      teardownSignal: td.signal,
      isStateLockHeld: () => true,
      waitForLockReady: () => Promise.resolve(),
      convergencePollMs: 60_000,
    });
    await tracker4a.readyPromise;

    await tracker4a.beginSubmit({
      submitId: "sub_dup_w1",
      serverId: "srv_same",
      hostLabel: "same",
      agentId: "ag_1",
      name: "j1",
      waitMode: "background",
    });
    await tracker4a.beginSubmit({
      submitId: "sub_dup_w2",
      serverId: "srv_same",
      hostLabel: "same",
      agentId: "ag_1",
      name: "j2",
      waitMode: "background",
    });
    await Promise.all([
      tracker4a.markSubmitted("sub_dup_w1", makeJobSnapshot({ jobId: "rjob_1", submitId: "sub_dup_w1", status: "running" })),
      tracker4a.markSubmitted("sub_dup_w2", makeJobSnapshot({ jobId: "rjob_2", submitId: "sub_dup_w2", status: "running" })),
    ]);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(subsCreated, 1, "concurrent markSubmitted on same host must create only 1 watch subscription");
    await tracker4a.dispose();
    await pool4a.dispose();
    assert.equal(subsReleased, 1, "dispose must release the single watch subscription with zero leaks");

    // 4B. 12 hosts (8 watched + 2 backoff overflow + 2 healthy overflow): healthy overflow hosts must be polled
    const polledCounts = new Map<string, number>();
    const fakePaseo4b = {
      hosts: {
        client: async (serverId: string) => {
          if (serverId === "srv_08" || serverId === "srv_09") {
            throw new Error("host offline");
          }
          return {
            dispose: async () => {},
            plugins: {
              invokeRpc: async (_p: string, method: string) => {
                if (method === "job.status") {
                  polledCounts.set(serverId, (polledCounts.get(serverId) ?? 0) + 1);
                  return { ok: true, jobs: [makeJobSnapshot({ status: "running" })] };
                }
                return { ok: true };
              },
              observeRpc: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }),
            },
          } as unknown as SchedulerPaseoApi;
        },
      },
    } as unknown as SchedulerPaseoApi;

    const pool4b = new HostClientPool(fakePaseo4b);
    const tracker4b = new LocalJobTracker({
      stateDir: path.join(root, "4b"),
      paseo: fakePaseo4b,
      pool: pool4b,
      teardownSignal: td.signal,
      isStateLockHeld: () => true,
      waitForLockReady: () => Promise.resolve(),
      convergencePollMs: 40,
    });
    await tracker4b.readyPromise;

    for (let i = 0; i < 12; i++) {
      const sid = `srv_${String(i).padStart(2, "0")}`;
      const subId = `sub_ov_${i}`;
      await tracker4b.beginSubmit({
        submitId: subId,
        serverId: sid,
        hostLabel: sid,
        agentId: "ag_1",
        name: `job-${i}`,
        waitMode: "short_wait",
      });
      await tracker4b.markSubmitted(
        subId,
        makeJobSnapshot({ jobId: `rjob_ov_${i}`, submitId: subId, status: "running" }),
      );
      await tracker4b.promoteToBackground(subId);
    }
    // Reset counts after initial confirmJobOnce calls, then let several overflow ticks fire
    await new Promise((r) => setTimeout(r, 60));
    polledCounts.set("srv_10", 0);
    polledCounts.set("srv_11", 0);
    await new Promise((r) => setTimeout(r, 220));
    assert.ok((polledCounts.get("srv_10") ?? 0) >= 1, "healthy overflow host srv_10 must not starve behind backoff hosts");
    assert.ok((polledCounts.get("srv_11") ?? 0) >= 1, "healthy overflow host srv_11 must not starve behind backoff hosts");
    await tracker4b.dispose();
    await pool4b.dispose();

    // 5. waitSeconds=0 + notifyOnCompletion=true with job.submit timeout -> job.fence returns terminal job:
    //    must return terminal output synchronously and send ZERO async notifications!
    const sentAsync: string[] = [];
    const terminalJob = makeJobSnapshot({
      jobId: "rjob_fast_fenced",
      submitId: "sub_placeholder",
      status: "succeeded",
      exitCode: 0,
    });
    const fakePaseo5 = {
      hosts: {
        list: async () => ({
          self: { serverId: "srv_local", label: "mac" },
          hosts: [{ serverId: "srv_fast", label: "fast-linux", status: "online" }],
        }),
        client: async () =>
          ({
            dispose: async () => {},
            plugins: {
              invokeRpc: async (_p: string, method: string, input: Record<string, unknown>) => {
                if (method === "runner.info") {
                  return {
                    ok: true,
                    info: {
                      protocolVersion: REMOTE_EXEC_PROTOCOL_VERSION,
                      pluginVersion: "0.1.0",
                      runnerStatus: "ready",
                      settingsStatus: "ready",
                      settingsError: null,
                    },
                  };
                }
                if (method === "job.submit") {
                  throw new Error("socket timed out");
                }
                if (method === "job.fence") {
                  return {
                    ok: true,
                    fenced: false,
                    job: { ...terminalJob, submitId: String(input.submitId) },
                  };
                }
                if (method === "job.logs") {
                  return { ok: true, content: "SYNC_OUTPUT_OK\n", truncated: false };
                }
                return { ok: true };
              },
              observeRpc: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }),
            },
          }) as unknown as SchedulerPaseoApi,
      },
      agents: {
        ref: () => ({
          send: async (prompt: string) => {
            sentAsync.push(prompt);
            return {};
          },
        }),
      },
    } as unknown as SchedulerPaseoApi;

    const pool5 = new HostClientPool(fakePaseo5);
    const tracker5 = new LocalJobTracker({
      stateDir: path.join(root, "5"),
      paseo: fakePaseo5,
      pool: pool5,
      teardownSignal: td.signal,
      daemonReady: Promise.resolve(),
      isStateLockHeld: () => true,
      waitForLockReady: () => Promise.resolve(),
      convergencePollMs: 60_000,
    });
    await tracker5.readyPromise;
    const tools5 = createRemoteExecTools({
      paseo: fakePaseo5,
      pool: pool5,
      tracker: tracker5,
      isStateLockHeld: () => true,
    });
    const runTool5 = tools5.find((t) => t.name === "remote_run")!;
    const res5 = await runTool5.execute(
      {
        host: "srv_fast",
        command: "echo SYNC_OUTPUT_OK",
        sync: "none",
        cwd: "/tmp",
        waitSeconds: 0,
        notifyOnCompletion: true,
      },
      {
        agent: { id: "ag_caller", cwd: "/tmp" } as never,
        paseo: fakePaseo5 as never,
        signal: new AbortController().signal,
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(res5.isError, false);
    assert.match(res5.text ?? "", /SYNC_OUTPUT_OK/);
    assert.equal(sentAsync.length, 0, "synchronous terminal return after fence must send ZERO async notifications");

    await tracker5.dispose();
    await pool5.dispose();
  } finally {
    td.abort();
    await rm(root, { recursive: true, force: true });
  }
});
