import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { bgTaskSnapshotSchema, type BgTaskSnapshot, type TaskErrorCode } from "../shared/contracts.ts";
import { BG_RUNNER_SCRIPT } from "./runner-script.ts";

export type { BgTaskSnapshot };
export const MAX_LOG_READ_BYTES = 50 * 1024;
const DEFAULT_MAX_NOTIFY_ATTEMPTS = 5;
const DEFAULT_NOTIFY_RETRY_MS = 10_000;
const MAX_NOTIFICATION_LABEL_CHARS = 120;
export type TerminalNotifier = (snapshot: BgTaskSnapshot) => void | Promise<void>;
export interface BackgroundTaskManagerOptions {
  retryIntervalMs?: number;
  maxNotifyAttempts?: number;
}
type Start = Pick<BgTaskSnapshot, "agentId" | "cwd" | "name" | "command"> & {
  workspaceId?: string | null;
  timeoutSeconds?: number | null;
  notifyOnCompletion?: boolean;
  onTerminal?: TerminalNotifier;
};
type Task = {
  data: BgTaskSnapshot;
  started: number;
  attempts: number;
  sending?: boolean;
  unsupportedHost?: boolean;
  onTerminal?: TerminalNotifier;
  escalation?: NodeJS.Timeout;
};
// Older task files omit fields that were added with detached supervisors.
const storedTask = bgTaskSnapshotSchema.extend({
  workspaceId: z.string().nullable().default(null), cwd: z.string().default(""),
  status: bgTaskSnapshotSchema.shape.status.default("interrupted"),
  pid: bgTaskSnapshotSchema.shape.pid.default(null),
  exitCode: z.number().nullable().default(null), signal: z.string().nullable().default(null),
  startedAt: z.string().default(() => new Date().toISOString()),
  endedAt: z.string().nullable().default(null), durationMs: z.number().default(0),
  notifyOnCompletion: z.boolean().default(true),
  notificationAbandoned: z.boolean().optional(),
  note: bgTaskSnapshotSchema.shape.note.catch(null),
});
const pid = z.number().int().positive();
const metadata = z.object({ id: z.string(), runnerPid: pid, childPid: pid.nullable() });
const exit = metadata.extend({
  status: z.enum(["completed", "failed", "timed_out", "killed"]),
  endedAt: z.string(), durationMs: z.number().nonnegative(),
  exitCode: z.number().nullable(), signal: z.string().nullable(),
});

export class TaskError extends Error {
  readonly code: TaskErrorCode;
  constructor(code: TaskErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function read<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

function writeAtomic(file: string, contents: string) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* The temporary file may not exist. */ }
    throw error;
  }
}

