/**
 * Detached background-task supervisor script written to `<logDir>/runner.mjs`.
 *
 * Keeps background shell commands alive across Paseo daemon restarts and plugin
 * reloads by writing stdout/stderr directly to the log file descriptor (no pipes
 * tethered to the plugin host), enforcing timeouts independently, forwarding
 * stop signals to the child's process group, and atomically persisting exit
 * metadata to `<id>.exit.json`.
 */
export const BG_RUNNER_SCRIPT_VERSION = 1;

export const BG_RUNNER_SCRIPT = `// paseo-bg-shell detached supervisor v${BG_RUNNER_SCRIPT_VERSION}
import { spawn } from "node:child_process";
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
    // Best-effort cleanup of spec file carrying env vars.
  }
} catch {
  process.exit(3);
}

const {
  id,
  shell,
  command,
  cwd,
  env,
  logPath,
  metaPath,
  exitPath,
  stopPath,
  timeoutSeconds,
  startedAtMs,
} = spec;

function writeJsonAtomic(targetPath, data) {
  const tmpPath = \`\${targetPath}.\${process.pid}.\${Date.now()}.tmp\`;
  writeFileSync(tmpPath, JSON.stringify(data), "utf8");
  renameSync(tmpPath, targetPath);
}

let logFd;
try {
  logFd = openSync(logPath, "a");
} catch {
  process.exit(4);
}

let child = null;
let settled = false;
let timedOut = false;
let killRequested = false;
let timeoutTimer = null;
let escalateTimer = null;

function killTree(sig) {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Child already exited.
    }
  }
}

function requestStop(isTimeout) {
  if (settled) return;
  if (isTimeout) {
    timedOut = true;
    try {
      writeSync(
        logFd,
        \`\\n[paseo-bg-shell] Timed out after \${timeoutSeconds}s; terminating process...\\n\`,
      );
    } catch {
      // Ignore log write failure.
    }
  } else {
    killRequested = true;
  }

  killTree("SIGTERM");
  if (!escalateTimer) {
    escalateTimer = setTimeout(() => {
      if (!settled) killTree("SIGKILL");
    }, 2000);
    escalateTimer.unref();
  }
}

process.on("SIGTERM", () => requestStop(false));
process.on("SIGINT", () => requestStop(false));
process.on("SIGHUP", () => {
  // Ignore hangup so parent terminal/daemon exit never kills the supervised job.
});

function finalize(code, sig) {
  if (settled) return;
  settled = true;
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }
  if (escalateTimer) {
    clearTimeout(escalateTimer);
    escalateTimer = null;
  }

  const wasStopped = killRequested || (typeof stopPath === "string" && existsSync(stopPath));
  let status;
  if (timedOut) {
    status = "timed_out";
  } else if (wasStopped) {
    status = "killed";
  } else if (code === 0) {
    status = "completed";
  } else {
    status = "failed";
  }

  const endedAtMs = Date.now();
  try {
    writeJsonAtomic(exitPath, {
      id,
      runnerPid: process.pid,
      childPid: child?.pid ?? null,
      status,
      exitCode: code,
      signal: sig,
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs: Math.max(0, endedAtMs - (typeof startedAtMs === "number" ? startedAtMs : endedAtMs)),
      timedOut,
      killed: wasStopped,
    });
  } catch {
    // Best-effort exit sentinel write.
  }

  try {
    closeSync(logFd);
  } catch {
    // Ignore close error.
  }
  process.exit(0);
}

try {
  child = spawn(shell, ["-c", command], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
} catch (err) {
  try {
    writeSync(logFd, \`\\n[paseo-bg-shell] spawn error: \${err?.message ?? String(err)}\\n\`);
  } catch {
    // Ignore log write failure.
  }
  finalize(1, null);
}

try {
  writeJsonAtomic(metaPath, {
    id,
    runnerPid: process.pid,
    childPid: child.pid ?? null,
    startedAtMs,
  });
} catch {
  // Best-effort metadata publish.
}

if (timeoutSeconds && timeoutSeconds > 0) {
  timeoutTimer = setTimeout(() => requestStop(true), timeoutSeconds * 1000);
  timeoutTimer.unref();
}

// Handle stop requests that arrived before the child finished spawning.
if (killRequested || (typeof stopPath === "string" && existsSync(stopPath))) {
  requestStop(false);
}

child.on("error", (err) => {
  try {
    writeSync(logFd, \`\\n[paseo-bg-shell] spawn error: \${err.message}\\n\`);
  } catch {
    // Ignore log write failure.
  }
  finalize(1, null);
});

child.on("close", (code, sig) => {
  finalize(code, sig);
});
`;
