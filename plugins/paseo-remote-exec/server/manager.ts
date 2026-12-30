import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type {
  PluginServerPaseoApi,
  PluginSettings,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DEVCLOUD_AUTO_REMOTE_CACHE_DIR,
  isDevCloudHost,
  isSafeCloneUrl,
  isSafeGitRefInput,
  isSafeRemoteCwd,
  isTerminalJobStatus,
  MAX_COMMAND_CHARS,
  MAX_HISTORY_JOBS,
  MAX_JOB_LOG_BYTES,
  MAX_QUEUED_JOBS,
  MAX_TERMINAL_LOG_TOTAL_BYTES,
  normalizeRemoteCwd,
  PROBE_CACHE_TTL_MS,
  PROBE_TIMEOUT_MS,
  IDLE_PRUNE_MIN_INTERVAL_MS,
  remoteExecSettingsSchema,
  safeEnvMapSchema,
  sanitizeRemoteUrl,
  type HostConfig,
  type HostInventoryEntry,
  type HostProbeResult,
  type JobOwner,
  type JobStatus,
  type ManagerErrorCode,
  type QuarantinedResource,
  type RemoteExecSettings,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import { formatDevCloudProbeError } from "./devcloud.ts";
import { deriveRepoKey } from "./git-sync.ts";
import {
  isEsrch,
  readJsonIfExists,
  RunnerLock,
  sleep,
  StateMutex,
  writeJsonAtomic,
} from "./process-utils.ts";
import {
  MarkerLineScanner,
  mergeToolchainSpecs,
  parseExecControlLine,
  parseKillLines,
  parseProbeLines,
  REMOTE_BARE_OP_SCRIPT,
  REMOTE_CMD_LAUNCHER_SCRIPT,
  REMOTE_DO_PRUNE_SCRIPT,
  REMOTE_EXEC_SCRIPT,
  REMOTE_KILL_SCRIPT,
  REMOTE_LIB_SCRIPT,
  REMOTE_PROBE_SCRIPT,
  REMOTE_PRUNE_SCRIPT,
  REMOTE_SYNC_STEP_SCRIPT,
  type ParsedExecControl,
  type RemoteKillOutcome,
} from "./remote-scripts.ts";
import {
  classifySshFailure,
  OpenSshTransport,
  type SshTransport,
} from "./ssh-transport.ts";
import type { TarEntryInput } from "./tar.ts";

export type NotificationPaseoApi = Pick<PluginServerPaseoApi, "agents">;

const MAX_NOTIFY_RETRIES = 5;
const NOTIFY_FLUSH_INTERVAL_MS = 10_000;
const DEFAULT_REMOTE_CACHE_DIR = "~/.cache/paseo-remote-exec";

type JobSyncSpec =
  | {
      mode: "git-patch";
      remoteUrl: string;
      repoName: string;
      objectFormat: "sha1" | "sha256";
      baseSha: string;
      fetchRef: string | null;
      subdir: string;
      hasPatch: boolean;
    }
  | {
      mode: "branch";
      remoteUrl: string;
      repoName: string;
      objectFormat: "sha1" | "sha256";
      ref: string;
      subdir: string;
    }
  | {
      mode: "none";
      cwd: string;
    };

interface PersistedJob {
  jobId: string;
  hostName: string;
  sshTarget: string;
  remoteCacheDir: string;
  name: string;
  command: string;
  sync: JobSyncSpec;
  cloneUrl: string | null;
  repoKey: string | null;
  repoName: string | null;
  resourceKey: string;
  cwd: string | null;
  slotId: number | null;
  timeoutSeconds: number;
  status: JobStatus;
  owner: JobOwner;
  notifyOnCompletion: boolean;
  waitMode: "short_wait" | "background";
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  logBytes: number;
  logTruncated: boolean;
  logEvicted: boolean;
}

interface PendingNotification {
  jobId: string;
  agentId: string;
  messageId: string;
  prompt: string;
  attempts: number;
  createdAt: string;
}

interface PersistedStateV2 {
  version: 2;
  activeJobs: PersistedJob[];
  historyJobs: PersistedJob[];
  quarantined: QuarantinedResource[];
  pendingNotifications: PendingNotification[];
}

const persistedJobSchema: z.ZodType<PersistedJob> = z.object({
  jobId: z.string(),
  hostName: z.string(),
  sshTarget: z.string(),
  remoteCacheDir: z.string(),
  name: z.string(),
  command: z.string(),
  sync: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("git-patch"),
      remoteUrl: z.string(),
      repoName: z.string(),
      objectFormat: z.enum(["sha1", "sha256"]),
      baseSha: z.string(),
      fetchRef: z.string().nullable(),
      subdir: z.string(),
      hasPatch: z.boolean(),
    }),
    z.object({
      mode: z.literal("branch"),
      remoteUrl: z.string(),
      repoName: z.string(),
      objectFormat: z.enum(["sha1", "sha256"]),
      ref: z.string(),
      subdir: z.string(),
    }),
    z.object({
      mode: z.literal("none"),
      cwd: z.string(),
    }),
  ]),
  cloneUrl: z.string().nullable(),
  repoKey: z.string().nullable(),
  repoName: z.string().nullable(),
  resourceKey: z.string(),
  cwd: z.string().nullable(),
  slotId: z.number().int().nullable(),
  timeoutSeconds: z.number().int().positive(),
  status: z.enum(["queued", "syncing", "running", "succeeded", "failed", "timed_out", "canceled"]),
  owner: z.object({
    agentId: z.string().nullable(),
    agentTitle: z.string().nullable(),
    workspaceId: z.string().nullable(),
  }),
  notifyOnCompletion: z.boolean(),
  waitMode: z.enum(["short_wait", "background"]),
  enqueuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  logBytes: z.number().int().nonnegative(),
  logTruncated: z.boolean(),
  logEvicted: z.boolean(),
});

const persistedStateV2Schema: z.ZodType<PersistedStateV2> = z.object({
  version: z.literal(2),
  activeJobs: z.array(persistedJobSchema),
  historyJobs: z.array(persistedJobSchema),
  quarantined: z.array(
    z.object({
      hostName: z.string(),
      resourceKey: z.string(),
      slotId: z.number().int().nullable(),
      jobId: z.string(),
      remoteCacheDir: z.string(),
      reason: z.string(),
      quarantinedAt: z.string(),
    }),
  ),
  pendingNotifications: z.array(
    z.object({
      jobId: z.string(),
      agentId: z.string(),
      messageId: z.string(),
      prompt: z.string(),
      attempts: z.number().int().nonnegative(),
      createdAt: z.string(),
    }),
  ),
});

interface LiveExecution {
  jobId: string;
  host: HostConfig;
  remoteCacheDir: string;
  child: ChildProcess;
  cancelRequested: boolean;
  localTimedOut: boolean;
  remoteKillConfirmed: boolean;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
  postExitTimer: ReturnType<typeof setTimeout> | null;
}

interface DispatchPlan {
  job: PersistedJob;
  host: HostConfig;
  mergedEnv: Record<string, string>;
}

export interface SubmitJobInput {
  host: string;
  name: string;
  command: string;
  sync: JobSyncSpec;
  patchGz?: Buffer | null;
  env?: Record<string, string>;
  timeoutSeconds?: number;
  notifyOnCompletion: boolean;
  owner: JobOwner;
}

export interface RemoteExecManagerOptions {
  stateDir: string;
  settings: PluginSettings<typeof remoteExecSettingsSchema>;
  teardownSignal: AbortSignal;
  paseo?: NotificationPaseoApi;
  daemonReady?: Promise<void>;
  transport?: SshTransport;
  now?: () => number;
  lockRetryMs?: number;
  probeTimeoutMs?: number;
  killTimeoutMs?: number;
  disposeRemoteKillBudgetMs?: number;
  postExitEofGraceMs?: number;
  notifyFlushIntervalMs?: number;
}

function isAgentNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return /Agent not found/i.test(msg) || code === "agent_not_found";
}

function isDeliveryUncertainReceiptError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return (
    code === "agent_request_outcome_unknown" ||
    code === "agent_request_key_conflict" ||
    /agent_request_outcome_unknown|agent_request_key_conflict/i.test(msg)
  );
}

function isShutdownTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /disposed|daemon.*shutting down|connection closed|socket closed|EPIPE|ECONNRESET|transport closed/i.test(
    msg,
  );
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function signalLocalPgroup(pid: number | undefined, sig: "SIGTERM" | "SIGKILL"): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch (err) {
    if (!isEsrch(err)) {
      try {
        process.kill(pid, sig);
      } catch {
        // ignore
      }
    }
  }
}

function isLocalPgroupAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return !isEsrch(err);
  }
}

export class RemoteExecManager {
  readonly stateDir: string;
  readonly statePath: string;
  readonly jobsDir: string;
  readonly mutex = new StateMutex();
  readonly lock: RunnerLock;

  private readonly settingsHandle: PluginSettings<typeof remoteExecSettingsSchema>;
  private readonly teardownSignal: AbortSignal;
  private readonly transport: SshTransport;
  private readonly now: () => number;
  private readonly lockRetryMs: number;
  private readonly probeTimeoutMs: number;
  private readonly killTimeoutMs: number;
  private readonly disposeRemoteKillBudgetMs: number;
  private readonly postExitEofGraceMs: number;
  private readonly notifyFlushIntervalMs: number;

  private paseo: NotificationPaseoApi | null;
  private daemonReadyResolved = false;

