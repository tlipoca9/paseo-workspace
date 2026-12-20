import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BgTaskSnapshot, BgTaskStatus } from "../shared/contracts.ts";
import { BG_RUNNER_SCRIPT } from "./runner-script.ts";

export type { BgTaskSnapshot, BgTaskStatus };

export const MAX_LOG_READ_BYTES = 50 * 1024;
const DEFAULT_BATCH_TIMEOUT_SEC = 60;
const MAX_BATCH_OUTPUT_BYTES = 32 * 1024;
const MAX_PERSISTED_TASKS = 256;
const RECONCILE_INTERVAL_MS = 1000;
const STARTUP_GRACE_MS = 3000;
const MAX_NOTIFICATION_ATTEMPTS = 3;

export type TerminalNotifier = (snapshot: BgTaskSnapshot) => void | Promise<void>;

interface RunnerMetaPayload {
  id: string;
  runnerPid: number;
  childPid: number | null;
  startedAtMs: number;
}

interface RunnerExitPayload {
  id: string;
  runnerPid: number | null;
  childPid: number | null;
  status: BgTaskStatus;
  exitCode: number | null;
  signal: string | null;
  endedAt: string;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
}

interface BgTaskRecord extends BgTaskSnapshot {
  startedAtMs: number;
  runnerPid: number | null;
  timeoutSeconds: number | null;
  notificationDelivered: boolean;
  notificationAttempts: number;
  reattached: boolean;
  onTerminal?: TerminalNotifier;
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

function signalProcessGroupOrPid(pid: number | null | undefined, sig: NodeJS.Signals): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited.
    }
  }
}

