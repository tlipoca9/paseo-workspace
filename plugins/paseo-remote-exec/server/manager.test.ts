import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";

const execFileAsync = promisify(execFile);
import {
  isTerminalJobStatus,
  MAX_JOB_LOG_BYTES,
  remoteExecSettingsSchema,
  type HostConfig,
  type RemoteExecSettings,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import { bindRemoteExecActivities } from "./activity-sync.ts";
import {
  isLocalPidAlive,
  isLocalProcessAliveWithIdentity,
  readLocalProcessStartTimeSync,
} from "./driver-script.ts";
import { RemoteExecManager, type NotificationPaseoApi } from "./manager.ts";
import { MarkerLineScanner } from "./remote-scripts.ts";
import { SSH_TAR_BOOTSTRAP_CMD, type SshSpawnOptions, type SshTransport } from "./ssh-transport.ts";
import { buildUstarTar } from "./tar.ts";
import { createRemoteExecTools } from "./tools.ts";

function makeLocalShTransport(onSpawn?: (host: HostConfig, opts: SshSpawnOptions) => ChildProcess | null): SshTransport {
  return {
    spawnRemote(host: HostConfig, opts: SshSpawnOptions): ChildProcess {
      if (onSpawn) {
        const custom = onSpawn(host, opts);
        if (custom) return custom;
      }
      const tar = buildUstarTar(opts.tarEntries);
      const child = spawn("/bin/sh", ["-c", SSH_TAR_BOOTSTRAP_CMD], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(tar);
      return child;
    },
  };
}

function makeSettingsController(initial: Partial<RemoteExecSettings>) {
  let state: PluginSettingsState<typeof remoteExecSettingsSchema> = {
    status: "ready",
    revision: "1",
    values: remoteExecSettingsSchema.parse(initial),
  };
  const listeners = new Set<(s: PluginSettingsState<typeof remoteExecSettingsSchema>) => void>();
  const settings: PluginSettings<typeof remoteExecSettingsSchema> = {
    read: async () => state,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
  const update = (next: PluginSettingsState<typeof remoteExecSettingsSchema>) => {
    state = next;
    for (const cb of listeners) cb(state);
  };
  return { settings, update };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  message = "Timed out waiting for condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(message);
}

async function waitTerminal(
  manager: RemoteExecManager,
  jobId: string,
  timeoutMs = 15_000,
): Promise<RemoteJobSnapshot> {
  let latest: RemoteJobSnapshot | null = null;
  await waitUntil(async () => {
    const res = await manager.getJobStatus(jobId);
    if (res.ok && isTerminalJobStatus(res.job.status)) {
      latest = res.job;
      return true;
    }
    return false;
  }, timeoutMs, `Timed out waiting for job ${jobId}`);
  return latest!;
}

const EMPTY_OWNER = { agentId: "ag_1", agentTitle: "dev", workspaceId: "wks_1" };

test("Wrapper env isolation, partial-line stderr + O(1) progress-bar scanner, >10 MiB log cap, and sync=none cwd boundaries", async () => {
  // 1. O(1) MarkerLineScanner unit check on 2 MiB single-line `\r` progress bar + partial stderr before EXIT=
  const marker = "__PASEO_RE_TEST_MARKER__";
  const controls: string[] = [];
  let nonMarkerBytes = 0;
  const scanner = new MarkerLineScanner(marker, {
    onControlLine: (line) => controls.push(line),
    onData: (chunk) => {
      nonMarkerBytes += chunk.byteLength;
    },
  });
  const progressChunk = Buffer.from("downloading 50%\r".repeat(4096));
  for (let i = 0; i < 32; i++) scanner.push(progressChunk);
  scanner.push(Buffer.from("no-trailing-newline"));
  scanner.push(Buffer.from(`\n${marker} EXIT=0 TIMED_OUT=0 CANCELED=0 OWNERSHIP_UNCERTAIN=0 ERROR_B64=\n`));
  scanner.flush();
  assert.equal(controls.length, 1);
  assert.match(controls[0]!, /EXIT=0/);
  assert.ok(nonMarkerBytes > 2_000_000);

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-mgr1-")));
  const stateDir = path.join(root, "state");
  const remoteCacheDir = path.join(root, "rcache");
  const allowedDir = path.join(root, "allowed");
  const outsideDir = path.join(root, "outside");
  const canaryDir = path.join(root, "canary-must-survive");
  await Promise.all([
    mkdir(allowedDir, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
    mkdir(canaryDir, { recursive: true }),
  ]);
  await writeFile(path.join(canaryDir, "keep.txt"), "ALIVE\n");

  const td = new AbortController();
  const host: HostConfig = {
    name: "box-1",
    sshTarget: "box-1",
    forwardAgent: false,
    remoteCacheDir,
    allowedCwdRoots: [allowedDir],
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
    env: { HOST_VAR: "from-host" },
  };
  const { settings } = makeSettingsController({
    hosts: [host],
    env: { GLOBAL_VAR: "from-global", HOST_VAR: "overridden-by-host" },
  });
  const manager = new RemoteExecManager({
    stateDir,
    settings,
    teardownSignal: td.signal,
    transport: makeLocalShTransport(),
  });

  try {
    await manager.startupPromise;

    // 2. Wrapper env-variable hijacking attempt (JOB_DIR, MARKER, TIMEOUT_SEC) must NOT touch canaryDir or wrapper!
    const hijackRes = await manager.submitJob({
      host: "box-1",
      name: "env-hijack",
      command: `printf 'partial-stderr-no-nl' >&2; node -e 'console.log(JSON.stringify({g:process.env.GLOBAL_VAR,h:process.env.HOST_VAR,j:process.env.JOB_DIR,m:process.env.MARKER,nl:process.env.MULTILINE}))'`,
      sync: { mode: "none", cwd: `${allowedDir}/` }, // trailing slash normalized!
      env: {
        JOB_DIR: canaryDir,
        MARKER: "SPOOFED_MARKER",
        TIMEOUT_SEC: "999999",
        MULTILINE: "line1\nline2\n",
      },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(hijackRes.ok, true);
    if (!hijackRes.ok) return;
    assert.equal(hijackRes.job.cwd, allowedDir, "trailing slash on sync=none cwd must be normalized");
    const hijackDone = await waitTerminal(manager, hijackRes.job.jobId);
    assert.equal(hijackDone.status, "succeeded", hijackDone.error ?? "");
    assert.equal(await readFile(path.join(canaryDir, "keep.txt"), "utf8"), "ALIVE\n");
    const hijackLogs = await manager.getJobLogs({ jobId: hijackRes.job.jobId });
    assert.equal(hijackLogs.ok, true);
    if (hijackLogs.ok) {
      assert.match(hijackLogs.content, /"g":"from-global"/);
      assert.match(hijackLogs.content, /"h":"from-host"/);
      assert.match(hijackLogs.content, /"nl":"line1\\nline2\\n"/);
      assert.match(hijackLogs.content, /partial-stderr-no-nl/);
    }

    // 3. sync="none" rejects outside allowedCwdRoots, cwd="/" (remoteCacheDir overlap), and remoteCacheDir overlap
    const outsideRes = await manager.submitJob({
      host: "box-1",
      name: "outside-cwd",
      command: "echo no",
      sync: { mode: "none", cwd: outsideDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(outsideRes.ok, true);
    if (outsideRes.ok) {
      const outsideDone = await waitTerminal(manager, outsideRes.job.jobId);
      assert.equal(outsideDone.status, "failed");
      assert.match(outsideDone.error ?? "", /cwd_not_allowed/);
    }

    const rootCwdRes = await manager.submitJob({
      host: "box-1",
      name: "root-cwd-overlap",
      command: "pwd",
      sync: { mode: "none", cwd: "/" },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(rootCwdRes.ok, true);
    if (rootCwdRes.ok) {
      const rootCwdDone = await waitTerminal(manager, rootCwdRes.job.jobId);
      assert.equal(rootCwdDone.status, "failed");
      assert.match(rootCwdDone.error ?? "", /cwd_not_allowed/);
    }

    // 3b. allowedCwdRoots: ["/"] allows valid non-overlapping dir while still rejecting cwd="/"
    const rootAllowHost: HostConfig = {
      name: "box-root-allow",
      sshTarget: "box-root-allow",
      forwardAgent: false,
      remoteCacheDir,
      allowedCwdRoots: ["/"],
      maxConcurrency: 2,
      maxRepoConcurrency: 2,
    };
    const rootAllowState = path.join(root, "state-root-allow");
    const rootAllowTd = new AbortController();
    const rootAllowMgr = new RemoteExecManager({
      stateDir: rootAllowState,
      settings: makeSettingsController({ hosts: [rootAllowHost] }).settings,
      teardownSignal: rootAllowTd.signal,
      transport: makeLocalShTransport(),
    });
    try {
      await rootAllowMgr.startupPromise;
      const okSub = await rootAllowMgr.submitJob({
        host: "box-root-allow",
        name: "root-allow-valid-dir",
        command: "pwd",
        sync: { mode: "none", cwd: outsideDir },
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(okSub.ok, true);
      if (okSub.ok) {
        const okDone = await waitTerminal(rootAllowMgr, okSub.job.jobId);
        assert.equal(okDone.status, "succeeded", okDone.error ?? "");
      }
      const badRootSub = await rootAllowMgr.submitJob({
        host: "box-root-allow",
        name: "root-allow-still-blocks-slash",
        command: "pwd",
        sync: { mode: "none", cwd: "/" },
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(badRootSub.ok, true);
      if (badRootSub.ok) {
        const badRootDone = await waitTerminal(rootAllowMgr, badRootSub.job.jobId);
        assert.equal(badRootDone.status, "failed");
        assert.match(badRootDone.error ?? "", /cwd_not_allowed/);
      }
    } finally {
      rootAllowTd.abort();
      await rootAllowMgr.dispose();
    }

    // 3c. Fast job leaves ZERO orphan watchdog `sleep` processes
    const uniqueTimeout = 3577;
    const fastSleepRes = await manager.submitJob({
      host: "box-1",
      name: "no-orphan-sleep",
      command: "echo FAST_OK",
      sync: { mode: "none", cwd: allowedDir },
      timeoutSeconds: uniqueTimeout,
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(fastSleepRes.ok, true);
    if (fastSleepRes.ok) {
      const fastDone = await waitTerminal(manager, fastSleepRes.job.jobId);
      assert.equal(fastDone.status, "succeeded", fastDone.error ?? "");
      const { stdout: psOut } = await execFileAsync("/bin/ps", ["-ax", "-o", "command="]);
      const orphanSleeps = psOut
        .split("\n")
        .filter((line) => /\bsleep\s+3577\b/.test(line));
      assert.equal(orphanSleeps.length, 0, `Found orphan watchdog sleep processes: ${orphanSleeps.join(", ")}`);
    }

    // 3d. Oversized sync_err (> 3.6 KiB) streamed in 1400-byte TCP/SSH chunks still parses EXIT=,
    //     preserves real error prefix + full log, leaks zero markers, and triggers ZERO quarantine!
    const hugeErrPath = path.join(root, "huge-sync-err-state");
    const hugeErrTd = new AbortController();
    const hugeErrHost: HostConfig = {
      name: "box-huge-err",
      sshTarget: "box-huge-err",
      forwardAgent: false,
      remoteCacheDir,
      maxConcurrency: 2,
      maxRepoConcurrency: 2,
    };
    const hugePayload = `patch_apply_failed: ${"conflict line in pkg/foo/bar.go\n".repeat(160)}`;
    const hugeMgr = new RemoteExecManager({
      stateDir: hugeErrPath,
      settings: makeSettingsController({ hosts: [hugeErrHost] }).settings,
      teardownSignal: hugeErrTd.signal,
      transport: {
        spawnRemote(_host, opts) {
          // Replace sync_step.sh with one that writes > 4 KiB into sync_err and exits 1,
          // then pipe real REMOTE_EXEC_SCRIPT stderr through a 1400-byte chunker (simulating SSH/TCP MTU)!
          const entries = opts.tarEntries.map((e) =>
            e.name === "sync_step.sh"
              ? {
                  ...e,
                  data: `#!/bin/sh\ncat <<'__EOF__' > "$1/sync_err"\n${hugePayload}__EOF__\nexit 1\n`,
                }
              : e,
          );
          const tar = buildUstarTar(entries);
          const child = spawn(
            process.execPath,
            [
              "-e",
              `
const { spawn } = require("node:child_process");
const sh = spawn("/bin/sh", ["-c", process.argv[1]], { stdio: ["pipe", "pipe", "pipe"] });
process.stdin.pipe(sh.stdin);
sh.stdout.pipe(process.stdout);
sh.stderr.on("data", (buf) => {
  for (let i = 0; i < buf.length; i += 1400) {
    process.stderr.write(buf.subarray(i, i + 1400));
  }
});
sh.on("close", (code) => process.exit(code ?? 0));
`,
              SSH_TAR_BOOTSTRAP_CMD,
            ],
            { stdio: ["pipe", "pipe", "pipe"], detached: true },
          );
          child.stdin?.on("error", () => {});
          child.stdin?.end(tar);
          return child;
        },
      },
    });
    try {
      await hugeMgr.startupPromise;
      const hugeRes = await hugeMgr.submitJob({
        host: "box-huge-err",
        name: "huge-sync-err",
        command: "echo SHOULD_NOT_RUN",
        sync: { mode: "none", cwd: allowedDir },
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(hugeRes.ok, true);
      if (hugeRes.ok) {
        const hugeDone = await waitTerminal(hugeMgr, hugeRes.job.jobId, 10_000);
        assert.equal(hugeDone.status, "failed");
        assert.equal(hugeDone.exitCode, 1, "must parse real EXIT=1 instead of ssh exit code 0");
        assert.match(hugeDone.error ?? "", /^patch_apply_failed:/);
        assert.equal((hugeDone.error ?? "").includes("ssh_connection_lost"), false);
        const hugeLogs = await hugeMgr.getJobLogs({ jobId: hugeRes.job.jobId });
        assert.equal(hugeLogs.ok, true);
        if (hugeLogs.ok) {
          assert.equal(hugeLogs.content.includes("__PASEO_RE_"), false, "control marker must NOT leak into output.log");
          assert.match(hugeLogs.content, /patch_apply_failed:/);
        }
        const hugeList = await hugeMgr.listJobs({ hostName: "box-huge-err" });
        assert.equal(hugeList.quarantined.length, 0, "cleanly reported sync failure must NOT quarantine slot");
      }
    } finally {
      hugeErrTd.abort();
      await hugeMgr.dispose();
    }

    // 4. >10 MiB stdout drains cleanly without deadlock and truncates at MAX_JOB_LOG_BYTES
    const bigRes = await manager.submitJob({
      host: "box-1",
      name: "big-log",
      command: `node -e 'const c = Buffer.alloc(65536, 65); for (let i = 0; i < 180; i++) process.stdout.write(c);'`,
      sync: { mode: "none", cwd: allowedDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(bigRes.ok, true);
    if (bigRes.ok) {
      const bigDone = await waitTerminal(manager, bigRes.job.jobId, 15_000);
      assert.equal(bigDone.status, "succeeded");
      assert.equal(bigDone.logTruncated, true);
      assert.equal(bigDone.logBytes, MAX_JOB_LOG_BYTES);
    }

    // 5. Embedded credentials in remoteUrl are stripped before state.json
    const credRes = await manager.submitJob({
      host: "box-1",
      name: "cred-strip",
      command: "echo hi",
      sync: {
        mode: "branch",
        remoteUrl: "https://alice:super_secret_987@127.0.0.1:1/org/repo.git",
        repoName: "repo",
        objectFormat: "sha1",
        ref: "main",
        subdir: ".",
      },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(credRes.ok, true);
    if (credRes.ok) {
      await waitTerminal(manager, credRes.job.jobId, 10_000);
      const rawState = await readFile(path.join(stateDir, "state.json"), "utf8");
      assert.equal(rawState.includes("super_secret_987"), false);
    }
  } finally {
    td.abort();
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Closed-stdio TERM-ignoring descendant escalation, remote timeout, explicit kill, dead-leader live-pgroup kill, and mid-flight SSH drop quarantine + auto-clear", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-mgr2-")));
  const stateDir = path.join(root, "state");
  const remoteCacheDir = path.join(root, "rcache");
  const workDir = path.join(root, "work");
  await mkdir(workDir, { recursive: true });

  let dropNextExec = false;
  const td = new AbortController();
  const host: HostConfig = {
    name: "box-2",
    sshTarget: "box-2",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
  };
  const { settings } = makeSettingsController({ hosts: [host] });
  const manager = new RemoteExecManager({
    stateDir,
    settings,
    teardownSignal: td.signal,
    transport: makeLocalShTransport((_h, opts) => {
      const isExec = opts.tarEntries.some((e) => e.name === "cmd.sh");
      if (isExec && dropNextExec) {
        dropNextExec = false;
        // Simulate mid-flight SSH exit 255 without EXIT= marker
        const child = spawn("/bin/sh", ["-c", "exit 255"], {
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        child.stdin?.on("error", () => {});
        child.stdin?.end();
        return child;
      }
      return null;
    }),
  });

  try {
    await manager.startupPromise;

    // 1. Closed-stdio + trap "" TERM descendant killed via 5s SIGKILL escalation -> succeeded + zero quarantine
    const pidFile = path.join(root, "trap-term.pid");
    const sub1 = await manager.submitJob({
      host: "box-2",
      name: "closed-stdio-trap",
      command: `(trap "" TERM; sleep 25 </dev/null >/dev/null 2>&1 & echo $! > "${pidFile}"); echo DONE`,
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(sub1.ok, true);
    if (!sub1.ok) return;
    const done1 = await waitTerminal(manager, sub1.job.jobId, 14_000);
    assert.equal(done1.status, "succeeded", done1.error ?? "");
    const descPid = Number((await readFile(pidFile, "utf8")).trim());
    let descAlive = true;
    try {
      process.kill(descPid, 0);
    } catch {
      descAlive = false;
    }
    assert.equal(descAlive, false, "TERM-ignoring closed-stdio descendant must be killed");

    // 2. Remote timeout enforcement
    const subTo = await manager.submitJob({
      host: "box-2",
      name: "remote-timeout",
      command: "sleep 30",
      sync: { mode: "none", cwd: workDir },
      timeoutSeconds: 1,
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(subTo.ok, true);
    if (subTo.ok) {
      const doneTo = await waitTerminal(manager, subTo.job.jobId, 10_000);
      assert.equal(doneTo.status, "timed_out");
    }

    // 3. Explicit kill of running job via REMOTE_KILL_SCRIPT
    const subKill = await manager.submitJob({
      host: "box-2",
      name: "kill-me",
      command: "echo KILL_READY; sleep 60",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(subKill.ok, true);
    if (subKill.ok) {
      await waitUntil(async () => {
        const st = await manager.getJobStatus(subKill.job.jobId);
        return st.ok && st.job.status === "running";
      }, 10_000, "Timed out waiting for kill-me job to enter running phase");
      const kr = await manager.killJob(subKill.job.jobId);
      assert.equal(kr.ok, true);
      const doneKill = await waitTerminal(manager, subKill.job.jobId, 10_000);
      assert.equal(doneKill.status, "canceled");
    }

    // 3b. SIGHUP to REMOTE_EXEC_SCRIPT while child traps SIGTERM escalates to SIGKILL (~5s) instead of hanging
    const hupReadyFile = path.join(root, "hup-ready.pid");
    const subHup = await manager.submitJob({
      host: "box-2",
      name: "sighup-trap-term",
      command: `trap "" TERM; echo $$ > "${hupReadyFile}"; sleep 30`,
      sync: { mode: "none", cwd: workDir },
      timeoutSeconds: 30,
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(subHup.ok, true);
    if (subHup.ok) {
      const metaPath = path.join(remoteCacheDir, "jobs", `${subHup.job.jobId}.meta`);
      await waitUntil(async () => {
        const hasReady = await stat(hupReadyFile).then(() => true, () => false);
        const hasMeta = await stat(metaPath).then(() => true, () => false);
        return hasReady && hasMeta;
      }, 10_000, "Timed out waiting for sighup-trap-term job to start");
      const metaText = await readFile(metaPath, "utf8");
      const wrapperPidMatch = metaText.match(/^WRAPPER_PID=(\d+)$/m);
      assert.ok(wrapperPidMatch, "WRAPPER_PID must be recorded in .meta");
      const hupStart = Date.now();
      process.kill(Number(wrapperPidMatch[1]), "SIGHUP");
      const doneHup = await waitTerminal(manager, subHup.job.jobId, 12_000);
      const hupElapsed = Date.now() - hupStart;
      assert.equal(doneHup.status, "canceled");
      assert.ok(hupElapsed < 11_000, `SIGHUP escalation took ${hupElapsed}ms; should escalate at ~5s well before 30s timeout`);
      const hupChildPid = Number((await readFile(hupReadyFile, "utf8")).trim());
      let hupChildAlive = true;
      try {
        process.kill(hupChildPid, 0);
      } catch {
        hupChildAlive = false;
      }
      assert.equal(hupChildAlive, false, "TERM-trapping child must be killed by SIGHUP 5s SIGKILL escalation");
    }

    // 4. Dead-leader / live-pgroup REMOTE_KILL_SCRIPT verification (PID_ALIVE=NO, PG_ALIVE=YES)
    const orphanPidFile = path.join(root, "dead-leader-desc.pid");
    const leaderChild = spawn(
      "perl",
      [
        "-MPOSIX=setsid",
        "-e",
        `setsid() or die; system("/bin/sh", "-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo \\$! > '${orphanPidFile}'"); exit 0;`,
      ],
      { stdio: "ignore", detached: true },
    );
    const deadLeaderPgid = leaderChild.pid!;
    await new Promise<void>((resolve) => leaderChild.once("exit", () => resolve()));
    await waitUntil(async () => {
      const txt = await readFile(orphanPidFile, "utf8").catch(() => "");
      return /^\d+$/.test(txt.trim());
    }, 5_000, "Timed out waiting for orphanPidFile");
    const liveDescPid = Number((await readFile(orphanPidFile, "utf8")).trim());
    // Confirm leader PID is dead while pgroup is alive!
    let leaderAlive = true;
    try {
      process.kill(deadLeaderPgid, 0);
    } catch {
      leaderAlive = false;
    }
    assert.equal(leaderAlive, false);
    assert.doesNotThrow(() => process.kill(-deadLeaderPgid, 0));

    const fakeJobId = "rjob_deadbeef00000001";
    await mkdir(path.join(remoteCacheDir, "jobs"), { recursive: true });
    await writeFile(
      path.join(remoteCacheDir, "jobs", `${fakeJobId}.meta`),
      `JOB_ID=${fakeJobId}\nREPO_KEY=\nWRAPPER_PID=\nWRAPPER_START=\nACTIVE_PGID=${deadLeaderPgid}\nACTIVE_START=darwin:fake\n`,
    );
    const killOutcome = await manager.invokeRemoteKill(host, fakeJobId, remoteCacheDir, {
      timeoutMs: 8_000,
      termTicks: 20,
      killTicks: 10,
    });
    assert.equal(killOutcome, "killed");
    let orphanStillAlive = true;
    try {
      process.kill(liveDescPid, 0);
    } catch {
      orphanStillAlive = false;
    }
    assert.equal(orphanStillAlive, false, "dead-leader live-pgroup descendants must be killed by REMOTE_KILL_SCRIPT");

    // 4b. REMOTE_KILL_SCRIPT fails closed (`pid_unknown`) when live WRAPPER_PID has empty WRAPPER_START
    const unverifiableWrapper = spawn("/bin/sh", ["-c", "sleep 30"], { stdio: "ignore", detached: true });
    try {
      const unknownJobId = "rjob_deadbeef00000002";
      const unknownMeta = path.join(remoteCacheDir, "jobs", `${unknownJobId}.meta`);
      const unknownCancel = path.join(remoteCacheDir, "jobs", `${unknownJobId}.cancel`);
      await writeFile(
        unknownMeta,
        `JOB_ID=${unknownJobId}\nREPO_KEY=\nWRAPPER_PID=${unverifiableWrapper.pid}\nWRAPPER_START=\nACTIVE_PGID=\nACTIVE_START=\n`,
      );
      const unknownOutcome = await manager.invokeRemoteKill(host, unknownJobId, remoteCacheDir, {
        timeoutMs: 8_000,
        termTicks: 10,
        killTicks: 10,
      });
      assert.equal(unknownOutcome, "pid_unknown", "unverifiable live WRAPPER_PID must fail closed with pid_unknown");
      assert.equal(await stat(unknownMeta).then(() => true, () => false), true, ".meta must be preserved on pid_unknown");
      assert.equal(await stat(unknownCancel).then(() => true, () => false), true, ".cancel must be preserved on pid_unknown");
      assert.doesNotThrow(() => process.kill(unverifiableWrapper.pid!, 0), "unverifiable process must NOT be signaled");
      await rm(unknownMeta, { force: true });
      await rm(unknownCancel, { force: true });
    } finally {
      try {
        process.kill(-unverifiableWrapper.pid!, "SIGKILL");
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => unverifiableWrapper.once("close", () => resolve()));
    }

    // 5. Mid-flight SSH exit 255 without EXIT= marker triggers quarantine, then background remote kill auto-lifts it
    dropNextExec = true;
    const dropRes = await manager.submitJob({
      host: "box-2",
      name: "ssh-drop",
      command: "echo dropped",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(dropRes.ok, true);
    if (dropRes.ok) {
      const dropDone = await waitTerminal(manager, dropRes.job.jobId, 6_000);
      assert.equal(dropDone.status, "failed");
      assert.match(dropDone.error ?? "", /ssh_connection_lost/);
      // Poll until background auto-kill (`not_found`) lifts provisional quarantine
      await waitUntil(async () => {
        const list = await manager.listJobs({ hostName: "box-2" });
        return list.quarantined.length === 0;
      }, 10_000, "auto-kill returning not_found must lift provisional quarantine");
    }
  } finally {
    td.abort();
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Queuing, host removal, dispose() < 1.5s under hanging SSH preserving queued + running notifications, cold-start v1 reset, daemonReady + lazy ctx.paseo + waitSeconds=0 dedup", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-mgr3-")));
  const workDir = path.join(root, "work");
  const workDir2 = path.join(root, "work2");
  const remoteCacheDir = path.join(root, "rcache");
  await Promise.all([mkdir(workDir, { recursive: true }), mkdir(workDir2, { recursive: true })]);

  try {
    // 1. dispose() under hanging SSH must finish < 1.5s, kill local ssh pgroup, persist queued+running notifications, and release runner.lock
    const stateDir1 = path.join(root, "state-dispose");
    const td1 = new AbortController();
    const spawnedHangPids: number[] = [];
    const host1: HostConfig = {
      name: "hang-box",
      sshTarget: "hang-box",
      forwardAgent: false,
      remoteCacheDir,
      maxConcurrency: 1,
      maxRepoConcurrency: 1,
    };
    const { settings: s1 } = makeSettingsController({ hosts: [host1] });
    const mgr1 = new RemoteExecManager({
      stateDir: stateDir1,
      settings: s1,
      teardownSignal: td1.signal,
      disposeRemoteKillBudgetMs: 450,
      transport: {
        spawnRemote(_host, _opts) {
          // Hang forever (simulating unreachable SSH host for both exec and remote kill!)
          const child = spawn("/bin/sh", ["-c", "sleep 60"], {
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
          });
          if (child.pid) spawnedHangPids.push(child.pid);
          child.stdin?.on("error", () => {});
          child.stdin?.end();
          return child;
        },
      },
    });
    await mgr1.startupPromise;

    // Submit the first hanging job via the real `remote_run` tool (default waitSeconds=15, notifyOnCompletion=true)
    // to prove an in-flight `short_wait` caller CANNOT clear shutdown notifications during dispose()!
    const tools1 = createRemoteExecTools({ manager: mgr1 });
    const runTool1 = tools1.find((t) => t.name === "remote_run")!;
    const inFlightToolPromise = runTool1.execute(
      {
        host: "hang-box",
        name: "running-hang",
        command: "sleep 60",
        sync: "none",
        cwd: workDir,
        waitSeconds: 15,
        notifyOnCompletion: true,
      },
      {
        agent: { id: "ag_1", cwd: workDir } as never,
        paseo: undefined as never,
        signal: new AbortController().signal,
      },
    );
    await waitUntil(() => spawnedHangPids.length >= 1, 5_000, "Timed out waiting for hanging SSH child spawn");

    const r2 = await mgr1.submitJob({
      host: "hang-box",
      name: "queued-hang",
      command: "echo queued",
      sync: { mode: "none", cwd: workDir2 },
      notifyOnCompletion: true,
      owner: EMPTY_OWNER,
    });
    assert.equal(r2.ok, true);

    const t0 = Date.now();
    td1.abort();
    await mgr1.dispose();
    const elapsed = Date.now() - t0;
    await inFlightToolPromise;
    assert.ok(elapsed < 1_500, `dispose() took ${elapsed}ms; must stay well under Paseo 2s SOFT_SHUTDOWN_TIMEOUT_MS`);
    assert.equal(mgr1.lock.isHeld, false, "runner.lock must be released");

    // Verify BOTH running (from remote_run short_wait!) AND queued jobs persisted pending notifications in state.json!
    const persisted = JSON.parse(await readFile(path.join(stateDir1, "state.json"), "utf8")) as {
      version: number;
      quarantined: unknown[];
      pendingNotifications: Array<{ jobId: string }>;
    };
    assert.equal(persisted.version, 2);
    assert.equal(persisted.pendingNotifications.length, 2, "both running and queued failed jobs must persist notifications");
    assert.equal(persisted.quarantined.length, 1, "unverified running hang job must remain quarantined");

    // Verify detached local ssh pgroup was killed
    await waitUntil(() => {
      for (const pid of spawnedHangPids) {
        try {
          process.kill(-pid, 0);
          return false;
        } catch {
          // dead
        }
      }
      return true;
    }, 5_000, "detached local ssh pgroups must be terminated during dispose()");

    // 2. Restart with deferred daemonReady + lazy bindPaseo delivers persisted notifications AFTER daemonReady + bindPaseo
    const delivered: Array<{ agentId: string; prompt: string; messageId?: string }> = [];
    let resolveReady!: () => void;
    const daemonReady = new Promise<void>((r) => {
      resolveReady = r;
    });
    const fakePaseo: NotificationPaseoApi = {
      agents: {
        ref: (agentId: string) =>
          ({
            send: async (prompt: string, opts?: { messageId?: string }) => {
              delivered.push({ agentId, prompt, messageId: opts?.messageId });
              return {};
            },
          }) as never,
      } as never,
    };

    const td2 = new AbortController();
    const { settings: s2, update: updateS2 } = makeSettingsController({ hosts: [host1] });
    const mgr2 = new RemoteExecManager({
      stateDir: stateDir1,
      settings: s2,
      teardownSignal: td2.signal,
      // Intentionally omit startup `paseo` to verify lazy ctx.paseo fallback!
      daemonReady,
      transport: makeLocalShTransport(),
    });
    await mgr2.startupPromise;

    // Still quarantined from hang -> clear-quarantine(force: true) lifts it
    const cq = await mgr2.clearQuarantine({ hostName: "hang-box", force: true });
    assert.equal(cq.ok, true);
    if (cq.ok) assert.equal(cq.cleared, 1);

    await new Promise((r) => setImmediate(r));
    assert.equal(delivered.length, 0, "must not deliver before daemonReady & bindPaseo");
    resolveReady();
    await new Promise((r) => setImmediate(r));
    assert.equal(delivered.length, 0, "must not deliver before lazy bindPaseo");

    // Calling remote_run tool binds ctx.paseo lazily AND verifies waitSeconds>0 synchronous claim sends 0 duplicate notifications!
    const tools = createRemoteExecTools({ manager: mgr2 });
    const runTool = tools.find((t) => t.name === "remote_run")!;
    const syncRes = await runTool.execute(
      {
        host: "hang-box",
        command: "echo SYNC_FAST_OK",
        sync: "none",
        cwd: workDir,
        waitSeconds: 5,
        notifyOnCompletion: true,
      },
      {
        agent: { id: "ag_sync", cwd: workDir } as never,
        paseo: fakePaseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(syncRes.isError, false);
    assert.match(syncRes.text ?? "", /SYNC_FAST_OK/);
    // Only the 2 recovered shutdown notifications were delivered; 0 duplicate for syncRes!
    await waitUntil(() => delivered.length === 2, 5_000, "expected 2 recovered shutdown notifications");
    const syncJobId = (JSON.parse(syncRes.text ?? "{}") as { job?: { jobId?: string } }).job?.jobId;
    assert.ok(syncJobId);
    assert.equal(
      delivered.some((d) => d.messageId?.includes(syncJobId)),
      false,
      "synchronously claimed job must not send duplicate notification",
    );

    // Calling remote_run with waitSeconds=0 promotes to background and delivers exactly 1 notification
    const bgRes = await runTool.execute(
      {
        host: "hang-box",
        command: "echo BG_ZERO_WAIT_OK",
        sync: "none",
        cwd: workDir,
        waitSeconds: 0,
        notifyOnCompletion: true,
      },
      {
        agent: { id: "ag_bg_zero", cwd: workDir } as never,
        paseo: fakePaseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(bgRes.isError, false);
    const bgJobId = (JSON.parse(bgRes.text ?? "{}") as { job?: { jobId?: string } }).job?.jobId;
    assert.ok(bgJobId);
    await waitTerminal(mgr2, bgJobId, 10_000);
    await waitUntil(
      () => delivered.some((d) => d.messageId === `remote-exec:notify:${bgJobId}`),
      5_000,
      "waitSeconds=0 background job must deliver completion notification",
    );
    assert.equal(
      delivered.filter((d) => d.messageId === `remote-exec:notify:${bgJobId}`).length,
      1,
      "waitSeconds=0 job must deliver exactly one notification",
    );

    // 3. Removing host from settings fails queued jobs for that host
    const blockRun = await mgr2.submitJob({
      host: "hang-box",
      name: "blocker",
      command: "sleep 10",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    const queuedForRemoval = await mgr2.submitJob({
      host: "hang-box",
      name: "will-be-removed",
      command: "echo never",
      sync: { mode: "none", cwd: workDir2 },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(blockRun.ok, true);
    assert.equal(queuedForRemoval.ok, true);
    updateS2({
      status: "ready",
      revision: "2",
      values: remoteExecSettingsSchema.parse({ hosts: [] }),
    });
    if (queuedForRemoval.ok) {
      const removedDone = await waitTerminal(mgr2, queuedForRemoval.job.jobId, 4_000);
      assert.equal(removedDone.status, "failed");
      assert.equal(removedDone.error, "host_removed_from_settings");
    }
    if (blockRun.ok) await mgr2.killJob(blockRun.job.jobId);

    td2.abort();
    await mgr2.dispose();

    // 4. Legacy v1 state.json resets cleanly to v2 on cold start + /Agent not found/i drops notification cleanly
    const stateDirV1 = path.join(root, "state-v1");
    await mkdir(stateDirV1, { recursive: true });
    await writeFile(
      path.join(stateDirV1, "state.json"),
      JSON.stringify({ version: 1, bootEpoch: "old", activeJobs: [{ broken: true }] }),
    );
    const td3 = new AbortController();
    let agentNotFoundAttempts = 0;
    const mgr3 = new RemoteExecManager({
      stateDir: stateDirV1,
      settings: makeSettingsController({ hosts: [host1] }).settings,
      teardownSignal: td3.signal,
      paseo: {
        agents: {
          ref: () =>
            ({
              send: async () => {
                agentNotFoundAttempts += 1;
                throw new Error("Agent not found: ag_gone");
              },
            }) as never,
        } as never,
      },
      transport: makeLocalShTransport((_h, opts) => {
        // Test OWNERSHIP_UNCERTAIN=1 quarantine + clear-quarantine(force: false vs true)
        const cmdEntry = opts.tarEntries.find((e) => e.name === "cmd.sh");
        const markerEntry = opts.tarEntries.find((e) => e.name === "m_marker");
        if (cmdEntry && String(cmdEntry.data) === "__EMIT_OWNERSHIP_UNCERTAIN__") {
          const m = String(markerEntry?.data ?? "");
          const child = spawn(
            "/bin/sh",
            [
              "-c",
              `printf '\\n%s EXIT=0 TIMED_OUT=0 CANCELED=0 OWNERSHIP_UNCERTAIN=1 ERROR_B64=\\n' "$1" >&2`,
              "_",
              m,
            ],
            { stdio: ["pipe", "pipe", "pipe"], detached: true },
          );
          child.stdin?.on("error", () => {});
          child.stdin?.end();
          return child;
        }
        const killTerm = opts.tarEntries.find((e) => e.name === "m_term_ticks");
        if (killTerm && markerEntry) {
          const m = String(markerEntry.data);
          const child = spawn(
            "/bin/sh",
            ["-c", `printf '\\n%s RESULT=still_alive\\n' "$1" >&2`, "_", m],
            { stdio: ["pipe", "pipe", "pipe"], detached: true },
          );
          child.stdin?.on("error", () => {});
          child.stdin?.end();
          return child;
        }
        return null;
      }),
    });
    await mgr3.startupPromise;
    const listV1 = await mgr3.listJobs();
    assert.equal(listV1.active.length, 0);
    assert.equal(listV1.history.length, 0);

    // Trigger OWNERSHIP_UNCERTAIN=1 on repo slot-0 (maxRepoConcurrency=1) -> quarantines repo -> next submit rejected with repo_quarantined!
    const uncSubmit = await mgr3.submitJob({
      host: "hang-box",
      name: "uncertain-owner",
      command: "__EMIT_OWNERSHIP_UNCERTAIN__",
      sync: {
        mode: "branch",
        remoteUrl: "https://example.com/org/q-repo.git",
        repoName: "q-repo",
        objectFormat: "sha1",
        ref: "main",
        subdir: ".",
      },
      notifyOnCompletion: true,
      owner: EMPTY_OWNER,
    });
    assert.equal(uncSubmit.ok, true);
    if (uncSubmit.ok) {
      await mgr3.promoteToBackground(uncSubmit.job.jobId);
      const uncDone = await waitTerminal(mgr3, uncSubmit.job.jobId, 5_000);
      assert.equal(uncDone.status, "succeeded");
      // Notification attempted once and dropped cleanly on "Agent not found"
      await waitUntil(async () => {
        if (agentNotFoundAttempts !== 1) return false;
        const st = JSON.parse(await readFile(path.join(stateDirV1, "state.json"), "utf8")) as {
          pendingNotifications: unknown[];
        };
        return st.pendingNotifications.length === 0;
      }, 5_000, "Agent not found error must drop pending notification after 1 attempt");
    }

    const blockedRepo = await mgr3.submitJob({
      host: "hang-box",
      name: "blocked-by-quarantine",
      command: "echo hi",
      sync: {
        mode: "branch",
        remoteUrl: "https://example.com/org/q-repo.git",
        repoName: "q-repo",
        objectFormat: "sha1",
        ref: "main",
        subdir: ".",
      },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(blockedRepo.ok, false);
    if (!blockedRepo.ok) assert.equal(blockedRepo.code, "repo_quarantined");

    // clear-quarantine(force: false) sees RESULT=still_alive -> refuses to clear!
    const clearNoForce = await mgr3.clearQuarantine({ hostName: "hang-box", force: false });
    assert.equal(clearNoForce.ok, true);
    if (clearNoForce.ok) {
      assert.equal(clearNoForce.cleared, 0);
      assert.equal(clearNoForce.remaining, 1);
    }

    // clear-quarantine(force: true) clears it explicitly!
    const clearForce = await mgr3.clearQuarantine({ hostName: "hang-box", force: true });
    assert.equal(clearForce.ok, true);
    if (clearForce.ok) {
      assert.equal(clearForce.cleared, 1);
      assert.equal(clearForce.remaining, 0);
    }

    td3.abort();
    await mgr3.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Dashboard snapshot & subscribe(): real-time occupancy, background probe transition, failed probe cooldown, and host pruning", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-dash-")));
  const workDir = path.join(root, "work");
  const remoteCacheDir = path.join(root, "rcache");
  await mkdir(workDir, { recursive: true });
  const stateDir = path.join(root, "state");
  const td = new AbortController();

  let failSecondHost = true;
  let secondHostProbeCount = 0;
  const hostA: HostConfig = {
    name: "dev-a",
    sshTarget: "dev-a.devcloud.woa.com",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
  };
  const hostB: HostConfig = {
    name: "dev-b",
    sshTarget: "dev-b.devcloud.woa.com",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
  };

  const { settings, update } = makeSettingsController({ hosts: [hostA, hostB] });
  const manager = new RemoteExecManager({
    stateDir,
    settings,
    teardownSignal: td.signal,
    transport: makeLocalShTransport((host) => {
      if (host.name === "dev-b" && failSecondHost) {
        secondHostProbeCount += 1;
        const child = spawn("/bin/sh", ["-c", "echo 'Permission denied (publickey)' >&2; exit 255"], {
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        child.stdin?.on("error", () => {});
        child.stdin?.end();
        return child;
      }
      return null;
    }),
  });

  try {
    await manager.startupPromise;

    const events: ReturnType<RemoteExecManager["getDashboardSnapshot"]>[] = [];
    const unsubscribe = manager.subscribe(() => {
      events.push(manager.getDashboardSnapshot({ triggerBackgroundProbe: false }));
    });

    // Synchronous initial snapshot must not block on SSH and reports "probing" before first probe settles
    const initial = manager.getDashboardSnapshot({ triggerBackgroundProbe: true });
    assert.equal(initial.runnerAvailable, true);
    assert.equal(initial.hosts.length, 2);
    assert.equal(initial.hosts[0]!.status, "probing");
    assert.equal(initial.hosts[1]!.status, "probing");

    // Background probe pushes updated snapshot: dev-a online, dev-b auth_failed
    await waitUntil(() => {
      const latest = events.at(-1);
      if (!latest) return false;
      const a = latest.hosts.find((h) => h.name === "dev-a");
      const b = latest.hosts.find((h) => h.name === "dev-b");
      return a?.status === "online" && b?.status === "auth_failed";
    }, 10_000, "background probe must converge dev-a=online and dev-b=auth_failed");

    // Failed probe cooldown prevents spamming SSH on subsequent passive snapshot reads
    const countAfterFirstProbe = secondHostProbeCount;
    const cooled = manager.getDashboardSnapshot({ triggerBackgroundProbe: true });
    assert.equal(cooled.hosts.find((h) => h.name === "dev-b")?.status, "auth_failed");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(secondHostProbeCount, countAfterFirstProbe, "failed probe cooldown must suppress immediate re-probe");

    // Submit a job with rich owner metadata and observe active occupancy -> terminal transition in pushed snapshots
    const sub = await manager.submitJob({
      host: "dev-a",
      name: "lint-job",
      command: "echo RUNNING_DASH; sleep 0.25; echo DONE_DASH",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: {
        agentId: "ag_occupier_1",
        agentTitle: "Fix sandstorm lint",
        workspaceId: "ws_sandstorm",
      },
    });
    assert.equal(sub.ok, true);
    if (!sub.ok) return;

    await waitUntil(() => {
      return events.some((snap) => {
        const a = snap.hosts.find((h) => h.name === "dev-a");
        const j = a?.activeJobs.find((x) => x.jobId === sub.job.jobId);
        return (
          j?.owner.agentId === "ag_occupier_1" &&
          j.owner.agentTitle === "Fix sandstorm lint" &&
          j.command.includes("RUNNING_DASH") &&
          j.cwd === workDir
        );
      });
    }, 10_000, "dashboard subscription must publish active job occupancy with owner and command");

    await waitTerminal(manager, sub.job.jobId, 10_000);
    await waitUntil(() => {
      const latest = events.at(-1);
      if (!latest) return false;
      const a = latest.hosts.find((h) => h.name === "dev-a");
      return (
        a?.activeJobs.length === 0 &&
        latest.historyJobs.some((j) => j.jobId === sub.job.jobId && j.status === "succeeded")
      );
    }, 10_000, "dashboard subscription must move completed job from active to history");

    // Reconfiguring dev-b's sshTarget invalidates stale failed cache and triggers fresh background probe -> online
    failSecondHost = false;
    update({
      status: "ready",
      revision: "2",
      values: remoteExecSettingsSchema.parse({
        hosts: [hostA, { ...hostB, sshTarget: "dev-b-new.devcloud.woa.com" }],
      }),
    });
    await waitUntil(() => {
      const latest = events.at(-1);
      const b = latest?.hosts.find((h) => h.name === "dev-b");
      return Boolean(b && b.sshTarget === "dev-b-new.devcloud.woa.com" && b.status === "online");
    }, 10_000, "reconfigured host must invalidate stale failed cache and auto-probe to online");

    // Removing dev-b from settings immediately pushes updated host list and prunes cached probe state
    update({
      status: "ready",
      revision: "3",
      values: remoteExecSettingsSchema.parse({ hosts: [hostA] }),
    });
    await waitUntil(() => {
      const latest = events.at(-1);
      return Boolean(latest && latest.hosts.length === 1 && latest.hosts[0]!.name === "dev-a");
    }, 5_000, "settings update must prune removed host from dashboard snapshots");

    // Invalid settings update immediately surfaces settingsError to active dashboard subscribers
    update({
      status: "invalid",
      revision: "4",
      error: "hosts[0].sshTarget is invalid",
    });
    await waitUntil(() => {
      const latest = events.at(-1);
      return latest?.settingsError === "hosts[0].sshTarget is invalid";
    }, 5_000, "invalid settings update must push settingsError to subscribers");

    unsubscribe();
  } finally {
    td.abort();
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("listHosts() returns runner_unavailable cleanly without throwing if teardown fires mid-probe (>4 hosts)", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-stop-probe-")));
  const stateDir = path.join(root, "state");
  const remoteCacheDir = path.join(root, "rcache");
  const td = new AbortController();

  const hosts: HostConfig[] = Array.from({ length: 5 }, (_, i) => ({
    name: `node-${i + 1}`,
    sshTarget: `node-${i + 1}.devcloud.woa.com`,
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
  }));

  let started = 0;
  const manager = new RemoteExecManager({
    stateDir,
    settings: makeSettingsController({ hosts }).settings,
    teardownSignal: td.signal,
    transport: makeLocalShTransport(() => {
      started += 1;
      if (started === 4) {
        td.abort();
      }
      const child = spawn("/bin/sh", ["-c", "sleep 0.05; exit 1"], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end();
      return child;
    }),
  });

  try {
    await manager.startupPromise;
    const res = await manager.listHosts({ refresh: true });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "runner_unavailable");
    }
    // Only the first 4 probes started; the 5th host was skipped on teardown without throwing TypeError
    assert.equal(started, 4);
  } finally {
    td.abort();
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

function makeDetachedLocalShTransport(): SshTransport {
  return {
    ...makeLocalShTransport(),
    buildDetachedExec() {
      return {
        binary: "/bin/sh",
        argv: ["-c", SSH_TAR_BOOTSTRAP_CMD],
      };
    },
  };
}

test("Reload-safe detached SSH driver survives dispose() for running + queued jobs (with custom env), mid-reload finish, and explicit kill", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-reload-")));
  const workDir1 = path.join(root, "work1");
  const workDir2 = path.join(root, "work2");
  const remoteCacheDir = path.join(root, "rcache");
  const stateDir = path.join(root, "state");
  await Promise.all([mkdir(workDir1, { recursive: true }), mkdir(workDir2, { recursive: true })]);

  const host: HostConfig = {
    name: "reload-box",
    sshTarget: "reload-box.devcloud.woa.com",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 1,
    maxRepoConcurrency: 1,
  };

  const delivered: Array<{ agentId: string; prompt: string; messageId?: string }> = [];
  const fakePaseo: NotificationPaseoApi = {
    agents: {
      ref: (agentId: string) =>
        ({
          send: async (prompt: string, opts?: { messageId?: string }) => {
            delivered.push({ agentId, prompt, messageId: opts?.messageId });
            return {};
          },
        }) as never,
    } as never,
  };

  try {
    // 1. Start mgr1 with detached transport, launch running job1 + queued job2 (both with custom env!)
    const td1 = new AbortController();
    const mgr1 = new RemoteExecManager({
      stateDir,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: td1.signal,
      paseo: fakePaseo,
      driverPollIntervalMs: 50,
      transport: makeDetachedLocalShTransport(),
    });
    await mgr1.startupPromise;

    const sub1 = await mgr1.submitJob({
      host: "reload-box",
      name: "running-across-reload",
      command: "sleep 1.2; echo SURVIVED_RELOAD_1:$RELOAD_TOKEN",
      sync: { mode: "none", cwd: workDir1 },
      env: { RELOAD_TOKEN: "alpha" },
      notifyOnCompletion: true,
      owner: { agentId: "ag_reload", agentTitle: "Reload Tester", workspaceId: "wks_1" },
    });
    assert.equal(sub1.ok, true);
    if (!sub1.ok) return;
    await mgr1.promoteToBackground(sub1.job.jobId);

    const sub2 = await mgr1.submitJob({
      host: "reload-box",
      name: "queued-across-reload",
      command: "echo SURVIVED_QUEUE_2:$QUEUE_TOKEN",
      sync: { mode: "none", cwd: workDir2 },
      env: { QUEUE_TOKEN: "beta" },
      notifyOnCompletion: true,
      owner: { agentId: "ag_reload", agentTitle: "Reload Tester", workspaceId: "wks_1" },
    });
    assert.equal(sub2.ok, true);
    if (!sub2.ok) return;
    await mgr1.promoteToBackground(sub2.job.jobId);

    // Wait until job1 reaches running phase and persists driverPid
    await waitUntil(async () => {
      const st = await mgr1.getJobStatus(sub1.job.jobId);
      if (!st.ok || st.job.status !== "running") return false;
      const disk = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as {
        activeJobs: Array<{ jobId: string; driverPid?: number | null }>;
      };
      return Boolean(disk.activeJobs.find((j) => j.jobId === sub1.job.jobId)?.driverPid);
    }, 8_000, "job1 must reach running with persisted driverPid before reload");

    const beforeReloadState = JSON.parse(
      await readFile(path.join(stateDir, "state.json"), "utf8"),
    ) as {
      activeJobs: Array<{ jobId: string; driverPid: number | null }>;
    };
    const driverPid1 = beforeReloadState.activeJobs.find((j) => j.jobId === sub1.job.jobId)?.driverPid;
    assert.ok(driverPid1 && isLocalPidAlive(driverPid1), "detached driver must be alive before reload");

    // Simulate plugin reload: dispose() MUST return quickly without killing job1 or job2!
    const t0 = Date.now();
    td1.abort();
    await mgr1.dispose();
    assert.ok(Date.now() - t0 < 500, "reload-safe dispose() must be fast (< 500ms)");
    assert.equal(isLocalPidAlive(driverPid1), true, "detached driver must survive plugin reload dispose()");

    const afterDisposeState = JSON.parse(
      await readFile(path.join(stateDir, "state.json"), "utf8"),
    ) as {
      activeJobs: Array<{ jobId: string; status: string }>;
    };
    assert.equal(afterDisposeState.activeJobs.length, 2, "running + queued detached jobs must remain active across reload");

    // 2. Start mgr2 (the reloaded plugin instance) -> re-attaches job1, then drains & runs queued job2!
    const td2 = new AbortController();
    const mgr2 = new RemoteExecManager({
      stateDir,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: td2.signal,
      paseo: fakePaseo,
      driverPollIntervalMs: 50,
      transport: makeDetachedLocalShTransport(),
    });
    await mgr2.startupPromise;

    const done1 = await waitTerminal(mgr2, sub1.job.jobId, 10_000);
    assert.equal(done1.status, "succeeded", `job1 failed after reload: ${done1.error}`);
    const logs1 = await mgr2.getJobLogs({ jobId: sub1.job.jobId });
    assert.equal(logs1.ok, true);
    if (logs1.ok) assert.match(logs1.content, /SURVIVED_RELOAD_1:alpha/);

    const done2 = await waitTerminal(mgr2, sub2.job.jobId, 10_000);
    assert.equal(done2.status, "succeeded", `queued job2 failed after reload: ${done2.error}`);
    const logs2 = await mgr2.getJobLogs({ jobId: sub2.job.jobId });
    assert.equal(logs2.ok, true);
    if (logs2.ok) assert.match(logs2.content, /SURVIVED_QUEUE_2:beta/);

    await waitUntil(
      () =>
        delivered.some((d) => d.messageId === `remote-exec:notify:${sub1.job.jobId}`) &&
        delivered.some((d) => d.messageId === `remote-exec:notify:${sub2.job.jobId}`),
      5_000,
      "both reloaded jobs must deliver wake-up notifications",
    );
    assert.equal((await mgr2.listJobs()).quarantined.length, 0);

    // 3. Mid-reload finish: job3 finishes while NO plugin process is running -> mgr3 finalizes & notifies!
    const sub3 = await mgr2.submitJob({
      host: "reload-box",
      name: "finish-during-reload",
      command: "sleep 0.35; echo FINISHED_DURING_DOWNTIME",
      sync: { mode: "none", cwd: workDir1 },
      notifyOnCompletion: true,
      owner: { agentId: "ag_reload", agentTitle: "Reload Tester", workspaceId: "wks_1" },
    });
    assert.equal(sub3.ok, true);
    if (!sub3.ok) return;
    await waitUntil(async () => {
      const disk = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as {
        activeJobs: Array<{ jobId: string; driverPid?: number | null }>;
      };
      return Boolean(disk.activeJobs.find((j) => j.jobId === sub3.job.jobId)?.driverPid);
    }, 5_000, "job3 driverPid must persist before reload");

    // Note: intentionally still short_wait when reload hits -> dispose() promotes it to background!
    td2.abort();
    await mgr2.dispose();

    // Wait while NO manager is running until exit.json appears on disk
    await waitUntil(async () => {
      try {
        await readFile(path.join(stateDir, "jobs", sub3.job.jobId, "exit.json"), "utf8");
        return true;
      } catch {
        return false;
      }
    }, 8_000, "detached job3 must complete and write exit.json during plugin downtime");

    const td3 = new AbortController();
    const mgr3 = new RemoteExecManager({
      stateDir,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: td3.signal,
      paseo: fakePaseo,
      driverPollIntervalMs: 50,
      transport: makeDetachedLocalShTransport(),
    });
    await mgr3.startupPromise;

    const done3 = await waitTerminal(mgr3, sub3.job.jobId, 5_000);
    assert.equal(done3.status, "succeeded");
    const logs3 = await mgr3.getJobLogs({ jobId: sub3.job.jobId });
    assert.equal(logs3.ok, true);
    if (logs3.ok) assert.match(logs3.content, /FINISHED_DURING_DOWNTIME/);
    await waitUntil(
      () => delivered.some((d) => d.messageId === `remote-exec:notify:${sub3.job.jobId}`),
      5_000,
      "job3 finished during reload downtime must still deliver wake-up notification",
    );

    // 4. Explicit kill on detached job cancels cleanly with zero quarantine
    const sub4 = await mgr3.submitJob({
      host: "reload-box",
      name: "cancel-detached",
      command: "sleep 30",
      sync: { mode: "none", cwd: workDir1 },
      notifyOnCompletion: false,
      owner: { agentId: "ag_reload", agentTitle: "Reload Tester", workspaceId: "wks_1" },
    });
    assert.equal(sub4.ok, true);
    if (!sub4.ok) return;
    await waitUntil(async () => {
      const st = await mgr3.getJobStatus(sub4.job.jobId);
      return st.ok && st.job.status === "running";
    }, 8_000, "job4 must reach running before kill");

    const killed4 = await mgr3.killJob(sub4.job.jobId);
    assert.equal(killed4.ok, true);
    if (killed4.ok) assert.equal(killed4.job.status, "canceled");
    assert.equal((await mgr3.listJobs()).quarantined.length, 0);

    td3.abort();
    await mgr3.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bindRemoteExecActivities holds wakesAgent=true until ref.send() settles and wires onStop to killJob", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-act-")));
  const workDir = path.join(root, "work");
  const remoteCacheDir = path.join(root, "rcache");
  const stateDir = path.join(root, "state");
  await mkdir(workDir, { recursive: true });
  const td = new AbortController();

  const host: HostConfig = {
    name: "act-box",
    sshTarget: "act-box.devcloud.woa.com",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 2,
    maxRepoConcurrency: 2,
  };

  let releaseSend!: () => void;
  let sendCalled = false;
  const sendGate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });

  const upserts: Array<{
    id: string;
    agentId: string;
    label: string;
    wakesAgent?: boolean;
    onStop?: () => void | Promise<void>;
  }> = [];
  const removals: Array<{ agentId: string; id: string }> = [];
  const liveActivities = new Map<string, { wakesAgent?: boolean; onStop?: () => void | Promise<void> }>();

  const fakeActivities = {
    upsert(input: {
      id: string;
      agentId: string;
      state: "running" | "needs_input";
      label: string;
      wakesAgent?: boolean;
      countsAsRunning?: boolean;
      onStop?: () => void | Promise<void>;
    }) {
      upserts.push(input);
      liveActivities.set(input.id, { wakesAgent: input.wakesAgent, onStop: input.onStop });
      return {
        update() {},
        remove() {
          liveActivities.delete(input.id);
          removals.push({ agentId: input.agentId, id: input.id });
        },
      };
    },
    remove(agentId: string, id: string) {
      liveActivities.delete(id);
      removals.push({ agentId, id });
    },
    clearAgent() {},
  };

  const manager = new RemoteExecManager({
    stateDir,
    settings: makeSettingsController({ hosts: [host] }).settings,
    teardownSignal: td.signal,
    driverPollIntervalMs: 40,
    transport: makeDetachedLocalShTransport(),
    paseo: {
      agents: {
        ref: () =>
          ({
            send: async () => {
              sendCalled = true;
              await sendGate;
              return {};
            },
          }) as never,
      } as never,
    },
  });

  const stopSync = bindRemoteExecActivities(manager, fakeActivities as never);

  try {
    await manager.startupPromise;

    const sub = await manager.submitJob({
      host: "act-box",
      name: "gate-test",
      command: "sleep 0.2; echo ACT_DONE",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: true,
      owner: { agentId: "ag_waiter", agentTitle: "Waiter", workspaceId: "wks_1" },
    });
    assert.equal(sub.ok, true);
    if (!sub.ok) return;

    // Starts in short_wait -> wakesAgent is false
    assert.equal(liveActivities.get(sub.job.jobId)?.wakesAgent, false);

    // Promote to background -> wakesAgent flips to true immediately
    await manager.promoteToBackground(sub.job.jobId);
    assert.equal(liveActivities.get(sub.job.jobId)?.wakesAgent, true);

    // Wait for job to finish and hit ref.send(), which is still blocked on sendGate
    await waitTerminal(manager, sub.job.jobId, 8_000);
    await waitUntil(() => sendCalled, 5_000, "ref.send() must be invoked on terminal background job");

    // STRICT ORDERING INVARIANT: activity MUST stay published with wakesAgent=true until ref.send() resolves!
    assert.equal(
      liveActivities.get(sub.job.jobId)?.wakesAgent,
      true,
      "wakesAgent activity must remain up while ref.send() is still in flight",
    );
    assert.equal(removals.some((r) => r.id === sub.job.jobId), false);

    // Release ref.send() -> activity must be removed immediately afterwards
    releaseSend();
    await waitUntil(
      () => !liveActivities.has(sub.job.jobId) && removals.some((r) => r.id === sub.job.jobId),
      5_000,
      "activity must be removed after ref.send() settles",
    );

    // Verify onStop cancels a running detached job cleanly
    const subStop = await manager.submitJob({
      host: "act-box",
      name: "stoppable-job",
      command: "sleep 30",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: { agentId: "ag_waiter", agentTitle: "Waiter", workspaceId: "wks_1" },
    });
    assert.equal(subStop.ok, true);
    if (!subStop.ok) return;
    await waitUntil(async () => {
      const st = await manager.getJobStatus(subStop.job.jobId);
      return st.ok && st.job.status === "running";
    }, 8_000, "stoppable job must reach running");

    const onStop = liveActivities.get(subStop.job.jobId)?.onStop;
    assert.ok(onStop, "published activity must expose onStop handler");
    await onStop();

    const stoppedSnap = await waitTerminal(manager, subStop.job.jobId, 8_000);
    assert.equal(stoppedSnap.status, "canceled");
    assert.equal(liveActivities.has(subStop.job.jobId), false);
  } finally {
    stopSync();
    td.abort();
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Detached driver edge cases: pre-spawn kill prevents execution, overlapping killJob converges, cwd_quarantined cleans env.json, TZ-stable start time, and async spawn ENOENT fails closed", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-edge-")));
  const workDir = path.join(root, "work");
  const remoteCacheDir = path.join(root, "rcache");
  await mkdir(workDir, { recursive: true });

  const host: HostConfig = {
    name: "edge-box",
    sshTarget: "edge-box.devcloud.woa.com",
    forwardAgent: false,
    remoteCacheDir,
    maxConcurrency: 1,
    maxRepoConcurrency: 1,
  };

  try {
    // 1. TZ-stable process start time identity (UTC vs Asia/Shanghai must match!)
    const prevTz = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      const stUtc = readLocalProcessStartTimeSync(process.pid);
      process.env.TZ = "Asia/Shanghai";
      const stCst = readLocalProcessStartTimeSync(process.pid);
      assert.ok(stUtc, "start time must be readable for live self PID");
      assert.equal(stUtc, stCst, "start time must be invariant across TZ changes");
      assert.equal(
        await isLocalProcessAliveWithIdentity(process.pid, stUtc),
        true,
        "identity check must succeed across TZ changes",
      );
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }

    // 2. Pre-spawn killJob() on detached job with large patchGz MUST NOT execute remote command
    const stateDir1 = path.join(root, "state-prespawn");
    const td1 = new AbortController();
    const mgr1 = new RemoteExecManager({
      stateDir: stateDir1,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: td1.signal,
      driverPollIntervalMs: 40,
      transport: makeDetachedLocalShTransport(),
    });
    await mgr1.startupPromise;

    const proofFile = path.join(root, "should-not-exist.txt");
    const bigPatch = Buffer.alloc(12 * 1024 * 1024, 0x41);
    const preSub = await mgr1.submitJob({
      host: "edge-box",
      name: "prespawn-cancel",
      command: `echo EXECUTED > "${proofFile}"`,
      sync: {
        mode: "git-patch",
        remoteUrl: "https://example.com/org/big.git",
        repoName: "big",
        objectFormat: "sha1",
        baseSha: "1111111111111111111111111111111111111111",
        fetchRef: null,
        subdir: ".",
        hasPatch: true,
      },
      patchGz: bigPatch,
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(preSub.ok, true);
    if (!preSub.ok) return;

    const preKill = await mgr1.killJob(preSub.job.jobId);
    assert.equal(preKill.ok, true);
    if (preKill.ok) assert.equal(preKill.job.status, "canceled");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      await readFile(proofFile, "utf8").then(() => true, () => false),
      false,
      "pre-spawn canceled job must never execute remote command",
    );

    // 3. Overlapping concurrent killJob() calls MUST both return terminal "canceled" with 0 quarantine
    const overlapSub = await mgr1.submitJob({
      host: "edge-box",
      name: "overlap-kill",
      command: "sleep 30",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(overlapSub.ok, true);
    if (!overlapSub.ok) return;
    await waitUntil(async () => {
      const st = await mgr1.getJobStatus(overlapSub.job.jobId);
      return st.ok && st.job.status === "running";
    }, 8_000, "overlap-kill job must reach running");

    const [k1, k2] = await Promise.all([
      mgr1.killJob(overlapSub.job.jobId),
      mgr1.killJob(overlapSub.job.jobId),
    ]);
    assert.equal(k1.ok, true);
    assert.equal(k2.ok, true);
    if (k1.ok) assert.equal(k1.job.status, "canceled");
    if (k2.ok) assert.equal(k2.job.status, "canceled");
    assert.equal((await mgr1.listJobs()).quarantined.length, 0);

    // 4. Queued sync="none" job with secret env failed by cwd_quarantined MUST delete env.json immediately
    const qStateDir = path.join(root, "state-cwd-q");
    const tdQ = new AbortController();
    const mgrQ = new RemoteExecManager({
      stateDir: qStateDir,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: tdQ.signal,
      driverPollIntervalMs: 40,
      transport: {
        ...makeLocalShTransport((_h, opts) => {
          const cmdEntry = opts.tarEntries.find((e) => e.name === "cmd.sh");
          const markerEntry = opts.tarEntries.find((e) => e.name === "m_marker");
          if (cmdEntry && String(cmdEntry.data) === "__QUARANTINE_CWD__" && markerEntry) {
            const m = String(markerEntry.data);
            const child = spawn(
              "/bin/sh",
              [
                "-c",
                `sleep 0.2; printf '\\n%s EXIT=0 TIMED_OUT=0 CANCELED=0 OWNERSHIP_UNCERTAIN=1 ERROR_B64=\\n' "$1" >&2`,
                "_",
                m,
              ],
              { stdio: ["pipe", "pipe", "pipe"], detached: true },
            );
            child.stdin?.on("error", () => {});
            child.stdin?.end();
            return child;
          }
          return null;
        }),
        buildDetachedExec() {
          return {
            binary: "/bin/sh",
            argv: [
              "-c",
              'd=$(mktemp -d "${TMPDIR:-/tmp}/paseo-re-q.XXXXXX") && tar -xf - -C "$d" && m=$(cat "$d/m_marker") && sleep 0.2 && printf "\\n%s EXIT=0 TIMED_OUT=0 CANCELED=0 OWNERSHIP_UNCERTAIN=1 ERROR_B64=\\n" "$m" >&2 && rm -rf "$d"',
            ],
          };
        },
      },
    });
    await mgrQ.startupPromise;

    const q1 = await mgrQ.submitJob({
      host: "edge-box",
      name: "quarantine-trigger",
      command: "__QUARANTINE_CWD__",
      sync: { mode: "none", cwd: workDir },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(q1.ok, true);
    const q2 = await mgrQ.submitJob({
      host: "edge-box",
      name: "queued-secret-env",
      command: "echo never",
      sync: { mode: "none", cwd: workDir },
      env: { SUPER_SECRET_API_KEY: "sk-live-secret" },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(q2.ok, true);
    if (q2.ok) {
      const q2Done = await waitTerminal(mgrQ, q2.job.jobId, 8_000);
      assert.equal(q2Done.status, "failed");
      assert.match(q2Done.error ?? "", /cwd_quarantined/);
      const envStillExists = await readFile(
        path.join(qStateDir, "jobs", q2.job.jobId, "env.json"),
        "utf8",
      ).then(() => true, () => false);
      assert.equal(envStillExists, false, "cwd_quarantined queued job must delete env.json immediately");
    }
    tdQ.abort();
    await mgrQ.dispose();

    // 5. Async detached driver spawn ENOENT MUST fail closed, clean payload.tar/driver-spec.json/env.json, and release slot
    const badStateDir = path.join(root, "state-enoent");
    const tdBad = new AbortController();
    const mgrBad = new RemoteExecManager({
      stateDir: badStateDir,
      settings: makeSettingsController({ hosts: [host] }).settings,
      teardownSignal: tdBad.signal,
      driverPollIntervalMs: 40,
      nodeBinary: "/nonexistent-paseo-node-binary-xyz",
      transport: makeDetachedLocalShTransport(),
    });
    await mgrBad.startupPromise;

    const badSub = await mgrBad.submitJob({
      host: "edge-box",
      name: "bad-node-spawn",
      command: "echo hi",
      sync: { mode: "none", cwd: workDir },
      env: { SECRET_X: "topsecret" },
      notifyOnCompletion: false,
      owner: EMPTY_OWNER,
    });
    assert.equal(badSub.ok, true);
    if (badSub.ok) {
      const badDone = await waitTerminal(mgrBad, badSub.job.jobId, 5_000);
      assert.equal(badDone.status, "failed");
      assert.match(badDone.error ?? "", /ssh_spawn_failed/);
      for (const fname of ["payload.tar", "driver-spec.json", "env.json"]) {
        const fileExists: boolean = await readFile(
          path.join(badStateDir, "jobs", badSub.job.jobId, fname),
        ).then(
          () => true,
          () => false,
        );
        assert.equal(fileExists, false, `transient secret file ${fname} must be cleaned after async spawn error`);
      }
      assert.equal((await mgrBad.listJobs()).active.length, 0, "slot must be released after async spawn error");
    }
    tdBad.abort();
    await mgrBad.dispose();

    td1.abort();
    await mgr1.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
