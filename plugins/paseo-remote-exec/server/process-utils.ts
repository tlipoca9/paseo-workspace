import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class StateMutex {
  private tail: Promise<void> = Promise.resolve();
  private depth = 0;

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    this.depth++;
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      this.depth--;
      release();
    }
  }

  async drain(): Promise<void> {
    await this.tail;
  }

  get pending(): number {
    return this.depth;
  }
}

export async function writeFileAtomic(
  targetPath: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  const fh = await open(tmpPath, "w", mode ?? 0o600);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  await fh.close();
  try {
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function writeJsonAtomic(targetPath: string, data: unknown, mode = 0o600): Promise<void> {
  await writeFileAtomic(targetPath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export async function readJsonIfExists<T>(targetPath: string): Promise<T | null> {
  try {
    const raw = await readFile(targetPath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

export function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export function isEexist(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST";
}

export function isEsrch(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ESRCH";
}

export async function resolveCanonicalStateDir(override?: string): Promise<string> {
  const raw =
    override ||
    process.env.PASEO_REMOTE_EXEC_STATE_DIR ||
    (process.env.PASEO_HOME
      ? path.join(process.env.PASEO_HOME, "remote-exec")
      : path.join(os.homedir(), ".local", "state", "paseo-remote-exec"));
  await mkdir(raw, { recursive: true });
  return realpath(raw);
}

/**
 * Immutable OS boot epoch identifier. Never falls back to wall-clock arithmetic.
 * Returns null if unsupported or unreadable (callers must fail closed on null).
 */
export async function getBootEpoch(): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      return bootId ? `linux:${bootId}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        timeout: 2_000,
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      });
      const uuid = stdout.trim();
      return uuid ? `darwin:${uuid}` : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Returns a stable OS-level start-time token for a PID, or null if unavailable / dead.
 * Linux: field 22 (starttime in clock ticks) of /proc/<pid>/stat.
 * macOS: `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=`.
 */
export async function getProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/stat`, "utf8");
      // Field 2 (comm) may contain spaces/parens, so find the last ')'.
      const rparen = raw.lastIndexOf(")");
      if (rparen === -1) return null;
      const fields = raw.slice(rparen + 2).trim().split(/\s+/);
      // After ')' is field 3 (state = index 0), so field 22 (starttime) is index 19.
      const starttime = fields[19];
      return starttime && /^\d+$/.test(starttime) ? `linux:${starttime}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        timeout: 2_000,
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      });
      const text = stdout.trim();
      return text ? `darwin:${text}` : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !isEsrch(err);
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return !isEsrch(err);
  }
}

export type ProcessIdentity = "same" | "dead" | "different" | "unknown";

export async function checkProcessIdentity(
  pid: number,
  expectedStartTime: string | null,
): Promise<ProcessIdentity> {
  if (!isPidAlive(pid)) return "dead";
  if (!expectedStartTime) return "unknown";
  const current = await getProcessStartTime(pid);
  if (current === null) {
    return isPidAlive(pid) ? "unknown" : "dead";
  }
  return current === expectedStartTime ? "same" : "different";
}

export async function isSameLiveProcess(
  pid: number,
  expectedStartTime: string | null,
): Promise<boolean> {
  return (await checkProcessIdentity(pid, expectedStartTime)) === "same";
}

export async function terminateProcessGroupUntilEsrch(
  pgid: number,
  options?: { escalateMs?: number; maxWaitMs?: number; pollMs?: number },
): Promise<boolean> {
  const escalateMs = options?.escalateMs ?? 5_000;
  const maxWaitMs = options?.maxWaitMs ?? 10_000;
  const pollMs = options?.pollMs ?? 50;

  if (!isProcessGroupAlive(pgid)) return true;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (err) {
    if (isEsrch(err)) return true;
  }

  const start = Date.now();
  let escalated = false;
  while (Date.now() - start < maxWaitMs) {
    if (!isProcessGroupAlive(pgid)) return true;
    if (!escalated && Date.now() - start >= escalateMs) {
      escalated = true;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch (err) {
        if (isEsrch(err)) return true;
      }
    }
    await sleep(pollMs);
  }
  return !isProcessGroupAlive(pgid);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunnerLockRecord {
  pid: number;
  processStartTime: string | null;
  instanceId: string;
  acquiredAt: string;
}

export class RunnerLock {
  readonly lockPath: string;
  readonly instanceId: string;
  private held = false;

  constructor(stateDir: string, instanceId: string = randomUUID()) {
    this.lockPath = path.join(stateDir, "runner.lock");
    this.instanceId = instanceId;
  }

  get isHeld(): boolean {
    return this.held;
  }

  async acquire(options?: {
    retryMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
  }): Promise<boolean> {
    const retryMs = options?.retryMs ?? 3_000;
    const intervalMs = options?.intervalMs ?? 200;
    const signal = options?.signal;
    const deadline = Date.now() + retryMs;
    const myStartTime = await getProcessStartTime(process.pid);
    const payload: RunnerLockRecord = {
      pid: process.pid,
      processStartTime: myStartTime,
      instanceId: this.instanceId,
      acquiredAt: new Date().toISOString(),
    };

    while (true) {
      if (signal?.aborted) return false;
      try {
        const fh = await open(this.lockPath, "wx", 0o600);
        try {
          await fh.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        this.held = true;
        return true;
      } catch (err) {
        if (!isEexist(err)) throw err;
      }

      // Inspect existing lock owner
      const existing = await this.readLockRecord();
      if (!existing) {
        // Lock disappeared or corrupted between open and read; retry immediately
        if (signal?.aborted || Date.now() >= deadline) return false;
        await sleep(Math.min(50, intervalMs), signal);
        continue;
      }

      const ownerAlive = await this.isLockOwnerAlive(existing);
      if (!ownerAlive) {
        // Stale lock: remove only if still the same lock record, then re-attempt atomic wx
        try {
          const recheck = await this.readLockRecord();
          if (recheck && recheck.instanceId === existing.instanceId && recheck.pid === existing.pid) {
            await unlink(this.lockPath).catch(() => undefined);
          }
        } catch {
          // Retry loop will re-check
        }
        continue;
      }

      if (signal?.aborted || Date.now() >= deadline) {
        return false;
      }
      await sleep(intervalMs, signal);
    }
  }

  async release(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    try {
      const existing = await this.readLockRecord();
      if (existing && existing.instanceId === this.instanceId) {
        await unlink(this.lockPath).catch(() => undefined);
      }
    } catch {
      // Best-effort release on teardown
    }
  }

  private async readLockRecord(): Promise<RunnerLockRecord | null> {
    try {
      const raw = await readFile(this.lockPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RunnerLockRecord>;
      if (typeof parsed.pid !== "number" || typeof parsed.instanceId !== "string") {
        return null;
      }
      return {
        pid: parsed.pid,
        processStartTime: typeof parsed.processStartTime === "string" ? parsed.processStartTime : null,
        instanceId: parsed.instanceId,
        acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : "",
      };
    } catch {
      return null;
    }
  }

  private async isLockOwnerAlive(record: RunnerLockRecord): Promise<boolean> {
    const identity = await checkProcessIdentity(record.pid, record.processStartTime);
    return identity === "same" || identity === "unknown";
  }
}

export function isPathEqualOrInside(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPathOverlapping(aRealPath: string, bRealPath: string): boolean {
  return isPathEqualOrInside(aRealPath, bRealPath) || isPathEqualOrInside(bRealPath, aRealPath);
}
