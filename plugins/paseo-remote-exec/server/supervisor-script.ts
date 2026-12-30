import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  MAX_JOB_LOG_BYTES,
  MAX_PATCH_UNCOMPRESSED_BYTES,
  SUPERVISOR_PROTOCOL_VERSION,
} from "../shared/contracts.ts";
import { writeFileAtomic } from "./process-utils.ts";

export interface SupervisorLaunchSpec {
  supervisorProtocolVersion: number;
  launchToken: string;
  jobId: string;
  stateDir: string;
  jobDir: string;
  command: string;
  timeoutSeconds: number;
  sync:
    | {
        mode: "git-patch";
        cloneUrl: string;
        remoteUrlSanitized: string;
        repoKey: string;
        repoName: string;
        objectFormat: "sha1" | "sha256";
        baseSha: string;
        fetchRef: string | null;
        subdir: string;
        slotId: number;
        patchPath: string | null;
      }
    | {
        mode: "branch";
        cloneUrl: string;
        remoteUrlSanitized: string;
        repoKey: string;
        repoName: string;
        objectFormat: "sha1" | "sha256";
        ref: string;
        subdir: string;
        slotId: number;
      }
    | {
        mode: "none";
        cwd: string;
      };
  settingsEnv: Record<string, string>;
  jobEnv: Record<string, string>;
}

export interface SupervisorStateFile {
  supervisorProtocolVersion: number;
  launchToken: string;
  jobId: string;
  supervisorPid: number;
  supervisorStartTime: string | null;
  phase: "syncing" | "running";
  phaseSpawnPending: boolean;
  childPgid: number | null;
  childStartTime: string | null;
}

export interface SupervisorExitFile {
  supervisorProtocolVersion: number;
  launchToken: string;
  jobId: string;
  status: "succeeded" | "failed" | "timed_out" | "canceled";
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  logBytes: number;
  logTruncated: boolean;
  ownershipUncertain: boolean;
  startedAt: string;
  finishedAt: string;
}

