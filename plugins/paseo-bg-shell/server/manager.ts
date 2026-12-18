import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const MAX_LOG_READ_BYTES = 50 * 1024;
const DEFAULT_BATCH_TIMEOUT_SEC = 60;
const MAX_BATCH_OUTPUT_BYTES = 32 * 1024;

export type BgTaskStatus = "running" | "completed" | "failed" | "killed" | "timed_out";

export interface BgTaskSnapshot {
  id: string;
  agentId: string;
  name: string;
  command: string;
  cwd: string;
  status: BgTaskStatus;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  logPath: string;
}

interface BgTaskRecord extends BgTaskSnapshot {
  startedAtMs: number;
  child: ChildProcess | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  killRequested: boolean;
  timedOut: boolean;
}

export interface BatchCommandInput {
  label?: string;
  command: string;
  cwd?: string;
}

export interface BatchCommandResult {
  label: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  truncated: boolean;
}

function defaultShell(): string {
  if (process.platform === "darwin") return "/bin/zsh";
  return "/bin/sh";
}

function terminateProcessTree(child: ChildProcess | null, sig: NodeJS.Signals): void {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Process already exited.
    }
  }
}

function runOneBatchCommand(
  item: BatchCommandInput,
  index: number,
  defaultCwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<BatchCommandResult> {
  const label = item.label?.trim() || `cmd-${index + 1}`;
  const cwd = item.cwd ? (path.isAbsolute(item.cwd) ? item.cwd : path.resolve(defaultCwd, item.cwd)) : defaultCwd;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const child = spawn(defaultShell(), ["-c", item.command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const appendChunk = (chunk: Buffer) => {
      if (totalBytes >= MAX_BATCH_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_BATCH_OUTPUT_BYTES - totalBytes;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        chunks.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, "SIGTERM");
      setTimeout(() => terminateProcessTree(child, "SIGKILL"), 2000).unref();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      terminateProcessTree(child, "SIGTERM");
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      resolve({
        label,
        command: item.command,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString("utf8").trimEnd(),
        truncated,
      });
    };

    child.on("error", (err) => {
      chunks.push(Buffer.from(`spawn error: ${err.message}`, "utf8"));
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

export async function runShellBatch(
  commands: readonly BatchCommandInput[],
  options: {
    cwd: string;
    timeoutSeconds?: number;
    outputMode?: "compact" | "full";
    signal?: AbortSignal;
  },
): Promise<{
  results: BatchCommandResult[];
  anyFailed: boolean;
  text: string;
}> {
  const timeoutMs = Math.max(1, options.timeoutSeconds ?? DEFAULT_BATCH_TIMEOUT_SEC) * 1000;
  const outputMode = options.outputMode ?? "compact";
  const results = await Promise.all(
    commands.map((cmd, idx) => runOneBatchCommand(cmd, idx, options.cwd, timeoutMs, options.signal)),
  );
  const anyFailed = results.some((r) => r.timedOut || r.exitCode !== 0);

  const sections = results.map((res) => {
    const status = res.timedOut ? "TIMEOUT" : res.exitCode === 0 ? "OK" : `FAIL (exit ${res.exitCode})`;
    const header = `=== [${res.label}] ${status} (${res.durationMs}ms) ===`;
    if (!res.output) {
      return `${header}\n(no output)`;
    }
    if (outputMode === "compact" && !res.timedOut && res.exitCode === 0) {
      const lines = res.output.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const tail = lines.slice(-5).join("\n");
      const note = lines.length > 5 ? `(${lines.length - 5} earlier lines omitted)\n` : "";
      return `${header}\n${note}${tail}`;
    }
    const suffix = res.truncated ? "\n... (output truncated at 32KB)" : "";
    return `${header}\n${res.output}${suffix}`;
  });

  return {
    results,
    anyFailed,
    text: sections.join("\n\n"),
  };
}

export function formatTerminalNotification(task: BgTaskSnapshot): string {
  return [
    "<background-task-notification>",
    `taskId: ${task.id}`,
    `name: ${task.name}`,
    `status: ${task.status}`,
    `exitCode: ${task.exitCode ?? "null"}`,
    `durationMs: ${task.durationMs}`,
    `logPath: ${task.logPath}`,
    "Use bg_logs if you need the output details.",
    "</background-task-notification>",
  ].join("\n");
}

export class BackgroundTaskManager {
  private readonly logDir: string;
  private readonly tasks = new Map<string, BgTaskRecord>();

  constructor(logDir = path.join(os.homedir(), ".paseo", "plugin-data", "paseo-bg-shell")) {
    this.logDir = logDir;
  }

  private toSnapshot(rec: BgTaskRecord): BgTaskSnapshot {
    return {
      id: rec.id,
      agentId: rec.agentId,
      name: rec.name,
      command: rec.command,
      cwd: rec.cwd,
      status: rec.status,
      pid: rec.pid,
      exitCode: rec.exitCode,
      signal: rec.signal,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      durationMs: rec.endedAt ? rec.durationMs : Date.now() - rec.startedAtMs,
      logPath: rec.logPath,
    };
  }

  private resolveTask(agentId: string, taskId: string): BgTaskRecord {
    const exact = this.tasks.get(taskId);
    if (exact && exact.agentId === agentId) return exact;

    const matches = [...this.tasks.values()].filter(
      (t) => t.agentId === agentId && t.id.startsWith(taskId),
    );
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new Error(`Ambiguous taskId prefix "${taskId}" (${matches.length} matches).`);
    }
    throw new Error(`Unknown background task "${taskId}".`);
  }

  async start(input: {
    agentId: string;
    cwd: string;
    name: string;
    command: string;
    timeoutSeconds?: number;
    notifyOnCompletion?: boolean;
    onTerminal?: (snapshot: BgTaskSnapshot) => void | Promise<void>;
  }): Promise<BgTaskSnapshot> {
    await mkdir(this.logDir, { recursive: true });
    const id = randomBytes(4).toString("hex");
    const logPath = path.join(this.logDir, `${id}.log`);
    const logStream = createWriteStream(logPath, { flags: "a" });
    const startedAtMs = Date.now();

    const child = spawn(defaultShell(), ["-c", input.command], {
      cwd: input.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const record: BgTaskRecord = {
      id,
      agentId: input.agentId,
      name: input.name,
      command: input.command,
      cwd: input.cwd,
      status: "running",
      pid: child.pid ?? null,
      exitCode: null,
      signal: null,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: null,
      durationMs: 0,
      logPath,
      startedAtMs,
      child,
      timeoutTimer: null,
      killRequested: false,
      timedOut: false,
    };
    this.tasks.set(id, record);

    child.stdout?.pipe(logStream, { end: false });
    child.stderr?.pipe(logStream, { end: false });

    if (input.timeoutSeconds && input.timeoutSeconds > 0) {
      record.timeoutTimer = setTimeout(() => {
        if (record.status !== "running") return;
        record.timedOut = true;
        terminateProcessTree(record.child, "SIGTERM");
        setTimeout(() => terminateProcessTree(record.child, "SIGKILL"), 2000).unref();
      }, input.timeoutSeconds * 1000);
      record.timeoutTimer.unref();
    }

    const finalize = (code: number | null, sig: NodeJS.Signals | null) => {
      if (record.status !== "running") return;
      if (record.timeoutTimer) {
        clearTimeout(record.timeoutTimer);
        record.timeoutTimer = null;
      }
      record.child = null;
      record.exitCode = code;
      record.signal = sig;
      record.endedAt = new Date().toISOString();
      record.durationMs = Date.now() - record.startedAtMs;

      if (record.timedOut) {
        record.status = "timed_out";
      } else if (record.killRequested) {
        record.status = "killed";
      } else if (code === 0) {
        record.status = "completed";
      } else {
        record.status = "failed";
      }

      logStream.end();

      if (input.notifyOnCompletion !== false && input.onTerminal) {
        void Promise.resolve(input.onTerminal(this.toSnapshot(record))).catch(() => {});
      }
    };

    child.on("error", (err) => {
      logStream.write(`\n[paseo-bg-shell] spawn error: ${err.message}\n`);
      finalize(1, null);
    });
    child.on("close", (code, sig) => {
      finalize(code, sig);
    });

    return this.toSnapshot(record);
  }

  getStatus(agentId: string, taskId?: string): BgTaskSnapshot[] {
    if (taskId) {
      return [this.toSnapshot(this.resolveTask(agentId, taskId))];
    }
    return [...this.tasks.values()]
      .filter((t) => t.agentId === agentId)
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map((t) => this.toSnapshot(t));
  }

  async readLogs(
    agentId: string,
    taskId: string,
    options: { maxBytes?: number; tail?: boolean } = {},
  ): Promise<{
    task: BgTaskSnapshot;
    content: string;
    truncated: boolean;
    totalBytes: number;
  }> {
    const rec = this.resolveTask(agentId, taskId);
    const maxBytes = Math.max(1, Math.min(options.maxBytes ?? 16 * 1024, MAX_LOG_READ_BYTES));
    const tail = options.tail !== false;

    const info = await stat(rec.logPath).catch(() => null);
    const totalBytes = info?.size ?? 0;
    if (totalBytes === 0) {
      return { task: this.toSnapshot(rec), content: "", truncated: false, totalBytes: 0 };
    }

    const readLen = Math.min(totalBytes, maxBytes);
    const offset = tail ? totalBytes - readLen : 0;
    const fh = await open(rec.logPath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, offset);
      return {
        task: this.toSnapshot(rec),
        content: buf.toString("utf8"),
        truncated: totalBytes > readLen,
        totalBytes,
      };
    } finally {
      await fh.close();
    }
  }

  kill(agentId: string, taskId: string): BgTaskSnapshot {
    const rec = this.resolveTask(agentId, taskId);
    if (rec.status !== "running") {
      throw new Error(`Background task "${rec.id}" is already ${rec.status}.`);
    }
    rec.killRequested = true;
    terminateProcessTree(rec.child, "SIGTERM");
    setTimeout(() => {
      if (rec.status === "running") {
        terminateProcessTree(rec.child, "SIGKILL");
      }
    }, 2000).unref();
    return this.toSnapshot(rec);
  }

  dispose(): void {
    for (const rec of this.tasks.values()) {
      if (rec.timeoutTimer) {
        clearTimeout(rec.timeoutTimer);
        rec.timeoutTimer = null;
      }
      if (rec.status === "running") {
        rec.killRequested = true;
        terminateProcessTree(rec.child, "SIGTERM");
      }
    }
    this.tasks.clear();
  }
}