function alive(pid?: number | null): pid is number {
  if (!pid) return false;
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signal(pid: number, sig: NodeJS.Signals, group = false) {
  try {
    process.kill(group ? -pid : pid, sig);
  } catch {
    if (group) signal(pid, sig);
  }
}

function forceStop({ pid, runnerPid }: BgTaskSnapshot) {
  if (alive(pid)) signal(pid, "SIGKILL", true);
  if (alive(runnerPid)) signal(runnerPid, "SIGKILL");
}

function snapshot({ data, started }: Task) {
  const durationMs = data.endedAt ? data.durationMs : Math.max(0, Date.now() - started);
  return { ...data, durationMs };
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

export class NotifyUnsupportedError extends Error {
  readonly code = "notify_unsupported";
  constructor(message = "Paseo host does not support agent.notify(); update the Paseo host.") {
    super(message);
    this.name = "NotifyUnsupportedError";
  }
}

export function formatBgNotificationLabel(task: BgTaskSnapshot): string {
  const raw = task.name || task.command || task.id;
  const cleaned = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const base = cleaned || task.id;
  return base.slice(0, MAX_NOTIFICATION_LABEL_CHARS);
}

export interface NotificationDeliveryClient {
  agents: {
    ref(agentId: string): {
      notify?(
        text: string,
        options?: {
          label?: string;
          source?: string;
          messageId?: string;
          activeTurnBehavior?: "steer" | "queue";
        },
      ): Promise<void>;
    };
  };
}

export async function deliverTerminalNotification(
  paseo: NotificationDeliveryClient,
  task: BgTaskSnapshot,
): Promise<void> {
  const ref = paseo.agents.ref(task.agentId);
  if (typeof ref.notify !== "function") {
    throw new NotifyUnsupportedError();
  }
  await ref.notify(formatTerminalNotification(task), {
    messageId: `bg-task-notify:${task.id}`,
    label: formatBgNotificationLabel(task),
    source: "paseo-bg-shell",
  });
}

function isPermanentNotifyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return (
    /Agent not found/i.test(msg) ||
    code === "agent_not_found" ||
    code === "agent_request_outcome_unknown" ||
    code === "agent_request_key_conflict" ||
    /agent_request_outcome_unknown|agent_request_key_conflict/i.test(msg)
  );
}

function needsNotificationDelivery(data: BgTaskSnapshot): boolean {
  return (
    data.status !== "running" &&
    data.notifyOnCompletion &&
    !data.notificationDelivered &&
    !data.notificationAbandoned
  );
}

export class BackgroundTaskManager {
  private readonly dir: string;
  private readonly retryIntervalMs: number;
  private readonly maxNotifyAttempts: number;
  private readonly tasks = new Map<string, Task>();
  private readonly listeners = new Set<(tasks: BgTaskSnapshot[]) => void>();
  private readonly terminalSettledListeners = new Set<(task: BgTaskSnapshot) => void>();
  private notifier?: TerminalNotifier;
  private stopWatching?: () => void;
  private retryTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(
    dir = join(homedir(), ".paseo", "plugin-data", "paseo-bg-shell"),
    options?: BackgroundTaskManagerOptions,
  ) {
    this.dir = dir;
    this.retryIntervalMs = options?.retryIntervalMs ?? DEFAULT_NOTIFY_RETRY_MS;
    this.maxNotifyAttempts = options?.maxNotifyAttempts ?? DEFAULT_MAX_NOTIFY_ATTEMPTS;
    const state = read(join(dir, "state.json"), z.object({ tasks: z.array(z.unknown()) }));
    for (const item of state?.tasks ?? []) {
      // Old snapshots stored English notes. Recover the reason from the status.
      const parsed = storedTask.safeParse(item);
      if (!parsed.success) continue;
      const data = parsed.data;
      data.reattached = data.status === "running";
      data.notificationDelivered ??= !data.reattached;
      data.notificationAbandoned ??= false;
      if (data.status === "interrupted") data.note = "unexpectedExit";
      if (data.status === "timed_out") data.note = "timeout";
      this.tasks.set(data.id, { data, started: Date.parse(data.startedAt) || Date.now(), attempts: 0 });
    }
    this.reconcileAll();
  }

  private paths(id: string) {
    const base = join(this.dir, id);
    return {
      metaPath: base + ".meta.json", exitPath: base + ".exit.json",
      stopPath: base + ".stop", specPath: base + ".spec.json",
    };
  }

  private cleanup(id: string) {
    for (const file of Object.values(this.paths(id))) {
      try { unlinkSync(file); } catch { /* Already consumed or absent. */ }
    }
  }

  private persist(required = false, removed?: Set<string>) {
    const tasks = this.listAll().filter(t => !removed?.has(t.id));
    const isProtected = (t: BgTaskSnapshot) => t.status === "running" || needsNotificationDelivery(t);
    let remaining = Math.max(0, 256 - tasks.filter(isProtected).length);
    const keep = tasks.filter(t => isProtected(t) || remaining-- > 0);
    try {
      mkdirSync(this.dir, { recursive: true });
      writeAtomic(join(this.dir, "state.json"), JSON.stringify({ tasks: keep }));
    } catch (cause) {
      if (required) throw new TaskError("operationFailed", `Cannot save background tasks in ${this.dir}: ${cause}`);
      return; // Retain exit sentinels until the terminal state is durable.
    }
    if (this.tasks.size > keep.length) {
      const ids = new Set(keep.map(t => t.id));
      for (const id of this.tasks.keys()) {
        if (!ids.has(id)) {
          this.tasks.delete(id);
          this.cleanup(id);
        }
      }
    }
    return true;
  }

  private emit(finished: string[] = []) {
    if (this.disposed) return;
    if (this.persist()) for (const id of finished) this.cleanup(id);
    this.publish();
  }

  private publish() {
    this.watchRunning();
    const tasks = this.listAll();
    for (const listener of this.listeners) {
      try { listener(tasks); } catch { /* Isolate subscribers. */ }
    }
  }

  private watchRunning() {
    if (![...this.tasks.values()].some(t => t.data.status === "running")) {
      this.stopWatching?.();
      return;
    }
    if (this.stopWatching || this.disposed) return;
    const poll = setInterval(() => this.reconcileAll(), 1000).unref();
    let watcher: ReturnType<typeof watch> | undefined;
    let debounce: NodeJS.Timeout | undefined;
    try {
      watcher = watch(this.dir, { persistent: false }, (_, file) => {
        if (debounce || !file?.match(/\.(exit|meta)\.json$/)) return;
        debounce = setTimeout(() => {
          debounce = undefined;
          this.reconcileAll();
        }, 20).unref();
      });
      watcher.on("error", () => watcher?.close());
    } catch { /* Polling remains active. */ }
    this.stopWatching = () => {
      clearInterval(poll);
      clearTimeout(debounce);
      watcher?.close();
      this.stopWatching = undefined;
    };
  }

  private reconcile(task: Task) {
    const { data, started } = task;
    const { metaPath, exitPath, stopPath } = this.paths(data.id);
    const meta = read(metaPath, metadata);
    const oldPid = data.pid;
    const oldRunner = data.runnerPid;
    if (meta?.id === data.id) {
      data.runnerPid = meta.runnerPid;
      data.pid = meta.childPid ?? data.pid;
    }
    let result = read(exitPath, exit);
    if (!result) {
      if (alive(data.runnerPid) || alive(data.pid)) return oldPid !== data.pid || oldRunner !== data.runnerPid;
      // The runner can publish the exit between the first read and the liveness check.
      result = read(exitPath, exit);
    }
    if (result?.id === data.id) {
      const { status, exitCode, signal, endedAt, durationMs, childPid } = result;
      Object.assign(data, { status, exitCode, signal, endedAt, durationMs, pid: childPid ?? data.pid });
      data.note = status === "timed_out" ? "timeout" : null;
    } else {
      const stopped = existsSync(stopPath);
      if (!stopped && (!data.reattached || !data.runnerPid) && Date.now() - started < 3000) return false;
      data.status = stopped ? "killed" : "interrupted";
      data.signal = stopped ? "SIGTERM" : null;
      data.note = stopped ? null : "unexpectedExit";
      data.endedAt = new Date().toISOString();
      data.durationMs = Math.max(0, Date.now() - started);
    }
    clearTimeout(task.escalation);
    return true;
  }

  reconcileAll() {
    if (this.disposed) return;
    const changed = [...this.tasks.values()].filter(t => t.data.status === "running" && this.reconcile(t));
    if (!changed.length) return this.watchRunning();
    const finished = changed.filter(t => t.data.status !== "running");
    this.emit(finished.map(t => t.data.id));
    for (const task of finished) this.finishTask(task);
  }

  setTerminalNotifier(notifier: TerminalNotifier) {
    this.notifier = notifier;
    // A newly bound notifier may come from an upgraded host, so clear unsupported markers.
    for (const task of this.tasks.values()) {
      task.unsupportedHost = false;
    }
    this.flushPendingNotifications();
  }

  private canNotify(task: Task) {
    const { data } = task;
    return Boolean(
      (task.onTerminal ?? this.notifier) &&
      !this.disposed &&
      !task.sending &&
      !task.unsupportedHost &&
      task.attempts < this.maxNotifyAttempts &&
      needsNotificationDelivery(data),
    );
  }

  private scheduleRetryIfNeeded() {
    if (this.disposed) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      return;
    }
    const hasRetryable = [...this.tasks.values()].some((t) => this.canNotify(t));
    if (!hasRetryable) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      return;
    }
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed) return;
      this.flushPendingNotifications();
    }, this.retryIntervalMs);
    this.retryTimer.unref?.();
  }

  private emitTerminalSettled(task: BgTaskSnapshot) {
    if (this.disposed) return;
    for (const listener of this.terminalSettledListeners) {
      try { listener(task); } catch { /* Isolate subscribers. */ }
    }
  }

  private finishTask(task: Task) {
    if (!needsNotificationDelivery(task.data)) {
      this.emitTerminalSettled(snapshot(task));
      return;
    }
    if (!this.canNotify(task)) {
      // Preserve pending delivery state (and wakesAgent activity) until a notifier is bound or host upgrades.
      return;
    }
    void this.notify(task);
  }

  private async notify(task: Task) {
    const { data } = task;
    const send = task.onTerminal ?? this.notifier;
    if (!send || !this.canNotify(task)) return;
    task.sending = true;
    try {
      await send(snapshot(task));
      data.notificationDelivered = true;
      task.sending = false;
      if (!this.disposed) {
        this.persist();
        this.publish();
        this.emitTerminalSettled(snapshot(task));
      }
    } catch (error) {
      task.sending = false;
      if (this.disposed) {
        // Keep pending delivery intact across shutdown/reload without burning retry budget.
        return;
      }
      if (error instanceof NotifyUnsupportedError) {
        // Fail closed on un-upgraded host without burning retry budget or dropping wakesAgent.
        task.unsupportedHost = true;
        return;
      }
      if (isPermanentNotifyError(error)) {
        data.notificationAbandoned = true;
        this.persist();
        this.publish();
        this.emitTerminalSettled(snapshot(task));
        return;
      }
      task.attempts += 1;
      if (task.attempts >= this.maxNotifyAttempts) {
        data.notificationAbandoned = true;
        this.persist();
        this.publish();
        this.emitTerminalSettled(snapshot(task));
      } else {
        this.scheduleRetryIfNeeded();
      }
    } finally {
      this.scheduleRetryIfNeeded();
    }
  }

  flushPendingNotifications() {
    for (const task of this.tasks.values()) {
      if (this.canNotify(task)) void this.notify(task);
    }
  }

  subscribe(listener: (tasks: BgTaskSnapshot[]) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onTerminalSettled(listener: (task: BgTaskSnapshot) => void) {
    this.terminalSettledListeners.add(listener);
    return () => { this.terminalSettledListeners.delete(listener); };
  }

  listAll() {
    return [...this.tasks.values()].sort((a, b) => b.started - a.started).map(snapshot);
  }

  private resolve(agentId: string | undefined, id: string) {
    const allowed = (task: Task) => agentId === undefined || task.data.agentId === agentId;
    const exact = this.tasks.get(id);
    if (exact && allowed(exact)) return exact;
    const matches = [...this.tasks.values()].filter(t => allowed(t) && t.data.id.startsWith(id));
    if (!matches.length) throw new TaskError("unknownTask", `Unknown background task "${id}".`);
    if (matches.length > 1) throw new TaskError("ambiguousTask", `Ambiguous taskId prefix "${id}".`);
    return matches[0]!;
  }

  async start(input: Start) {
    mkdirSync(this.dir, { recursive: true });
    const runnerPath = join(this.dir, "runner.mjs");
    if (!existsSync(runnerPath) || readFileSync(runnerPath, "utf8") !== BG_RUNNER_SCRIPT) {
      writeAtomic(runnerPath, BG_RUNNER_SCRIPT);
    }
    const { agentId, cwd, workspaceId = null, name, command, notifyOnCompletion = true } = input;
    const id = randomBytes(4).toString("hex");
    const logPath = join(this.dir, id + ".log");
    const { specPath, ...paths } = this.paths(id);
    const started = Date.now();
    const timeoutSeconds = input.timeoutSeconds && input.timeoutSeconds > 0 ? input.timeoutSeconds : null;
    const env: NodeJS.ProcessEnv = { ...process.env, PASEO_AGENT_ID: agentId, PASEO_AGENT_CWD: cwd };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    if (workspaceId) env.PASEO_WORKSPACE_ID = workspaceId;
    const data: BgTaskSnapshot = {
      id, agentId, workspaceId, name, command, cwd, status: "running",
      pid: null, runnerPid: null, timeoutSeconds,
      exitCode: null, signal: null, startedAt: new Date(started).toISOString(),
      endedAt: null, durationMs: 0, logPath, notifyOnCompletion,
      notificationDelivered: false, notificationAbandoned: false, reattached: false, note: null,
    };
    const task = { data, started, attempts: 0, onTerminal: input.onTerminal };
    writeFileSync(logPath, "", { flag: "wx", mode: 0o600 });
    try {
      writeAtomic(specPath, JSON.stringify({
        id, shell: process.platform === "darwin" ? "/bin/zsh" : "/bin/sh",
        command, cwd, env, logPath, ...paths, timeoutSeconds, startedAtMs: started,
      }));
      this.tasks.set(id, task);
      // Reserve a durable record before allowing a detached command to run.
      this.persist(true);
    } catch (error) {
      this.tasks.delete(id);
      this.cleanup(id);
      // Only this unlaunched task's exclusively created, empty log can be discarded.
      try { unlinkSync(logPath); } catch { /* The filesystem may be unavailable. */ }
      throw error;
    }
    const failed = (error: unknown) => {
      try { writeFileSync(logPath, `\n[paseo-bg-shell] spawn error: ${String(error)}\n`, { flag: "a" }); }
      catch { /* A missing log must not block notification. */ }
      data.status = "failed";
      data.note = "spawnFailed";
      data.exitCode = 1;
      data.endedAt = new Date().toISOString();
      data.durationMs = Date.now() - started;
      this.emit([id]);
      this.finishTask(task);
    };
    try {
      const runner = spawn(process.execPath, [runnerPath, specPath], {
        cwd, detached: true, stdio: "ignore",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
      });
      runner.once("error", failed);
      data.pid = data.runnerPid = runner.pid ?? null;
      runner.unref();
    } catch (error) {
      failed(error);
      return snapshot(task);
    }
    this.emit();
    // Give the supervisor up to 180ms to publish its child PID and install signal handlers.
    for (let i = 0; i < 12 && !this.disposed && data.status === "running"; i++) {
      if (existsSync(paths.metaPath) || existsSync(paths.exitPath)) break;
      await sleep(15);
    }
    this.reconcileAll();
    return snapshot(task);
  }

  rerunById(taskId: string) {
    const { data, onTerminal } = this.resolve(undefined, taskId);
    return this.start({ ...data, onTerminal });
  }

  getStatus(agentId: string, taskId?: string) {
    this.reconcileAll();
    return taskId ? [snapshot(this.resolve(agentId, taskId))] : this.listAll().filter(t => t.agentId === agentId);
  }

  async readLogs(agentId: string | undefined, taskId: string, options: { maxBytes?: number; tail?: boolean } = {}) {
    this.reconcileAll();
    const task = this.resolve(agentId, taskId);
    const limit = Math.max(1, Math.min(options.maxBytes ?? 16384, MAX_LOG_READ_BYTES));
    const file = await open(task.data.logPath, "r");
    try {
      const { size } = await file.stat();
      const length = Math.min(size, limit);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, options.tail === false ? 0 : size - length);
      return { task: snapshot(task), content: buffer.toString("utf8", 0, bytesRead), truncated: size > limit, totalBytes: size };
    } finally {
      await file.close();
    }
  }

  kill(agentId: string | undefined, taskId: string) {
    this.reconcileAll();
    const task = this.resolve(agentId, taskId);
    const { data } = task;
    if (data.status !== "running") {
      throw new TaskError("alreadyFinished", `Background task "${data.id}" is already ${data.status}.`);
    }
    try { writeFileSync(this.paths(data.id).stopPath, new Date().toISOString()); }
    catch { /* Still signal the process when disk is full. */ }
    if (alive(data.runnerPid)) signal(data.runnerPid, "SIGTERM");
    else if (alive(data.pid)) signal(data.pid, "SIGTERM", true);
    clearTimeout(task.escalation);
    task.escalation = setTimeout(() => {
      this.reconcileAll();
      if (data.status === "running") forceStop(data);
    }, 2500).unref();
    return snapshot(task);
  }

  dismiss({ taskId, agentId }: { taskId?: string; agentId?: string }) {
    const removed = new Set<string>();
    for (const [id, { data }] of this.tasks) {
      if (
        data.status === "running" ||
        needsNotificationDelivery(data) ||
        (taskId && id !== taskId) ||
        (agentId && data.agentId !== agentId)
      ) {
        continue;
      }
      removed.add(id);
    }
    if (removed.size) {
      this.persist(true, removed);
      this.publish();
    }
    return removed.size;
  }

  dispose({ terminateRunning = false } = {}) {
    this.disposed = true;
    this.stopWatching?.();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    for (const task of this.tasks.values()) {
      clearTimeout(task.escalation);
      if (terminateRunning && task.data.status === "running") forceStop(task.data);
    }
    if (!terminateRunning) this.persist();
    this.tasks.clear();
    this.listeners.clear();
    this.terminalSettledListeners.clear();
  }
}