export const SUPERVISOR_SCRIPT_SOURCE = `// paseo-remote-exec detached supervisor v${SUPERVISOR_PROTOCOL_VERSION}
"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const PROTOCOL_VERSION = ${SUPERVISOR_PROTOCOL_VERSION};
const MAX_LOG_BYTES = ${MAX_JOB_LOG_BYTES};
const MAX_PATCH_UNCOMPRESSED_BYTES = ${MAX_PATCH_UNCOMPRESSED_BYTES};
const GIT_OP_TIMEOUT_MS = 180_000;
const BARE_LOCK_TIMEOUT_MS = 180_000;
const PGROUP_ESCALATE_MS = 5_000;
const PGROUP_SAFETY_CUTOFF_MS = 10_000;

const jobDir = process.argv[2];
if (!jobDir) process.exit(2);

const launchPath = path.join(jobDir, "launch.json");
const claimedPath = path.join(jobDir, "launch.claimed");
const cancelPath = path.join(jobDir, "cancel");
const supervisorPath = path.join(jobDir, "supervisor.json");
const exitPath = path.join(jobDir, "exit.json");
const logPath = path.join(jobDir, "output.log");

function writeJsonAtomicSync(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = targetPath + "." + process.pid + "." + Date.now() + "." + Math.random().toString(16).slice(2) + ".tmp";
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\\n", "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

function getProcessStartTimeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const rparen = raw.lastIndexOf(")");
      if (rparen === -1) return null;
      const fields = raw.slice(rparen + 2).trim().split(/\\s+/);
      const starttime = fields[19];
      return starttime && /^\\d+$/.test(starttime) ? "linux:" + starttime : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 2000,
        env: Object.assign({}, process.env, { LC_ALL: "C", TZ: "UTC" }),
        stdio: ["ignore", "pipe", "ignore"],
      });
      const text = out.trim();
      return text ? "darwin:" + text : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isEsrch(err) {
  return Boolean(err && typeof err === "object" && err.code === "ESRCH");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !isEsrch(err);
  }
}

function isPgroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return !isEsrch(err);
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

let cancelRequested = false;
let activeChildKillFn = null;

function onStopSignal() {
  cancelRequested = true;
  if (activeChildKillFn) activeChildKillFn();
}

// Install signal handlers BEFORE Dekker step 1/2 so SIGTERM can never kill the supervisor before exit.json
process.on("SIGTERM", onStopSignal);
process.on("SIGINT", onStopSignal);

// Dekker step 1: atomically claim launch.json. If ENOENT, runner/kill already canceled before start.
try {
  fs.renameSync(launchPath, claimedPath);
} catch (err) {
  if (err && err.code === "ENOENT") process.exit(0);
  process.exit(3);
}

let spec;
try {
  spec = JSON.parse(fs.readFileSync(claimedPath, "utf8"));
} catch {
  try { fs.unlinkSync(claimedPath); } catch {}
  process.exit(4);
}

if (!spec || spec.supervisorProtocolVersion !== PROTOCOL_VERSION) {
  try { fs.unlinkSync(claimedPath); } catch {}
  process.exit(5);
}

const startedAt = new Date().toISOString();
const supervisorStartTime = getProcessStartTimeSync(process.pid);

const state = {
  supervisorProtocolVersion: PROTOCOL_VERSION,
  launchToken: spec.launchToken,
  jobId: spec.jobId,
  supervisorPid: process.pid,
  supervisorStartTime,
  phase: spec.sync.mode === "none" ? "running" : "syncing",
  phaseSpawnPending: false,
  childPgid: null,
  childStartTime: null,
};

function persistSupervisorState() {
  writeJsonAtomicSync(supervisorPath, state);
}

// Dekker step 2: publish supervisor.json BEFORE unlinking launch.claimed and BEFORE checking cancel.
persistSupervisorState();
try {
  fs.unlinkSync(claimedPath);
} catch {
  // Best-effort removal of transient env secrets
}

const logFd = fs.openSync(logPath, "a", 0o600);
let logBytes = 0;
let logTruncated = false;
let ownershipUncertain = false;

function appendLog(chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  if (buf.byteLength === 0) return;
  if (logBytes >= MAX_LOG_BYTES) {
    logTruncated = true;
    return;
  }
  const remaining = MAX_LOG_BYTES - logBytes;
  const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
  if (slice.byteLength < buf.byteLength) logTruncated = true;
  try {
    fs.writeSync(logFd, slice);
    logBytes += slice.byteLength;
  } catch {
    // Ignore disk write failure on log stream
  }
}

function isCanceled() {
  return cancelRequested || fs.existsSync(cancelPath);
}

function finalizeAndExit(result) {
  state.phaseSpawnPending = false;
  state.childPgid = null;
  state.childStartTime = null;
  try { persistSupervisorState(); } catch {}
  try { fs.closeSync(logFd); } catch {}
  const exitRecord = {
    supervisorProtocolVersion: PROTOCOL_VERSION,
    launchToken: spec.launchToken,
    jobId: spec.jobId,
    status: result.status,
    exitCode: result.exitCode ?? null,
    signal: result.signal ?? null,
    error: result.error ?? null,
    logBytes,
    logTruncated,
    ownershipUncertain,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
  writeJsonAtomicSync(exitPath, exitRecord);
  process.exit(0);
}

// Dekker step 3: check cancel sentinel AFTER writing supervisor.json.
if (isCanceled()) {
  finalizeAndExit({ status: "canceled", exitCode: null, signal: null, error: null });
}

function buildIsolatedGitEnv(baseEnv) {
  const env = Object.assign({}, baseEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function buildFetchGitEnv(baseEnv) {
  const env = Object.assign({}, baseEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function buildUserCommandEnv() {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const cacheRoot = path.join(spec.stateDir, "cache");
  fs.mkdirSync(path.join(cacheRoot, "gocache"), { recursive: true });
  fs.mkdirSync(path.join(cacheRoot, "gomodcache"), { recursive: true });
  fs.mkdirSync(path.join(cacheRoot, "golangci-lint"), { recursive: true });
  if (!env.GOCACHE) env.GOCACHE = path.join(cacheRoot, "gocache");
  if (!env.GOMODCACHE) env.GOMODCACHE = path.join(cacheRoot, "gomodcache");
  if (!env.GOLANGCI_LINT_CACHE) env.GOLANGCI_LINT_CACHE = path.join(cacheRoot, "golangci-lint");
  Object.assign(env, spec.settingsEnv || {});
  Object.assign(env, spec.jobEnv || {});
  return env;
}

function runPhaseChild(cmd, args, opts) {
  return new Promise((resolve) => {
    if (isCanceled()) {
      resolve({ canceled: true, timedOut: false, exitCode: null, signal: null, stdout: "", stderr: "" });
      return;
    }

    state.phaseSpawnPending = true;
    state.childPgid = null;
    state.childStartTime = null;
    persistSupervisorState();

    const useStdinPipe = opts.stdinBuffer !== undefined;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: useStdinPipe ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      state.phaseSpawnPending = false;
      persistSupervisorState();
      resolve({
        canceled: false,
        timedOut: false,
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const pgid = child.pid;
    const childStartTime = pgid ? getProcessStartTimeSync(pgid) : null;
    state.phaseSpawnPending = false;
    state.childPgid = pgid ?? null;
    state.childStartTime = childStartTime;
    persistSupervisorState();

    if (useStdinPipe && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdinBuffer);
    }

    const captureStdout = opts.captureOutput ? [] : null;
    const captureStderr = opts.captureOutput ? [] : null;
    let capturedBytes = 0;
    const MAX_CAPTURE = 65536;

    child.stdout?.on("data", (chunk) => {
      if (opts.streamToLog) appendLog(chunk);
      if (captureStdout && capturedBytes < MAX_CAPTURE) {
        captureStdout.push(chunk);
        capturedBytes += chunk.byteLength;
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (opts.streamToLog) appendLog(chunk);
      if (captureStderr && capturedBytes < MAX_CAPTURE) {
        captureStderr.push(chunk);
        capturedBytes += chunk.byteLength;
      }
    });

    let timedOut = false;
    let killing = false;
    let exited = false;
    let closed = false;
    let exitCode = null;
    let exitSignal = null;
    let settled = false;
    let timeoutTimer = null;
    let escalateTimer = null;
    let safetyTimer = null;
    let pgroupPollTimer = null;

    function sendGroupSignal(sig) {
      if (!pgid) return;
      try {
        process.kill(-pgid, sig);
      } catch (err) {
        if (!isEsrch(err)) {
          try { child.kill(sig); } catch {}
        }
      }
    }

    function startGroupTermination() {
      if (!pgid || killing) return;
      killing = true;
      if (isPgroupAlive(pgid)) {
        sendGroupSignal("SIGTERM");
        escalateTimer = setTimeout(() => {
          if (isPgroupAlive(pgid)) sendGroupSignal("SIGKILL");
        }, PGROUP_ESCALATE_MS);
      }
      ensureGroupWatch();
    }

    function finishPhase() {
      if (settled) return;
      settled = true;
      activeChildKillFn = null;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (escalateTimer) clearTimeout(escalateTimer);
      if (safetyTimer) clearTimeout(safetyTimer);
      if (pgroupPollTimer) clearInterval(pgroupPollTimer);
      state.childPgid = null;
      state.childStartTime = null;
      persistSupervisorState();
      resolve({
        canceled: isCanceled() && !timedOut,
        timedOut,
        exitCode,
        signal: exitSignal,
        stdout: captureStdout ? Buffer.concat(captureStdout).toString("utf8") : "",
        stderr: captureStderr ? Buffer.concat(captureStderr).toString("utf8") : "",
      });
    }

    function checkDone() {
      if (!exited) return;
      const groupDead = !pgid || !isPgroupAlive(pgid);
      if (groupDead && closed) {
        finishPhase();
      }
    }

    function ensureGroupWatch() {
      if (!safetyTimer) {
        safetyTimer = setTimeout(() => {
          if (!settled) {
            if (pgid && isPgroupAlive(pgid)) sendGroupSignal("SIGKILL");
            ownershipUncertain = true;
            finishPhase();
          }
        }, PGROUP_SAFETY_CUTOFF_MS);
      }
      if (!pgroupPollTimer) {
        pgroupPollTimer = setInterval(() => {
          if (pgid && !isPgroupAlive(pgid)) {
            if (escalateTimer) {
              clearTimeout(escalateTimer);
              escalateTimer = null;
            }
          }
          checkDone();
        }, 50);
      }
    }

    activeChildKillFn = () => {
      startGroupTermination();
    };

    if (opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (!exited) {
          timedOut = true;
          if (opts.streamToLog) {
            appendLog("\\n[paseo-remote-exec] Timed out after " + Math.round(opts.timeoutMs / 1000) + "s; terminating process group...\\n");
          }
          startGroupTermination();
        }
      }, opts.timeoutMs);
    }

    // Check cancel immediately in case SIGTERM or cancel file arrived right during spawn
    if (isCanceled()) {
      startGroupTermination();
    }

    child.on("error", (err) => {
      exited = true;
      closed = true;
      exitCode = 1;
      if (captureStderr) captureStderr.push(Buffer.from(err.message + "\\n", "utf8"));
      if (opts.streamToLog) appendLog("[paseo-remote-exec] spawn error: " + err.message + "\\n");
      finishPhase();
    });

    child.on("exit", (code, sig) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
      if (pgid && isPgroupAlive(pgid)) {
        // Background descendants remained in the process group after direct shell exit.
        startGroupTermination();
      } else {
        ensureGroupWatch();
      }
      checkDone();
    });

    child.on("close", () => {
      closed = true;
      checkDone();
    });
  });
}

async function acquireBareLock(lockPath) {
  const myPid = process.pid;
  const myStart = supervisorStartTime;
  const deadline = Date.now() + BARE_LOCK_TIMEOUT_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (true) {
    if (isCanceled()) return { ok: false, canceled: true };
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: myPid, startTime: myStart, jobId: spec.jobId }) + "\\n", "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true };
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }

    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch {
      existing = null;
    }
    if (existing && typeof existing.pid === "number") {
      let alive = isPidAlive(existing.pid);
      if (alive && existing.startTime) {
        const current = getProcessStartTimeSync(existing.pid);
        if (current === null || current !== existing.startTime) alive = false;
      }
      if (!alive) {
        try { fs.unlinkSync(lockPath); } catch {}
        continue;
      }
    }
    if (Date.now() >= deadline) return { ok: false, canceled: false, timeout: true };
    await sleep(150);
  }
}

function releaseBareLock(lockPath) {
  try {
    const existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (existing && existing.jobId === spec.jobId && existing.pid === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore
  }
}

async function materializeGitSync() {
  const sync = spec.sync;
  const repoDir = path.join(spec.stateDir, "repos", sync.repoKey);
  const bareDir = path.join(repoDir, "repo.git");
  const lockPath = path.join(repoDir, "bare.lock");
  const slotDir = path.join(repoDir, "worktrees", "slot-" + sync.slotId);
  const isolatedEnv = buildIsolatedGitEnv(process.env);
  const fetchEnv = buildFetchGitEnv(process.env);

  const lock = await acquireBareLock(lockPath);
  if (!lock.ok) {
    if (lock.canceled) return { ok: false, status: "canceled", error: null };
    return { ok: false, status: "failed", error: "Timed out waiting for bare repository lock" };
  }

  let targetSha = null;
  try {
    fs.mkdirSync(path.join(repoDir, "worktrees"), { recursive: true });
    const bareHead = path.join(bareDir, "HEAD");
    let bareValid = false;
    if (fs.existsSync(bareHead)) {
      const checkBare = await runPhaseChild(
        "git",
        ["--git-dir=" + bareDir, "rev-parse", "--is-bare-repository"],
        { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (checkBare.canceled) return { ok: false, status: "canceled", error: null };
      bareValid = checkBare.exitCode === 0 && checkBare.stdout.trim() === "true";
    }
    if (!bareValid) {
      fs.rmSync(bareDir, { recursive: true, force: true });
      const initRes = await runPhaseChild(
        "git",
        ["init", "--bare", "--object-format=" + sync.objectFormat, bareDir],
        { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (initRes.canceled) {
        fs.rmSync(bareDir, { recursive: true, force: true });
        return { ok: false, status: "canceled", error: null };
      }
      if (initRes.exitCode !== 0) {
        fs.rmSync(bareDir, { recursive: true, force: true });
        return { ok: false, status: "failed", error: "git init --bare failed: " + (initRes.stderr || initRes.stdout).trim() };
      }
    }

    // Idempotently ensure core.autocrlf, origin remote, and fetch refspec (heals partial init after SIGKILL/cancel)
    const autocrlfRes = await runPhaseChild(
      "git",
      ["--git-dir=" + bareDir, "config", "core.autocrlf", "false"],
      { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
    );
    if (autocrlfRes.canceled) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "canceled", error: null };
    }
    if (autocrlfRes.exitCode !== 0) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "failed", error: "git bare config autocrlf failed: " + (autocrlfRes.stderr || autocrlfRes.stdout).trim() };
    }

    const getUrlRes = await runPhaseChild(
      "git",
      ["--git-dir=" + bareDir, "remote", "get-url", "origin"],
      { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
    );
    if (getUrlRes.canceled) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "canceled", error: null };
    }
    const remoteArgs =
      getUrlRes.exitCode === 0
        ? ["--git-dir=" + bareDir, "remote", "set-url", "origin", sync.cloneUrl]
        : ["--git-dir=" + bareDir, "remote", "add", "origin", sync.cloneUrl];
    const remoteRes = await runPhaseChild("git", remoteArgs, {
      cwd: repoDir,
      env: isolatedEnv,
      timeoutMs: GIT_OP_TIMEOUT_MS,
      captureOutput: true,
      streamToLog: false,
    });
    if (remoteRes.canceled) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "canceled", error: null };
    }
    if (remoteRes.exitCode !== 0) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "failed", error: "git bare remote origin config failed: " + (remoteRes.stderr || remoteRes.stdout).trim() };
    }

    const refspecRes = await runPhaseChild(
      "git",
      ["--git-dir=" + bareDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
    );
    if (refspecRes.canceled) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "canceled", error: null };
    }
    if (refspecRes.exitCode !== 0) {
      if (!bareValid) fs.rmSync(bareDir, { recursive: true, force: true });
      return { ok: false, status: "failed", error: "git bare fetch refspec config failed: " + (refspecRes.stderr || refspecRes.stdout).trim() };
    }

    if (sync.mode === "git-patch") {
      const hasCommit = async () => {
        const res = await runPhaseChild(
          "git",
          ["--git-dir=" + bareDir, "cat-file", "-e", sync.baseSha + "^{commit}"],
          { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
        );
        return res;
      };
      let check = await hasCommit();
      if (check.canceled) return { ok: false, status: "canceled", error: null };
      if (check.exitCode !== 0) {
        const fetchRes = await runPhaseChild(
          "git",
          ["--git-dir=" + bareDir, "fetch", "--prune", "origin"],
          { cwd: repoDir, env: fetchEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
        );
        if (fetchRes.canceled) return { ok: false, status: "canceled", error: null };
        if (fetchRes.timedOut) return { ok: false, status: "timed_out", error: "git fetch timed out" };
        check = await hasCommit();
        if (check.canceled) return { ok: false, status: "canceled", error: null };
        if (check.exitCode !== 0 && sync.fetchRef) {
          const refFetch = await runPhaseChild(
            "git",
            ["--git-dir=" + bareDir, "fetch", "origin", "--end-of-options", sync.fetchRef],
            { cwd: repoDir, env: fetchEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
          );
          if (refFetch.canceled) return { ok: false, status: "canceled", error: null };
          if (refFetch.timedOut) return { ok: false, status: "timed_out", error: "git fetch ref timed out" };
          check = await hasCommit();
          if (check.canceled) return { ok: false, status: "canceled", error: null };
        }
        if (check.exitCode !== 0) {
          return {
            ok: false,
            status: "failed",
            error: "base_commit_not_found: commit " + sync.baseSha + " not found on remote origin" + (fetchRes.stderr ? " (" + fetchRes.stderr.trim() + ")" : ""),
          };
        }
      }
      targetSha = sync.baseSha;
    } else {
      const fetchRes = await runPhaseChild(
        "git",
        ["--git-dir=" + bareDir, "fetch", "--prune", "origin", "--end-of-options", sync.ref],
        { cwd: repoDir, env: fetchEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (fetchRes.canceled) return { ok: false, status: "canceled", error: null };
      if (fetchRes.timedOut) return { ok: false, status: "timed_out", error: "git fetch timed out" };
      if (fetchRes.exitCode !== 0) {
        return { ok: false, status: "failed", error: "git fetch failed: " + (fetchRes.stderr || fetchRes.stdout).trim() };
      }
      const revRes = await runPhaseChild(
        "git",
        ["--git-dir=" + bareDir, "rev-parse", "FETCH_HEAD"],
        { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (revRes.canceled) return { ok: false, status: "canceled", error: null };
      if (revRes.exitCode !== 0) {
        return { ok: false, status: "failed", error: "git rev-parse FETCH_HEAD failed: " + revRes.stderr.trim() };
      }
      targetSha = revRes.stdout.trim();
    }

    let slotValid = false;
    if (fs.existsSync(slotDir)) {
      const probeWt = await runPhaseChild(
        "git",
        ["-C", slotDir, "rev-parse", "--is-inside-work-tree"],
        { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (probeWt.canceled) return { ok: false, status: "canceled", error: null };
      slotValid = probeWt.exitCode === 0 && probeWt.stdout.trim() === "true";
    }
    if (!slotValid) {
      fs.rmSync(slotDir, { recursive: true, force: true });
      await runPhaseChild("git", ["--git-dir=" + bareDir, "worktree", "prune"], {
        cwd: repoDir,
        env: isolatedEnv,
        timeoutMs: GIT_OP_TIMEOUT_MS,
        captureOutput: true,
        streamToLog: false,
      });
      const addWt = await runPhaseChild(
        "git",
        ["--git-dir=" + bareDir, "-c", "core.autocrlf=false", "worktree", "add", "--detach", "--force", slotDir, targetSha],
        { cwd: repoDir, env: isolatedEnv, timeoutMs: GIT_OP_TIMEOUT_MS, captureOutput: true, streamToLog: false },
      );
      if (addWt.canceled) return { ok: false, status: "canceled", error: null };
      if (addWt.timedOut) return { ok: false, status: "timed_out", error: "git worktree add timed out" };
      if (addWt.exitCode !== 0) {
        return { ok: false, status: "failed", error: "git worktree add failed: " + (addWt.stderr || addWt.stdout).trim() };
      }
    }

    writeJsonAtomicSync(path.join(repoDir, "meta.json"), {
      repoKey: sync.repoKey,
      repoName: sync.repoName,
      objectFormat: sync.objectFormat,
      remoteUrlSanitized: sync.remoteUrlSanitized,
      lastFetchedAt: new Date().toISOString(),
    });
  } finally {
    releaseBareLock(lockPath);
  }

  // Materialize target commit + clean + patch inside exclusively-owned slotDir
  for (const args of [
    ["-c", "core.autocrlf=false", "checkout", "--detach", "--force", targetSha],
    ["-c", "core.autocrlf=false", "reset", "--hard", targetSha],
    ["clean", "-ffdx"],
  ]) {
    const res = await runPhaseChild("git", args, {
      cwd: slotDir,
      env: isolatedEnv,
      timeoutMs: GIT_OP_TIMEOUT_MS,
      captureOutput: true,
      streamToLog: false,
    });
    if (res.canceled) return { ok: false, status: "canceled", error: null };
    if (res.timedOut) return { ok: false, status: "timed_out", error: "git " + args[0] + " timed out" };
    if (res.exitCode !== 0) {
      return { ok: false, status: "failed", error: "git worktree reset failed: " + (res.stderr || res.stdout).trim() };
    }
  }

  if (sync.mode === "git-patch" && sync.patchPath) {
    let gz;
    try {
      gz = fs.readFileSync(sync.patchPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { ok: false, status: "failed", error: "patch_expired: patch file missing on runner" };
      }
      return { ok: false, status: "failed", error: "Failed reading patch: " + (err instanceof Error ? err.message : String(err)) };
    }
    let diffBuf;
    try {
      diffBuf = zlib.gunzipSync(gz, { maxOutputLength: MAX_PATCH_UNCOMPRESSED_BYTES });
    } catch (err) {
      return { ok: false, status: "failed", error: "patch_corrupted: " + (err instanceof Error ? err.message : String(err)) };
    }
    if (diffBuf.byteLength > 0) {
      const applyRes = await runPhaseChild(
        "git",
        ["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn"],
        {
          cwd: slotDir,
          env: isolatedEnv,
          timeoutMs: GIT_OP_TIMEOUT_MS,
          stdinBuffer: diffBuf,
          captureOutput: true,
          streamToLog: false,
        },
      );
      if (applyRes.canceled) return { ok: false, status: "canceled", error: null };
      if (applyRes.timedOut) return { ok: false, status: "timed_out", error: "git apply timed out" };
      if (applyRes.exitCode !== 0) {
        return {
          ok: false,
          status: "failed",
          error: "patch_apply_failed: " + (applyRes.stderr || applyRes.stdout).trim(),
        };
      }
    }
  }

  const realRoot = fs.realpathSync(slotDir);
  let realExec;
  try {
    realExec = fs.realpathSync(path.resolve(slotDir, sync.subdir || "."));
  } catch {
    return { ok: false, status: "failed", error: "cwd_not_found: subdir does not exist in worktree" };
  }
  const rel = path.relative(realRoot, realExec);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    return { ok: false, status: "failed", error: "cwd_not_allowed: subdir escapes worktree root" };
  }

  return { ok: true, execCwd: realExec };
}

async function main() {
  let execCwd;
  if (spec.sync.mode === "none") {
    execCwd = spec.sync.cwd;
  } else {
    const syncRes = await materializeGitSync();
    if (!syncRes.ok) {
      if (syncRes.error) appendLog("[paseo-remote-exec] " + syncRes.error + "\\n");
      finalizeAndExit({ status: syncRes.status, exitCode: syncRes.status === "canceled" ? null : 1, signal: null, error: syncRes.error });
      return;
    }
    execCwd = syncRes.execCwd;
  }

  if (isCanceled()) {
    finalizeAndExit({ status: "canceled", exitCode: null, signal: null, error: null });
    return;
  }

  state.phase = "running";
  persistSupervisorState();

  const cmdEnv = buildUserCommandEnv();
  const runRes = await runPhaseChild("/bin/sh", ["-c", spec.command], {
    cwd: execCwd,
    env: cmdEnv,
    timeoutMs: (spec.timeoutSeconds || 900) * 1000,
    captureOutput: false,
    streamToLog: true,
  });

  if (runRes.timedOut) {
    finalizeAndExit({
      status: "timed_out",
      exitCode: runRes.exitCode,
      signal: runRes.signal,
      error: "Timed out after " + spec.timeoutSeconds + "s",
    });
    return;
  }
  if (runRes.canceled) {
    finalizeAndExit({
      status: "canceled",
      exitCode: runRes.exitCode,
      signal: runRes.signal,
      error: null,
    });
    return;
  }
  if (runRes.exitCode === 0) {
    finalizeAndExit({
      status: "succeeded",
      exitCode: 0,
      signal: null,
      error: null,
    });
    return;
  }
  finalizeAndExit({
    status: "failed",
    exitCode: runRes.exitCode,
    signal: runRes.signal,
    error: runRes.signal
      ? "Exited with signal " + runRes.signal
      : "Exited with code " + String(runRes.exitCode),
  });
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  appendLog("[paseo-remote-exec] supervisor fatal: " + msg + "\\n");
  finalizeAndExit({ status: "failed", exitCode: 1, signal: null, error: msg });
});
`;

export const SUPERVISOR_SCRIPT_SHA256 = createHash("sha256")
  .update(SUPERVISOR_SCRIPT_SOURCE)
  .digest("hex");

export async function materializeSupervisorScript(stateDir: string): Promise<string> {
  const binDir = path.join(stateDir, "bin");
  await mkdir(binDir, { recursive: true });
  const scriptPath = path.join(
    binDir,
    `job-supervisor-${SUPERVISOR_SCRIPT_SHA256.slice(0, 12)}.cjs`,
  );
  try {
    const existing = await readFile(scriptPath, "utf8");
    if (existing === SUPERVISOR_SCRIPT_SOURCE) return scriptPath;
  } catch {
    // Missing or unreadable -> write atomically below
  }
  await writeFileAtomic(scriptPath, SUPERVISOR_SCRIPT_SOURCE, 0o600);
  return scriptPath;
}