function signalSinglePid(pid: number | null | undefined, sig: NodeJS.Signals): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function buildAgentShellEnv(identity?: {
  agentId?: string;
  cwd?: string;
  workspaceId?: string | null;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never leak Electron-as-Node flags from the plugin host into user commands.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  if (identity?.agentId) env.PASEO_AGENT_ID = identity.agentId;
  if (identity?.cwd) env.PASEO_AGENT_CWD = identity.cwd;
  if (identity?.workspaceId) env.PASEO_WORKSPACE_ID = identity.workspaceId;
  return env;
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // File already removed or nonexistent.
  }
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(2).toString("hex")}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), "utf8");
  renameSync(tmpPath, filePath);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runOneBatchCommand(
  item: BatchCommandInput,
  index: number,
  defaultCwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  abortSignal?: AbortSignal,
): Promise<BatchCommandResult> {
  const label = item.label?.trim() || `cmd-${index + 1}`;
  const cwd = item.cwd
    ? path.isAbsolute(item.cwd)
      ? item.cwd
      : path.resolve(defaultCwd, item.cwd)
    : defaultCwd;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const child = spawn(defaultShell(), ["-c", item.command], {
      cwd,
      env,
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
    agentId?: string;
    workspaceId?: string | null;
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
  const env = buildAgentShellEnv({
    agentId: options.agentId,
    cwd: options.cwd,
    workspaceId: options.workspaceId,
  });
  const results = await Promise.all(
    commands.map((cmd, idx) => runOneBatchCommand(cmd, idx, options.cwd, timeoutMs, env, options.signal)),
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

const STEERABLE_PROVIDERS = new Set([
  "pi",
  "codex",
  "antigravity",
  "claude",
  "opencode",
  "omp",
]);

export interface NotificationAgentSnapshot {
  readonly status?: string | null;
  readonly provider?: string | null;
  readonly pendingPermissions?: readonly unknown[] | null;
}

export interface NotificationDeliveryClient {
  agents: {
    ref(agentId: string): {
      refresh(): Promise<{ readonly agent?: NotificationAgentSnapshot | null } | null>;
      send(
        text: string,
        options?: { activeTurnBehavior?: "steer" | "queue" | "interrupt" },
      ): Promise<void>;
    };
  };
}

/**
 * Selects `"steer"` by default so finished background tasks join the active turn immediately
 * instead of waiting behind it in the queue. Falls back to `"queue"` only when direct steering
 * would either auto-deny an unanswered permission/question prompt or cancel an in-flight turn on
 * a provider without mid-turn steering (e.g. Cursor ACP).
 */
export function resolveNotificationTurnBehavior(
  agent: NotificationAgentSnapshot | null | undefined,
): "steer" | "queue" {
  if (!agent) return "steer";
  if ((agent.pendingPermissions?.length ?? 0) > 0) return "queue";
  const provider = agent.provider?.trim().toLowerCase() ?? "";
  if (agent.status === "running" && provider && !STEERABLE_PROVIDERS.has(provider)) {
    return "queue";
  }
  return "steer";
}

export async function deliverTerminalNotification(
  paseo: NotificationDeliveryClient,
  task: BgTaskSnapshot,
): Promise<"steer" | "queue"> {
  const ref = paseo.agents.ref(task.agentId);
  let snapshotAgent: NotificationAgentSnapshot | null | undefined;
  try {
    const refreshed = await ref.refresh();
    snapshotAgent = refreshed?.agent;
  } catch {
    // Best-effort snapshot probe; default to steer when refresh is unavailable.
  }
  const activeTurnBehavior = resolveNotificationTurnBehavior(snapshotAgent);
  await ref.send(formatTerminalNotification(task), { activeTurnBehavior });
  return activeTurnBehavior;
}

export class BackgroundTaskManager {
  private readonly logDir: string;
  private readonly statePath: string;
  private readonly runnerPath: string;
  private readonly tasks = new Map<string, BgTaskRecord>();
  private readonly listeners = new Set<(tasks: BgTaskSnapshot[]) => void>();
  private readonly deliveringNotifications = new Set<string>();
  private readonly killTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private defaultNotifier: TerminalNotifier | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private dirWatcher: FSWatcher | null = null;
  private watchDebounce: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(logDir = path.join(os.homedir(), ".paseo", "plugin-data", "paseo-bg-shell")) {
    this.logDir = logDir;
    this.statePath = path.join(logDir, "state.json");
    this.runnerPath = path.join(logDir, "runner.mjs");
    this.loadPersistedState();
    this.reconcileAll();
    this.syncWatchers();
  }

  private metaPath(id: string): string {
    return path.join(this.logDir, `${id}.meta.json`);
  }

  private exitPath(id: string): string {
    return path.join(this.logDir, `${id}.exit.json`);
  }

  private stopPath(id: string): string {
    return path.join(this.logDir, `${id}.stop`);
  }

  private specPath(id: string): string {
    return path.join(this.logDir, `${id}.spec.json`);
  }

  private ensureRunnerScript(): void {
    mkdirSync(this.logDir, { recursive: true });
    try {
      const existing = readFileSync(this.runnerPath, "utf8");
      if (existing === BG_RUNNER_SCRIPT) return;
    } catch {
      // File missing; write below.
    }
    const tmpPath = `${this.runnerPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, BG_RUNNER_SCRIPT, "utf8");
    renameSync(tmpPath, this.runnerPath);
  }

  setTerminalNotifier(notifier: TerminalNotifier): void {
    this.defaultNotifier = notifier;
    this.flushPendingNotifications();
  }

  private toSnapshot(rec: BgTaskRecord): BgTaskSnapshot {
    return {
      id: rec.id,
      agentId: rec.agentId,
      workspaceId: rec.workspaceId,
      name: rec.name,
      command: rec.command,
      cwd: rec.cwd,
      status: rec.status,
      pid: rec.pid,
      runnerPid: rec.runnerPid,
      timeoutSeconds: rec.timeoutSeconds,
      exitCode: rec.exitCode,
      signal: rec.signal,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      durationMs: rec.endedAt ? rec.durationMs : Math.max(0, Date.now() - rec.startedAtMs),
      logPath: rec.logPath,
      notifyOnCompletion: rec.notifyOnCompletion,
      notificationDelivered: rec.notificationDelivered,
      reattached: rec.reattached,
      note: rec.note,
    };
  }

  private loadPersistedState(): void {
    try {
      const raw = readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as { tasks?: Partial<BgTaskSnapshot>[] };
      if (!Array.isArray(parsed.tasks)) return;

      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      for (const item of parsed.tasks.slice(0, MAX_PERSISTED_TASKS)) {
        if (!item?.id || !item.agentId || !item.name || !item.command || !item.logPath) continue;
        const startedAt = item.startedAt ?? nowIso;
        const startedAtMs = Date.parse(startedAt) || nowMs;
        const status: BgTaskStatus = item.status ?? "interrupted";
        const wasRunning = status === "running";

        // Infer notificationDelivered=true for pre-upgrade terminal records so upgrading never
        // replays notifications for historical tasks.
        const notificationDelivered =
          typeof item.notificationDelivered === "boolean" ? item.notificationDelivered : !wasRunning;

        this.tasks.set(item.id, {
          id: item.id,
          agentId: item.agentId,
          workspaceId: item.workspaceId ?? null,
          name: item.name,
          command: item.command,
          cwd: item.cwd ?? "",
          status,
          pid: typeof item.pid === "number" ? item.pid : null,
          runnerPid: typeof item.runnerPid === "number" ? item.runnerPid : null,
          timeoutSeconds: typeof item.timeoutSeconds === "number" ? item.timeoutSeconds : null,
          exitCode: item.exitCode ?? null,
          signal: item.signal ?? null,
          startedAt,
          endedAt: item.endedAt ?? null,
          durationMs: typeof item.durationMs === "number" ? item.durationMs : 0,
          logPath: item.logPath,
          notifyOnCompletion: item.notifyOnCompletion ?? true,
          notificationDelivered,
          notificationAttempts: 0,
          reattached: wasRunning,
          note: item.note ?? null,
          startedAtMs,
        });
      }
    } catch {
      // No prior state file or unreadable; start clean.
    }
  }

  private persistState(): void {
    try {
      mkdirSync(this.logDir, { recursive: true });
      const all = [...this.tasks.values()];
      const running = all
        .filter((t) => t.status === "running")
        .sort((a, b) => b.startedAtMs - a.startedAtMs);
      const finished = all
        .filter((t) => t.status !== "running")
        .sort((a, b) => b.startedAtMs - a.startedAtMs);
      const ordered = [...running, ...finished].slice(0, Math.max(MAX_PERSISTED_TASKS, running.length));

      if (this.tasks.size > ordered.length) {
        const keep = new Set(ordered.map((t) => t.id));
        for (const id of this.tasks.keys()) {
          if (!keep.has(id)) {
            this.cleanupControlFiles(id);
            this.tasks.delete(id);
          }
        }
      }
      const payload = JSON.stringify({ tasks: ordered.map((t) => this.toSnapshot(t)) }, null, 2);
      const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, payload, "utf8");
      renameSync(tmpPath, this.statePath);
    } catch {
      // Best-effort persistence; never break task lifecycle.
    }
  }

  private cleanupControlFiles(taskId: string): void {
    safeUnlink(this.metaPath(taskId));
    safeUnlink(this.exitPath(taskId));
    safeUnlink(this.stopPath(taskId));
    safeUnlink(this.specPath(taskId));
  }

  private emitChange(): void {
    this.persistState();
    this.syncWatchers();
    if (this.listeners.size === 0) return;
    const snapshots = this.listAll();
    for (const listener of this.listeners) {
      try {
        listener(snapshots);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private hasRunningTasks(): boolean {
    for (const rec of this.tasks.values()) {
      if (rec.status === "running") return true;
    }
    return false;
  }

  private syncWatchers(): void {
    if (this.disposed) return;
    const needsWatch = this.hasRunningTasks();
    if (needsWatch) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => {
          this.reconcileAll();
        }, RECONCILE_INTERVAL_MS);
        this.pollTimer.unref();
      }
      if (!this.dirWatcher) {
        try {
          mkdirSync(this.logDir, { recursive: true });
          this.dirWatcher = watch(this.logDir, (_eventType, filename) => {
            if (!filename) return;
            if (!filename.endsWith(".exit.json") && !filename.endsWith(".meta.json")) return;
            if (this.watchDebounce) return;
            this.watchDebounce = setTimeout(() => {
              this.watchDebounce = null;
              this.reconcileAll();
            }, 20);
            this.watchDebounce.unref();
          });
          this.dirWatcher.unref?.();
          this.dirWatcher.on("error", () => {
            this.stopDirWatcher();
          });
        } catch {
          // Polling timer still reconciles reliably.
        }
      }
    } else {
      this.stopWatchers();
    }
  }

  private stopDirWatcher(): void {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    if (this.dirWatcher) {
      try {
        this.dirWatcher.close();
      } catch {
        // Ignore close error.
      }
      this.dirWatcher = null;
    }
  }

  private stopWatchers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopDirWatcher();
  }

  private clearKillTimer(taskId: string): void {
    const timer = this.killTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.killTimers.delete(taskId);
    }
  }

  private applyExitPayload(rec: BgTaskRecord, exitInfo: RunnerExitPayload): void {
    this.clearKillTimer(rec.id);
    rec.status = exitInfo.status;
    rec.exitCode = exitInfo.exitCode;
    rec.signal = exitInfo.signal;
    rec.endedAt = exitInfo.endedAt || new Date().toISOString();
    rec.durationMs =
      typeof exitInfo.durationMs === "number" && Number.isFinite(exitInfo.durationMs)
        ? Math.max(0, exitInfo.durationMs)
        : Math.max(0, Date.now() - rec.startedAtMs);
    if (typeof exitInfo.childPid === "number") {
      rec.pid = exitInfo.childPid;
    }
    rec.note = null;
    this.cleanupControlFiles(rec.id);
  }

  private reconcileTask(rec: BgTaskRecord): { changed: boolean; newlyTerminal: boolean } {
    if (rec.status !== "running") {
      return { changed: false, newlyTerminal: false };
    }

    let changed = false;

    // 1. Pick up runner metadata (childPid) if published.
    const meta = readJsonFile<RunnerMetaPayload>(this.metaPath(rec.id));
    if (meta) {
      if (typeof meta.runnerPid === "number" && rec.runnerPid !== meta.runnerPid) {
        rec.runnerPid = meta.runnerPid;
        changed = true;
      }
      if (typeof meta.childPid === "number" && rec.pid !== meta.childPid) {
        rec.pid = meta.childPid;
        changed = true;
      }
    }

    // 2. Authoritative completion sentinel written atomically by runner.mjs.
    const exitInfo = readJsonFile<RunnerExitPayload>(this.exitPath(rec.id));
    if (exitInfo) {
      this.applyExitPayload(rec, exitInfo);
      return { changed: true, newlyTerminal: true };
    }

    // 3. Check process liveness (runner supervisor or supervised child).
    const runnerAlive = isPidAlive(rec.runnerPid);
    const childAlive = isPidAlive(rec.pid);
    if (runnerAlive || childAlive) {
      return { changed, newlyTerminal: false };
    }

    // 4. Re-check exit sentinel to eliminate race where runner wrote exit.json right before exit.
    const raceExit = readJsonFile<RunnerExitPayload>(this.exitPath(rec.id));
    if (raceExit) {
      this.applyExitPayload(rec, raceExit);
      return { changed: true, newlyTerminal: true };
    }

    // 5. If stop was explicitly requested while supervisor exited before writing exit.json, record killed.
    if (existsSync(this.stopPath(rec.id))) {
      this.clearKillTimer(rec.id);
      const nowMs = Date.now();
      rec.status = "killed";
      rec.signal = "SIGTERM";
      rec.endedAt = new Date(nowMs).toISOString();
      rec.durationMs = Math.max(0, nowMs - rec.startedAtMs);
      rec.note = null;
      this.cleanupControlFiles(rec.id);
      return { changed: true, newlyTerminal: true };
    }

    // 6. Brief grace period for freshly launched tasks before declaring them dead.
    if (!rec.reattached && Date.now() - rec.startedAtMs < STARTUP_GRACE_MS) {
      return { changed, newlyTerminal: false };
    }

    // 7. Process genuinely disappeared without writing exit.json (e.g. host reboot or SIGKILL).
    this.clearKillTimer(rec.id);
    const nowMs = Date.now();
    rec.status = "interrupted";
    rec.endedAt = new Date(nowMs).toISOString();
    rec.durationMs = Math.max(0, nowMs - rec.startedAtMs);
    rec.note = "Exited unexpectedly without reporting status (host reboot or SIGKILL)";
    this.cleanupControlFiles(rec.id);
    return { changed: true, newlyTerminal: true };
  }

  reconcileAll(): void {
    if (this.disposed) return;
    let anyChanged = false;
    const newlyTerminal: BgTaskRecord[] = [];

    for (const rec of this.tasks.values()) {
      const outcome = this.reconcileTask(rec);
      if (outcome.changed) anyChanged = true;
      if (outcome.newlyTerminal) newlyTerminal.push(rec);
    }

    if (anyChanged) {
      this.emitChange();
    } else {
      this.syncWatchers();
    }

    if (newlyTerminal.length > 0) {
      for (const rec of newlyTerminal) {
        this.maybeDeliverNotification(rec);
      }
    }
  }

  private maybeDeliverNotification(rec: BgTaskRecord): void {
    if (this.disposed) return;
    if (rec.status === "running") return;
    if (!rec.notifyOnCompletion || rec.notificationDelivered) return;
    if (rec.notificationAttempts >= MAX_NOTIFICATION_ATTEMPTS) return;
    if (this.deliveringNotifications.has(rec.id)) return;

    const notifier = rec.onTerminal ?? this.defaultNotifier;
    if (!notifier) return;

    this.deliveringNotifications.add(rec.id);
    rec.notificationAttempts += 1;
    const snapshot = this.toSnapshot(rec);

    void Promise.resolve(notifier(snapshot))
      .then(() => {
        rec.notificationDelivered = true;
        if (!this.disposed) {
          this.persistState();
        }
      })
      .catch(() => {
        // Leave notificationDelivered=false so a future flush can retry up to MAX_NOTIFICATION_ATTEMPTS.
      })
      .finally(() => {
        this.deliveringNotifications.delete(rec.id);
      });
  }

  flushPendingNotifications(): void {
    if (this.disposed) return;
    for (const rec of this.tasks.values()) {
      if (rec.status !== "running" && rec.notifyOnCompletion && !rec.notificationDelivered) {
        this.maybeDeliverNotification(rec);
      }
    }
  }

  subscribe(listener: (tasks: BgTaskSnapshot[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listAll(): BgTaskSnapshot[] {
    return [...this.tasks.values()]
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map((t) => this.toSnapshot(t));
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

  private resolveTaskAny(taskId: string): BgTaskRecord {
    const exact = this.tasks.get(taskId);
    if (exact) return exact;
    const matches = [...this.tasks.values()].filter((t) => t.id.startsWith(taskId));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new Error(`Ambiguous taskId prefix "${taskId}" (${matches.length} matches).`);
    }
    throw new Error(`Unknown background task "${taskId}".`);
  }

  async start(input: {
    agentId: string;
    workspaceId?: string | null;
    cwd: string;
    name: string;
    command: string;
    timeoutSeconds?: number;
    notifyOnCompletion?: boolean;
    onTerminal?: TerminalNotifier;
  }): Promise<BgTaskSnapshot> {
    await mkdir(this.logDir, { recursive: true });
    this.ensureRunnerScript();

    const id = randomBytes(4).toString("hex");
    const logPath = path.join(this.logDir, `${id}.log`);
    const metaPath = this.metaPath(id);
    const exitPath = this.exitPath(id);
    const stopPath = this.stopPath(id);
    const specPath = this.specPath(id);
    const startedAtMs = Date.now();

    // Ensure the log file exists before returning so bg_logs/UI always finds it.
    writeFileSync(logPath, "", { flag: "a" });

    const commandEnv = buildAgentShellEnv({
      agentId: input.agentId,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
    });

    const timeoutSeconds =
      typeof input.timeoutSeconds === "number" && input.timeoutSeconds > 0
        ? input.timeoutSeconds
        : null;

    writeJsonAtomic(specPath, {
      id,
      shell: defaultShell(),
      command: input.command,
      cwd: input.cwd,
      env: commandEnv,
      logPath,
      metaPath,
      exitPath,
      stopPath,
      timeoutSeconds,
      startedAtMs,
    });

    const runner = spawn(process.execPath, [this.runnerPath, specPath], {
      cwd: input.cwd,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        ELECTRON_NO_ATTACH_CONSOLE: "1",
      },
    });

    let runnerSpawnError: Error | null = null;
    runner.on("error", (err) => {
      runnerSpawnError = err;
    });
    runner.unref();

    const record: BgTaskRecord = {
      id,
      agentId: input.agentId,
      workspaceId: input.workspaceId ?? null,
      name: input.name,
      command: input.command,
      cwd: input.cwd,
      status: "running",
      pid: runner.pid ?? null,
      runnerPid: runner.pid ?? null,
      timeoutSeconds,
      exitCode: null,
      signal: null,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: null,
      durationMs: 0,
      logPath,
      notifyOnCompletion: input.notifyOnCompletion !== false,
      notificationDelivered: false,
      notificationAttempts: 0,
      reattached: false,
      note: null,
      startedAtMs,
      onTerminal: input.onTerminal,
    };

    this.tasks.set(id, record);

    // Wait briefly (<= 180ms) for runner.mjs to publish meta.json (childPid + installed signal traps)
    // or finish if the command completed almost instantaneously.
    for (let attempt = 0; attempt < 12; attempt++) {
      if (runnerSpawnError) break;
      if (existsSync(metaPath) || existsSync(exitPath)) break;
      await sleep(15);
    }

    if (runnerSpawnError) {
      const err = runnerSpawnError as Error;
      try {
        writeFileSync(logPath, `\n[paseo-bg-shell] spawn error: ${err.message}\n`, { flag: "a" });
      } catch {
        // Ignore log write failure.
      }
      record.status = "failed";
      record.exitCode = 1;
      record.endedAt = new Date().toISOString();
      record.durationMs = Math.max(0, Date.now() - startedAtMs);
      this.cleanupControlFiles(id);
      this.emitChange();
      this.maybeDeliverNotification(record);
      return this.toSnapshot(record);
    }

    const meta = readJsonFile<RunnerMetaPayload>(metaPath);
    if (meta && typeof meta.childPid === "number") {
      record.pid = meta.childPid;
    }

    this.emitChange();
    // Reconcile right away in case a very short command already wrote exit.json.
    this.reconcileAll();
    return this.toSnapshot(record);
  }

  async rerunById(taskId: string, onTerminal?: TerminalNotifier): Promise<BgTaskSnapshot> {
    const prev = this.resolveTaskAny(taskId);
    return this.start({
      agentId: prev.agentId,
      workspaceId: prev.workspaceId,
      cwd: prev.cwd,
      name: prev.name,
      command: prev.command,
      timeoutSeconds: prev.timeoutSeconds ?? undefined,
      notifyOnCompletion: prev.notifyOnCompletion,
      onTerminal: onTerminal ?? prev.onTerminal,
    });
  }

  getStatus(agentId: string, taskId?: string): BgTaskSnapshot[] {
    this.reconcileAll();
    if (taskId) {
      return [this.toSnapshot(this.resolveTask(agentId, taskId))];
    }
    return [...this.tasks.values()]
      .filter((t) => t.agentId === agentId)
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map((t) => this.toSnapshot(t));
  }

  private async readLogsFromRecord(
    rec: BgTaskRecord,
    options: { maxBytes?: number; tail?: boolean } = {},
  ): Promise<{
    task: BgTaskSnapshot;
    content: string;
    truncated: boolean;
    totalBytes: number;
  }> {
    this.reconcileAll();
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

  async readLogs(
    agentId: string,
    taskId: string,
    options: { maxBytes?: number; tail?: boolean } = {},
  ) {
    return this.readLogsFromRecord(this.resolveTask(agentId, taskId), options);
  }

  async readLogsById(
    taskId: string,
    options: { maxBytes?: number; tail?: boolean } = {},
  ) {
    return this.readLogsFromRecord(this.resolveTaskAny(taskId), options);
  }

  private killRecord(rec: BgTaskRecord): BgTaskSnapshot {
    this.reconcileAll();
    if (rec.status !== "running") {
      throw new Error(`Background task "${rec.id}" is already ${rec.status}.`);
    }

    // Persist stop sentinel before signaling so runner or fallback reconcile classifies as "killed".
    try {
      writeFileSync(this.stopPath(rec.id), new Date().toISOString(), "utf8");
    } catch {
      // Best-effort sentinel.
    }

    if (rec.runnerPid && isPidAlive(rec.runnerPid)) {
      signalSinglePid(rec.runnerPid, "SIGTERM");
    } else if (rec.pid && isPidAlive(rec.pid)) {
      signalProcessGroupOrPid(rec.pid, "SIGTERM");
    }

    this.clearKillTimer(rec.id);
    const escalate = setTimeout(() => {
      this.killTimers.delete(rec.id);
      if (rec.status !== "running") return;
      if (rec.pid && isPidAlive(rec.pid)) {
        signalProcessGroupOrPid(rec.pid, "SIGKILL");
      }
      if (rec.runnerPid && isPidAlive(rec.runnerPid)) {
        signalSinglePid(rec.runnerPid, "SIGKILL");
      }
      this.reconcileAll();
    }, 2000);
    escalate.unref();
    this.killTimers.set(rec.id, escalate);

    return this.toSnapshot(rec);
  }

  kill(agentId: string, taskId: string): BgTaskSnapshot {
    return this.killRecord(this.resolveTask(agentId, taskId));
  }

  killById(taskId: string): BgTaskSnapshot {
    return this.killRecord(this.resolveTaskAny(taskId));
  }

  dismiss(filter: { taskId?: string; agentId?: string }): number {
    let removed = 0;
    if (filter.taskId) {
      const rec = this.tasks.get(filter.taskId);
      if (rec && rec.status !== "running") {
        this.cleanupControlFiles(rec.id);
        this.tasks.delete(filter.taskId);
        removed = 1;
      }
    } else {
      for (const [id, rec] of this.tasks.entries()) {
        if (rec.status === "running") continue;
        if (filter.agentId && rec.agentId !== filter.agentId) continue;
        this.cleanupControlFiles(id);
        this.tasks.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      this.emitChange();
    }
    return removed;
  }

  /**
   * Detaches cleanly by default so running background tasks survive Paseo daemon restarts
   * and plugin reloads. Pass `{ terminateRunning: true }` only when tearing down test fixtures.
   */
  dispose(options: { terminateRunning?: boolean } = {}): void {
    this.disposed = true;
    this.stopWatchers();
    for (const timer of this.killTimers.values()) {
      clearTimeout(timer);
    }
    this.killTimers.clear();

    if (options.terminateRunning) {
      for (const rec of this.tasks.values()) {
        if (rec.status !== "running") continue;
        if (rec.pid && isPidAlive(rec.pid)) {
          signalProcessGroupOrPid(rec.pid, "SIGKILL");
        }
        if (rec.runnerPid && isPidAlive(rec.runnerPid)) {
          signalSinglePid(rec.runnerPid, "SIGKILL");
        }
      }
    } else {
      this.persistState();
    }

    this.tasks.clear();
    this.listeners.clear();
    this.deliveringNotifications.clear();
  }
}