  private state: PersistedStateV2 = {
    version: 2,
    activeJobs: [],
    historyJobs: [],
    quarantined: [],
    pendingNotifications: [],
  };
  private currentSettings: RemoteExecSettings = remoteExecSettingsSchema.parse({});
  private settingsHealthy = false;
  private settingsError: string | null = "Settings not yet loaded";
  private runnerAvailable = false;
  private accepting = true;
  private disposed = false;
  private settingsUnsub: (() => void) | null = null;
  private notifyTimer: ReturnType<typeof setInterval> | null = null;

  private readonly pendingJobEnvs = new Map<string, Record<string, string>>();
  private readonly liveExecutions = new Map<string, LiveExecution>();
  private readonly probeCache = new Map<string, { result: HostProbeResult; cachedAtMs: number }>();
  private readonly probeInFlight = new Map<string, Promise<HostProbeResult>>();
  private readonly lastIdlePruneMs = new Map<string, number>();
  private readonly settledSnapshots = new Map<string, RemoteJobSnapshot>();
  private readonly settlementWaiters = new Map<string, Set<(snap: RemoteJobSnapshot | null) => void>>();
  private readonly notifyingJobIds = new Set<string>();

  readonly startupPromise: Promise<void>;

  constructor(options: RemoteExecManagerOptions) {
    this.stateDir = options.stateDir;
    this.statePath = path.join(this.stateDir, "state.json");
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.settingsHandle = options.settings;
    this.teardownSignal = options.teardownSignal;
    this.paseo = options.paseo ?? null;
    this.transport = options.transport ?? new OpenSshTransport();
    this.now = options.now ?? Date.now;
    this.lockRetryMs = options.lockRetryMs ?? 3_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? 10_000;
    this.disposeRemoteKillBudgetMs = options.disposeRemoteKillBudgetMs ?? 900;
    this.postExitEofGraceMs = options.postExitEofGraceMs ?? 5_000;
    this.notifyFlushIntervalMs = options.notifyFlushIntervalMs ?? NOTIFY_FLUSH_INTERVAL_MS;
    this.lock = new RunnerLock(this.stateDir);

    const readyPromise = options.daemonReady ?? Promise.resolve();
    void readyPromise.then(() => {
      if (this.isStopped) return;
      this.daemonReadyResolved = true;
      void this.flushPendingNotifications();
    });

    this.startupPromise = this.initialize();
  }

  get isAvailable(): boolean {
    return this.runnerAvailable;
  }

  private get isStopped(): boolean {
    return this.disposed || this.teardownSignal.aborted;
  }

  /**
   * Lazy fallback binding when startup `server.paseo` is unavailable.
   */
  bindPaseo(paseo: NotificationPaseoApi | undefined): void {
    if (!paseo || this.paseo) return;
    this.paseo = paseo;
    if (this.daemonReadyResolved && !this.isStopped) {
      void this.flushPendingNotifications();
    }
  }

  private jobDir(jobId: string): string {
    return path.join(this.jobsDir, jobId);
  }

