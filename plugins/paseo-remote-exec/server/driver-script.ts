import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkProcessIdentity, isPidAlive } from "./process-utils.ts";

/**
 * Self-contained detached local SSH driver written to `<stateDir>/ssh-driver.mjs`.
 *
 * Keeps remote SSH jobs alive across Paseo plugin reloads and daemon restarts by:
 * - Owning the `ssh` subprocess and its stdout/stderr pipes outside the plugin process
 * - Stripping `${marker} <payload>` control lines with O(1) memory while streaming
 *   output directly to `output.log` (capped at `maxLogBytes`)
 * - Atomically publishing `driver.json` (PID + OS start time), `phase.json`, and `exit.json`
 * - Ignoring `SIGHUP` so parent plugin exit/reload never terminates running remote jobs
 * - Handling explicit `SIGTERM`/`SIGINT` cancellation and fallback/EOF-grace timeouts cleanly
 */
export const SSH_DRIVER_SCRIPT_VERSION = 2;

export interface DetachedDriverSpec {
  jobId: string;
  binary: string;
  argv: string[];
  marker: string;
  payloadTarPath: string;
  logPath: string;
  metaPath: string;
  phasePath: string;
  exitPath: string;
  cancelPath: string;
  timeoutSeconds: number;
  postExitEofGraceMs: number;
  maxLogBytes: number;
}

export interface DetachedDriverMeta {
  version: number;
  jobId: string;
  driverPid: number;
  driverStartTime: string | null;
  sshPid: number | null;
  startedAtMs: number;
}

export interface DetachedDriverPhase {
  phase: "running";
  updatedAtMs: number;
}

export interface DetachedDriverExit {
  version: number;
  jobId: string;
  driverPid: number;
  sshExitCode: number | null;
  spawnError: string | null;
  parsedExit: {
    exitCode: number;
    timedOut: boolean;
    canceled: boolean;
    ownershipUncertain: boolean;
    error: string | null;
  } | null;
  localTimedOut: boolean;
  cancelRequested: boolean;
  logBytes: number;
  logTruncated: boolean;
  finishedAt: string;
}

