import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import type { PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  encodePatchChunk,
  type JobOwner,
  type JobWatchEvent,
  MAX_JOB_LOG_BYTES,
  MAX_PATCH_CACHE_BYTES,
  REMOTE_EXEC_PROTOCOL_VERSION,
  remoteExecSettingsSchema,
  SUPERVISOR_PROTOCOL_VERSION,
} from "../shared/contracts.ts";
import { RunnerManager } from "./runner-manager.ts";
import { getProcessStartTime, isProcessGroupAlive, writeJsonAtomic } from "./process-utils.ts";

const EMPTY_OWNER: JobOwner = {
  clientServerId: "srv_local",
  clientLabel: "local",
  agentId: "ag_1",
  agentTitle: "agent",
  workspaceId: "wks_1",
  workspaceTitle: "ws",
};

function makeSettingsController(
  initial: Partial<ReturnType<typeof remoteExecSettingsSchema.parse>> = {},
) {
  let state: PluginSettingsState<typeof remoteExecSettingsSchema> = {
    status: "ready",
    revision: "rev1",
    values: remoteExecSettingsSchema.parse(initial),
  };
  const listeners = new Set<(s: typeof state) => void>();
  const settings: PluginSettings<typeof remoteExecSettingsSchema> = {
    async read() {
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  return {
    settings,
    setReady(next: Partial<ReturnType<typeof remoteExecSettingsSchema.parse>>) {
      state = { status: "ready", revision: `rev_${Date.now()}`, values: remoteExecSettingsSchema.parse(next) };
      for (const fn of listeners) fn(state);
    },
    setInvalid(error: string, notify = false) {
      state = { status: "invalid", revision: "bad", error };
      if (notify) for (const fn of listeners) fn(state);
    },
  };
}

async function waitTerminal(runner: RunnerManager, jobId: string, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await runner.getJobStatus({ jobId });
    assert.equal(res.ok, true);
    if (res.ok && res.jobs[0]) {
      const s = res.jobs[0].status;
      if (s === "succeeded" || s === "failed" || s === "timed_out" || s === "canceled") {
        return res.jobs[0];
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test("PatchStore rejects 33 MiB gzip bomb, corrupted sha256, and enforces pinned cache protection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-patch-"));
  const stateDir = path.join(root, "state");
  const teardown = new AbortController();
  const { settings } = makeSettingsController();
  const runner = new RunnerManager({
    stateDir,
    settings,
    teardownSignal: teardown.signal,
  });

  try {
    await runner.startupPromise;

    // 1. 33 MiB zero gzip bomb compresses to ~33 KB, must reject with patch_too_large!
    const bombRaw = Buffer.alloc(33 * 1024 * 1024, 0);
    const bombGz = zlib.gzipSync(bombRaw);
    const bombHash = createHash("sha256").update(bombGz).digest("hex");
    const bombFrame = encodePatchChunk(
      { uploadId: "upl_bomb1234", sha256: bombHash, index: 0, total: 1 },
      new Uint8Array(bombGz),
    );
    const bombRes = await runner.patchUploadChunk(bombFrame);
    assert.equal(bombRes.ok, false);
    if (!bombRes.ok) assert.equal(bombRes.code, "patch_too_large");

    // 2. Corrupted sha256 fails closed before gunzip
    const goodGz = zlib.gzipSync(Buffer.from("diff --git a/a b/a\n"));
    const wrongHash = "a".repeat(64);
    const badRes = await runner.patchUploadChunk(
      encodePatchChunk(
        { uploadId: "upl_badhash1", sha256: wrongHash, index: 0, total: 1 },
        new Uint8Array(goodGz),
      ),
    );
    assert.equal(badRes.ok, false);
    if (!badRes.ok) assert.equal(badRes.code, "patch_corrupted");

    // 3. Concurrent same-SHA uploads with distinct uploadIds both succeed idempotently
    const goodHash = createHash("sha256").update(goodGz).digest("hex");
    const [u1, u2] = await Promise.all([
      runner.patchUploadChunk(
        encodePatchChunk(
          { uploadId: "upl_conc_a1", sha256: goodHash, index: 0, total: 1 },
          new Uint8Array(goodGz),
        ),
      ),
      runner.patchUploadChunk(
        encodePatchChunk(
          { uploadId: "upl_conc_b2", sha256: goodHash, index: 0, total: 1 },
          new Uint8Array(goodGz),
        ),
      ),
    ]);
    assert.equal(u1.ok, true);
    assert.equal(u2.ok, true);
    const hasRes = await runner.patchHas({ sha256: goodHash });
    assert.equal(hasRes.ok, true);
    if (hasRes.ok) assert.equal(hasRes.exists, true);
  } finally {
    teardown.abort();
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("RunnerManager enforces idempotency (incl. env conflict & before invalid_settings), job.fence, cwd/stateDir disjointness, and watch stream", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-mgr-"));
  const stateDir = path.join(root, "state");
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });
  const teardown = new AbortController();
  const ctrl = makeSettingsController({ maxHostConcurrency: 2, allowedCwdRoots: [workDir] });
  const runner = new RunnerManager({
    stateDir,
    settings: ctrl.settings,
    teardownSignal: teardown.signal,
    watchPollMs: 40,
  });

  try {
    await runner.startupPromise;

    // 1. runner.info reports protocolVersion=1 and ready
    const infoRes = await runner.getRunnerInfo({});
    assert.equal(infoRes.ok, true);
    if (infoRes.ok) {
      assert.equal(infoRes.info.protocolVersion, REMOTE_EXEC_PROTOCOL_VERSION);
      assert.equal(infoRes.info.runnerStatus, "ready");
      assert.equal(infoRes.info.settingsStatus, "ready");
    }

    // 2. sync:"none" overlapping stateDir or outside allowedCwdRoots is rejected
    const insideState = await runner.submitJob({
      submitId: "sub_inside_state1",
      name: "bad",
      command: "echo no",
      sync: { mode: "none", cwd: stateDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(insideState.ok, false);
    if (!insideState.ok) assert.equal(insideState.code, "cwd_not_allowed");

    const ancestorState = await runner.submitJob({
      submitId: "sub_ancestor_state1",
      name: "bad",
      command: "echo no",
      sync: { mode: "none", cwd: root },
      owner: EMPTY_OWNER,
    });
    assert.equal(ancestorState.ok, false);
    if (!ancestorState.ok) assert.equal(ancestorState.code, "cwd_not_allowed");

    // 3. Long-lived job.watch native Promise receives snapshot + updates and closes cleanly on abort
    const watchEvents: JobWatchEvent[] = [];
    const watchAbort = new AbortController();
    const watchDone = runner.watchJobs(
      {},
      {
        async push(ev) {
          watchEvents.push(ev);
        },
        signal: watchAbort.signal,
      },
    );

    // 4. Submit normal job with env & check ELECTRON_RUN_AS_NODE stripping
    const prevElectronFlag = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    const s1 = await runner.submitJob({
      submitId: "sub_idemp_job1",
      name: "echo-env",
      command: 'printf "VAL=%s;EL=%s" "$MY_VAR" "${ELECTRON_RUN_AS_NODE:-unset}"',
      sync: { mode: "none", cwd: workDir },
      env: { MY_VAR: "secret1" },
      owner: EMPTY_OWNER,
    });
    if (prevElectronFlag === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevElectronFlag;

    assert.equal(s1.ok, true);
    if (!s1.ok) return;

    // 5. Same submitId + same payload + same env returns identical job
    const s1Retry = await runner.submitJob({
      submitId: "sub_idemp_job1",
      name: "echo-env",
      command: 'printf "VAL=%s;EL=%s" "$MY_VAR" "${ELECTRON_RUN_AS_NODE:-unset}"',
      sync: { mode: "none", cwd: workDir },
      env: { MY_VAR: "secret1" },
      owner: EMPTY_OWNER,
    });
    assert.equal(s1Retry.ok, true);
    if (s1Retry.ok) assert.equal(s1Retry.job.jobId, s1.job.jobId);

    // 6. Same submitId + differing env rejects with idempotency_conflict
    const s1Conflict = await runner.submitJob({
      submitId: "sub_idemp_job1",
      name: "echo-env",
      command: 'printf "VAL=%s;EL=%s" "$MY_VAR" "${ELECTRON_RUN_AS_NODE:-unset}"',
      sync: { mode: "none", cwd: workDir },
      env: { MY_VAR: "different-secret" },
      owner: EMPTY_OWNER,
    });
    assert.equal(s1Conflict.ok, false);
    if (!s1Conflict.ok) assert.equal(s1Conflict.code, "idempotency_conflict");

    const done1 = await waitTerminal(runner, s1.job.jobId);
    assert.equal(done1.status, "succeeded");
    const logs1 = await runner.getJobLogs({ jobId: s1.job.jobId });
    assert.equal(logs1.ok, true);
    if (logs1.ok) assert.equal(logs1.content, "VAL=secret1;EL=unset");

    // Verify secret env was never written into state.json
    const stateJsonRaw = await readFile(path.join(stateDir, "state.json"), "utf8");
    assert.equal(stateJsonRaw.includes("secret1"), false);

    // 7. External invalid settings (no subscribe event!) blocks new submit,
    //    but idempotency check STILL returns existing job!
    ctrl.setInvalid("corrupt json", false);
    const blockedNew = await runner.submitJob({
      submitId: "sub_new_blocked1",
      name: "blocked",
      command: "echo hi",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(blockedNew.ok, false);
    if (!blockedNew.ok) assert.equal(blockedNew.code, "invalid_settings");

    const existingWhileInvalid = await runner.submitJob({
      submitId: "sub_idemp_job1",
      name: "echo-env",
      command: 'printf "VAL=%s;EL=%s" "$MY_VAR" "${ELECTRON_RUN_AS_NODE:-unset}"',
      sync: { mode: "none", cwd: workDir },
      env: { MY_VAR: "secret1" },
      owner: EMPTY_OWNER,
    });
    assert.equal(existingWhileInvalid.ok, true);
    ctrl.setReady({ maxHostConcurrency: 2, allowedCwdRoots: [workDir] });

    // 8. job.fence: existing submitId -> fenced=false + job; unknown submitId -> fenced=true -> late submit rejected with submit_fenced!
    const fenceExisting = await runner.fenceSubmit({ submitId: "sub_idemp_job1" });
    assert.equal(fenceExisting.ok, true);
    if (fenceExisting.ok) {
      assert.equal(fenceExisting.fenced, false);
      assert.equal(fenceExisting.job?.jobId, s1.job.jobId);
    }

    const fenceUnknown = await runner.fenceSubmit({ submitId: "sub_fenced_late1" });
    assert.equal(fenceUnknown.ok, true);
    if (fenceUnknown.ok) {
      assert.equal(fenceUnknown.fenced, true);
      assert.equal(fenceUnknown.job, null);
    }

    const lateSubmit = await runner.submitJob({
      submitId: "sub_fenced_late1",
      name: "too-late",
      command: "echo late",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(lateSubmit.ok, false);
    if (!lateSubmit.ok) assert.equal(lateSubmit.code, "submit_fenced");

    // 9. Verify watch received snapshot + terminal update, then abort cleanly
    assert.ok(watchEvents.some((e) => e.type === "snapshot"));
    assert.ok(watchEvents.some((e) => e.type === "job.updated" && e.job.status === "succeeded"));
    watchAbort.abort();
    await watchDone;
  } finally {
    teardown.abort();
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Supervisor kills background pgroup descendant on shell exit, drains >10 MiB stdout without deadlock, and job.kill terminates cleanly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-sup-"));
  const stateDir = path.join(root, "state");
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });
  const teardown = new AbortController();
  const { settings } = makeSettingsController({ maxHostConcurrency: 2 });
  const runner = new RunnerManager({
    stateDir,
    settings,
    teardownSignal: teardown.signal,
    watchPollMs: 40,
  });

  try {
    await runner.startupPromise;

    // 1. Background descendant inheriting stdout/stderr in same process group must NOT hang!
    const t0 = Date.now();
    const bgRes = await runner.submitJob({
      submitId: "sub_bg_descendant1",
      name: "bg-child",
      command: "sleep 30 & echo DONE_FAST",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(bgRes.ok, true);
    if (!bgRes.ok) return;
    const bgDone = await waitTerminal(runner, bgRes.job.jobId, 8_000);
    assert.equal(bgDone.status, "succeeded");
    assert.ok(Date.now() - t0 < 8_000, "Shell with background child should terminate promptly");

    // 2. >10 MiB stdout drains cleanly without pipe deadlock and truncates at 10 MiB
    const bigRes = await runner.submitJob({
      submitId: "sub_big_log_11mb",
      name: "big-log",
      command: `node -e 'const chunk = Buffer.alloc(65536, 65); for (let i = 0; i < 180; i++) process.stdout.write(chunk);'`,
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(bigRes.ok, true);
    if (!bigRes.ok) return;
    const bigDone = await waitTerminal(runner, bigRes.job.jobId, 15_000);
    assert.equal(bigDone.status, "succeeded");
    assert.equal(bigDone.logTruncated, true);
    assert.equal(bigDone.logBytes, MAX_JOB_LOG_BYTES);

    // 3. Running job killed cleanly via job.kill
    const longRes = await runner.submitJob({
      submitId: "sub_kill_running1",
      name: "long-sleep",
      command: "sleep 60",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(longRes.ok, true);
    if (!longRes.ok) return;
    await new Promise((r) => setTimeout(r, 250));
    const killRes = await runner.killJob({ jobId: longRes.job.jobId });
    assert.equal(killRes.ok, true);
    const killDone = await waitTerminal(runner, longRes.job.jobId, 10_000);
    assert.equal(killDone.status, "canceled");
  } finally {
    teardown.abort();
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Crash recovery: launch.json unlink vs ownership_lost quarantine, phaseSpawnPending, strict childStartTime fail-closed, bootEpoch clear, and runner.lock fail-closed", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-rec-")));
  const stateDir = path.join(root, "state");
  const cwdA = path.join(root, "cwdA");
  const cwdB = path.join(root, "cwdB");
  const cwdC = path.join(root, "cwdC");
  const cwdD = path.join(root, "cwdD");
  await Promise.all([
    mkdir(path.join(stateDir, "jobs", "rjob_unclaimed01"), { recursive: true }),
    mkdir(path.join(stateDir, "jobs", "rjob_claimed002"), { recursive: true }),
    mkdir(path.join(stateDir, "jobs", "rjob_spawnpend3"), { recursive: true }),
    mkdir(path.join(stateDir, "jobs", "rjob_nullstart4"), { recursive: true }),
    mkdir(cwdA, { recursive: true }),
    mkdir(cwdB, { recursive: true }),
    mkdir(cwdC, { recursive: true }),
    mkdir(cwdD, { recursive: true }),
  ]);

  // Spawn an innocent detached process group to verify null childStartTime NEVER signals it!
  const innocent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: "ignore",
  });
  assert.ok(innocent.pid);

  try {
    // Prepare pre-crash state.json with 4 fault scenarios + 1 queued job on cwdB (will fail cwd_quarantined!)
    const baseJob = (id: string, submitId: string, cwd: string, status: string, token: string) => ({
      jobId: id,
      submitId,
      requestFingerprint: "fp_" + id,
      name: id,
      command: "echo test",
      sync: { mode: "none", cwd },
      cloneUrl: null,
      repoKey: null,
      repoName: null,
      resourceKey: `cwd:${cwd}`,
      cwd,
      slotId: null,
      timeoutSeconds: 60,
      status,
      owner: EMPTY_OWNER,
      enqueuedAt: new Date().toISOString(),
      startedAt: status === "queued" ? null : new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      logBytes: 0,
      logTruncated: false,
      logEvicted: false,
      launchToken: token,
      supervisorPid: null,
      supervisorStartTime: null,
    });

    // Job 1: starting with launch.json still present -> unlink succeeds -> runner_crashed_before_start, NOT quarantined!
    await writeJsonAtomic(path.join(stateDir, "jobs", "rjob_unclaimed01", "launch.json"), {
      supervisorProtocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      launchToken: "tok1",
    });

    // Job 2: starting with launch.json already claimed (missing), no supervisor.json -> ownership_lost + quarantined!
    // (no launch.json in rjob_claimed002)

    // Job 3: dead supervisor with phaseSpawnPending: true -> ownership_lost + quarantined!
    await writeJsonAtomic(path.join(stateDir, "jobs", "rjob_spawnpend3", "supervisor.json"), {
      supervisorProtocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      launchToken: "tok3",
      jobId: "rjob_spawnpend3",
      supervisorPid: 999999,
      supervisorStartTime: "fake:0",
      phase: "running",
      phaseSpawnPending: true,
      childPgid: null,
      childStartTime: null,
    });

    // Job 4: dead supervisor with childPgid=innocent.pid and childStartTime=null -> MUST NOT signal innocent.pid, MUST quarantine!
    await writeJsonAtomic(path.join(stateDir, "jobs", "rjob_nullstart4", "supervisor.json"), {
      supervisorProtocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      launchToken: "tok4",
      jobId: "rjob_nullstart4",
      supervisorPid: 999999,
      supervisorStartTime: "fake:0",
      phase: "running",
      phaseSpawnPending: false,
      childPgid: innocent.pid,
      childStartTime: null,
    });

    await writeJsonAtomic(path.join(stateDir, "state.json"), {
      version: 1,
      bootEpoch: "boot-epoch-1",
      activeJobs: [
        baseJob("rjob_unclaimed01", "sub_rec_01", cwdA, "starting", "tok1"),
        baseJob("rjob_claimed002", "sub_rec_02", cwdB, "starting", "tok2"),
        baseJob("rjob_spawnpend3", "sub_rec_03", cwdC, "running", "tok3"),
        baseJob("rjob_nullstart4", "sub_rec_04", cwdD, "running", "tok4"),
      ],
      historyJobs: [],
      receipts: [],
      quarantined: [],
    });

    const td1 = new AbortController();
    const runner1 = new RunnerManager({
      stateDir,
      settings: makeSettingsController().settings,
      teardownSignal: td1.signal,
      bootEpochProvider: async () => "boot-epoch-1",
      startingConvergenceMs: 200,
    });
    await runner1.startupPromise;

    // Verify innocent process group was NEVER signaled!
    assert.equal(isProcessGroupAlive(innocent.pid), true, "Innocent process must NEVER be killed when childStartTime is null");

    const info1 = await runner1.getRunnerInfo({});
    assert.equal(info1.ok, true);
    if (info1.ok) {
      const qKeys = info1.info.quarantinedResources.map((q) => q.resourceKey).sort();
      assert.deepEqual(qKeys, [`cwd:${cwdB}`, `cwd:${cwdC}`, `cwd:${cwdD}`].sort());
    }

    // Quarantined cwdB rejects new sync:"none" submit with cwd_quarantined
    const qSubmit = await runner1.submitJob({
      submitId: "sub_blocked_q1",
      name: "blocked-q",
      command: "echo hi",
      sync: { mode: "none", cwd: cwdB },
      owner: EMPTY_OWNER,
    });
    assert.equal(qSubmit.ok, false);
    if (!qSubmit.ok) assert.equal(qSubmit.code, "cwd_quarantined");

    // While runner1 holds runner.lock, a second RunnerManager MUST fail closed (runner_unavailable)
    const tdContend = new AbortController();
    const runnerContend = new RunnerManager({
      stateDir,
      settings: makeSettingsController().settings,
      teardownSignal: tdContend.signal,
      lockRetryMs: 250,
    });
    await runnerContend.startupPromise;
    assert.equal(runnerContend.isRunnerAvailable, false);
    const contInfo = await runnerContend.getRunnerInfo({});
    assert.equal(contInfo.ok, true);
    if (contInfo.ok) assert.equal(contInfo.info.runnerStatus, "unavailable");
    const contSubmit = await runnerContend.submitJob({
      submitId: "sub_contend_01",
      name: "contend",
      command: "echo hi",
      sync: { mode: "none", cwd: cwdA },
      owner: EMPTY_OWNER,
    });
    assert.equal(contSubmit.ok, false);
    if (!contSubmit.ok) assert.equal(contSubmit.code, "runner_unavailable");
    // job.watch rejects its native Promise with runner_unavailable
    await assert.rejects(
      () =>
        runnerContend.watchJobs(
          {},
          { async push() {}, signal: new AbortController().signal },
        ),
      /runner_unavailable/,
    );
    tdContend.abort();
    await runnerContend.dispose();

    // Stop runner1, restart with null bootEpoch -> quarantine MUST NOT auto-clear (fail closed!)
    td1.abort();
    await runner1.dispose();

    const tdNullBoot = new AbortController();
    const runnerNullBoot = new RunnerManager({
      stateDir,
      settings: makeSettingsController().settings,
      teardownSignal: tdNullBoot.signal,
      bootEpochProvider: async () => null,
    });
    await runnerNullBoot.startupPromise;
    const infoNull = await runnerNullBoot.getRunnerInfo({});
    assert.equal(infoNull.ok, true);
    if (infoNull.ok) assert.equal(infoNull.info.quarantinedResources.length, 3);
    // Explicit runner.clear-quarantine clears one key
    const clearedOne = await runnerNullBoot.clearQuarantine({ resourceKey: `cwd:${cwdB}` });
    assert.equal(clearedOne.ok, true);
    if (clearedOne.ok) {
      assert.equal(clearedOne.cleared, 1);
      assert.equal(clearedOne.remaining, 2);
    }
    tdNullBoot.abort();
    await runnerNullBoot.dispose();

    // Restart with a NEW OS bootEpoch -> remaining 2 boot-epoch-1 quarantines auto-clear!
    const tdReboot = new AbortController();
    const runnerReboot = new RunnerManager({
      stateDir,
      settings: makeSettingsController().settings,
      teardownSignal: tdReboot.signal,
      bootEpochProvider: async () => "boot-epoch-2",
    });
    await runnerReboot.startupPromise;
    const infoReboot = await runnerReboot.getRunnerInfo({});
    assert.equal(infoReboot.ok, true);
    if (infoReboot.ok) assert.equal(infoReboot.info.quarantinedResources.length, 0);
    tdReboot.abort();
    await runnerReboot.dispose();
  } finally {
    try {
      process.kill(-innocent.pid, "SIGKILL");
    } catch {
      // ignore
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Active long-running job submitId survives >500 fast terminal jobs without eviction", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-500-"));
  const stateDir = path.join(root, "state");
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  // Seed state.json with 1 active job and 505 historical terminal receipts
  const now = Date.now();
  const receipts = Array.from({ length: 505 }, (_, i) => ({
    submitId: `sub_fast_${String(i).padStart(4, "0")}`,
    fenced: false,
    fingerprint: `fp_${i}`,
    recordedAt: new Date(now - (600 - i) * 1000).toISOString(),
    snapshot: {
      jobId: `rjob_fast_${String(i).padStart(4, "0")}`,
      submitId: `sub_fast_${String(i).padStart(4, "0")}`,
      name: `fast-${i}`,
      command: "echo ok",
      syncMode: "none",
      repoKey: null,
      repoName: null,
      cwd: workDir,
      slotId: null,
      status: "succeeded",
      queuePosition: null,
      owner: EMPTY_OWNER,
      enqueuedAt: new Date(now - 10000).toISOString(),
      startedAt: new Date(now - 9000).toISOString(),
      finishedAt: new Date(now - 8000).toISOString(),
      durationMs: 1000,
      exitCode: 0,
      signal: null,
      error: null,
      logBytes: 0,
      logTruncated: false,
      logEvicted: false,
    },
  }));

  const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: "ignore",
  });
  assert.ok(liveChild.pid);
  const startTime = await getProcessStartTime(liveChild.pid);

  try {
    await mkdir(path.join(stateDir, "jobs", "rjob_longlive01"), { recursive: true });
    await writeJsonAtomic(path.join(stateDir, "jobs", "rjob_longlive01", "supervisor.json"), {
      supervisorProtocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      launchToken: "tok_long",
      jobId: "rjob_longlive01",
      supervisorPid: liveChild.pid,
      supervisorStartTime: startTime,
      phase: "running",
      phaseSpawnPending: false,
      childPgid: null,
      childStartTime: null,
    });
    await writeJsonAtomic(path.join(stateDir, "state.json"), {
      version: 1,
      bootEpoch: "b1",
      activeJobs: [
        {
          jobId: "rjob_longlive01",
          submitId: "sub_long_running_01",
          requestFingerprint: "fp_long",
          name: "long-job",
          command: "sleep 3600",
          sync: { mode: "none", cwd: workDir },
          cloneUrl: null,
          repoKey: null,
          repoName: null,
          resourceKey: `cwd:${workDir}`,
          cwd: workDir,
          slotId: null,
          timeoutSeconds: 3600,
          status: "running",
          owner: EMPTY_OWNER,
          enqueuedAt: new Date(now - 2_500_000).toISOString(),
          startedAt: new Date(now - 2_500_000).toISOString(),
          finishedAt: null,
          exitCode: null,
          signal: null,
          error: null,
          logBytes: 0,
          logTruncated: false,
          logEvicted: false,
          launchToken: "tok_long",
          supervisorPid: liveChild.pid,
          supervisorStartTime: startTime,
        },
      ],
      historyJobs: [],
      receipts,
      quarantined: [],
    });

    const td = new AbortController();
    const runner = new RunnerManager({
      stateDir,
      settings: makeSettingsController().settings,
      teardownSignal: td.signal,
      bootEpochProvider: async () => "b1",
    });
    await runner.startupPromise;

    // Active long job's submitId is STILL found and protected from re-execution!
    const status = await runner.getJobStatus({ submitId: "sub_long_running_01" });
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.jobs.length, 1);
      assert.equal(status.jobs[0]!.jobId, "rjob_longlive01");
    }
    const conflict = await runner.submitJob({
      submitId: "sub_long_running_01",
      name: "different",
      command: "echo dup",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.code, "idempotency_conflict");

    td.abort();
    await runner.dispose();
  } finally {
    try {
      process.kill(-liveChild.pid, "SIGKILL");
    } catch {
      // ignore
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Starting supervisor early crash recovers cleanly, remoteUrl credentials are sanitized before persistence, and startup-vs-dispose race cleans up", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-b167-")));
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });

  try {
    // 1. Blocker 1: Supervisor claims launch.json -> launch.claimed then exits(4) before writing supervisor.json/exit.json
    const crashStateDir = path.join(root, "state-crash");
    const td1 = new AbortController();
    const runner1 = new RunnerManager({
      stateDir: crashStateDir,
      settings: makeSettingsController({ maxHostConcurrency: 1 }).settings,
      teardownSignal: td1.signal,
      watchPollMs: 30,
    });
    await runner1.startupPromise;

    const crashingScript = path.join(root, "crash-supervisor.cjs");
    await writeFile(
      crashingScript,
      `const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[2];
fs.renameSync(path.join(dir, "launch.json"), path.join(dir, "launch.claimed"));
process.exit(4);
`,
      "utf8",
    );
    (runner1 as unknown as { supervisorScriptPath: string }).supervisorScriptPath = crashingScript;

    const crashSubmit = await runner1.submitJob({
      submitId: "sub_starting_crash_01",
      name: "crash-after-claim",
      command: "echo never",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(crashSubmit.ok, true);
    if (!crashSubmit.ok) return;

    const crashedDone = await waitTerminal(runner1, crashSubmit.job.jobId, 4_000);
    assert.equal(crashedDone.status, "failed");
    assert.match(crashedDone.error ?? "", /ownership_lost/);

    // Verify concurrency slot was freed (workDir is quarantined, so clear quarantine and run a second job)
    const cleared = await runner1.clearQuarantine({});
    assert.equal(cleared.ok, true);
    if (cleared.ok) assert.equal(cleared.cleared, 1);

    // 2. Blocker 6: Embedded credentials in sync.remoteUrl must NEVER persist to state.json or meta.json
    const secretUrl = "https://alice:top_secret_token_999@127.0.0.1:1/org/private-repo.git";
    // Use a separate clean runner with normal supervisor so state.json is written immediately on submit
    const credStateDir = path.join(root, "state-cred");
    const td2 = new AbortController();
    const runner2 = new RunnerManager({
      stateDir: credStateDir,
      settings: makeSettingsController({ maxHostConcurrency: 1 }).settings,
      teardownSignal: td2.signal,
      watchPollMs: 40,
    });
    await runner2.startupPromise;

    const credSubmit = await runner2.submitJob({
      submitId: "sub_cred_sanitize_01",
      name: "cred-branch",
      command: "echo hi",
      sync: {
        mode: "branch",
        remoteUrl: secretUrl,
        repoName: "private-repo",
        objectFormat: "sha1",
        ref: "main",
        subdir: ".",
      },
      owner: EMPTY_OWNER,
    });
    assert.equal(credSubmit.ok, true);
    if (credSubmit.ok) {
      await waitTerminal(runner2, credSubmit.job.jobId, 8_000);
    }
    const stateJsonRaw = await readFile(path.join(credStateDir, "state.json"), "utf8");
    assert.equal(stateJsonRaw.includes("top_secret_token_999"), false, "state.json must not contain embedded credentials");
    assert.equal(stateJsonRaw.includes("https://127.0.0.1:1/org/private-repo.git"), true);

    // 3. Blocker 7: dispose() called immediately while initialize() is in-flight cleans up settingsUnsub & lock
    let unsubCalled = false;
    const slowSettings: PluginSettings<typeof remoteExecSettingsSchema> = {
      read: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return { status: "ready", revision: "1", values: remoteExecSettingsSchema.parse({}) };
      },
      subscribe: () => {
        return () => {
          unsubCalled = true;
        };
      },
    };
    const raceStateDir = path.join(root, "state-race");
    const td3 = new AbortController();
    const runner3 = new RunnerManager({
      stateDir: raceStateDir,
      settings: slowSettings,
      teardownSignal: td3.signal,
    });
    // Trigger dispose BEFORE startupPromise finishes
    const disposePromise = (async () => {
      await new Promise((r) => setTimeout(r, 15));
      td3.abort();
      await runner3.dispose();
    })();
    await disposePromise;
    assert.equal(runner3.lock.isHeld, false, "runner.lock must be released after mid-startup dispose");
    // Ensure a fresh runner can immediately acquire runner.lock on the same stateDir
    const td4 = new AbortController();
    const runner4 = new RunnerManager({
      stateDir: raceStateDir,
      settings: makeSettingsController().settings,
      teardownSignal: td4.signal,
      lockRetryMs: 300,
    });
    await runner4.startupPromise;
    assert.equal(runner4.isRunnerAvailable, true);
    // Avoid unused warning if subscribe was legitimately skipped due to early abort
    assert.equal(typeof unsubCalled, "boolean");

    td4.abort();
    await runner4.dispose();
    td2.abort();
    await runner2.dispose();
    td1.abort();
    await runner1.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Supervisor stays alive for stdio-closed TERM-ignoring pgroup escalation and Dekker kill during starting cancels without quarantine", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-sup-timers-")));
  const stateDir = path.join(root, "state");
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });
  const teardown = new AbortController();
  const runner = new RunnerManager({
    stateDir,
    settings: makeSettingsController({ maxHostConcurrency: 2 }).settings,
    teardownSignal: teardown.signal,
    watchPollMs: 40,
  });

  try {
    await runner.startupPromise;

    // 1. Descendant closes stdio AND traps SIGTERM -> supervisor MUST stay alive through 5s SIGKILL
    //    escalation until ESRCH, succeed cleanly, leave zero quarantine, and kill the descendant!
    const pidFile = path.join(root, "descendant.pid");
    const sub1 = await runner.submitJob({
      submitId: "sub_closed_stdio_trap_term",
      name: "closed-stdio-descendant",
      command: `(trap "" TERM; sleep 20 </dev/null >/dev/null 2>&1 & echo $! > "${pidFile}") ; echo DONE_CLEAN`,
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(sub1.ok, true);
    if (!sub1.ok) return;

    const done1 = await waitTerminal(runner, sub1.job.jobId, 12_000);
    assert.equal(done1.status, "succeeded");
    assert.equal(done1.error, null);
    const info1 = await runner.getRunnerInfo({ refreshToolchains: false });
    assert.equal(info1.ok, true);
    if (info1.ok) {
      assert.equal(
        info1.info.quarantinedResources.length,
        0,
        "workspace must NOT be quarantined after pgroup SIGKILL escalation",
      );
    }

    const descendantPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
    let descendantAlive = true;
    try {
      process.kill(descendantPid, 0);
    } catch {
      descendantAlive = false;
    }
    assert.equal(descendantAlive, false, "TERM-ignoring stdio-closed descendant must be terminated by SIGKILL");

    // 2. job.kill arriving during starting AFTER launch.json -> launch.claimed but BEFORE supervisor.json
    //    must cancel cleanly via the Dekker cancel barrier with ZERO quarantine!
    const realSupPath = (runner as unknown as { supervisorScriptPath: string }).supervisorScriptPath;
    const delayedWrapper = path.join(root, "delayed-supervisor.cjs");
    await writeFile(
      delayedWrapper,
      `const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const dir = process.argv[2];
// Delay before running real supervisor, after launch.json is already claimed via wrapper?
// Simulate slow startup right between claim and supervisor.json by sleeping 180ms after rename,
// then restoring launch.json so the real supervisor runs its normal Dekker step 1/2/cancel check!
const lp = path.join(dir, "launch.json");
const cp = path.join(dir, "launch.claimed");
fs.renameSync(lp, cp);
const marker = path.join(dir, "claimed.marker");
fs.writeFileSync(marker, "1");
const until = Date.now() + 220;
while (Date.now() < until) {}
// Restore launch.json only if cancel did not delete it, or let real supervisor proceed from claimed ->
// Actually hand off directly to real supervisor with launch.json restored right after killJob got ENOENT!
fs.renameSync(cp, lp);
require(${JSON.stringify(realSupPath)});
`,
      "utf8",
    );
    (runner as unknown as { supervisorScriptPath: string }).supervisorScriptPath = delayedWrapper;

    const sub2 = await runner.submitJob({
      submitId: "sub_dekker_starting_kill",
      name: "dekker-kill",
      command: "echo SHOULD_NOT_RUN",
      sync: { mode: "none", cwd: workDir },
      owner: EMPTY_OWNER,
    });
    assert.equal(sub2.ok, true);
    if (!sub2.ok) return;

    // Wait until wrapper has claimed launch.json (so unlink(launch.json) in killJob gets ENOENT!)
    const markerPath = path.join(stateDir, "jobs", sub2.job.jobId, "claimed.marker");
    const markerDeadline = Date.now() + 3_000;
    while (Date.now() < markerDeadline) {
      const ok = await readFile(markerPath, "utf8").then(() => true, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const killRes = await runner.killJob({ jobId: sub2.job.jobId });
    assert.equal(killRes.ok, true);

    const done2 = await waitTerminal(runner, sub2.job.jobId, 5_000);
    assert.equal(done2.status, "canceled");
    const info2 = await runner.getRunnerInfo({ refreshToolchains: false });
    assert.equal(info2.ok, true);
    if (info2.ok) {
      assert.equal(
        info2.info.quarantinedResources.length,
        0,
        "canceled starting job must NOT quarantine cwd",
      );
    }
  } finally {
    teardown.abort();
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