  private jobLogPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "output.log");
  }

  private jobPatchPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "patch.gz");
  }

  private toSnapshot(job: PersistedJob): RemoteJobSnapshot {
    let queuePosition: number | null = null;
    if (job.status === "queued") {
      const sameHostQueued = this.state.activeJobs.filter(
        (j) => j.status === "queued" && j.hostName === job.hostName,
      );
      const idx = sameHostQueued.findIndex((j) => j.jobId === job.jobId);
      queuePosition = idx >= 0 ? idx + 1 : null;
    }
    return {
      jobId: job.jobId,
      hostName: job.hostName,
      sshTarget: job.sshTarget,
      name: job.name,
      command: job.command,
      syncMode: job.sync.mode,
      repoKey: job.repoKey,
      repoName: job.repoName,
      cwd: job.cwd,
      slotId: job.slotId,
      status: job.status,
      queuePosition,
      owner: { ...job.owner },
      enqueuedAt: job.enqueuedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      logBytes: job.logBytes,
      logTruncated: job.logTruncated,
      logEvicted: job.logEvicted,
    };
  }

  private async initialize(): Promise<void> {
    if (this.isStopped || !this.accepting) return;
    await mkdir(this.stateDir, { recursive: true });
    const acquired = await this.lock.acquire({
      retryMs: this.lockRetryMs,
      signal: this.teardownSignal,
    });
    if (!acquired || this.isStopped || !this.accepting) {
      this.runnerAvailable = false;
      this.settingsHealthy = false;
      this.settingsError = acquired
        ? "Remote exec manager is shutting down"
        : "State directory is locked by another live process";
      return;
    }

    this.runnerAvailable = true;
    await mkdir(this.jobsDir, { recursive: true });
    await this.refreshSettings();
    if (this.isStopped || !this.accepting) return;

    this.settingsUnsub = this.settingsHandle.subscribe((next) => {
      if (this.isStopped || !this.accepting) return;
      this.applySettingsState(next);
      void this.onSettingsUpdated();
    });

    const recoveryKills: Array<{ host: HostConfig; jobId: string; remoteCacheDir: string; resourceKey: string; slotId: number | null }> = [];

    await this.mutex.run(async () => {
      if (this.isStopped) return;
      const loaded = await readJsonIfExists<unknown>(this.statePath).catch(() => null);
      const parsed = persistedStateV2Schema.safeParse(loaded);
      if (parsed.success) {
        this.state = parsed.data;
      } else {
        this.state = {
          version: 2,
          activeJobs: [],
          historyJobs: [],
          quarantined: [],
          pendingNotifications: [],
        };
      }

      // Cold-start recovery: promote short_wait -> background, fail surviving queued & running jobs
      const surviving = [...this.state.activeJobs];
      for (const job of surviving) {
        if (job.waitMode === "short_wait") {
          job.waitMode = "background";
        }
        const wasRunning = job.status === "syncing" || job.status === "running";
        const errorMsg = wasRunning ? "interrupted_by_runner_crash" : "interrupted_by_restart";
        this.finalizeJobLocked(job, {
          status: "failed",
          error: errorMsg,
          quarantineReason: wasRunning ? "interrupted_by_runner_crash" : undefined,
        });
        void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);

        if (wasRunning) {
          const host = this.findHostByName(job.hostName);
          if (host) {
            recoveryKills.push({
              host,
              jobId: job.jobId,
              remoteCacheDir: job.remoteCacheDir,
              resourceKey: job.resourceKey,
              slotId: job.slotId,
            });
          }
        }
      }

      await this.enforceTerminalLogBudgetLocked();
      await this.cleanupOrphanJobDirsLocked();
      await this.persistStateLocked();
    });

    if (this.isStopped) return;

    this.notifyTimer = setInterval(() => {
      if (this.isStopped) return;
      void this.flushPendingNotifications();
    }, this.notifyFlushIntervalMs);
    this.notifyTimer.unref?.();

    if (this.daemonReadyResolved && this.paseo) {
      void this.flushPendingNotifications();
    }

    // Background best-effort remote kill for crash-quarantined jobs (auto-lifts quarantine when dead)
    for (const item of recoveryKills) {
      void this.runRemoteKillAndMaybeLiftQuarantine(
        item.host,
        item.jobId,
        item.remoteCacheDir,
        item.resourceKey,
        item.slotId,
      );
    }
  }

  private applySettingsState(state: PluginSettingsState<typeof remoteExecSettingsSchema>): void {
    if (state.status === "ready") {
      this.currentSettings = state.values;
      this.settingsHealthy = true;
      this.settingsError = null;
    } else {
      this.settingsHealthy = false;
      this.settingsError = state.error;
    }
  }

  async refreshSettings(): Promise<boolean> {
    try {
      const state = await this.settingsHandle.read();
      this.applySettingsState(state);
      return state.status === "ready";
    } catch (err) {
      this.settingsHealthy = false;
      this.settingsError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private async onSettingsUpdated(): Promise<void> {
    if (!this.settingsHealthy || this.isStopped) return;
    const plans = await this.mutex.run(async () => {
      const hostNames = new Set(this.currentSettings.hosts.map((h) => h.name));
      let mutated = false;
      for (const job of [...this.state.activeJobs]) {
        if (job.status === "queued" && !hostNames.has(job.hostName)) {
          this.finalizeJobLocked(job, {
            status: "failed",
            error: "host_removed_from_settings",
          });
          void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);
          mutated = true;
        }
      }
      const nextPlans = this.drainQueueLocked();
      if (mutated || nextPlans.length > 0) {
        await this.persistStateLocked();
      }
      return nextPlans;
    });
    if (plans.length > 0) {
      this.launchDispatchPlans(plans);
    }
    void this.flushPendingNotifications();
  }

  private findHostByName(name: string): HostConfig | undefined {
    return this.currentSettings.hosts.find((h) => h.name === name);
  }

  private resolveHost(query: string): HostConfig | null {
    const exact = this.currentSettings.hosts.find((h) => h.name === query);
    if (exact) return exact;
    const byTarget = this.currentSettings.hosts.filter((h) => h.sshTarget === query);
    return byTarget.length === 1 ? byTarget[0]! : null;
  }

  private effectiveMaxConcurrency(host: HostConfig): number {
    return host.maxConcurrency ?? this.currentSettings.defaultMaxConcurrency;
  }

  private effectiveMaxRepoConcurrency(host: HostConfig): number {
    return host.maxRepoConcurrency ?? this.currentSettings.defaultMaxRepoConcurrency;
  }

  private effectiveTimeout(host: HostConfig, requested?: number): number {
    const maxSec = host.maxTimeoutSeconds ?? this.currentSettings.maxTimeoutSeconds;
    const defSec = Math.min(maxSec, host.defaultTimeoutSeconds ?? this.currentSettings.defaultTimeoutSeconds);
    if (requested === undefined) return defSec;
    return Math.min(maxSec, Math.max(1, Math.trunc(requested)));
  }

  private hostRemoteCacheDir(host: HostConfig): string {
    if (host.remoteCacheDir) return host.remoteCacheDir;
    return isDevCloudHost(host) ? DEVCLOUD_AUTO_REMOTE_CACHE_DIR : DEFAULT_REMOTE_CACHE_DIR;
  }

  private async persistStateLocked(): Promise<void> {
    if (!this.lock.isHeld) return;
    await writeJsonAtomic(this.statePath, this.state);
  }

  private addQuarantineLocked(job: PersistedJob, reason: string): void {
    const exists = this.state.quarantined.some(
      (q) =>
        q.hostName === job.hostName &&
        q.resourceKey === job.resourceKey &&
        q.slotId === job.slotId,
    );
    if (exists) return;
    this.state.quarantined.push({
      hostName: job.hostName,
      resourceKey: job.resourceKey,
      slotId: job.slotId,
      jobId: job.jobId,
      remoteCacheDir: job.remoteCacheDir,
      reason,
      quarantinedAt: new Date(this.now()).toISOString(),
    });
  }

  private enqueueNotificationLocked(job: PersistedJob, tailSnippet: string): void {
    if (!job.notifyOnCompletion || !job.owner.agentId || job.waitMode !== "background") return;
    if (this.state.pendingNotifications.some((n) => n.jobId === job.jobId)) return;
    const messageId = `remote-exec:notify:${job.jobId}`;
    const prompt = this.buildNotificationPrompt(job, tailSnippet);
    this.state.pendingNotifications.push({
      jobId: job.jobId,
      agentId: job.owner.agentId,
      messageId,
      prompt,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    });
  }

  private buildNotificationPrompt(job: PersistedJob, tailSnippet: string): string {
    const attrs = [
      `jobId="${escapeXmlAttr(job.jobId)}"`,
      `host="${escapeXmlAttr(job.hostName)}"`,
      `status="${escapeXmlAttr(job.status)}"`,
      ...(job.exitCode !== null ? [`exitCode="${job.exitCode}"`] : []),
      ...(job.error ? [`error="${escapeXmlAttr(job.error)}"`] : []),
    ].join(" ");
    const lines = [
      `<remote-job-notification ${attrs}>`,
      `name: ${job.name}`,
      `command: ${job.command}`,
      `sync: ${job.sync.mode}${job.repoName ? ` (${job.repoName})` : job.cwd ? ` (${job.cwd})` : ""}`,
    ];
    if (tailSnippet.trim()) {
      lines.push("tail_output:", tailSnippet.trimEnd());
    }
    lines.push(
      `Inspect full logs with remote_job({ jobId: "${job.jobId}", action: "logs" }).`,
      "</remote-job-notification>",
    );
    return lines.join("\n");
  }

  private finalizeJobLocked(
    job: PersistedJob,
    outcome: {
      status: "succeeded" | "failed" | "timed_out" | "canceled";
      exitCode?: number | null;
      error?: string | null;
      logBytes?: number;
      logTruncated?: boolean;
      quarantineReason?: string;
      tailSnippet?: string;
    },
  ): RemoteJobSnapshot {
    this.pendingJobEnvs.delete(job.jobId);

    job.status = outcome.status;
    if (outcome.exitCode !== undefined) job.exitCode = outcome.exitCode;
    if (outcome.error !== undefined) job.error = outcome.error;
    if (outcome.logBytes !== undefined) job.logBytes = outcome.logBytes;
    if (outcome.logTruncated !== undefined) job.logTruncated = outcome.logTruncated;
    job.finishedAt = new Date(this.now()).toISOString();

    if (outcome.quarantineReason) {
      this.addQuarantineLocked(job, outcome.quarantineReason);
    }

    this.state.activeJobs = this.state.activeJobs.filter((j) => j.jobId !== job.jobId);
    this.state.historyJobs.unshift(job);
    if (this.state.historyJobs.length > MAX_HISTORY_JOBS) {
      const removed = this.state.historyJobs.splice(MAX_HISTORY_JOBS);
      for (const old of removed) {
        this.settledSnapshots.delete(old.jobId);
        void rm(this.jobDir(old.jobId), { recursive: true, force: true }).catch(() => undefined);
      }
    }

    this.enqueueNotificationLocked(job, outcome.tailSnippet ?? "");

    const snap = this.toSnapshot(job);
    this.settledSnapshots.set(job.jobId, snap);
    if (!this.isStopped) {
      const waiters = this.settlementWaiters.get(job.jobId);
      if (waiters) {
        for (const fn of [...waiters]) fn(snap);
      }
    }
    return snap;
  }

  private getFreeRepoSlotsLocked(host: HostConfig, repoKey: string): {
    totalUnquarantined: number;
    freeSlotId: number | null;
  } {
    const maxSlots = this.effectiveMaxRepoConcurrency(host);
    const resourceKey = `repo:${repoKey}`;
    const quarantinedSlots = new Set(
      this.state.quarantined
        .filter((q) => q.hostName === host.name && q.resourceKey === resourceKey && q.slotId !== null)
        .map((q) => q.slotId!),
    );
    const activeSlots = new Set(
      this.state.activeJobs
        .filter(
          (j) =>
            j.hostName === host.name &&
            j.resourceKey === resourceKey &&
            (j.status === "syncing" || j.status === "running") &&
            j.slotId !== null,
        )
        .map((j) => j.slotId!),
    );

    let totalUnquarantined = 0;
    let freeSlotId: number | null = null;
    for (let slot = 0; slot < maxSlots; slot++) {
      if (quarantinedSlots.has(slot)) continue;
      totalUnquarantined += 1;
      if (freeSlotId === null && !activeSlots.has(slot)) {
        freeSlotId = slot;
      }
    }
    return { totalUnquarantined, freeSlotId };
  }

  /**
   * Pure in-memory + state transitions inside StateMutex; returns DispatchPlan[] to spawn AFTER unlock.
   */
  private drainQueueLocked(): DispatchPlan[] {
    if (!this.runnerAvailable || !this.accepting || this.isStopped) return [];
    const plans: DispatchPlan[] = [];

    for (const job of [...this.state.activeJobs]) {
      if (job.status !== "queued") continue;

      const host = this.findHostByName(job.hostName);
      if (!host) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "host_removed_from_settings",
        });
        void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);
        continue;
      }

      // Fail queued jobs whose resource became fully quarantined
      if (job.sync.mode === "none") {
        const isQ = this.state.quarantined.some(
          (q) =>
            q.hostName === host.name &&
            q.resourceKey === job.resourceKey &&
            q.slotId === null,
        );
        if (isQ) {
          this.finalizeJobLocked(job, {
            status: "failed",
            error: "cwd_quarantined: target directory is quarantined",
          });
          continue;
        }
      } else if (job.repoKey) {
        const { totalUnquarantined } = this.getFreeRepoSlotsLocked(host, job.repoKey);
        if (totalUnquarantined === 0) {
          this.finalizeJobLocked(job, {
            status: "failed",
            error: "repo_quarantined: all worktree slots for this repository are quarantined",
          });
          void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);
          continue;
        }
      }

      // Check per-host concurrency
      const hostRunning = this.state.activeJobs.filter(
        (j) => j.hostName === host.name && (j.status === "syncing" || j.status === "running"),
      ).length;
      if (hostRunning >= this.effectiveMaxConcurrency(host)) continue;

      // Check per-resource concurrency & allocate slot
      let slotId: number | null = null;
      if (job.sync.mode === "none") {
        const cwdBusy = this.state.activeJobs.some(
          (j) =>
            j.hostName === host.name &&
            j.resourceKey === job.resourceKey &&
            (j.status === "syncing" || j.status === "running"),
        );
        if (cwdBusy) continue;
      } else if (job.repoKey) {
        const { freeSlotId } = this.getFreeRepoSlotsLocked(host, job.repoKey);
        if (freeSlotId === null) continue;
        slotId = freeSlotId;
      }

      // Transition queued -> syncing inside StateMutex
      job.status = "syncing";
      job.slotId = slotId;
      job.startedAt = new Date(this.now()).toISOString();

      const jobEnv = this.pendingJobEnvs.get(job.jobId) ?? {};
      this.pendingJobEnvs.delete(job.jobId);
      const mergedEnv: Record<string, string> = {
        ...this.currentSettings.env,
        ...(host.env ?? {}),
        ...jobEnv,
      };
      plans.push({ job, host, mergedEnv });
    }

    return plans;
  }

  private launchDispatchPlans(plans: readonly DispatchPlan[]): void {
    for (const plan of plans) {
      void this.executePlan(plan).catch(() => undefined);
    }
  }

  private async executePlan(plan: DispatchPlan): Promise<void> {
    const { job, host, mergedEnv } = plan;
    const marker = `__PASEO_RE_${randomBytes(16).toString("hex")}__`;
    const dir = this.jobDir(job.jobId);
    await mkdir(dir, { recursive: true });

    let patchBuf: Buffer | null = null;
    if (job.sync.mode === "git-patch" && job.sync.hasPatch) {
      try {
        patchBuf = await readFile(this.jobPatchPath(job.jobId));
      } catch {
        await this.completeJobExecution(job.jobId, {
          status: "failed",
          exitCode: 1,
          error: "patch_missing: local patch payload disappeared before dispatch",
          logBytes: 0,
          logTruncated: false,
          quarantineReason: undefined,
          needRemoteKill: false,
        });
        return;
      }
    }

    const tarEntries: TarEntryInput[] = [
      { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
      { name: "run.sh", data: REMOTE_EXEC_SCRIPT, mode: 0o700 },
      { name: "sync_step.sh", data: REMOTE_SYNC_STEP_SCRIPT, mode: 0o700 },
      { name: "bare_op.sh", data: REMOTE_BARE_OP_SCRIPT, mode: 0o700 },
      { name: "cmd_launcher.sh", data: REMOTE_CMD_LAUNCHER_SCRIPT, mode: 0o700 },
      { name: "cmd.sh", data: job.command, mode: 0o600 },
      { name: "m_job_id", data: job.jobId },
      { name: "m_marker", data: marker },
      { name: "m_remote_root", data: job.remoteCacheDir },
      { name: "m_sync_mode", data: job.sync.mode },
      { name: "m_timeout_sec", data: String(job.timeoutSeconds) },
    ];

    if (job.sync.mode === "none") {
      tarEntries.push({ name: "m_cwd", data: job.cwd! });
      const roots = host.allowedCwdRoots ?? [];
      tarEntries.push({ name: "ac_count", data: String(roots.length) });
      for (let i = 0; i < roots.length; i++) {
        tarEntries.push({ name: `ac_${String(i).padStart(3, "0")}`, data: roots[i]! });
      }
    } else {
      tarEntries.push(
        { name: "m_clone_url", data: job.cloneUrl! },
        { name: "m_repo_key", data: job.repoKey! },
        { name: "m_object_format", data: job.sync.objectFormat },
        { name: "m_subdir", data: job.sync.subdir || "." },
        { name: "m_slot_id", data: String(job.slotId ?? 0) },
      );
      if (job.sync.mode === "git-patch") {
        tarEntries.push({ name: "m_base_sha", data: job.sync.baseSha });
        if (job.sync.fetchRef) tarEntries.push({ name: "m_fetch_ref", data: job.sync.fetchRef });
        if (patchBuf) tarEntries.push({ name: "patch.gz", data: patchBuf });
      } else {
        tarEntries.push({ name: "m_ref", data: job.sync.ref });
      }
    }

    const extraPath = host.extraPath ?? [];
    tarEntries.push({ name: "p_count", data: String(extraPath.length) });
    for (let i = 0; i < extraPath.length; i++) {
      tarEntries.push({ name: `p_${String(i).padStart(3, "0")}`, data: extraPath[i]! });
    }

    const envPairs = Object.entries(mergedEnv);
    tarEntries.push({ name: "e_count", data: String(envPairs.length) });
    for (let i = 0; i < envPairs.length; i++) {
      const idx = String(i).padStart(3, "0");
      tarEntries.push({ name: `e_${idx}_k`, data: envPairs[i]![0] });
      tarEntries.push({ name: `e_${idx}_v`, data: envPairs[i]![1] });
    }

    if (this.isStopped) return;

    let child: ChildProcess;
    try {
      child = this.transport.spawnRemote(host, {
        connectTimeoutSec: 10,
        tarEntries,
      });
    } catch (err) {
      await this.completeJobExecution(job.jobId, {
        status: "failed",
        exitCode: 1,
        error: `ssh_spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
        logBytes: 0,
        logTruncated: false,
        quarantineReason: undefined,
        needRemoteKill: false,
      });
      return;
    }

    const live: LiveExecution = {
      jobId: job.jobId,
      host,
      remoteCacheDir: job.remoteCacheDir,
      child,
      cancelRequested: false,
      localTimedOut: false,
      remoteKillConfirmed: false,
      fallbackTimer: null,
      postExitTimer: null,
    };
    this.liveExecutions.set(job.jobId, live);

    const logStream: WriteStream = createWriteStream(this.jobLogPath(job.jobId), {
      flags: "w",
      mode: 0o600,
    });
    logStream.on("error", () => {
      // Ignore write stream errors during teardown
    });

    let logBytes = 0;
    let logTruncated = false;
    const writeLogChunk = (chunk: Buffer) => {
      if (chunk.byteLength === 0) return;
      if (logBytes >= MAX_JOB_LOG_BYTES) {
        logTruncated = true;
        return;
      }
      const remaining = MAX_JOB_LOG_BYTES - logBytes;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      if (slice.byteLength < chunk.byteLength) logTruncated = true;
      logBytes += slice.byteLength;
      logStream.write(slice);
    };

    let parsedExit: ParsedExecControl | null = null;
    let spawnErrorMsg: string | null = null;
    let settled = false;

    const clearTimers = () => {
      if (live.fallbackTimer) {
        clearTimeout(live.fallbackTimer);
        live.fallbackTimer = null;
      }
      if (live.postExitTimer) {
        clearTimeout(live.postExitTimer);
        live.postExitTimer = null;
      }
    };

    // Fallback local timeout if remote watchdog or SSH hangs
    live.fallbackTimer = setTimeout(() => {
      if (settled || this.isStopped) return;
      live.localTimedOut = true;
      void this.abortLiveExecution(live, 5_000);
    }, (job.timeoutSeconds + 20) * 1_000);
    live.fallbackTimer.unref?.();

    const scanner = new MarkerLineScanner(marker, {
      onControlLine: (payload) => {
        const parsed = parseExecControlLine(payload);
        if (!parsed) return;
        if (parsed.phase === "running" && !this.isStopped) {
          void this.mutex.run(async () => {
            const active = this.state.activeJobs.find((j) => j.jobId === job.jobId);
            if (active && active.status === "syncing") {
              active.status = "running";
              await this.persistStateLocked();
            }
          });
        }
        if (parsed.exitCode !== undefined) {
          parsedExit = parsed;
          // Disarm fallback timeout immediately; arm short post-EXIT EOF grace timer
          if (live.fallbackTimer) {
            clearTimeout(live.fallbackTimer);
            live.fallbackTimer = null;
          }
          if (!live.postExitTimer) {
            live.postExitTimer = setTimeout(() => {
              if (!settled && !this.isStopped) {
                signalLocalPgroup(child.pid, "SIGTERM");
                setTimeout(() => {
                  if (!settled) signalLocalPgroup(child.pid, "SIGKILL");
                }, 500).unref?.();
              }
            }, this.postExitEofGraceMs);
            live.postExitTimer.unref?.();
          }
        }
      },
      onData: (chunk) => writeLogChunk(chunk),
    });

    child.stdout?.on("data", (chunk: Buffer) => writeLogChunk(chunk));
    child.stderr?.on("data", (chunk: Buffer) => scanner.push(chunk));

    const finish = (sshExitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      this.liveExecutions.delete(job.jobId);
      scanner.flush();
      logStream.end();

      // If teardown started, dispose() already owns state transition and persistence!
      if (this.isStopped) return;

      void new Promise<void>((resolve) => {
        if (logStream.writableFinished || logStream.closed) {
          resolve();
          return;
        }
        logStream.once("finish", () => resolve());
        logStream.once("error", () => resolve());
        logStream.once("close", () => resolve());
      }).then(async () => {
        if (this.isStopped) return;

        if (spawnErrorMsg) {
          await this.completeJobExecution(job.jobId, {
            status: "failed",
            exitCode: 1,
            error: `ssh_spawn_failed: ${spawnErrorMsg}`,
            logBytes,
            logTruncated,
            quarantineReason: undefined,
            needRemoteKill: false,
          });
          return;
        }

        if (parsedExit && parsedExit.exitCode !== undefined) {
          const isCanceled = Boolean(parsedExit.canceled || live.cancelRequested);
          const isTimedOut = Boolean(parsedExit.timedOut || live.localTimedOut);
          let finalStatus: "succeeded" | "failed" | "timed_out" | "canceled";
          if (isCanceled) finalStatus = "canceled";
          else if (isTimedOut) finalStatus = "timed_out";
          else if (parsedExit.exitCode === 0 && !parsedExit.error) finalStatus = "succeeded";
          else finalStatus = "failed";

          const quarantineReason = parsedExit.ownershipUncertain
            ? "remote_ownership_uncertain: remote process group did not terminate cleanly"
            : undefined;

          await this.completeJobExecution(job.jobId, {
            status: finalStatus,
            exitCode: parsedExit.exitCode,
            error: parsedExit.error ?? (isTimedOut ? `Timed out after ${job.timeoutSeconds}s` : null),
            logBytes,
            logTruncated,
            quarantineReason,
            needRemoteKill: false,
          });
          return;
        }

        // Universal post-execution quarantine invariant: exited WITHOUT parsed EXIT= marker!
        const finalStatus: "failed" | "timed_out" | "canceled" = live.cancelRequested
          ? "canceled"
          : live.localTimedOut
            ? "timed_out"
            : "failed";
        const errText = live.cancelRequested
          ? null
          : live.localTimedOut
            ? `Timed out after ${job.timeoutSeconds}s (local fallback)`
            : `ssh_connection_lost: ssh exited (${sshExitCode ?? "signal"}) before remote completion marker`;

        const quarantineReason = live.remoteKillConfirmed
          ? undefined
          : "remote_outcome_unverified: ssh ended before remote completion marker";

        await this.completeJobExecution(job.jobId, {
          status: finalStatus,
          exitCode: sshExitCode,
          error: errText,
          logBytes,
          logTruncated,
          quarantineReason,
          needRemoteKill: !live.remoteKillConfirmed,
        });
      });
    };

    child.on("error", (err) => {
      spawnErrorMsg = err instanceof Error ? err.message : String(err);
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });
  }

  private async abortLiveExecution(live: LiveExecution, remoteKillTimeoutMs: number): Promise<void> {
    const outcome = await this.invokeRemoteKill(live.host, live.jobId, live.remoteCacheDir, {
      timeoutMs: remoteKillTimeoutMs,
      termTicks: Math.min(30, Math.max(3, Math.floor((remoteKillTimeoutMs * 0.4) / 100))),
      killTicks: Math.min(20, Math.max(2, Math.floor((remoteKillTimeoutMs * 0.3) / 100))),
    });
    if (outcome === "killed" || outcome === "not_found") {
      live.remoteKillConfirmed = true;
    }
    // Wait briefly for clean remote EXIT= before terminating local ssh
    await sleep(300, this.teardownSignal);
    if (this.liveExecutions.has(live.jobId)) {
      signalLocalPgroup(live.child.pid, "SIGTERM");
      await sleep(1_000, this.teardownSignal);
      if (this.liveExecutions.has(live.jobId)) {
        signalLocalPgroup(live.child.pid, "SIGKILL");
      }
    }
  }

  private async completeJobExecution(
    jobId: string,
    result: {
      status: "succeeded" | "failed" | "timed_out" | "canceled";
      exitCode: number | null;
      error: string | null;
      logBytes: number;
      logTruncated: boolean;
      quarantineReason: string | undefined;
      needRemoteKill: boolean;
    },
  ): Promise<void> {
    if (this.isStopped) return;
    void unlink(this.jobPatchPath(jobId)).catch(() => undefined);

    const tailSnippet = await this.readTailLogBestEffort(jobId, 4096);

    let hostForFollowup: HostConfig | null = null;
    let jobMetaForKill: { remoteCacheDir: string; resourceKey: string; slotId: number | null } | null = null;
    let shouldTriggerIdlePrune = false;

    const nextPlans = await this.mutex.run(async () => {
      const job = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (!job) return [] as DispatchPlan[];

      const host = this.findHostByName(job.hostName) ?? null;
      hostForFollowup = host;
      jobMetaForKill = {
        remoteCacheDir: job.remoteCacheDir,
        resourceKey: job.resourceKey,
        slotId: job.slotId,
      };

      this.finalizeJobLocked(job, {
        status: result.status,
        exitCode: result.exitCode,
        error: result.error,
        logBytes: result.logBytes,
        logTruncated: result.logTruncated,
        quarantineReason: result.quarantineReason,
        tailSnippet,
      });

      await this.enforceTerminalLogBudgetLocked();
      const plans = this.drainQueueLocked();
      await this.persistStateLocked();

      if (host && plans.every((p) => p.host.name !== host.name)) {
        const activeOnHost = this.state.activeJobs.some((j) => j.hostName === host.name);
        const quarantinedOnHost = this.state.quarantined.some((q) => q.hostName === host.name);
        const lastPrune = this.lastIdlePruneMs.get(host.name) ?? 0;
        if (!activeOnHost && !quarantinedOnHost && this.now() - lastPrune >= IDLE_PRUNE_MIN_INTERVAL_MS) {
          this.lastIdlePruneMs.set(host.name, this.now());
          shouldTriggerIdlePrune = true;
        }
      }

      return plans;
    });

    if (nextPlans.length > 0) {
      this.launchDispatchPlans(nextPlans);
    }

    void this.flushPendingNotifications();

    if (result.needRemoteKill && hostForFollowup && jobMetaForKill) {
      const meta = jobMetaForKill as { remoteCacheDir: string; resourceKey: string; slotId: number | null };
      void this.runRemoteKillAndMaybeLiftQuarantine(
        hostForFollowup,
        jobId,
        meta.remoteCacheDir,
        meta.resourceKey,
        meta.slotId,
      );
    } else if (shouldTriggerIdlePrune && hostForFollowup) {
      void this.runIdleRemotePrune(hostForFollowup);
    }
  }

  private async runRemoteKillAndMaybeLiftQuarantine(
    host: HostConfig,
    jobId: string,
    remoteCacheDir: string,
    resourceKey: string,
    slotId: number | null,
  ): Promise<RemoteKillOutcome> {
    const outcome = await this.invokeRemoteKill(host, jobId, remoteCacheDir, {
      timeoutMs: this.killTimeoutMs,
      termTicks: 30,
      killTicks: 20,
    });
    if ((outcome === "killed" || outcome === "not_found") && !this.isStopped) {
      const plans = await this.mutex.run(async () => {
        const before = this.state.quarantined.length;
        this.state.quarantined = this.state.quarantined.filter(
          (q) =>
            !(
              q.hostName === host.name &&
              q.resourceKey === resourceKey &&
              q.slotId === slotId &&
              q.jobId === jobId
            ),
        );
        const nextPlans = this.state.quarantined.length !== before ? this.drainQueueLocked() : [];
        if (this.state.quarantined.length !== before || nextPlans.length > 0) {
          await this.persistStateLocked();
        }
        return nextPlans;
      });
      if (plans.length > 0) this.launchDispatchPlans(plans);
    }
    return outcome;
  }

  async invokeRemoteKill(
    host: HostConfig,
    jobId: string,
    remoteCacheDir: string,
    options: { timeoutMs: number; termTicks: number; killTicks: number },
  ): Promise<RemoteKillOutcome> {
    const marker = `__PASEO_RE_${randomBytes(16).toString("hex")}__`;
    const tarEntries: TarEntryInput[] = [
      { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
      { name: "run.sh", data: REMOTE_KILL_SCRIPT, mode: 0o700 },
      { name: "m_job_id", data: jobId },
      { name: "m_marker", data: marker },
      { name: "m_remote_root", data: remoteCacheDir },
      { name: "m_term_ticks", data: String(options.termTicks) },
      { name: "m_kill_ticks", data: String(options.killTicks) },
    ];

    return new Promise<RemoteKillOutcome>((resolve) => {
      let child: ChildProcess;
      try {
        child = this.transport.spawnRemote(host, {
          connectTimeoutSec: Math.max(1, Math.min(5, Math.ceil(options.timeoutMs / 1_000))),
          tarEntries,
        });
      } catch {
        resolve("error");
        return;
      }

      const lines: string[] = [];
      let done = false;
      const finish = (outcome: RemoteKillOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(outcome);
      };

      const scanner = new MarkerLineScanner(marker, {
        onControlLine: (line) => lines.push(line),
        onData: () => {},
      });

      const timer = setTimeout(() => {
        signalLocalPgroup(child.pid, "SIGKILL");
        finish("error");
      }, Math.max(50, options.timeoutMs));
      timer.unref?.();

      child.stderr?.on("data", (chunk: Buffer) => scanner.push(chunk));
      child.stdout?.on("data", () => {});
      child.on("error", () => finish("error"));
      child.on("close", () => {
        scanner.flush();
        finish(parseKillLines(lines));
      });
    });
  }

  private async runIdleRemotePrune(host: HostConfig): Promise<void> {
    if (this.isStopped) return;
    const marker = `__PASEO_RE_${randomBytes(16).toString("hex")}__`;
    const tarEntries: TarEntryInput[] = [
      { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
      { name: "run.sh", data: REMOTE_PRUNE_SCRIPT, mode: 0o700 },
      { name: "do_prune.sh", data: REMOTE_DO_PRUNE_SCRIPT, mode: 0o700 },
      { name: "m_marker", data: marker },
      { name: "m_remote_root", data: this.hostRemoteCacheDir(host) },
      { name: "m_max_repo_cache", data: String(this.currentSettings.maxRepoCacheRepos) },
      { name: "m_max_cache_bytes", data: String(this.currentSettings.maxCacheBytes) },
    ];

    await new Promise<void>((resolve) => {
      let child: ChildProcess;
      try {
        child = this.transport.spawnRemote(host, { connectTimeoutSec: 5, tarEntries });
      } catch {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signalLocalPgroup(child.pid, "SIGKILL");
        finish();
      }, 30_000);
      timer.unref?.();
      child.stdout?.on("data", () => {});
      child.stderr?.on("data", () => {});
      child.on("error", finish);
      child.on("close", finish);
    });
  }

  // ---------- Public Operations ----------

  async probeHost(host: HostConfig, refresh = false): Promise<HostProbeResult> {
    if (!refresh) {
      const cached = this.probeCache.get(host.name);
      if (cached && this.now() - cached.cachedAtMs < PROBE_CACHE_TTL_MS) {
        return cached.result;
      }
    }

    const existing = this.probeInFlight.get(host.name);
    if (existing) return existing;

    const run = this.executeHostProbe(host);
    this.probeInFlight.set(host.name, run);
    void run
      .finally(() => {
        if (this.probeInFlight.get(host.name) === run) {
          this.probeInFlight.delete(host.name);
        }
      })
      .catch(() => undefined);

    return run;
  }

  private async executeHostProbe(host: HostConfig): Promise<HostProbeResult> {
    const marker = `__PASEO_RE_${randomBytes(16).toString("hex")}__`;
    const toolchains = mergeToolchainSpecs(
      this.currentSettings.extraToolchains,
      host.extraToolchains,
    );
    const tarEntries: TarEntryInput[] = [
      { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
      { name: "run.sh", data: REMOTE_PROBE_SCRIPT, mode: 0o700 },
      { name: "m_marker", data: marker },
      { name: "m_remote_root", data: this.hostRemoteCacheDir(host) },
      { name: "tc_count", data: String(toolchains.length) },
    ];

    const extraPath = host.extraPath ?? [];
    tarEntries.push({ name: "p_count", data: String(extraPath.length) });
    for (let i = 0; i < extraPath.length; i++) {
      tarEntries.push({ name: `p_${String(i).padStart(3, "0")}`, data: extraPath[i]! });
    }

    for (let i = 0; i < toolchains.length; i++) {
      const tc = toolchains[i]!;
      const idx = String(i).padStart(3, "0");
      tarEntries.push(
        { name: `tc_${idx}_name`, data: tc.name },
        { name: `tc_${idx}_cmd`, data: tc.command },
        { name: `tc_${idx}_argc`, data: String(tc.args.length) },
      );
      for (let j = 0; j < tc.args.length; j++) {
        tarEntries.push({ name: `tc_${idx}_arg_${j}`, data: tc.args[j]! });
      }
    }

    const result = await new Promise<HostProbeResult>((resolve) => {
      const probedAt = new Date(this.now()).toISOString();
      let child: ChildProcess;
      try {
        child = this.transport.spawnRemote(host, {
          connectTimeoutSec: Math.max(1, Math.min(8, Math.floor(this.probeTimeoutMs / 1_000))),
          tarEntries,
        });
      } catch (err) {
        resolve({
          status: "offline",
          machine: null,
          toolchains: [],
          probedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const controlLines: string[] = [];
      const errChunks: Buffer[] = [];
      let errBytes = 0;
      let timedOut = false;
      let done = false;

      const finish = (res: HostProbeResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };

      const scanner = new MarkerLineScanner(marker, {
        onControlLine: (line) => controlLines.push(line),
        onData: (chunk) => {
          if (errBytes < 4096) {
            const take = chunk.subarray(0, 4096 - errBytes);
            errChunks.push(take);
            errBytes += take.byteLength;
          }
        },
      });

      const timer = setTimeout(() => {
        timedOut = true;
        signalLocalPgroup(child.pid, "SIGKILL");
        finish({
          status: "timeout",
          machine: null,
          toolchains: [],
          probedAt: new Date(this.now()).toISOString(),
          error: formatDevCloudProbeError(
            host,
            "timeout",
            `SSH probe timed out after ${this.probeTimeoutMs}ms`,
          ),
        });
      }, this.probeTimeoutMs);
      timer.unref?.();

      child.stdout?.on("data", () => {});
      child.stderr?.on("data", (chunk: Buffer) => scanner.push(chunk));
      child.on("error", (err) => {
        finish({
          status: "offline",
          machine: null,
          toolchains: [],
          probedAt: new Date(this.now()).toISOString(),
          error: formatDevCloudProbeError(
            host,
            "offline",
            err instanceof Error ? err.message : String(err),
          ),
        });
      });
      child.on("close", (code) => {
        scanner.flush();
        const nowIso = new Date(this.now()).toISOString();
        const parsed = parseProbeLines(controlLines, nowIso);
        if (parsed && code === 0) {
          finish(parsed);
          return;
        }
        const stderrText = Buffer.concat(errChunks).toString("utf8").trim();
        const status = classifySshFailure(code, stderrText, timedOut);
        finish({
          status,
          machine: null,
          toolchains: [],
          probedAt: nowIso,
          error: formatDevCloudProbeError(
            host,
            status,
            stderrText || `SSH probe exited with code ${code ?? "signal"}`,
          ),
        });
      });
    });

    if (result.status === "online") {
      this.probeCache.set(host.name, { result, cachedAtMs: this.now() });
    }
    return result;
  }

  async listHosts(options?: { refresh?: boolean }): Promise<
    | { ok: true; hosts: HostInventoryEntry[]; hint?: string }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner unavailable" };
    }
    if (!(await this.refreshSettings())) {
      return {
        ok: false,
        code: "invalid_settings",
        message: `Settings are invalid: ${this.settingsError ?? "unknown error"}`,
      };
    }

    const configuredHosts = [...this.currentSettings.hosts];
    if (configuredHosts.length === 0) {
      return {
        ok: true,
        hosts: [],
        hint: "No SSH hosts configured. Add entries under plugin settings `remote-exec` (`hosts: [{ name, sshTarget }]`).",
      };
    }

    // Bounded parallel probing (max 4 concurrent probes)
    const probes = new Map<string, HostProbeResult>();
    const queue = [...configuredHosts];
    const workerCount = Math.min(4, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const host = queue.shift()!;
          const res = await this.probeHost(host, options?.refresh === true);
          probes.set(host.name, res);
        }
      }),
    );

    const inventory = await this.mutex.run(() => {
      return configuredHosts.map((host): HostInventoryEntry => {
        const probe = probes.get(host.name)!;
        const hostActive = this.state.activeJobs.filter((j) => j.hostName === host.name);
        const runningCount = hostActive.filter(
          (j) => j.status === "syncing" || j.status === "running",
        ).length;
        const queuedCount = hostActive.filter((j) => j.status === "queued").length;

        return {
          name: host.name,
          sshTarget: host.sshTarget,
          status: probe.status,
          probedAt: probe.probedAt,
          error: probe.error,
          machine: probe.machine,
          toolchains: probe.toolchains,
          capacity: {
            maxConcurrency: this.effectiveMaxConcurrency(host),
            maxRepoConcurrency: this.effectiveMaxRepoConcurrency(host),
            runningCount,
            queuedCount,
          },
          activeJobs: hostActive.map((j) => {
            const snap = this.toSnapshot(j);
            return {
              jobId: snap.jobId,
              name: snap.name,
              status: snap.status,
              queuePosition: snap.queuePosition,
              repoName: snap.repoName,
              slotId: snap.slotId,
              owner: snap.owner,
              enqueuedAt: snap.enqueuedAt,
              startedAt: snap.startedAt,
            };
          }),
          quarantinedResources: this.state.quarantined.filter((q) => q.hostName === host.name),
        };
      });
    });

    return { ok: true, hosts: inventory };
  }

  async submitJob(input: SubmitJobInput): Promise<
    | { ok: true; job: RemoteJobSnapshot; host: HostConfig }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable || !this.accepting || this.isStopped) {
      return {
        ok: false,
        code: "runner_unavailable",
        message: this.settingsError ?? "Remote exec manager is unavailable",
      };
    }

    if (!(await this.refreshSettings())) {
      return {
        ok: false,
        code: "invalid_settings",
        message: `Settings are invalid: ${this.settingsError ?? "unknown error"}`,
      };
    }

    if (!input.command || input.command.length > MAX_COMMAND_CHARS || input.command.includes("\0")) {
      return {
        ok: false,
        code: "invalid_input",
        message: `command must be non-empty, <= ${MAX_COMMAND_CHARS} chars, and contain no NUL bytes`,
      };
    }

    if (input.env) {
      const parsedEnv = safeEnvMapSchema.safeParse(input.env);
      if (!parsedEnv.success) {
        return {
          ok: false,
          code: "invalid_input",
          message: `Invalid env: ${parsedEnv.error.issues.map((i) => i.message).join("; ")}`,
        };
      }
    }

    const host = this.resolveHost(input.host);
    if (!host) {
      const available = this.currentSettings.hosts.map((h) => h.name).join(", ");
      return {
        ok: false,
        code: "host_not_found",
        message: available
          ? `Unknown host "${input.host}". Configured hosts: ${available}`
          : `Unknown host "${input.host}". No SSH hosts are configured in settings.`,
      };
    }

    let cloneUrl: string | null = null;
    let repoKey: string | null = null;
    let repoName: string | null = null;
    let resourceKey: string;
    let resolvedCwd: string | null = null;
    let normalizedSync: JobSyncSpec;

    if (input.sync.mode === "none") {
      if (!isSafeRemoteCwd(input.sync.cwd)) {
        return {
          ok: false,
          code: "invalid_input",
          message: `sync="none" cwd must be a safe absolute path without '..': ${input.sync.cwd}`,
        };
      }
      resolvedCwd = normalizeRemoteCwd(input.sync.cwd);
      resourceKey = `cwd:${resolvedCwd}`;
      normalizedSync = { mode: "none", cwd: resolvedCwd };
    } else {
      if (input.sync.mode === "branch" && !isSafeGitRefInput(input.sync.ref)) {
        return { ok: false, code: "invalid_input", message: `Invalid git ref: ${input.sync.ref}` };
      }
      if (
        input.sync.mode === "git-patch" &&
        input.sync.fetchRef &&
        !isSafeGitRefInput(input.sync.fetchRef)
      ) {
        return {
          ok: false,
          code: "invalid_input",
          message: `Invalid fetchRef: ${input.sync.fetchRef}`,
        };
      }
      const sanitized = sanitizeRemoteUrl(input.sync.remoteUrl);
      const rewrites = [...(host.gitUrlRewrites ?? []), ...this.currentSettings.gitUrlRewrites];
      let rewritten = sanitized;
      for (const rule of rewrites) {
        if (rewritten.startsWith(rule.prefix)) {
          rewritten = rule.replacement + rewritten.slice(rule.prefix.length);
          break;
        }
      }
      if (!isSafeCloneUrl(rewritten)) {
        return {
          ok: false,
          code: "invalid_input",
          message: `Rewritten Git remote URL is unsafe: ${rewritten}`,
        };
      }
      cloneUrl = rewritten;
      repoKey = deriveRepoKey(cloneUrl, input.sync.objectFormat);
      repoName = input.sync.repoName;
      resourceKey = `repo:${repoKey}`;
      normalizedSync =
        input.sync.mode === "git-patch"
          ? { ...input.sync, remoteUrl: sanitized }
          : { ...input.sync, remoteUrl: sanitized };
    }

    const jobId = `rjob_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    // Write local patch payload to disk BEFORE entering StateMutex
    if (normalizedSync.mode === "git-patch" && normalizedSync.hasPatch && input.patchGz) {
      await mkdir(this.jobDir(jobId), { recursive: true });
      await writeFile(this.jobPatchPath(jobId), input.patchGz, { mode: 0o600 });
    }

    const outcome = await this.mutex.run(async (): Promise<
      | { ok: true; job: RemoteJobSnapshot; plans: DispatchPlan[] }
      | { ok: false; code: ManagerErrorCode; message: string }
    > => {
      if (!this.accepting || this.isStopped) {
        return { ok: false, code: "runner_unavailable", message: "Manager is shutting down" };
      }

      const queuedCount = this.state.activeJobs.filter((j) => j.status === "queued").length;
      if (queuedCount >= MAX_QUEUED_JOBS) {
        return {
          ok: false,
          code: "queue_full",
          message: `Queue is full (max ${MAX_QUEUED_JOBS} queued jobs)`,
        };
      }

      if (normalizedSync.mode === "none") {
        const isQ = this.state.quarantined.some(
          (q) => q.hostName === host.name && q.resourceKey === resourceKey && q.slotId === null,
        );
        if (isQ) {
          return {
            ok: false,
            code: "cwd_quarantined",
            message: `Remote directory "${resolvedCwd}" on host "${host.name}" is quarantined; run remote_job({ action: "clear-quarantine", host: "${host.name}" })`,
          };
        }
      } else if (repoKey) {
        const { totalUnquarantined } = this.getFreeRepoSlotsLocked(host, repoKey);
        if (totalUnquarantined === 0) {
          return {
            ok: false,
            code: "repo_quarantined",
            message: `All worktree slots for repo "${repoName}" on host "${host.name}" are quarantined; run remote_job({ action: "clear-quarantine", host: "${host.name}" })`,
          };
        }
      }

      const job: PersistedJob = {
        jobId,
        hostName: host.name,
        sshTarget: host.sshTarget,
        remoteCacheDir: this.hostRemoteCacheDir(host),
        name: input.name,
        command: input.command,
        sync: normalizedSync,
        cloneUrl,
        repoKey,
        repoName,
        resourceKey,
        cwd: resolvedCwd,
        slotId: null,
        timeoutSeconds: this.effectiveTimeout(host, input.timeoutSeconds),
        status: "queued",
        owner: input.owner,
        notifyOnCompletion: input.notifyOnCompletion,
        // Always start in short_wait while synchronous remote_run caller is in-flight
        waitMode: input.notifyOnCompletion ? "short_wait" : "background",
        enqueuedAt: new Date(this.now()).toISOString(),
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        error: null,
        logBytes: 0,
        logTruncated: false,
        logEvicted: false,
      };

      this.state.activeJobs.push(job);
      if (input.env && Object.keys(input.env).length > 0) {
        this.pendingJobEnvs.set(jobId, { ...input.env });
      }
      const plans = this.drainQueueLocked();
      await this.persistStateLocked();
      return { ok: true, job: this.toSnapshot(job), plans };
    });

    if (!outcome.ok) {
      void rm(this.jobDir(jobId), { recursive: true, force: true }).catch(() => undefined);
      return outcome;
    }

    if (outcome.plans.length > 0) {
      this.launchDispatchPlans(outcome.plans);
    }
    return { ok: true, job: outcome.job, host };
  }

  async waitForShortSettlement(
    jobId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<RemoteJobSnapshot | null> {
    if (this.isStopped) return null;
    const existing = this.settledSnapshots.get(jobId);
    if (existing) return existing;
    if (waitMs <= 0 || signal?.aborted) return null;

    return new Promise<RemoteJobSnapshot | null>((resolve) => {
      let done = false;
      const finish = (snap: RemoteJobSnapshot | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.teardownSignal.removeEventListener("abort", onAbort);
        const set = this.settlementWaiters.get(jobId);
        set?.delete(onSettled);
        if (set && set.size === 0) this.settlementWaiters.delete(jobId);
        resolve(this.isStopped ? null : snap);
      };
      const onSettled = (snap: RemoteJobSnapshot | null) => finish(snap);
      const onAbort = () => finish(null);

      let set = this.settlementWaiters.get(jobId);
      if (!set) {
        set = new Set();
        this.settlementWaiters.set(jobId, set);
      }
      set.add(onSettled);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.teardownSignal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();

      if (this.isStopped) {
        finish(null);
        return;
      }
      const raced = this.settledSnapshots.get(jobId);
      if (raced) finish(raced);
    });
  }

  async claimSynchronously(jobId: string): Promise<void> {
    if (this.isStopped) return;
    await this.mutex.run(async () => {
      if (this.isStopped) return;
      const before = this.state.pendingNotifications.length;
      this.state.pendingNotifications = this.state.pendingNotifications.filter(
        (n) => n.jobId !== jobId,
      );
      if (this.state.pendingNotifications.length !== before) {
        await this.persistStateLocked();
      }
    });
  }

  async promoteToBackground(jobId: string): Promise<void> {
    if (this.isStopped) return;
    let settledJob: PersistedJob | null = null;
    await this.mutex.run(async () => {
      if (this.isStopped) return;
      const active = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (active) {
        active.waitMode = "background";
        await this.persistStateLocked();
        return;
      }
      const hist = this.state.historyJobs.find((j) => j.jobId === jobId);
      if (hist && hist.waitMode === "short_wait") {
        hist.waitMode = "background";
        settledJob = hist;
      }
    });

    if (settledJob && !this.isStopped) {
      const tail = await this.readTailLogBestEffort(jobId, 4096);
      await this.mutex.run(async () => {
        if (this.isStopped) return;
        const target = this.state.historyJobs.find((j) => j.jobId === jobId);
        if (!target) return;
        this.enqueueNotificationLocked(target, tail);
        await this.persistStateLocked();
      });
      void this.flushPendingNotifications();
    }
  }

  async getJobStatus(jobId: string): Promise<
    { ok: true; job: RemoteJobSnapshot } | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    return this.mutex.run(() => {
      const active = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (active) return { ok: true, job: this.toSnapshot(active) };
      const hist = this.state.historyJobs.find((j) => j.jobId === jobId);
      if (hist) return { ok: true, job: this.toSnapshot(hist) };
      return { ok: false, code: "job_not_found", message: `Unknown job: ${jobId}` };
    });
  }

  async listJobs(options?: { hostName?: string }): Promise<{
    active: RemoteJobSnapshot[];
    history: RemoteJobSnapshot[];
    quarantined: QuarantinedResource[];
  }> {
    await this.startupPromise;
    return this.mutex.run(() => {
      const filterHost = options?.hostName;
      const active = this.state.activeJobs
        .filter((j) => !filterHost || j.hostName === filterHost)
        .map((j) => this.toSnapshot(j));
      const history = this.state.historyJobs
        .filter((j) => !filterHost || j.hostName === filterHost)
        .slice(0, 30)
        .map((j) => this.toSnapshot(j));
      const quarantined = this.state.quarantined.filter(
        (q) => !filterHost || q.hostName === filterHost,
      );
      return { active, history, quarantined };
    });
  }

  async getJobLogs(input: {
    jobId: string;
    offset?: number;
    maxBytes?: number;
    tail?: boolean;
  }): Promise<
    | {
        ok: true;
        job: RemoteJobSnapshot;
        content: string;
        offset: number;
        totalBytes: number;
        truncated: boolean;
      }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    const statusRes = await this.getJobStatus(input.jobId);
    if (!statusRes.ok) return statusRes;
    const job = statusRes.job;

    const logPath = this.jobLogPath(job.jobId);
    const maxBytes = Math.min(262_144, Math.max(1, input.maxBytes ?? 65_536));
    const st = await stat(logPath).catch(() => null);
    if (!st || !st.isFile()) {
      return {
        ok: true,
        job,
        content: "",
        offset: 0,
        totalBytes: 0,
        truncated: job.logEvicted || job.logTruncated,
      };
    }

    const totalBytes = st.size;
    let readOffset = Math.max(0, input.offset ?? 0);
    if (input.tail) {
      readOffset = Math.max(0, totalBytes - maxBytes);
    }
    const readLen = Math.min(maxBytes, Math.max(0, totalBytes - readOffset));
    if (readLen === 0) {
      return {
        ok: true,
        job,
        content: "",
        offset: readOffset,
        totalBytes,
        truncated: job.logTruncated || readOffset > 0,
      };
    }

    const fh = await open(logPath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, readOffset);
      const content = buf.subarray(0, bytesRead).toString("utf8");
      const truncated =
        job.logTruncated || readOffset > 0 || readOffset + bytesRead < totalBytes;
      return {
        ok: true,
        job,
        content,
        offset: readOffset,
        totalBytes,
        truncated,
      };
    } finally {
      await fh.close();
    }
  }

  private async readTailLogBestEffort(jobId: string, maxBytes: number): Promise<string> {
    const res = await this.getJobLogs({ jobId, tail: true, maxBytes }).catch(() => null);
    return res && res.ok ? res.content : "";
  }

  async killJob(jobId: string): Promise<
    { ok: true; job: RemoteJobSnapshot } | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    let liveToAbort: LiveExecution | null = null;
    let earlyReturn:
      | { ok: true; job: RemoteJobSnapshot }
      | { ok: false; code: ManagerErrorCode; message: string }
      | null = null;

    const nextPlans = await this.mutex.run(async () => {
      const hist = this.state.historyJobs.find((j) => j.jobId === jobId);
      if (hist) {
        earlyReturn = { ok: true, job: this.toSnapshot(hist) };
        return [] as DispatchPlan[];
      }

      const job = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (!job) {
        earlyReturn = { ok: false, code: "job_not_found", message: `Unknown job: ${jobId}` };
        return [] as DispatchPlan[];
      }

      if (job.status === "queued") {
        const snap = this.finalizeJobLocked(job, { status: "canceled" });
        void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);
        const plans = this.drainQueueLocked();
        await this.persistStateLocked();
        earlyReturn = { ok: true, job: snap };
        return plans;
      }

      const live = this.liveExecutions.get(jobId);
      if (live) {
        live.cancelRequested = true;
        liveToAbort = live;
      }
      return [] as DispatchPlan[];
    });

    if (nextPlans.length > 0) this.launchDispatchPlans(nextPlans);
    if (earlyReturn) {
      void this.flushPendingNotifications();
      return earlyReturn;
    }

    if (liveToAbort) {
      await this.abortLiveExecution(liveToAbort, this.killTimeoutMs);
    }

    const updated = await this.getJobStatus(jobId);
    return updated;
  }

  async clearQuarantine(options?: { hostName?: string; force?: boolean }): Promise<
    | { ok: true; cleared: number; remaining: number; details: Array<{ jobId: string; hostName: string; outcome: string }> }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    await this.refreshSettings();

    const targets = await this.mutex.run(() =>
      this.state.quarantined.filter(
        (q) => !options?.hostName || q.hostName === options.hostName,
      ),
    );

    const details: Array<{ jobId: string; hostName: string; outcome: string }> = [];
    const clearableJobIds = new Set<string>();

    for (const q of targets) {
      if (options?.force) {
        clearableJobIds.add(q.jobId);
        details.push({ jobId: q.jobId, hostName: q.hostName, outcome: "force_cleared" });
        continue;
      }
      const host = this.findHostByName(q.hostName);
      if (!host) {
        clearableJobIds.add(q.jobId);
        details.push({ jobId: q.jobId, hostName: q.hostName, outcome: "host_removed_cleared" });
        continue;
      }
      const outcome = await this.invokeRemoteKill(host, q.jobId, q.remoteCacheDir, {
        timeoutMs: this.killTimeoutMs,
        termTicks: 30,
        killTicks: 20,
      });
      details.push({ jobId: q.jobId, hostName: q.hostName, outcome });
      if (outcome === "killed" || outcome === "not_found") {
        clearableJobIds.add(q.jobId);
      }
    }

    let cleared = 0;
    let remaining = 0;
    const plans = await this.mutex.run(async () => {
      const before = this.state.quarantined.length;
      this.state.quarantined = this.state.quarantined.filter(
        (q) => !clearableJobIds.has(q.jobId),
      );
      cleared = before - this.state.quarantined.length;
      remaining = this.state.quarantined.length;
      const nextPlans = cleared > 0 ? this.drainQueueLocked() : [];
      if (cleared > 0 || nextPlans.length > 0) {
        await this.persistStateLocked();
      }
      return nextPlans;
    });

    if (plans.length > 0) this.launchDispatchPlans(plans);
    return { ok: true, cleared, remaining, details };
  }

  // ---------- Durable Notification Delivery ----------

  private async flushPendingNotifications(): Promise<void> {
    if (this.isStopped || !this.daemonReadyResolved || !this.paseo) return;
    const pending = [...this.state.pendingNotifications];
    for (const item of pending) {
      if (this.isStopped) return;
      if (this.notifyingJobIds.has(item.jobId)) continue;
      this.notifyingJobIds.add(item.jobId);
      void this.deliverOneNotification(item.jobId)
        .finally(() => {
          this.notifyingJobIds.delete(item.jobId);
        })
        .catch(() => undefined);
    }
  }

  private async deliverOneNotification(jobId: string): Promise<void> {
    if (this.isStopped || !this.daemonReadyResolved || !this.paseo) return;
    const item = this.state.pendingNotifications.find((n) => n.jobId === jobId);
    if (!item) return;

    try {
      await this.paseo.agents.ref(item.agentId).send(item.prompt, {
        messageId: item.messageId,
        activeTurnBehavior: "queue",
      });
      await this.mutex.run(async () => {
        this.state.pendingNotifications = this.state.pendingNotifications.filter(
          (n) => n.jobId !== jobId,
        );
        await this.persistStateLocked();
      });
    } catch (err) {
      // Preserve pending notification untouched on shutdown / teardown
      if (this.isStopped || isShutdownTransportError(err)) {
        return;
      }

      if (isAgentNotFoundError(err) || isDeliveryUncertainReceiptError(err)) {
        await this.mutex.run(async () => {
          this.state.pendingNotifications = this.state.pendingNotifications.filter(
            (n) => n.jobId !== jobId,
          );
          await this.persistStateLocked();
        });
        return;
      }

      await this.mutex.run(async () => {
        const target = this.state.pendingNotifications.find((n) => n.jobId === jobId);
        if (!target) return;
        target.attempts += 1;
        if (target.attempts >= MAX_NOTIFY_RETRIES) {
          this.state.pendingNotifications = this.state.pendingNotifications.filter(
            (n) => n.jobId !== jobId,
          );
        }
        await this.persistStateLocked();
      });
    }
  }

  // ---------- Log & Orphan Cleanup ----------

  private async enforceTerminalLogBudgetLocked(): Promise<void> {
    let total = 0;
    const entries: Array<{ job: PersistedJob; logPath: string; size: number }> = [];
    for (let i = this.state.historyJobs.length - 1; i >= 0; i--) {
      const job = this.state.historyJobs[i]!;
      if (job.logEvicted) continue;
      const lp = this.jobLogPath(job.jobId);
      const st = await stat(lp).catch(() => null);
      if (!st?.isFile()) {
        if (job.logBytes > 0) job.logEvicted = true;
        continue;
      }
      total += st.size;
      entries.push({ job, logPath: lp, size: st.size });
    }
    for (const item of entries) {
      if (total <= MAX_TERMINAL_LOG_TOTAL_BYTES) break;
      await unlink(item.logPath).catch(() => undefined);
      total -= item.size;
      item.job.logEvicted = true;
    }
  }

  private async cleanupOrphanJobDirsLocked(): Promise<void> {
    const known = new Set<string>([
      ...this.state.activeJobs.map((j) => j.jobId),
      ...this.state.historyJobs.map((j) => j.jobId),
    ]);
    const dirs = await readdir(this.jobsDir).catch(() => []);
    for (const name of dirs) {
      if (!known.has(name)) {
        await rm(path.join(this.jobsDir, name), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
  }

  // ---------- Graceful Teardown (< 1.2s inside Paseo's 2s SOFT_SHUTDOWN_TIMEOUT_MS) ----------

  async dispose(): Promise<void> {
    this.accepting = false;
    this.disposed = true;
    if (this.notifyTimer) {
      clearInterval(this.notifyTimer);
      this.notifyTimer = null;
    }

    // Wake any in-flight short_wait callers with null so they never synchronously claim shutdown notifications
    for (const waiters of [...this.settlementWaiters.values()]) {
      for (const fn of [...waiters]) fn(null);
    }
    this.settlementWaiters.clear();

    // 1. Synchronously send SIGTERM to all active local ssh pgroups and clear their timers
    const activeLives = [...this.liveExecutions.values()];
    for (const live of activeLives) {
      if (live.fallbackTimer) {
        clearTimeout(live.fallbackTimer);
        live.fallbackTimer = null;
      }
      if (live.postExitTimer) {
        clearTimeout(live.postExitTimer);
        live.postExitTimer = null;
      }
      signalLocalPgroup(live.child.pid, "SIGTERM");
    }

    await this.startupPromise.catch(() => undefined);
    if (this.notifyTimer) {
      clearInterval(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.settingsUnsub?.();
    this.settingsUnsub = null;

    // 2. Inside StateMutex: transition ALL active (queued|syncing|running) jobs, provisionally
    //    quarantine syncing/running slots, enqueue ALL pending notifications, and persist FIRST!
    const remoteKills: Array<{
      host: HostConfig;
      jobId: string;
      remoteCacheDir: string;
      resourceKey: string;
      slotId: number | null;
    }> = [];

    await this.mutex.run(async () => {
      const remaining = [...this.state.activeJobs];
      if (remaining.length === 0) return;

      for (const job of remaining) {
        if (job.waitMode === "short_wait") {
          job.waitMode = "background";
        }
        const wasRunning = job.status === "syncing" || job.status === "running";
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "interrupted_by_plugin_shutdown",
          quarantineReason: wasRunning ? "interrupted_by_plugin_shutdown" : undefined,
        });
        void unlink(this.jobPatchPath(job.jobId)).catch(() => undefined);

        if (wasRunning) {
          const host = this.findHostByName(job.hostName);
          if (host) {
            remoteKills.push({
              host,
              jobId: job.jobId,
              remoteCacheDir: job.remoteCacheDir,
              resourceKey: job.resourceKey,
              slotId: job.slotId,
            });
          }
        }
      }
      await this.persistStateLocked();
    });

    // 3. Parallel fast remote kill (<= disposeRemoteKillBudgetMs, default 900ms) + local SIGKILL escalation at 300ms
    const localEscalation = (async () => {
      if (activeLives.length === 0) return;
      await sleep(300);
      for (const live of activeLives) {
        if (isLocalPgroupAlive(live.child.pid)) {
          signalLocalPgroup(live.child.pid, "SIGKILL");
        }
      }
    })();

    const confirmedDeadJobIds = new Set<string>();
    const remoteKillAll = Promise.all(
      remoteKills.map(async (item) => {
        const outcome = await this.invokeRemoteKill(item.host, item.jobId, item.remoteCacheDir, {
          timeoutMs: this.disposeRemoteKillBudgetMs,
          termTicks: 3,
          killTicks: 2,
        });
        if (outcome === "killed" || outcome === "not_found") {
          confirmedDeadJobIds.add(item.jobId);
        }
      }),
    );

    await Promise.all([localEscalation, remoteKillAll]);

    // 4. Lift provisional quarantine for jobs confirmed dead within the budget
    if (confirmedDeadJobIds.size > 0) {
      await this.mutex.run(async () => {
        const before = this.state.quarantined.length;
        this.state.quarantined = this.state.quarantined.filter(
          (q) => !confirmedDeadJobIds.has(q.jobId),
        );
        if (this.state.quarantined.length !== before) {
          await this.persistStateLocked();
        }
      });
    }

    this.liveExecutions.clear();
    this.settledSnapshots.clear();
    this.settlementWaiters.clear();
    await this.mutex.drain().catch(() => undefined);
    await this.lock.release();
  }
}