export const SSH_DRIVER_SCRIPT = `// paseo-remote-exec detached ssh driver v${SSH_DRIVER_SCRIPT_VERSION}
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";

const specPath = process.argv[2];
if (!specPath) process.exit(2);

let spec;
try {
  spec = JSON.parse(readFileSync(specPath, "utf8"));
  try {
    unlinkSync(specPath);
  } catch {
    // Best-effort cleanup of spec file
  }
} catch {
  process.exit(3);
}

const {
  jobId,
  binary,
  argv,
  marker,
  payloadTarPath,
  logPath,
  metaPath,
  phasePath,
  exitPath,
  cancelPath,
  timeoutSeconds,
  postExitEofGraceMs,
  maxLogBytes,
} = spec;

function writeJsonAtomic(targetPath, data) {
  const tmpPath = \`\${targetPath}.\${process.pid}.\${Date.now()}.\${Math.random().toString(16).slice(2, 8)}.tmp\`;
  writeFileSync(tmpPath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

function readSelfStartTime() {
  try {
    if (process.platform === "linux") {
      const statText = readFileSync("/proc/self/stat", "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen !== -1) {
        const fields = statText.slice(closeParen + 2).trim().split(/\\s+/);
        if (fields.length > 19 && /^\\d+$/.test(fields[19])) return \`linux:\${fields[19]}\`;
      }
      return null;
    }
    if (process.platform === "darwin") {
      const out = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      }).trim();
      return out ? \`darwin:\${out}\` : null;
    }
    return null;
  } catch {
    return null;
  }
}

function safeUnlink(p) {
  if (!p) return;
  try {
    unlinkSync(p);
  } catch {
    // Ignore cleanup errors
  }
}

let payloadBuf;
try {
  payloadBuf = readFileSync(payloadTarPath);
  safeUnlink(payloadTarPath);
} catch (err) {
  try {
    writeJsonAtomic(exitPath, {
      version: ${SSH_DRIVER_SCRIPT_VERSION},
      jobId,
      driverPid: process.pid,
      sshExitCode: null,
      spawnError: \`payload_tar_read_failed: \${err?.message ?? String(err)}\`,
      parsedExit: null,
      localTimedOut: false,
      cancelRequested: Boolean(cancelPath && existsSync(cancelPath)),
      logBytes: 0,
      logTruncated: false,
      finishedAt: new Date().toISOString(),
    });
  } catch {
    // Best-effort
  }
  process.exit(0);
}

let logFd;
try {
  logFd = openSync(logPath, "w", 0o600);
} catch (err) {
  try {
    writeJsonAtomic(exitPath, {
      version: ${SSH_DRIVER_SCRIPT_VERSION},
      jobId,
      driverPid: process.pid,
      sshExitCode: null,
      spawnError: \`log_open_failed: \${err?.message ?? String(err)}\`,
      parsedExit: null,
      localTimedOut: false,
      cancelRequested: Boolean(cancelPath && existsSync(cancelPath)),
      logBytes: 0,
      logTruncated: false,
      finishedAt: new Date().toISOString(),
    });
  } catch {
    // Best-effort
  }
  process.exit(0);
}

let logBytes = 0;
let logTruncated = false;
function writeLogChunk(chunk) {
  if (!chunk || chunk.byteLength === 0) return;
  if (logBytes >= maxLogBytes) {
    logTruncated = true;
    return;
  }
  const remaining = maxLogBytes - logBytes;
  const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
  if (slice.byteLength < chunk.byteLength) logTruncated = true;
  logBytes += slice.byteLength;
  try {
    writeSync(logFd, slice);
  } catch {
    // Ignore log write failure
  }
}

const MAX_MARKER_LINE_BYTES = 4096;
const prefixBuf = Buffer.from(\`\${marker} \`, "utf8");
const prefixFirstByte = prefixBuf[0];
const prefixLps = new Int32Array(prefixBuf.byteLength);
{
  let kmpLen = 0;
  for (let i = 1; i < prefixBuf.byteLength; i++) {
    while (kmpLen > 0 && prefixBuf[i] !== prefixBuf[kmpLen]) {
      kmpLen = prefixLps[kmpLen - 1];
    }
    if (prefixBuf[i] === prefixBuf[kmpLen]) {
      kmpLen += 1;
      prefixLps[i] = kmpLen;
    }
  }
}
let matchedPrefixLen = 0;
let inControlLine = false;
let controlBuf = Buffer.alloc(0);

function parseControlLine(payload) {
  const out = {};
  const tokens = payload.trim().split(" ");
  let matched = false;
  for (const tok of tokens) {
    if (tok === "PHASE=syncing") {
      out.phase = "syncing";
      matched = true;
    } else if (tok === "PHASE=running") {
      out.phase = "running";
      matched = true;
    } else if (tok.startsWith("EXIT=")) {
      const n = Number(tok.slice("EXIT=".length));
      if (Number.isInteger(n)) {
        out.exitCode = n;
        matched = true;
      }
    } else if (tok.startsWith("TIMED_OUT=")) {
      out.timedOut = tok.slice("TIMED_OUT=".length) === "1";
      matched = true;
    } else if (tok.startsWith("CANCELED=")) {
      out.canceled = tok.slice("CANCELED=".length) === "1";
      matched = true;
    } else if (tok.startsWith("OWNERSHIP_UNCERTAIN=")) {
      out.ownershipUncertain = tok.slice("OWNERSHIP_UNCERTAIN=".length) === "1";
      matched = true;
    } else if (tok.startsWith("ERROR_B64=")) {
      const b64 = tok.slice("ERROR_B64=".length);
      if (b64.length > 0) {
        try {
          out.error = Buffer.from(b64, "base64").toString("utf8").trim() || null;
        } catch {
          out.error = b64;
        }
      } else {
        out.error = null;
      }
      matched = true;
    }
  }
  return matched ? out : null;
}

let child = null;
let settled = false;
let cancelRequested = false;
let localTimedOut = false;
let spawnErrorMsg = null;
let parsedExit = null;
let fallbackTimer = null;
let postExitTimer = null;
let escalateTimer = null;
let phaseWritten = false;

function signalChildPgroup(sig) {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Child already exited
    }
  }
}

function terminateChildTree() {
  signalChildPgroup("SIGTERM");
  if (!escalateTimer) {
    escalateTimer = setTimeout(() => {
      if (!settled) signalChildPgroup("SIGKILL");
    }, 1000);
  }
}

function onControlLine(payload) {
  const parsed = parseControlLine(payload);
  if (!parsed) return;
  if (parsed.phase === "running" && !phaseWritten) {
    phaseWritten = true;
    try {
      writeJsonAtomic(phasePath, { phase: "running", updatedAtMs: Date.now() });
    } catch {
      // Best-effort phase publish
    }
  }
  if (parsed.exitCode !== undefined) {
    parsedExit = {
      exitCode: parsed.exitCode,
      timedOut: Boolean(parsed.timedOut),
      canceled: Boolean(parsed.canceled),
      ownershipUncertain: Boolean(parsed.ownershipUncertain),
      error: parsed.error ?? null,
    };
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (!postExitTimer) {
      postExitTimer = setTimeout(() => {
        if (!settled) {
          signalChildPgroup("SIGTERM");
          setTimeout(() => {
            if (!settled) signalChildPgroup("SIGKILL");
          }, 500);
        }
      }, postExitEofGraceMs);
    }
  }
}

const SCANNER_BATCH_FLUSH_BYTES = 65536;

function pushStderrChunk(chunk) {
  const len = chunk.byteLength;
  if (len === 0) return;
  const patLen = prefixBuf.byteLength;

  if (!inControlLine && matchedPrefixLen === 0 && chunk.indexOf(prefixFirstByte) === -1) {
    writeLogChunk(chunk);
    return;
  }

  let staging = null;
  let stagingLen = 0;

  function flushStaging() {
    if (staging && stagingLen > 0) {
      writeLogChunk(stagingLen === staging.byteLength ? staging : staging.subarray(0, stagingLen));
      staging = null;
      stagingLen = 0;
    }
  }

  function appendData(src, start, end) {
    let pos = start;
    while (pos < end) {
      const n = end - pos;
      if (stagingLen === 0 && n >= SCANNER_BATCH_FLUSH_BYTES) {
        writeLogChunk(pos === 0 && end === src.byteLength ? src : src.subarray(pos, end));
        return;
      }
      if (!staging) {
        staging = Buffer.allocUnsafe(
          Math.min(SCANNER_BATCH_FLUSH_BYTES, Math.max(4096, len + patLen)),
        );
      }
      const space = staging.byteLength - stagingLen;
      const take = n <= space ? n : space;
      if (take === 1) {
        staging[stagingLen] = src[pos];
      } else {
        src.copy(staging, stagingLen, pos, pos + take);
      }
      stagingLen += take;
      pos += take;
      if (stagingLen === staging.byteLength) {
        flushStaging();
      }
    }
  }

  let i = 0;
  while (i < len) {
    if (inControlLine) {
      const nlIdx = chunk.indexOf(0x0a, i);
      const end = nlIdx === -1 ? len : nlIdx;
      const piece = chunk.subarray(i, end);
      if (controlBuf.byteLength + piece.byteLength > MAX_MARKER_LINE_BYTES) {
        appendData(prefixBuf, 0, patLen);
        if (controlBuf.byteLength > 0) appendData(controlBuf, 0, controlBuf.byteLength);
        controlBuf = Buffer.alloc(0);
        inControlLine = false;
        continue;
      }
      if (piece.byteLength > 0) {
        controlBuf = controlBuf.byteLength === 0 ? Buffer.from(piece) : Buffer.concat([controlBuf, piece]);
      }
      if (nlIdx !== -1) {
        flushStaging();
        const payload = controlBuf.toString("utf8").replace(/\\r$/, "");
        controlBuf = Buffer.alloc(0);
        inControlLine = false;
        onControlLine(payload);
        i = nlIdx + 1;
        continue;
      }
      flushStaging();
      return;
    }

    if (matchedPrefixLen === 0) {
      const hit = chunk.indexOf(prefixFirstByte, i);
      if (hit === -1) {
        appendData(chunk, i, len);
        flushStaging();
        return;
      }
      if (hit > i) {
        appendData(chunk, i, hit);
      }
      matchedPrefixLen = 1;
      i = hit + 1;
      if (matchedPrefixLen === patLen) {
        matchedPrefixLen = 0;
        inControlLine = true;
      }
      continue;
    }

    const byte = chunk[i];
    if (byte === prefixBuf[matchedPrefixLen]) {
      matchedPrefixLen += 1;
      i += 1;
      if (matchedPrefixLen === patLen) {
        matchedPrefixLen = 0;
        inControlLine = true;
      }
      continue;
    }

    const prevMatched = matchedPrefixLen;
    const nextMatched = prefixLps[prevMatched - 1];
    const spillLen = prevMatched - nextMatched;
    if (spillLen > 0) {
      appendData(prefixBuf, 0, spillLen);
    }
    matchedPrefixLen = nextMatched;
  }

  flushStaging();
}

function flushStderrScanner() {
  if (inControlLine) {
    const payload = controlBuf.toString("utf8").replace(/\\r$/, "");
    controlBuf = Buffer.alloc(0);
    inControlLine = false;
    onControlLine(payload);
    return;
  }
  if (matchedPrefixLen > 0) {
    writeLogChunk(prefixBuf.subarray(0, matchedPrefixLen));
    matchedPrefixLen = 0;
  }
}

function finalize(sshExitCode) {
  if (settled) return;
  settled = true;
  if (fallbackTimer) clearTimeout(fallbackTimer);
  if (postExitTimer) clearTimeout(postExitTimer);
  if (escalateTimer) clearTimeout(escalateTimer);

  flushStderrScanner();
  try {
    closeSync(logFd);
  } catch {
    // Ignore close error
  }

  const wasCanceled = cancelRequested || Boolean(cancelPath && existsSync(cancelPath));
  try {
    writeJsonAtomic(exitPath, {
      version: ${SSH_DRIVER_SCRIPT_VERSION},
      jobId,
      driverPid: process.pid,
      sshExitCode,
      spawnError: spawnErrorMsg,
      parsedExit,
      localTimedOut,
      cancelRequested: wasCanceled,
      logBytes,
      logTruncated,
      finishedAt: new Date().toISOString(),
    });
  } catch {
    // Best-effort exit sentinel write
  }
  process.exit(0);
}

process.on("SIGHUP", () => {
  // Ignore hangup so Paseo plugin reload or daemon restart never kills running remote SSH jobs.
});
process.on("SIGTERM", () => {
  cancelRequested = true;
  terminateChildTree();
});
process.on("SIGINT", () => {
  cancelRequested = true;
  terminateChildTree();
});

const driverStartTime = readSelfStartTime();

// Fail closed before spawning if cancellation already arrived
if (cancelRequested || (cancelPath && existsSync(cancelPath))) {
  cancelRequested = true;
  payloadBuf = null;
  finalize(null);
}

try {
  child = spawn(binary, argv, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
} catch (err) {
  spawnErrorMsg = err?.message ?? String(err);
  finalize(null);
}

try {
  writeJsonAtomic(metaPath, {
    version: ${SSH_DRIVER_SCRIPT_VERSION},
    jobId,
    driverPid: process.pid,
    driverStartTime,
    sshPid: child.pid ?? null,
    startedAtMs: Date.now(),
  });
} catch {
  // Best-effort metadata publish
}

if (child.stdin) {
  child.stdin.on("error", () => {
    // Ignore EPIPE when ssh closes early (e.g., auth failure)
  });
  child.stdin.end(payloadBuf);
}
payloadBuf = null;

fallbackTimer = setTimeout(() => {
  if (settled) return;
  localTimedOut = true;
  terminateChildTree();
}, (timeoutSeconds + 20) * 1000);

child.stdout?.on("data", (chunk) => writeLogChunk(chunk));
child.stderr?.on("data", (chunk) => pushStderrChunk(chunk));
child.on("error", (err) => {
  spawnErrorMsg = err?.message ?? String(err);
  finalize(null);
});
child.on("close", (code) => {
  finalize(code);
});

if (cancelRequested || (cancelPath && existsSync(cancelPath))) {
  cancelRequested = true;
  terminateChildTree();
}
`;

export async function ensureDriverScript(stateDir: string): Promise<string> {
  await mkdir(stateDir, { recursive: true });
  const scriptPath = path.join(stateDir, "ssh-driver.mjs");
  const existing = await readFile(scriptPath, "utf8").catch(() => null);
  if (existing === SSH_DRIVER_SCRIPT) return scriptPath;
  const tmpPath = path.join(
    stateDir,
    `.ssh-driver.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  await writeFile(tmpPath, SSH_DRIVER_SCRIPT, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmpPath, scriptPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  return scriptPath;
}

export function isLocalPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  return isPidAlive(pid);
}

export function readLocalProcessStartTimeSync(pid: number | null | undefined): string | null {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen !== -1) {
        const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
        if (fields.length > 19 && /^\d+$/.test(fields[19]!)) return `linux:${fields[19]}`;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      }).trim();
      return out ? `darwin:${out}` : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function isLocalProcessAliveWithIdentity(
  pid: number | null | undefined,
  expectedStartTime: string | null | undefined,
): Promise<boolean> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  const identity = await checkProcessIdentity(pid, expectedStartTime ?? null);
  return identity === "same" || identity === "unknown";
}
