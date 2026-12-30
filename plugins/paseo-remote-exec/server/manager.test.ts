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
