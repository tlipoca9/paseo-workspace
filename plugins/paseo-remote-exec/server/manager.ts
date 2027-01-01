import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync, unlinkSync, type WriteStream } from "node:fs";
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
import { StringDecoder } from "node:string_decoder";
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
  type DashboardHostEntry,
  type HostActiveJobSummary,
  type HostConfig,
  type HostInventoryEntry,
  type HostProbeResult,
  type JobOwner,
  type JobStatus,
  type ManagerErrorCode,
  type QuarantinedResource,
  type RemoteDashboardSnapshot,
  type RemoteExecSettings,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import { formatDevCloudProbeError } from "./devcloud.ts";
import {
  ensureDriverScript,
  isLocalProcessAliveWithIdentity,
  readLocalProcessStartTimeSync,
  type DetachedDriverExit,
  type DetachedDriverMeta,
  type DetachedDriverPhase,
  type DetachedDriverSpec,
} from "./driver-script.ts";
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
import { buildUstarTar, type TarEntryInput } from "./tar.ts";

export interface NotificationPaseoAgentRef {
  send(
    text: string,
    options?: { messageId?: string; activeTurnBehavior?: "steer" | "queue" | "interrupt" },
  ): Promise<unknown>;
  notify?(
    text: string,
    options?: {
      label?: string;
      source?: string;
      messageId?: string;
      activeTurnBehavior?: "steer" | "queue";
    },
  ): Promise<unknown>;
}

export interface NotificationPaseoApi {
  agents: {
    ref(agentId: string): NotificationPaseoAgentRef;
  };
}

export function formatRemoteNotificationLabel(hostName: string, jobName: string): string {
  const cleanHost = hostName
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleanName = jobName
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const combined = cleanName ? `${cleanHost} · ${cleanName}` : cleanHost || "remote-exec";
  return combined.slice(0, 120);
}

export function formatCommandPreview(command: string, maxLen = 100): string {
  const rawLines = command.split(/\r?\n/).map((line) => line.trim());
  const nonEmpty = rawLines.filter((line) => line.length > 0);
  const first = nonEmpty[0] ?? command.trim();
  const extraLines = Math.max(0, nonEmpty.length - 1);
  const suffix = extraLines > 0 ? ` (+${extraLines} lines)` : "";
  const bodyMax = Math.max(16, maxLen - suffix.length);
  const body = first.length > bodyMax ? `${first.slice(0, bodyMax - 1)}…` : first;
  return `${body}${suffix}`;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1_000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m${String(remSec).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h${String(remMins).padStart(2, "0")}m`;
}

export interface RemoteExecActivityEntry {
  readonly id: string;
  readonly agentId: string;
  readonly label: string;
  readonly wakesAgent: boolean;
}

const MAX_NOTIFY_RETRIES = 5;
const NOTIFY_FLUSH_INTERVAL_MS = 10_000;
const FAILED_PROBE_COOLDOWN_MS = 30_000;
const DRIVER_POLL_INTERVAL_MS = 250;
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
  hostFingerprint: string | null;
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
  driverMode: "in_process" | "detached";
  driverPid: number | null;
  driverStartTime: string | null;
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
  delivery: "legacy-queue" | "notification";
  label?: string;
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
  hostFingerprint: z.string().nullable().optional().default(null),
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
  driverMode: z.enum(["in_process", "detached"]).optional().default("in_process"),
  driverPid: z.number().int().positive().nullable().optional().default(null),
  driverStartTime: z.string().nullable().optional().default(null),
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
      delivery: z.enum(["legacy-queue", "notification"]).optional().default("legacy-queue"),
      label: z.string().min(1).max(120).optional(),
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
  cpuDivisor: number;
}

export interface SubmitJobInput {
  host?: string;
  requireToolchains?: string[];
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
  driverPollIntervalMs?: number;
  nodeBinary?: string;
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

function isNotifyUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return code === "notify_unsupported" || /Update the Paseo host to send agent notifications/i.test(msg);
}

/**
 * Truncate `text` cleanly on a UTF-8 codepoint boundary so `Buffer.byteLength(out, "utf8") <= maxBytes`.
 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  // Walk back past any trailing UTF-8 continuation bytes (10xxxxxx) to the start of the split codepoint
  if (end < buf.byteLength && (buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) {
      end -= 1;
    }
    // Step before the leading byte of the incomplete multi-byte character
    if (end > 0) end -= 1;
  }
  return end > 0 ? buf.subarray(0, end).toString("utf8") : "";
}

/**
 * Truncate `text` from the end cleanly on a UTF-8 codepoint boundary so
 * `Buffer.byteLength(out, "utf8") <= maxBytes`.
 */
function truncateUtf8BytesFromEnd(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return start < buf.byteLength ? buf.subarray(start).toString("utf8") : "";
}

/**
 * Decode a log byte slice cleanly on UTF-8 codepoint boundaries at both ends so partial reads
 * (`readOffset > 0` or `hasMoreAfter`) never emit U+FFFD replacement characters for split CJK/emoji.
 */
function decodeLogUtf8Slice(
  buf: Buffer,
  readOffset: number,
  hasMoreAfter: boolean,
): { text: string; leadTrimBytes: number; tailTrimBytes: number } {
  let start = 0;
  if (readOffset > 0) {
    while (start < buf.byteLength && start < 3 && (buf[start]! & 0xc0) === 0x80) {
      start += 1;
    }
  }
  let end = buf.byteLength;
  if (hasMoreAfter && end > start) {
    // Walk back past at most 3 trailing continuation bytes (10xxxxxx) to inspect the lead byte.
    let leadIdx = end - 1;
    let contCount = 0;
    while (leadIdx > start && contCount < 3 && (buf[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1;
      contCount += 1;
    }
    const lead = buf[leadIdx]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (expectedLen > 1 && end - leadIdx < expectedLen) {
      end = leadIdx;
    }
  }
  return {
    text: end > start ? buf.subarray(start, end).toString("utf8") : "",
    leadTrimBytes: start,
    tailTrimBytes: buf.byteLength - end,
  };
}

function decodeTailUtf8Slice(buf: Buffer, readOffset: number): string {
  return decodeLogUtf8Slice(buf, readOffset, false).text;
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
  private readonly driverPollIntervalMs: number;
  private readonly nodeBinary: string;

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
  private initialized = false;
  private warnedNotifyUnsupported = false;
  private accepting = true;
  private disposed = false;
  private settingsUnsub: (() => void) | null = null;
  private notifyTimer: ReturnType<typeof setInterval> | null = null;
  private driverPollTimer: ReturnType<typeof setInterval> | null = null;

  private readonly pendingJobEnvs = new Map<string, Record<string, string>>();
  private readonly liveExecutions = new Map<string, LiveExecution>();
  private readonly pendingDetachedSpawnByJob = new Map<string, Promise<void>>();
  private readonly canceledDetachedJobs = new Set<string>();
  private readonly reconcilingDetachedJobs = new Map<string, Promise<boolean>>();
  private readonly killingDetachedJobs = new Map<string, Promise<void>>();
  private readonly probeCache = new Map<
    string,
    { result: HostProbeResult; cachedAtMs: number; fingerprint: string }
  >();
  private readonly lastProbeOutcome = new Map<
    string,
    { result: HostProbeResult; probedAtMs: number; fingerprint: string }
  >();
  private readonly probeInFlight = new Map<
    string,
    { promise: Promise<HostProbeResult>; fingerprint: string }
  >();
  private readonly lastIdlePruneMs = new Map<string, number>();
  private readonly settledSnapshots = new Map<string, RemoteJobSnapshot>();
  private readonly settlementWaiters = new Map<string, Set<(snap: RemoteJobSnapshot | null) => void>>();
  private readonly notifyingJobIds = new Set<string>();
  private readonly changeListeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.driverPollIntervalMs = options.driverPollIntervalMs ?? DRIVER_POLL_INTERVAL_MS;
    this.nodeBinary = options.nodeBinary ?? process.execPath;
    this.lock = new RunnerLock(this.stateDir);

    // Best-effort synchronous read-only seed so server.activities publishes persisted waking jobs
    // immediately on cold start before daemonReady resolves (cleared if lock.acquire() fails).
    try {
      const raw = readFileSync(this.statePath, "utf8");
      const parsed = persistedStateV2Schema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.state = parsed.data;
        for (const job of this.state.activeJobs) {
          if (job.waitMode === "short_wait") {
            job.waitMode = "background";
          }
        }
      }
    } catch {
      // Missing or unreadable state.json on first run; initialize() handles recovery.
    }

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

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  subscribeActivities(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  getAgentActivityEntries(): RemoteExecActivityEntry[] {
    const entries: RemoteExecActivityEntry[] = [];
    const seenJobIds = new Set<string>();

    for (const job of this.state.activeJobs) {
      const agentId = job.owner.agentId?.trim();
      if (!agentId) continue;
      seenJobIds.add(job.jobId);
      const shortName = job.name.trim() || job.command.trim() || job.jobId;
      entries.push({
        id: job.jobId,
        agentId,
        label: `${job.hostName}: ${shortName}`,
        wakesAgent: job.notifyOnCompletion && job.waitMode === "background",
      });
    }

    // Hold wakesAgent=true for terminal jobs still awaiting completion prompt enqueue
    for (const item of this.state.pendingNotifications) {
      if (seenJobIds.has(item.jobId)) continue;
      const agentId = item.agentId.trim();
      if (!agentId) continue;
      seenJobIds.add(item.jobId);
      const hist = this.state.historyJobs.find((j) => j.jobId === item.jobId);
      const label = hist
        ? `${hist.hostName}: ${hist.name.trim() || hist.command.trim() || hist.jobId}`
        : `remote-exec: ${item.jobId}`;
      entries.push({
        id: item.jobId,
        agentId,
        label,
        wakesAgent: true,
      });
    }

    return entries;
  }

  private notifyActivityListeners(): void {
    if (this.isStopped || this.activityListeners.size === 0) return;
    for (const listener of [...this.activityListeners]) {
      try {
        listener();
      } catch {
        // Never let one activity subscriber break others
      }
    }
  }

  private emitChange(): void {
    this.notifyActivityListeners();
    if (this.isStopped || this.changeListeners.size === 0) return;
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (this.isStopped) return;
      for (const listener of [...this.changeListeners]) {
        try {
          listener();
        } catch {
          // Never let one subscriber break others
        }
      }
    }, 25);
    this.changeTimer.unref?.();
  }

  private toActiveJobSummary(job: PersistedJob): HostActiveJobSummary {
    const snap = this.toSnapshot(job);
    return {
      jobId: snap.jobId,
      name: snap.name,
      command: snap.command,
      syncMode: snap.syncMode,
      cwd: snap.cwd,
      status: snap.status,
      queuePosition: snap.queuePosition,
      repoName: snap.repoName,
      slotId: snap.slotId,
      owner: snap.owner,
      notifyOnCompletion: snap.notifyOnCompletion,
      waitMode: snap.waitMode,
      enqueuedAt: snap.enqueuedAt,
      startedAt: snap.startedAt,
    };
  }

  private hostProbeFingerprint(host: HostConfig): string {
    return JSON.stringify({
      sshTarget: host.sshTarget,
      user: host.user ?? null,
      port: host.port ?? null,
      identityFile: host.identityFile ?? null,
      preset: host.preset ?? null,
      forwardAgent: host.forwardAgent,
      remoteCacheDir: this.hostRemoteCacheDir(host),
      extraPath: host.extraPath ?? [],
      extraToolchains: host.extraToolchains ?? [],
      globalToolchains: this.currentSettings.extraToolchains ?? [],
    });
  }

  getDashboardSnapshot(options?: { triggerBackgroundProbe?: boolean }): RemoteDashboardSnapshot {
    const nowMs = this.now();
    const configuredHosts = [...this.currentSettings.hosts];
    const staleHosts: HostConfig[] = [];

    const hosts: DashboardHostEntry[] = configuredHosts.map((host) => {
      const fp = this.hostProbeFingerprint(host);
      const lastRaw = this.lastProbeOutcome.get(host.name);
      const last = lastRaw && lastRaw.fingerprint === fp ? lastRaw : undefined;
      const cachedRaw = this.probeCache.get(host.name);
      const cached = cachedRaw && cachedRaw.fingerprint === fp ? cachedRaw : undefined;
      const isOnlineFresh = cached && nowMs - cached.cachedAtMs < PROBE_CACHE_TTL_MS;
      const isFailedCooldown =
        last && last.result.status !== "online" && nowMs - last.probedAtMs < FAILED_PROBE_COOLDOWN_MS;
      if (options?.triggerBackgroundProbe && !isOnlineFresh && !isFailedCooldown) {
        staleHosts.push(host);
      }

      const hostActive = this.state.activeJobs.filter((j) => j.hostName === host.name);
      const runningCount = hostActive.filter(
        (j) => j.status === "syncing" || j.status === "running",
      ).length;
      const queuedCount = hostActive.filter((j) => j.status === "queued").length;

      const probe = isOnlineFresh ? cached.result : last?.result ?? null;
      return {
        name: host.name,
        sshTarget: host.sshTarget,
        status: probe ? probe.status : "probing",
        probedAt: probe ? probe.probedAt : null,
        error: probe ? probe.error : null,
        machine: probe ? probe.machine : null,
        toolchains: probe ? probe.toolchains : [],
        capacity: {
          maxConcurrency: this.effectiveMaxConcurrency(host),
          maxRepoConcurrency: this.effectiveMaxRepoConcurrency(host),
          runningCount,
          queuedCount,
        },
        activeJobs: hostActive.map((j) => this.toActiveJobSummary(j)),
        quarantinedResources: this.state.quarantined.filter((q) => q.hostName === host.name),
      };
    });

    if (staleHosts.length > 0 && this.runnerAvailable && !this.isStopped) {
      void this.probeHostsBounded(staleHosts, false);
    }

    return {
      updatedAt: new Date(nowMs).toISOString(),
      runnerAvailable: this.runnerAvailable,
      settingsError: this.settingsHealthy ? null : this.settingsError,
      hosts,
      activeJobs: this.state.activeJobs.map((j) => this.toSnapshot(j)),
      historyJobs: this.state.historyJobs.slice(0, 30).map((j) => this.toSnapshot(j)),
      quarantined: [...this.state.quarantined],
    };
  }

  private async probeHostsBounded(
    hosts: readonly HostConfig[],
    refresh: boolean,
  ): Promise<Map<string, { result: HostProbeResult; fingerprint: string }>> {
    const probes = new Map<string, { result: HostProbeResult; fingerprint: string }>();
    const queue = [...hosts];
    const workerCount = Math.min(4, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0 && !this.isStopped) {
          const host = queue.shift()!;
          const fingerprint = this.hostProbeFingerprint(host);
          const res = await this.probeHost(host, refresh);
          probes.set(host.name, { result: res, fingerprint });
        }
      }),
    );
    return probes;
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

  private jobEnvPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "env.json");
  }

  private jobPayloadTarPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "payload.tar");
  }

  private jobDriverSpecPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "driver-spec.json");
  }

  private jobDriverMetaPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "driver.json");
  }

  private jobDriverPhasePath(jobId: string): string {
    return path.join(this.jobDir(jobId), "phase.json");
  }

  private jobDriverExitPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "exit.json");
  }

  private jobDriverCancelPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "cancel.req");
  }

  private cleanupTransientJobFiles(jobId: string): void {
    const files = [
      this.jobPatchPath(jobId),
      this.jobEnvPath(jobId),
      this.jobPayloadTarPath(jobId),
      this.jobDriverSpecPath(jobId),
      this.jobDriverMetaPath(jobId),
      this.jobDriverPhasePath(jobId),
      this.jobDriverExitPath(jobId),
      this.jobDriverCancelPath(jobId),
    ];
    for (const file of files) {
      try {
        unlinkSync(file);
      } catch {
        // Ignore ENOENT or already-removed transient files
      }
    }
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
      notifyOnCompletion: job.notifyOnCompletion,
      waitMode: job.waitMode,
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

  private clearUnownedSeedState(): void {
    this.state = {
      version: 2,
      activeJobs: [],
      historyJobs: [],
      quarantined: [],
      pendingNotifications: [],
    };
    this.notifyActivityListeners();
  }

  private async initialize(): Promise<void> {
    if (this.isStopped || !this.accepting) {
      this.clearUnownedSeedState();
      return;
    }
    let acquired = false;
    try {
      await mkdir(this.stateDir, { recursive: true });
      acquired = await this.lock.acquire({
        retryMs: this.lockRetryMs,
        signal: this.teardownSignal,
      });
    } catch (err) {
      this.runnerAvailable = false;
      this.settingsHealthy = false;
      this.settingsError = err instanceof Error ? err.message : String(err);
      this.clearUnownedSeedState();
      return;
    }
    if (!acquired || this.isStopped || !this.accepting) {
      this.runnerAvailable = false;
      this.settingsHealthy = false;
      this.settingsError = acquired
        ? "Remote exec manager is shutting down"
        : "State directory is locked by another live process";
      this.clearUnownedSeedState();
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

    const recoveryKills: Array<{
      host: HostConfig;
      jobId: string;
      remoteCacheDir: string;
      resourceKey: string;
      slotId: number | null;
    }> = [];
    const detachedToReconcile: string[] = [];
    let startupPlans: DispatchPlan[] = [];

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

      // Cold-start / reload recovery:
      // - Detached-driver jobs survive reload: queued jobs stay queued and resume dispatch;
      //   syncing/running jobs re-attach if driver is alive (or finalize cleanly if exit.json appeared).
      // - Legacy / in-process jobs are crash-recovered as before.
      const surviving = [...this.state.activeJobs];
      for (const job of surviving) {
        if (job.waitMode === "short_wait") {
          job.waitMode = "background";
        }

        if (job.driverMode === "detached") {
          if (job.status === "queued") {
            continue;
          }
          // Check exit sentinel first (job may have finished during reload)
          const exitData = await readJsonIfExists<DetachedDriverExit>(
            this.jobDriverExitPath(job.jobId),
          ).catch(() => null);
          if (exitData) {
            detachedToReconcile.push(job.jobId);
            continue;
          }

          // Check driver metadata & live PID identity
          const meta = await readJsonIfExists<DetachedDriverMeta>(
            this.jobDriverMetaPath(job.jobId),
          ).catch(() => null);
          if (meta && Number.isInteger(meta.driverPid) && meta.driverPid > 0) {
            job.driverPid = meta.driverPid;
            if (meta.driverStartTime) job.driverStartTime = meta.driverStartTime;
          }

          const alive = await isLocalProcessAliveWithIdentity(job.driverPid, job.driverStartTime);
          if (alive) {
            const phase = await readJsonIfExists<DetachedDriverPhase>(
              this.jobDriverPhasePath(job.jobId),
            ).catch(() => null);
            if (phase?.phase === "running" && job.status === "syncing") {
              job.status = "running";
            }
            detachedToReconcile.push(job.jobId);
            continue;
          }

          // Re-check exit sentinel AFTER dead PID confirmation to avoid write-then-exit TOCTOU race
          const exitAfterDead = await readJsonIfExists<DetachedDriverExit>(
            this.jobDriverExitPath(job.jobId),
          ).catch(() => null);
          if (exitAfterDead) {
            detachedToReconcile.push(job.jobId);
            continue;
          }
        }

        const wasRunning = job.status === "syncing" || job.status === "running";
        const errorMsg = wasRunning ? "interrupted_by_runner_crash" : "interrupted_by_restart";
        this.finalizeJobLocked(job, {
          status: "failed",
          error: errorMsg,
          quarantineReason: wasRunning ? "interrupted_by_runner_crash" : undefined,
        });
        this.cleanupTransientJobFiles(job.jobId);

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

      startupPlans = this.drainQueueLocked();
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

    if (startupPlans.length > 0) {
      this.launchDispatchPlans(startupPlans);
    }

    // Reconcile any detached jobs that finished during reload or re-attached live
    for (const jobId of detachedToReconcile) {
      await this.reconcileDetachedJob(jobId);
    }
    this.ensureDriverPolling();

    this.initialized = true;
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
    this.emitChange();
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
    if (this.isStopped) return;
    if (!this.settingsHealthy) {
      this.emitChange();
      return;
    }
    const hostsByName = new Map(this.currentSettings.hosts.map((h) => [h.name, h]));
    const plans = await this.mutex.run(async () => {
      for (const [name, entry] of [...this.probeCache.entries()]) {
        const host = hostsByName.get(name);
        if (!host || this.hostProbeFingerprint(host) !== entry.fingerprint) {
          this.probeCache.delete(name);
        }
      }
      for (const [name, entry] of [...this.lastProbeOutcome.entries()]) {
        const host = hostsByName.get(name);
        if (!host || this.hostProbeFingerprint(host) !== entry.fingerprint) {
          this.lastProbeOutcome.delete(name);
        }
      }
      let mutated = false;
      for (const job of [...this.state.activeJobs]) {
        if (job.status === "queued" && !hostsByName.has(job.hostName)) {
          this.finalizeJobLocked(job, {
            status: "failed",
            error: "host_removed_from_settings",
          });
          this.cleanupTransientJobFiles(job.jobId);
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
    this.emitChange();
    if (this.changeListeners.size > 0 && this.runnerAvailable && !this.isStopped) {
      const nowMs = this.now();
      const unprobed = this.currentSettings.hosts.filter((host) => {
        const fp = this.hostProbeFingerprint(host);
        const cached = this.probeCache.get(host.name);
        if (cached && cached.fingerprint === fp && nowMs - cached.cachedAtMs < PROBE_CACHE_TTL_MS) {
          return false;
        }
        const last = this.lastProbeOutcome.get(host.name);
        if (
          last &&
          last.fingerprint === fp &&
          last.result.status !== "online" &&
          nowMs - last.probedAtMs < FAILED_PROBE_COOLDOWN_MS
        ) {
          return false;
        }
        return true;
      });
      if (unprobed.length > 0) {
        void this.probeHostsBounded(unprobed, false);
      }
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

  private enqueueNotificationLocked(
    job: PersistedJob,
    tailSnippet: string,
    tailTruncated = false,
  ): void {
    if (!job.notifyOnCompletion || !job.owner.agentId || job.waitMode !== "background") return;
    if (this.state.pendingNotifications.some((n) => n.jobId === job.jobId)) return;
    const messageId = `remote-exec:notify:${job.jobId}`;
    const prompt = this.buildNotificationPrompt(job, tailSnippet, tailTruncated);
    this.state.pendingNotifications.push({
      jobId: job.jobId,
      agentId: job.owner.agentId,
      messageId,
      prompt,
      delivery: "notification",
      label: formatRemoteNotificationLabel(job.hostName, job.name),
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    });
  }

  private buildNotificationPrompt(
    job: PersistedJob,
    tailSnippet: string,
    tailTruncated = false,
  ): string {
    const attrs = [
      `jobId="${escapeXmlAttr(job.jobId)}"`,
      `host="${escapeXmlAttr(job.hostName)}"`,
      `status="${escapeXmlAttr(job.status)}"`,
      ...(job.exitCode !== null ? [`exitCode="${job.exitCode}"`] : []),
      ...(job.error ? [`error="${escapeXmlAttr(job.error)}"`] : []),
    ].join(" ");
    const startMs = Date.parse(job.startedAt ?? job.enqueuedAt);
    const endMs = Date.parse(job.finishedAt ?? new Date(this.now()).toISOString());
    const duration =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? formatDurationCompact(Math.max(0, endMs - startMs))
        : "0s";
    const syncDesc = `${job.sync.mode}${job.repoName ? ` (${job.repoName})` : job.cwd ? ` (${job.cwd})` : ""}`;
    const lines = [
      `<remote-job-notification ${attrs}>`,
      `name: ${job.name}`,
      `command: ${formatCommandPreview(job.command, 120)}`,
      `sync: ${syncDesc} | duration: ${duration} | log: ${formatBytesCompact(job.logBytes)}`,
    ];
    const trimmedTail = tailSnippet.trimEnd();
    if (trimmedTail.trim()) {
      lines.push("tail_output:", trimmedTail);
    }
    const tailBytes = Buffer.byteLength(tailSnippet, "utf8");
    const isTruncated = job.logTruncated || tailTruncated || job.logBytes > tailBytes;
    if (isTruncated) {
      lines.push(
        `Truncated (${formatBytesCompact(job.logBytes)} total). Local log: ${this.jobLogPath(job.jobId)} — inspect with remote_job({ action: "logs", jobId: "${job.jobId}", pattern: "..." }) or tail: true.`,
      );
    } else if (job.logBytes > 0) {
      lines.push(
        `Local log: ${this.jobLogPath(job.jobId)} — inspect with remote_job({ action: "logs", jobId: "${job.jobId}", tail: true }).`,
      );
    }
    lines.push("</remote-job-notification>");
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
      tailTruncated?: boolean;
    },
  ): RemoteJobSnapshot {
    this.pendingJobEnvs.delete(job.jobId);
    this.canceledDetachedJobs.delete(job.jobId);
    this.cleanupTransientJobFiles(job.jobId);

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

    this.enqueueNotificationLocked(job, outcome.tailSnippet ?? "", outcome.tailTruncated ?? false);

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
    if (!this.runnerAvailable || !this.accepting || !this.settingsHealthy || this.isStopped) {
      return [];
    }
    const plans: DispatchPlan[] = [];

    for (const job of [...this.state.activeJobs]) {
      if (job.status !== "queued") continue;

      const host = this.findHostByName(job.hostName);
      if (!host) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "host_removed_from_settings",
        });
        this.cleanupTransientJobFiles(job.jobId);
        continue;
      }

      // Fail closed if the host's identity/target/toolchain config changed after admission
      if (
        host.sshTarget !== job.sshTarget ||
        (job.hostFingerprint !== null && this.hostProbeFingerprint(host) !== job.hostFingerprint)
      ) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "host_config_changed_while_queued",
        });
        this.cleanupTransientJobFiles(job.jobId);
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
          this.cleanupTransientJobFiles(job.jobId);
          continue;
        }
      } else if (job.repoKey) {
        const { totalUnquarantined } = this.getFreeRepoSlotsLocked(host, job.repoKey);
        if (totalUnquarantined === 0) {
          this.finalizeJobLocked(job, {
            status: "failed",
            error: "repo_quarantined: all worktree slots for this repository are quarantined",
          });
          this.cleanupTransientJobFiles(job.jobId);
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
      plans.push({ job, host, mergedEnv, cpuDivisor: 1 });
    }

    if (plans.length > 0) {
      const runningByHost = new Map<string, number>();
      for (const active of this.state.activeJobs) {
        if (active.status === "syncing" || active.status === "running") {
          runningByHost.set(active.hostName, (runningByHost.get(active.hostName) ?? 0) + 1);
        }
      }
      for (const plan of plans) {
        plan.cpuDivisor = Math.max(1, runningByHost.get(plan.host.name) ?? 1);
      }
    }

    return plans;
  }

  private launchDispatchPlans(plans: readonly DispatchPlan[]): void {
    for (const plan of plans) {
      const promise = this.executePlan(plan).catch(() => undefined);
      if (plan.job.driverMode === "detached" && this.transport.buildDetachedExec) {
        this.pendingDetachedSpawnByJob.set(plan.job.jobId, promise);
        void promise.finally(() => {
          if (this.pendingDetachedSpawnByJob.get(plan.job.jobId) === promise) {
            this.pendingDetachedSpawnByJob.delete(plan.job.jobId);
          }
        });
      }
    }
  }

  private async executePlan(plan: DispatchPlan): Promise<void> {
    const { job, host, mergedEnv } = plan;
    if (this.canceledDetachedJobs.has(job.jobId)) {
      await this.completeJobExecution(job.jobId, {
        status: "canceled",
        exitCode: null,
        error: null,
        logBytes: 0,
        logTruncated: false,
        quarantineReason: undefined,
        needRemoteKill: false,
      });
      return;
    }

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
      { name: "m_cpu_divisor", data: String(plan.cpuDivisor) },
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

    const persistedEnv = await readJsonIfExists<Record<string, string>>(
      this.jobEnvPath(job.jobId),
    ).catch(() => null);
    const effectiveEnv: Record<string, string> =
      persistedEnv && typeof persistedEnv === "object"
        ? { ...mergedEnv, ...persistedEnv }
        : mergedEnv;

    const envPairs = Object.entries(effectiveEnv);
    tarEntries.push({ name: "e_count", data: String(envPairs.length) });
    for (let i = 0; i < envPairs.length; i++) {
      const idx = String(i).padStart(3, "0");
      tarEntries.push({ name: `e_${idx}_k`, data: envPairs[i]![0] });
      tarEntries.push({ name: `e_${idx}_v`, data: envPairs[i]![1] });
    }

    if (job.driverMode === "detached" && this.transport.buildDetachedExec) {
      await this.executeDetachedPlan(job, host, tarEntries, marker, persistedEnv);
      return;
    }

    void unlink(this.jobEnvPath(job.jobId)).catch(() => undefined);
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
              this.emitChange();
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

  // ---------- Detached Local SSH Driver (Survives Plugin Reload & Restart) ----------

  private async executeDetachedPlan(
    job: PersistedJob,
    host: HostConfig,
    tarEntries: readonly TarEntryInput[],
    marker: string,
    persistedEnv: Record<string, string> | null,
  ): Promise<void> {
    const revertToQueuedOnStop = async () => {
      await this.mutex.run(async () => {
        const active = this.state.activeJobs.find((j) => j.jobId === job.jobId);
        if (!active || active.driverPid !== null) return;
        active.status = "queued";
        active.slotId = null;
        active.startedAt = null;
        await this.persistStateLocked();
      });
    };

    const abortCanceledBeforeSpawn = async () => {
      void unlink(this.jobPayloadTarPath(job.jobId)).catch(() => undefined);
      void unlink(this.jobDriverSpecPath(job.jobId)).catch(() => undefined);
      await this.completeJobExecution(job.jobId, {
        status: "canceled",
        exitCode: null,
        error: null,
        logBytes: 0,
        logTruncated: false,
        quarantineReason: undefined,
        needRemoteKill: false,
      });
    };

    if (this.canceledDetachedJobs.has(job.jobId)) {
      await abortCanceledBeforeSpawn();
      return;
    }
    if (this.isStopped) {
      await revertToQueuedOnStop();
      return;
    }

    let driverScriptPath: string;
    let driverCmd: { binary: string; argv: string[] };
    const payloadTarPath = this.jobPayloadTarPath(job.jobId);
    const specPath = this.jobDriverSpecPath(job.jobId);

    try {
      driverScriptPath = await ensureDriverScript(this.stateDir);
      driverCmd = this.transport.buildDetachedExec!(host, { connectTimeoutSec: 10 });
      const tarBuf = buildUstarTar(tarEntries);
      if (this.canceledDetachedJobs.has(job.jobId)) {
        await abortCanceledBeforeSpawn();
        return;
      }
      await writeFile(payloadTarPath, tarBuf, { mode: 0o600 });
      const spec: DetachedDriverSpec = {
        jobId: job.jobId,
        binary: driverCmd.binary,
        argv: driverCmd.argv,
        marker,
        payloadTarPath,
        logPath: this.jobLogPath(job.jobId),
        metaPath: this.jobDriverMetaPath(job.jobId),
        phasePath: this.jobDriverPhasePath(job.jobId),
        exitPath: this.jobDriverExitPath(job.jobId),
        cancelPath: this.jobDriverCancelPath(job.jobId),
        timeoutSeconds: job.timeoutSeconds,
        postExitEofGraceMs: this.postExitEofGraceMs,
        maxLogBytes: MAX_JOB_LOG_BYTES,
      };
      await writeJsonAtomic(specPath, spec);
    } catch (err) {
      void unlink(payloadTarPath).catch(() => undefined);
      void unlink(specPath).catch(() => undefined);
      if (this.canceledDetachedJobs.has(job.jobId)) {
        await abortCanceledBeforeSpawn();
        return;
      }
      if (this.isStopped) {
        await revertToQueuedOnStop();
        return;
      }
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

    if (this.canceledDetachedJobs.has(job.jobId)) {
      await abortCanceledBeforeSpawn();
      return;
    }

    if (this.isStopped) {
      void unlink(payloadTarPath).catch(() => undefined);
      void unlink(specPath).catch(() => undefined);
      if (persistedEnv) {
        await writeJsonAtomic(this.jobEnvPath(job.jobId), persistedEnv).catch(() => undefined);
      }
      await revertToQueuedOnStop();
      return;
    }

    const spawnOutcome = await new Promise<
      { ok: true; pid: number } | { ok: false; error: string }
    >((resolve) => {
      let settled = false;
      const done = (res: { ok: true; pid: number } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      let child: ChildProcess;
      try {
        child = spawn(this.nodeBinary, [driverScriptPath, specPath], {
          detached: true,
          stdio: "ignore",
        });
      } catch (err) {
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      child.once("error", (err) => {
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
      child.once("spawn", () => {
        child.unref();
        if (typeof child.pid === "number" && child.pid > 0) {
          done({ ok: true, pid: child.pid });
        } else {
          done({ ok: false, error: "detached driver spawned without valid pid" });
        }
      });
    });

    if (!spawnOutcome.ok) {
      void unlink(payloadTarPath).catch(() => undefined);
      void unlink(specPath).catch(() => undefined);
      await this.completeJobExecution(job.jobId, {
        status: "failed",
        exitCode: 1,
        error: `ssh_spawn_failed: ${spawnOutcome.error}`,
        logBytes: 0,
        logTruncated: false,
        quarantineReason: undefined,
        needRemoteKill: false,
      });
      return;
    }

    // Driver now owns payload.tar (and will unlink it); clear queued env.json from disk
    void unlink(this.jobEnvPath(job.jobId)).catch(() => undefined);

    const driverPid = spawnOutcome.pid;
    const driverStartTime = readLocalProcessStartTimeSync(driverPid);

    await this.mutex.run(async () => {
      const active = this.state.activeJobs.find((j) => j.jobId === job.jobId);
      if (!active) return;
      active.driverPid = driverPid;
      active.driverStartTime = driverStartTime;
      await this.persistStateLocked();
    });

    this.ensureDriverPolling();
  }

  private ensureDriverPolling(): void {
    if (this.isStopped) return;
    const hasDetachedRunning = this.state.activeJobs.some(
      (j) => j.driverMode === "detached" && (j.status === "syncing" || j.status === "running"),
    );
    if (!hasDetachedRunning) {
      if (this.driverPollTimer) {
        clearInterval(this.driverPollTimer);
        this.driverPollTimer = null;
      }
      return;
    }
    if (this.driverPollTimer) return;
    this.driverPollTimer = setInterval(() => {
      if (this.isStopped) return;
      void this.pollDetachedJobs();
    }, this.driverPollIntervalMs);
    this.driverPollTimer.unref?.();
  }

  private async pollDetachedJobs(): Promise<void> {
    if (this.isStopped) return;
    const candidates = this.state.activeJobs
      .filter(
        (j) =>
          j.driverMode === "detached" &&
          (j.status === "syncing" || j.status === "running") &&
          !this.killingDetachedJobs.has(j.jobId),
      )
      .map((j) => j.jobId);

    if (candidates.length === 0) {
      this.ensureDriverPolling();
      return;
    }

    await Promise.all(candidates.map((jobId) => this.reconcileDetachedJob(jobId)));
    this.ensureDriverPolling();
  }

  private async reconcileDetachedJob(
    jobId: string,
    override?: { remoteKillConfirmed?: boolean; cancelRequested?: boolean },
  ): Promise<boolean> {
    if (this.isStopped) return false;
    // Never let background polling race with an active killDetachedJob() finalization
    if (!override && this.killingDetachedJobs.has(jobId)) return false;

    const inFlight = this.reconcilingDetachedJobs.get(jobId);
    if (inFlight) {
      if (!override) return inFlight;
      await inFlight.catch(() => false);
      if (this.isStopped) return false;
    }

    const run = this.reconcileDetachedJobInner(jobId, override);
    this.reconcilingDetachedJobs.set(jobId, run);
    try {
      return await run;
    } finally {
      if (this.reconcilingDetachedJobs.get(jobId) === run) {
        this.reconcilingDetachedJobs.delete(jobId);
      }
    }
  }

  private async reconcileDetachedJobInner(
    jobId: string,
    override?: { remoteKillConfirmed?: boolean; cancelRequested?: boolean },
  ): Promise<boolean> {
    if (this.isStopped) return false;
    if (!override && this.killingDetachedJobs.has(jobId)) return false;

    const current = this.state.activeJobs.find((j) => j.jobId === jobId);
    if (!current || current.driverMode !== "detached" || current.status === "queued") {
      return true;
    }

    // 1. Check exit sentinel first
    const exitData = await readJsonIfExists<DetachedDriverExit>(
      this.jobDriverExitPath(jobId),
    ).catch(() => null);
    if (exitData) {
      if (!override && this.killingDetachedJobs.has(jobId)) return false;
      await this.finalizeFromDetachedExit(jobId, exitData, override);
      return true;
    }

    // 2. Adopt driver metadata (PID + start time) if written
    const meta = await readJsonIfExists<DetachedDriverMeta>(
      this.jobDriverMetaPath(jobId),
    ).catch(() => null);
    let effectivePid = current.driverPid;
    let effectiveStartTime = current.driverStartTime;
    if (meta && Number.isInteger(meta.driverPid) && meta.driverPid > 0) {
      effectivePid = meta.driverPid;
      effectiveStartTime = meta.driverStartTime ?? effectiveStartTime;
      if (
        current.driverPid !== effectivePid ||
        current.driverStartTime !== effectiveStartTime
      ) {
        await this.mutex.run(async () => {
          const active = this.state.activeJobs.find((j) => j.jobId === jobId);
          if (!active) return;
          active.driverPid = effectivePid;
          active.driverStartTime = effectiveStartTime;
          await this.persistStateLocked();
        });
      }
    }

    // 3. Check phase transition (syncing -> running)
    if (current.status === "syncing") {
      const phase = await readJsonIfExists<DetachedDriverPhase>(
        this.jobDriverPhasePath(jobId),
      ).catch(() => null);
      if (phase?.phase === "running") {
        await this.mutex.run(async () => {
          const active = this.state.activeJobs.find((j) => j.jobId === jobId);
          if (active && active.status === "syncing") {
            active.status = "running";
            await this.persistStateLocked();
          }
        });
        this.emitChange();
      }
    }

    // 4. Wait if spawn hasn't recorded a PID yet
    if (effectivePid === null) {
      return false;
    }

    // 5. Verify driver PID + start-time identity
    const alive = await isLocalProcessAliveWithIdentity(effectivePid, effectiveStartTime);
    if (alive) {
      return false;
    }

    // 6. Re-check exit sentinel AFTER confirming dead (eliminates write-then-exit TOCTOU race)
    const exitAfterDead = await readJsonIfExists<DetachedDriverExit>(
      this.jobDriverExitPath(jobId),
    ).catch(() => null);
    if (exitAfterDead) {
      if (!override && this.killingDetachedJobs.has(jobId)) return false;
      await this.finalizeFromDetachedExit(jobId, exitAfterDead, override);
      return true;
    }

    if (!override && this.killingDetachedJobs.has(jobId)) return false;

    // 7. Driver vanished without writing exit.json -> crash recovery
    const st = await stat(this.jobLogPath(jobId)).catch(() => null);
    const logBytes = st?.isFile() ? st.size : 0;
    const canceled = Boolean(override?.cancelRequested);
    const confirmedDead = Boolean(override?.remoteKillConfirmed);
    await this.completeJobExecution(jobId, {
      status: canceled ? "canceled" : "failed",
      exitCode: null,
      error: canceled ? null : "interrupted_by_driver_crash",
      logBytes,
      logTruncated: logBytes >= MAX_JOB_LOG_BYTES,
      quarantineReason: confirmedDead ? undefined : "interrupted_by_driver_crash",
      needRemoteKill: !confirmedDead,
    });
    return true;
  }

  private async finalizeFromDetachedExit(
    jobId: string,
    exitData: DetachedDriverExit,
    override?: { remoteKillConfirmed?: boolean; cancelRequested?: boolean },
  ): Promise<void> {
    if (this.isStopped) return;
    const job = this.state.activeJobs.find((j) => j.jobId === jobId);
    if (!job) return;

    const canceled = Boolean(exitData.cancelRequested || override?.cancelRequested);

    if (exitData.spawnError) {
      await this.completeJobExecution(jobId, {
        status: "failed",
        exitCode: 1,
        error: `ssh_spawn_failed: ${exitData.spawnError}`,
        logBytes: exitData.logBytes,
        logTruncated: exitData.logTruncated,
        quarantineReason: undefined,
        needRemoteKill: false,
      });
      return;
    }

    if (exitData.parsedExit) {
      const p = exitData.parsedExit;
      const isCanceled = Boolean(p.canceled || canceled);
      const isTimedOut = Boolean(p.timedOut || exitData.localTimedOut);
      let finalStatus: "succeeded" | "failed" | "timed_out" | "canceled";
      if (isCanceled) finalStatus = "canceled";
      else if (isTimedOut) finalStatus = "timed_out";
      else if (p.exitCode === 0 && !p.error) finalStatus = "succeeded";
      else finalStatus = "failed";

      const quarantineReason = p.ownershipUncertain
        ? "remote_ownership_uncertain: remote process group did not terminate cleanly"
        : undefined;

      await this.completeJobExecution(jobId, {
        status: finalStatus,
        exitCode: p.exitCode,
        error: p.error ?? (isTimedOut ? `Timed out after ${job.timeoutSeconds}s` : null),
        logBytes: exitData.logBytes,
        logTruncated: exitData.logTruncated,
        quarantineReason,
        needRemoteKill: false,
      });
      return;
    }

    // Exited without parsed EXIT= marker -> enforce quarantine unless remote kill was confirmed
    const finalStatus: "failed" | "timed_out" | "canceled" = canceled
      ? "canceled"
      : exitData.localTimedOut
        ? "timed_out"
        : "failed";
    const errText = canceled
      ? null
      : exitData.localTimedOut
        ? `Timed out after ${job.timeoutSeconds}s (local fallback)`
        : `ssh_connection_lost: ssh exited (${exitData.sshExitCode ?? "signal"}) before remote completion marker`;
    const confirmedDead = Boolean(override?.remoteKillConfirmed);
    const quarantineReason = confirmedDead
      ? undefined
      : "remote_outcome_unverified: ssh ended before remote completion marker";

    await this.completeJobExecution(jobId, {
      status: finalStatus,
      exitCode: exitData.sshExitCode,
      error: errText,
      logBytes: exitData.logBytes,
      logTruncated: exitData.logTruncated,
      quarantineReason,
      needRemoteKill: !confirmedDead,
    });
  }

  private killDetachedJob(jobId: string): Promise<void> {
    const existing = this.killingDetachedJobs.get(jobId);
    if (existing) return existing;

    const run = this.killDetachedJobInner(jobId);
    this.killingDetachedJobs.set(jobId, run);
    void run.finally(() => {
      if (this.killingDetachedJobs.get(jobId) === run) {
        this.killingDetachedJobs.delete(jobId);
      }
      this.ensureDriverPolling();
    });
    return run;
  }

  private async killDetachedJobInner(jobId: string): Promise<void> {
    await mkdir(this.jobDir(jobId), { recursive: true }).catch(() => undefined);
    await writeFile(this.jobDriverCancelPath(jobId), "1\n", { mode: 0o600 }).catch(
      () => undefined,
    );

    // Wait for any in-flight pre-spawn executePlan/executeDetachedPlan to abort cleanly before spawning
    const pendingSpawn = this.pendingDetachedSpawnByJob.get(jobId);
    if (pendingSpawn) {
      await pendingSpawn.catch(() => undefined);
    }

    // Drain any in-flight background poller reconciliation so our authoritative override is never dropped
    const inFlightReconcile = this.reconcilingDetachedJobs.get(jobId);
    if (inFlightReconcile) {
      await inFlightReconcile.catch(() => undefined);
    }

    const job = this.state.activeJobs.find((j) => j.jobId === jobId);
    if (!job) return;

    let remoteKillConfirmed = false;
    const host = this.findHostByName(job.hostName);
    if (host) {
      const outcome = await this.invokeRemoteKill(host, jobId, job.remoteCacheDir, {
        timeoutMs: this.killTimeoutMs,
        termTicks: Math.min(30, Math.max(3, Math.floor((this.killTimeoutMs * 0.4) / 100))),
        killTicks: Math.min(20, Math.max(2, Math.floor((this.killTimeoutMs * 0.3) / 100))),
      });
      if (outcome === "killed" || outcome === "not_found") {
        remoteKillConfirmed = true;
      }
    }

    // Wait briefly for clean remote EXIT= to write exit.json
    const waitForExit = async (maxMs: number): Promise<boolean> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline && !this.isStopped) {
        const ex = await readJsonIfExists<DetachedDriverExit>(
          this.jobDriverExitPath(jobId),
        ).catch(() => null);
        if (ex) return true;
        await sleep(50, this.teardownSignal);
      }
      return Boolean(
        await readJsonIfExists<DetachedDriverExit>(this.jobDriverExitPath(jobId)).catch(
          () => null,
        ),
      );
    };

    if (!(await waitForExit(350))) {
      const meta = await readJsonIfExists<DetachedDriverMeta>(
        this.jobDriverMetaPath(jobId),
      ).catch(() => null);
      const liveJob = this.state.activeJobs.find((j) => j.jobId === jobId);
      const pid = meta?.driverPid ?? liveJob?.driverPid ?? null;
      const startTime = meta?.driverStartTime ?? liveJob?.driverStartTime ?? null;

      if (await isLocalProcessAliveWithIdentity(pid, startTime)) {
        try {
          process.kill(pid!, "SIGTERM");
        } catch {
          // Driver already exited
        }
        if (!(await waitForExit(1_200))) {
          if (await isLocalProcessAliveWithIdentity(pid, startTime)) {
            try {
              process.kill(pid!, "SIGKILL");
            } catch {
              // Driver already exited
            }
            await waitForExit(300);
          }
        }
      }
    }

    await this.reconcileDetachedJob(jobId, {
      remoteKillConfirmed,
      cancelRequested: true,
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
    const tailBudget = result.status === "succeeded" ? 1_536 : 4_096;
    const tailRead = await this.readTailLogBestEffort(jobId, tailBudget);
    this.cleanupTransientJobFiles(jobId);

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
        tailSnippet: tailRead.text,
        tailTruncated: tailRead.truncated,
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
    this.emitChange();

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
      this.emitChange();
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
    const fingerprint = this.hostProbeFingerprint(host);
    if (!refresh) {
      const cached = this.probeCache.get(host.name);
      if (
        cached &&
        cached.fingerprint === fingerprint &&
        this.now() - cached.cachedAtMs < PROBE_CACHE_TTL_MS
      ) {
        return cached.result;
      }
    }

    const existing = this.probeInFlight.get(host.name);
    if (existing && existing.fingerprint === fingerprint) return existing.promise;

    const run = this.executeHostProbe(host, fingerprint);
    this.probeInFlight.set(host.name, { promise: run, fingerprint });
    void run
      .finally(() => {
        if (this.probeInFlight.get(host.name)?.promise === run) {
          this.probeInFlight.delete(host.name);
        }
      })
      .catch(() => undefined);

    return run;
  }

  private async executeHostProbe(host: HostConfig, fingerprint: string): Promise<HostProbeResult> {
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

    if (this.isStopped) return result;
    const liveHost = this.findHostByName(host.name);
    if (!liveHost || this.hostProbeFingerprint(liveHost) !== fingerprint) {
      return result;
    }

    const probedAtMs = this.now();
    this.lastProbeOutcome.set(host.name, { result, probedAtMs, fingerprint });
    if (result.status === "online") {
      this.probeCache.set(host.name, { result, cachedAtMs: probedAtMs, fingerprint });
    } else {
      this.probeCache.delete(host.name);
    }
    this.emitChange();
    return result;
  }

  async listHosts(options?: { refresh?: boolean }): Promise<
    | { ok: true; hosts: HostInventoryEntry[]; hint?: string }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable || this.isStopped) {
      return {
        ok: false,
        code: "runner_unavailable",
        message: this.isStopped ? "Runner is shutting down" : (this.settingsError ?? "Runner unavailable"),
      };
    }
    if (!(await this.refreshSettings())) {
      return {
        ok: false,
        code: "invalid_settings",
        message: `Settings are invalid: ${this.settingsError ?? "unknown error"}`,
      };
    }
    if (this.isStopped) {
      return { ok: false, code: "runner_unavailable", message: "Runner is shutting down" };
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
    const probes = await this.probeHostsBounded(configuredHosts, options?.refresh === true);
    if (this.isStopped) {
      return { ok: false, code: "runner_unavailable", message: "Runner is shutting down" };
    }

    const inventory = await this.mutex.run(() => {
      return configuredHosts.map((host): HostInventoryEntry => {
        const probed = probes.get(host.name);
        const probe: HostProbeResult = probed?.result ?? {
          status: "offline",
          machine: null,
          toolchains: [],
          probedAt: new Date(this.now()).toISOString(),
          error: "Probe did not complete",
        };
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
          activeJobs: hostActive.map((j) => this.toActiveJobSummary(j)),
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

    if (input.requireToolchains !== undefined) {
      if (
        !Array.isArray(input.requireToolchains) ||
        input.requireToolchains.length > 16 ||
        input.requireToolchains.some((t) => typeof t !== "string" || !t.trim() || t.length > 32)
      ) {
        return {
          ok: false,
          code: "invalid_input",
          message: "requireToolchains must be an array of at most 16 non-empty toolchain names (<= 32 chars each)",
        };
      }
    }

    // Validate host-independent sync parameters early before probing or writing temp files.
    if (input.sync.mode === "none") {
      if (!isSafeRemoteCwd(input.sync.cwd)) {
        return {
          ok: false,
          code: "invalid_input",
          message: `sync="none" cwd must be a safe absolute path without '..': ${input.sync.cwd}`,
        };
      }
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
    }

    const resolveSyncForHost = (
      candidate: HostConfig,
    ):
      | {
          ok: true;
          cloneUrl: string | null;
          repoKey: string | null;
          repoName: string | null;
          resourceKey: string;
          resolvedCwd: string | null;
          normalizedSync: JobSyncSpec;
        }
      | { ok: false; message: string } => {
      if (input.sync.mode === "none") {
        const resolvedCwd = normalizeRemoteCwd(input.sync.cwd);
        return {
          ok: true,
          cloneUrl: null,
          repoKey: null,
          repoName: null,
          resourceKey: `cwd:${resolvedCwd}`,
          resolvedCwd,
          normalizedSync: { mode: "none", cwd: resolvedCwd },
        };
      }
      const sanitized = sanitizeRemoteUrl(input.sync.remoteUrl);
      const rewrites = [...(candidate.gitUrlRewrites ?? []), ...this.currentSettings.gitUrlRewrites];
      let rewritten = sanitized;
      for (const rule of rewrites) {
        if (rewritten.startsWith(rule.prefix)) {
          rewritten = rule.replacement + rewritten.slice(rule.prefix.length);
          break;
        }
      }
      if (!isSafeCloneUrl(rewritten)) {
        return { ok: false, message: `Rewritten Git remote URL is unsafe: ${rewritten}` };
      }
      const repoKey = deriveRepoKey(rewritten, input.sync.objectFormat);
      return {
        ok: true,
        cloneUrl: rewritten,
        repoKey,
        repoName: input.sync.repoName,
        resourceKey: `repo:${repoKey}`,
        resolvedCwd: null,
        normalizedSync:
          input.sync.mode === "git-patch"
            ? { ...input.sync, remoteUrl: sanitized }
            : { ...input.sync, remoteUrl: sanitized },
      };
    };

    let explicitHost: HostConfig | null = null;
    let explicitSync: ReturnType<typeof resolveSyncForHost> | null = null;
    let candidateHosts: HostConfig[] = [];
    let hostProbes = new Map<string, { result: HostProbeResult; fingerprint: string }>();
    const requiredToolchains = (input.requireToolchains ?? []).map((t) => t.trim().toLowerCase());

    const resolvedByQuery = input.host !== undefined ? this.resolveHost(input.host) : null;
    const useAutoSelect = input.host === undefined || (input.host === "auto" && !resolvedByQuery);

    if (!useAutoSelect) {
      if (!resolvedByQuery) {
        const available = this.currentSettings.hosts.map((h) => h.name).join(", ");
        return {
          ok: false,
          code: "host_not_found",
          message: available
            ? `Unknown host "${input.host}". Configured hosts: ${available}`
            : `Unknown host "${input.host}". No SSH hosts are configured in settings.`,
        };
      }
      const syncCheck = resolveSyncForHost(resolvedByQuery);
      if (!syncCheck.ok) {
        return { ok: false, code: "invalid_input", message: syncCheck.message };
      }
      explicitHost = resolvedByQuery;
      explicitSync = syncCheck;
    } else {
      candidateHosts = [...this.currentSettings.hosts];
      if (candidateHosts.length === 0) {
        return {
          ok: false,
          code: "no_eligible_host",
          message: "No SSH hosts are configured in settings.",
        };
      }
      hostProbes = await this.probeHostsBounded(candidateHosts, false);
      if (this.isStopped) {
        return { ok: false, code: "runner_unavailable", message: "Manager is shutting down" };
      }
    }

    const jobId = `rjob_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const driverMode: "in_process" | "detached" = this.transport.buildDetachedExec
      ? "detached"
      : "in_process";

    // Write local patch payload & detached queued env to disk BEFORE entering StateMutex
    const hasCustomEnv = Boolean(input.env && Object.keys(input.env).length > 0);
    if (
      (input.sync.mode === "git-patch" && input.sync.hasPatch && input.patchGz) ||
      (driverMode === "detached" && hasCustomEnv)
    ) {
      await mkdir(this.jobDir(jobId), { recursive: true });
      if (input.sync.mode === "git-patch" && input.sync.hasPatch && input.patchGz) {
        await writeFile(this.jobPatchPath(jobId), input.patchGz, { mode: 0o600 });
      }
      if (driverMode === "detached" && hasCustomEnv) {
        await writeJsonAtomic(this.jobEnvPath(jobId), { ...input.env });
      }
    }

    const outcome = await this.mutex.run(async (): Promise<
      | { ok: true; job: RemoteJobSnapshot; host: HostConfig; plans: DispatchPlan[] }
      | { ok: false; code: ManagerErrorCode; message: string }
    > => {
      if (!this.accepting || this.isStopped) {
        return { ok: false, code: "runner_unavailable", message: "Manager is shutting down" };
      }
      if (!this.settingsHealthy) {
        return {
          ok: false,
          code: "invalid_settings",
          message: `Settings are invalid: ${this.settingsError ?? "unknown error"}`,
        };
      }

      const queuedCount = this.state.activeJobs.filter((j) => j.status === "queued").length;
      if (queuedCount >= MAX_QUEUED_JOBS) {
        return {
          ok: false,
          code: "queue_full",
          message: `Queue is full (max ${MAX_QUEUED_JOBS} queued jobs)`,
        };
      }

      let selectedHost: HostConfig;
      let selectedSync: Extract<ReturnType<typeof resolveSyncForHost>, { ok: true }>;

      if (explicitHost && explicitSync && explicitSync.ok) {
        selectedHost = explicitHost;
        selectedSync = explicitSync;
        if (selectedSync.normalizedSync.mode === "none") {
          const isQ = this.state.quarantined.some(
            (q) =>
              q.hostName === selectedHost.name &&
              q.resourceKey === selectedSync.resourceKey &&
              q.slotId === null,
          );
          if (isQ) {
            return {
              ok: false,
              code: "cwd_quarantined",
              message: `Remote directory "${selectedSync.resolvedCwd}" on host "${selectedHost.name}" is quarantined; run remote_job({ action: "clear-quarantine", host: "${selectedHost.name}" })`,
            };
          }
        } else if (selectedSync.repoKey) {
          const { totalUnquarantined } = this.getFreeRepoSlotsLocked(selectedHost, selectedSync.repoKey);
          if (totalUnquarantined === 0) {
            return {
              ok: false,
              code: "repo_quarantined",
              message: `All worktree slots for repo "${selectedSync.repoName}" on host "${selectedHost.name}" are quarantined; run remote_job({ action: "clear-quarantine", host: "${selectedHost.name}" })`,
            };
          }
        }
      } else {
        // Atomic host auto-selection inside StateMutex so concurrent submissions distribute cleanly.
        const rejections: string[] = [];
        interface RankedCandidate {
          host: HostConfig;
          sync: Extract<ReturnType<typeof resolveSyncForHost>, { ok: true }>;
          canStartNow: boolean;
          utilization: number;
          cpuPressureBucket: number;
          hostLoadRatio: number;
          freeMemRatio: number;
        }
        const eligible: RankedCandidate[] = [];

        for (const host of candidateHosts) {
          // Ensure host wasn't removed or mutated to a different target/toolchain config while probing
          const liveHost = this.findHostByName(host.name);
          if (!liveHost) {
            rejections.push(`${host.name}: removed`);
            continue;
          }
          const probed = hostProbes.get(liveHost.name);
          if (!probed || probed.fingerprint !== this.hostProbeFingerprint(liveHost)) {
            rejections.push(`${liveHost.name}: config changed during probe`);
            continue;
          }
          const probe = probed.result;
          if (probe.status !== "online") {
            rejections.push(`${liveHost.name}: ${probe.status}`);
            continue;
          }
          if (requiredToolchains.length > 0) {
            const avail = new Set(probe.toolchains.map((t) => t.name.toLowerCase()));
            const missing = requiredToolchains.filter((req) => !avail.has(req));
            if (missing.length > 0) {
              rejections.push(`${liveHost.name}: missing ${missing.join(",")}`);
              continue;
            }
          }
          const syncTarget = resolveSyncForHost(liveHost);
          if (!syncTarget.ok) {
            rejections.push(`${liveHost.name}: ${syncTarget.message}`);
            continue;
          }

          let hasFreeResourceSlot = true;
          if (syncTarget.normalizedSync.mode === "none") {
            const isQ = this.state.quarantined.some(
              (q) =>
                q.hostName === liveHost.name &&
                q.resourceKey === syncTarget.resourceKey &&
                q.slotId === null,
            );
            if (isQ) {
              rejections.push(`${liveHost.name}: cwd quarantined`);
              continue;
            }
            hasFreeResourceSlot = !this.state.activeJobs.some(
              (j) =>
                j.hostName === liveHost.name &&
                j.resourceKey === syncTarget.resourceKey &&
                (j.status === "syncing" || j.status === "running"),
            );
          } else if (syncTarget.repoKey) {
            const { totalUnquarantined, freeSlotId } = this.getFreeRepoSlotsLocked(
              liveHost,
              syncTarget.repoKey,
            );
            if (totalUnquarantined === 0) {
              rejections.push(`${liveHost.name}: repo quarantined`);
              continue;
            }
            hasFreeResourceSlot = freeSlotId !== null;
          }

          const hostActive = this.state.activeJobs.filter((j) => j.hostName === liveHost.name);
          const runningCount = hostActive.filter(
            (j) => j.status === "syncing" || j.status === "running",
          ).length;
          const queuedOnHost = hostActive.filter((j) => j.status === "queued").length;
          const maxConc = this.effectiveMaxConcurrency(liveHost);
          const canStartNow = runningCount < maxConc && hasFreeResourceSlot;
          const utilization = (runningCount + queuedOnHost) / Math.max(1, maxConc);
          const machine = probe.machine;
          const hostLoadRatio =
            machine && machine.cpus > 0 && Number.isFinite(machine.loadAvg[0])
              ? machine.loadAvg[0] / machine.cpus
              : Number.POSITIVE_INFINITY;
          const rawCpuPressure =
            machine &&
            machine.cpus > 0 &&
            machine.cpuUsedCores !== null &&
            machine.cpuUsedCores !== undefined &&
            Number.isFinite(machine.cpuUsedCores)
              ? machine.cpuUsedCores / machine.cpus
              : hostLoadRatio;
          const cpuPressureBucket = Number.isFinite(rawCpuPressure)
            ? Math.round(rawCpuPressure * 20) / 20
            : Number.POSITIVE_INFINITY;
          const freeMemRatio =
            machine &&
            machine.memoryTotalBytes > 0 &&
            Number.isFinite(machine.memoryFreeBytes)
              ? machine.memoryFreeBytes / machine.memoryTotalBytes
              : 0;

          eligible.push({
            host: liveHost,
            sync: syncTarget,
            canStartNow,
            utilization,
            cpuPressureBucket,
            hostLoadRatio,
            freeMemRatio,
          });
        }

        if (eligible.length === 0) {
          return {
            ok: false,
            code: "no_eligible_host",
            message: `No eligible remote host available (${rejections.join("; ")})`,
          };
        }

        eligible.sort((a, b) => {
          if (a.canStartNow !== b.canStartNow) return a.canStartNow ? -1 : 1;
          if (a.utilization !== b.utilization) return a.utilization - b.utilization;
          if (a.cpuPressureBucket !== b.cpuPressureBucket) {
            return a.cpuPressureBucket - b.cpuPressureBucket;
          }
          if (a.hostLoadRatio !== b.hostLoadRatio) return a.hostLoadRatio - b.hostLoadRatio;
          if (a.freeMemRatio !== b.freeMemRatio) return b.freeMemRatio - a.freeMemRatio;
          return a.host.name.localeCompare(b.host.name);
        });

        selectedHost = eligible[0]!.host;
        selectedSync = eligible[0]!.sync;
      }

      const job: PersistedJob = {
        jobId,
        hostName: selectedHost.name,
        sshTarget: selectedHost.sshTarget,
        hostFingerprint: this.hostProbeFingerprint(selectedHost),
        remoteCacheDir: this.hostRemoteCacheDir(selectedHost),
        name: input.name,
        command: input.command,
        sync: selectedSync.normalizedSync,
        cloneUrl: selectedSync.cloneUrl,
        repoKey: selectedSync.repoKey,
        repoName: selectedSync.repoName,
        resourceKey: selectedSync.resourceKey,
        cwd: selectedSync.resolvedCwd,
        slotId: null,
        timeoutSeconds: this.effectiveTimeout(selectedHost, input.timeoutSeconds),
        status: "queued",
        owner: input.owner,
        notifyOnCompletion: input.notifyOnCompletion,
        // Always start in short_wait while synchronous remote_run caller is in-flight
        waitMode: input.notifyOnCompletion ? "short_wait" : "background",
        driverMode,
        driverPid: null,
        driverStartTime: null,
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
      return { ok: true, job: this.toSnapshot(job), host: selectedHost, plans };
    });

    if (!outcome.ok) {
      void rm(this.jobDir(jobId), { recursive: true, force: true }).catch(() => undefined);
      return outcome;
    }

    if (outcome.plans.length > 0) {
      this.launchDispatchPlans(outcome.plans);
    }
    this.emitChange();
    return { ok: true, job: outcome.job, host: outcome.host };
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
    let changed = false;
    await this.mutex.run(async () => {
      if (this.isStopped) return;
      const before = this.state.pendingNotifications.length;
      this.state.pendingNotifications = this.state.pendingNotifications.filter(
        (n) => n.jobId !== jobId,
      );
      if (this.state.pendingNotifications.length !== before) {
        changed = true;
        await this.persistStateLocked();
      }
    });
    if (changed) this.emitChange();
  }

  async promoteToBackground(jobId: string): Promise<void> {
    if (this.isStopped) return;
    let settledJob: PersistedJob | null = null;
    let promotedActive = false;
    await this.mutex.run(async () => {
      if (this.isStopped) return;
      const active = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (active) {
        if (active.waitMode !== "background") {
          active.waitMode = "background";
          promotedActive = true;
          await this.persistStateLocked();
        }
        return;
      }
      const hist = this.state.historyJobs.find((j) => j.jobId === jobId);
      if (hist && hist.waitMode === "short_wait") {
        hist.waitMode = "background";
        settledJob = hist;
      }
    });

    if (promotedActive) {
      this.emitChange();
    }

    if (settledJob && !this.isStopped) {
      const settled = settledJob as PersistedJob;
      const tailBudget = settled.status === "succeeded" ? 1_536 : 4_096;
      const tailRead = await this.readTailLogBestEffort(jobId, tailBudget);
      await this.mutex.run(async () => {
        if (this.isStopped) return;
        const target = this.state.historyJobs.find((j) => j.jobId === jobId);
        if (!target) return;
        this.enqueueNotificationLocked(target, tailRead.text, tailRead.truncated);
        await this.persistStateLocked();
      });
      this.emitChange();
      void this.flushPendingNotifications();
    }
  }

  getJobLogFilePath(canonicalJobId: string): string {
    return this.jobLogPath(canonicalJobId);
  }

  async waitForJobs(input: {
    jobIds: readonly string[];
    waitMs: number;
    waitMode?: "any" | "all";
    signal?: AbortSignal;
  }): Promise<
    | {
        ok: true;
        jobs: RemoteJobSnapshot[];
        settledCount: number;
        pendingCount: number;
        timedOut: boolean;
      }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    const rawIds = input.jobIds.map((s) => s.trim()).filter(Boolean);
    if (rawIds.length === 0) {
      return { ok: false, code: "invalid_input", message: "wait requires at least one jobId" };
    }

    const canonicalIds: string[] = [];
    const seen = new Set<string>();
    const initialById = new Map<string, RemoteJobSnapshot>();

    const resolvedRes = await this.mutex.run(() => {
      for (const idOrPrefix of rawIds) {
        const resolved = this.resolveJobLocked(idOrPrefix);
        if (!resolved.ok) return resolved;
        const cid = resolved.job.jobId;
        if (!seen.has(cid)) {
          seen.add(cid);
          canonicalIds.push(cid);
          initialById.set(cid, this.toSnapshot(resolved.job));
        }
      }
      return { ok: true as const };
    });
    if (!resolvedRes.ok) return resolvedRes;

    const mode = input.waitMode ?? "any";
    const pendingIds = canonicalIds.filter((cid) => !isTerminalJobStatus(initialById.get(cid)!.status));
    const alreadySatisfied =
      pendingIds.length === 0 || (mode === "any" && pendingIds.length < canonicalIds.length);

    if (!alreadySatisfied && input.waitMs > 0 && !input.signal?.aborted && !this.isStopped) {
      const waitController = new AbortController();
      const onOuterAbort = () => waitController.abort();
      input.signal?.addEventListener("abort", onOuterAbort, { once: true });
      try {
        if (mode === "any") {
          await Promise.race(
            pendingIds.map((cid) =>
              this.waitForShortSettlement(cid, input.waitMs, waitController.signal),
            ),
          );
          // Cancel all losing waiters immediately so listeners and timers are cleaned up.
          waitController.abort();
        } else {
          await Promise.all(
            pendingIds.map((cid) =>
              this.waitForShortSettlement(cid, input.waitMs, waitController.signal),
            ),
          );
        }
      } finally {
        input.signal?.removeEventListener("abort", onOuterAbort);
      }
    }

    const finalJobs: RemoteJobSnapshot[] = [];
    await this.mutex.run(() => {
      for (const cid of canonicalIds) {
        const resolved = this.resolveJobLocked(cid);
        if (resolved.ok) {
          finalJobs.push(this.toSnapshot(resolved.job));
        } else {
          finalJobs.push(initialById.get(cid)!);
        }
      }
    });

    const settledCount = finalJobs.filter((j) => isTerminalJobStatus(j.status)).length;
    const pendingCount = finalJobs.length - settledCount;
    const satisfied = mode === "any" ? settledCount > 0 : pendingCount === 0;
    return {
      ok: true,
      jobs: finalJobs,
      settledCount,
      pendingCount,
      timedOut: !satisfied,
    };
  }

  private resolveJobLocked(idOrPrefix: string):
    | { ok: true; job: PersistedJob; isActive: boolean }
    | { ok: false; code: "job_not_found" | "ambiguous_job_id"; message: string } {
    const query = idOrPrefix.trim();
    if (!query) {
      return { ok: false, code: "job_not_found", message: `Unknown job: ${idOrPrefix}` };
    }
    const altQuery = query.startsWith("rjob_") ? null : `rjob_${query}`;
    const isExact = (jobId: string): boolean =>
      jobId === query || (altQuery !== null && jobId === altQuery);

    const exactActive = this.state.activeJobs.find((j) => isExact(j.jobId));
    if (exactActive) return { ok: true, job: exactActive, isActive: true };
    const exactHist = this.state.historyJobs.find((j) => isExact(j.jobId));
    if (exactHist) return { ok: true, job: exactHist, isActive: false };

    const isPrefix = (jobId: string): boolean =>
      jobId.startsWith(query) || (altQuery !== null && jobId.startsWith(altQuery));

    const matches: Array<{ job: PersistedJob; isActive: boolean }> = [];
    const seen = new Set<string>();
    for (const j of this.state.activeJobs) {
      if (isPrefix(j.jobId) && !seen.has(j.jobId)) {
        seen.add(j.jobId);
        matches.push({ job: j, isActive: true });
      }
    }
    for (const j of this.state.historyJobs) {
      if (isPrefix(j.jobId) && !seen.has(j.jobId)) {
        seen.add(j.jobId);
        matches.push({ job: j, isActive: false });
      }
    }
    if (matches.length === 0) {
      return { ok: false, code: "job_not_found", message: `Unknown job: ${idOrPrefix}` };
    }
    if (matches.length === 1) {
      return { ok: true, job: matches[0]!.job, isActive: matches[0]!.isActive };
    }
    const preview = matches
      .slice(0, 5)
      .map((m) => m.job.jobId)
      .join(", ");
    return {
      ok: false,
      code: "ambiguous_job_id",
      message: `Ambiguous jobId prefix "${query}" matches ${matches.length} jobs: ${preview}${matches.length > 5 ? ", ..." : ""}`,
    };
  }

  async getJobStatus(jobId: string): Promise<
    { ok: true; job: RemoteJobSnapshot } | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    return this.mutex.run(() => {
      const resolved = this.resolveJobLocked(jobId);
      if (!resolved.ok) return resolved;
      return { ok: true, job: this.toSnapshot(resolved.job) };
    });
  }

  async listJobs(options?: {
    hostName?: string;
    agentId?: string;
    scope?: "mine" | "all";
    activeOnly?: boolean;
    limit?: number;
  }): Promise<{
    active: RemoteJobSnapshot[];
    history: RemoteJobSnapshot[];
    quarantined: QuarantinedResource[];
    totalHistory: number;
    otherAgentsActiveCount: number;
  }> {
    await this.startupPromise;
    return this.mutex.run(() => {
      const filterHost = options?.hostName;
      const scope = options?.scope ?? "all";
      const filterAgentId = scope === "mine" && options?.agentId ? options.agentId : null;
      const limit = Math.min(50, Math.max(1, Math.trunc(options?.limit ?? 30)));

      const hostActive = this.state.activeJobs.filter(
        (j) => !filterHost || j.hostName === filterHost,
      );
      const otherAgentsActiveCount = filterAgentId
        ? hostActive.filter((j) => j.owner.agentId !== filterAgentId).length
        : 0;

      const active = hostActive
        .filter((j) => !filterAgentId || j.owner.agentId === filterAgentId)
        .map((j) => this.toSnapshot(j));

      const scopedHistory = this.state.historyJobs.filter(
        (j) =>
          (!filterHost || j.hostName === filterHost) &&
          (!filterAgentId || j.owner.agentId === filterAgentId),
      );
      const totalHistory = scopedHistory.length;
      const history = options?.activeOnly
        ? []
        : scopedHistory.slice(0, limit).map((j) => this.toSnapshot(j));

      const quarantined = this.state.quarantined.filter(
        (q) => !filterHost || q.hostName === filterHost,
      );
      return { active, history, quarantined, totalHistory, otherAgentsActiveCount };
    });
  }

  async getJobLogs(input: {
    jobId: string;
    offset?: number;
    maxBytes?: number;
    tail?: boolean;
    pattern?: string;
  }): Promise<
    | {
        ok: true;
        job: RemoteJobSnapshot;
        content: string;
        offset: number;
        totalBytes: number;
        truncated: boolean;
        matchedLines?: number;
        scannedLines?: number;
        windowBytes?: number;
      }
    | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (input.pattern !== undefined) {
      if (input.pattern.length === 0 || input.pattern.length > 256) {
        return {
          ok: false,
          code: "invalid_input",
          message: "pattern must be 1..256 characters",
        };
      }
    }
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
        windowBytes: 0,
        ...(input.pattern !== undefined ? { matchedLines: 0, scannedLines: 0 } : {}),
      };
    }

    const totalBytes = st.size;

    // Full-file streaming pattern scan when caller provides `pattern` without an explicit
    // byte window (`offset` omitted and `tail` false), so matches anywhere in large logs are found.
    if (input.pattern !== undefined && input.offset === undefined && !input.tail) {
      const scanCap = Math.min(totalBytes, MAX_JOB_LOG_BYTES);
      const needle = input.pattern.toLowerCase();
      const matched: string[] = [];
      let totalMatchedLines = 0;
      let matchedBytes = 0;
      let capped = false;
      let scannedLines = 0;
      let bytesScanned = 0;

      const appendMatchLine = (lineNo: number, line: string) => {
        if (!line.toLowerCase().includes(needle)) return;
        totalMatchedLines += 1;
        if (capped) return;
        const formatted = `L${lineNo}: ${line}`;
        const sepBytes = matched.length > 0 ? 1 : 0;
        const remaining = maxBytes - matchedBytes - sepBytes;
        if (remaining <= 0) {
          capped = true;
          return;
        }
        const formattedBytes = Buffer.byteLength(formatted, "utf8");
        if (formattedBytes > remaining) {
          const clipped = truncateUtf8Bytes(formatted, remaining);
          if (clipped.length > 0) {
            matched.push(clipped);
            matchedBytes += sepBytes + Buffer.byteLength(clipped, "utf8");
          }
          capped = true;
          return;
        }
        matched.push(formatted);
        matchedBytes += sepBytes + formattedBytes;
      };

      const fh = await open(logPath, "r");
      try {
        const chunkSize = 65_536;
        const chunkBuf = Buffer.allocUnsafe(chunkSize);
        const decoder = new StringDecoder("utf8");
        let carry = "";
        let hasAnyText = false;
        while (bytesScanned < scanCap) {
          const toRead = Math.min(chunkSize, scanCap - bytesScanned);
          const { bytesRead } = await fh.read(chunkBuf, 0, toRead, bytesScanned);
          if (bytesRead <= 0) break;
          bytesScanned += bytesRead;
          const piece = decoder.write(chunkBuf.subarray(0, bytesRead));
          if (piece.length === 0) continue;
          hasAnyText = true;
          const combined = carry + piece;
          const parts = combined.split(/\r?\n/);
          carry = parts.pop() ?? "";
          for (const line of parts) {
            scannedLines += 1;
            appendMatchLine(scannedLines, line);
          }
        }
        const tailDecoded = decoder.end();
        if (tailDecoded.length > 0) {
          hasAnyText = true;
          const combined = carry + tailDecoded;
          const parts = combined.split(/\r?\n/);
          carry = parts.pop() ?? "";
          for (const line of parts) {
            scannedLines += 1;
            appendMatchLine(scannedLines, line);
          }
        }
        if (hasAnyText) {
          scannedLines += 1;
          appendMatchLine(scannedLines, carry);
        }
      } finally {
        await fh.close();
      }

      return {
        ok: true,
        job,
        content: matched.join("\n"),
        offset: 0,
        totalBytes,
        truncated: job.logTruncated || bytesScanned < totalBytes || capped,
        matchedLines: totalMatchedLines,
        scannedLines,
        windowBytes: bytesScanned,
      };
    }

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
        windowBytes: 0,
        ...(input.pattern !== undefined ? { matchedLines: 0, scannedLines: 0 } : {}),
      };
    }

    const fh = await open(logPath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, readOffset);
      const hasMoreAfter = readOffset + bytesRead < totalBytes || job.logTruncated;
      const decoded = decodeLogUtf8Slice(buf.subarray(0, bytesRead), readOffset, hasMoreAfter);
      const rawContent = decoded.text;
      const truncated =
        job.logTruncated || readOffset > 0 || readOffset + bytesRead < totalBytes;
      if (input.pattern !== undefined) {
        const needle = input.pattern.toLowerCase();
        const lines = rawContent.split(/\r?\n/);
        const matched: string[] = [];
        let totalMatchedLines = 0;
        let matchedBytes = 0;
        let capped = false;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (line.toLowerCase().includes(needle)) {
            totalMatchedLines += 1;
            if (capped) continue;
            const formatted = `L${i + 1}: ${line}`;
            const sepBytes = matched.length > 0 ? 1 : 0;
            const remaining = maxBytes - matchedBytes - sepBytes;
            if (remaining <= 0) {
              capped = true;
              continue;
            }
            const formattedBytes = Buffer.byteLength(formatted, "utf8");
            if (formattedBytes > remaining) {
              const clipped = truncateUtf8Bytes(formatted, remaining);
              if (clipped.length > 0) {
                matched.push(clipped);
                matchedBytes += sepBytes + Buffer.byteLength(clipped, "utf8");
              }
              capped = true;
              continue;
            }
            matched.push(formatted);
            matchedBytes += sepBytes + formattedBytes;
          }
        }
        return {
          ok: true,
          job,
          content: matched.join("\n"),
          offset: readOffset,
          totalBytes,
          truncated: truncated || capped,
          matchedLines: totalMatchedLines,
          scannedLines: lines.length,
          windowBytes: bytesRead,
        };
      }
      const encodedOverflow = Buffer.byteLength(rawContent, "utf8") > maxBytes;
      const boundedContent = encodedOverflow
        ? input.tail
          ? truncateUtf8BytesFromEnd(rawContent, maxBytes)
          : truncateUtf8Bytes(rawContent, maxBytes)
        : rawContent;
      return {
        ok: true,
        job,
        content: boundedContent,
        offset: readOffset,
        totalBytes,
        truncated: truncated || encodedOverflow,
        windowBytes: bytesRead,
      };
    } finally {
      await fh.close();
    }
  }

  private async readTailLogBestEffort(
    jobId: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean }> {
    try {
      const logPath = this.jobLogPath(jobId);
      const st = await stat(logPath).catch(() => null);
      if (!st || !st.isFile() || st.size === 0) return { text: "", truncated: false };
      const readOffset = Math.max(0, st.size - maxBytes);
      const readLen = Math.min(maxBytes, st.size - readOffset);
      if (readLen <= 0) return { text: "", truncated: st.size > 0 };
      const fh = await open(logPath, "r");
      try {
        const buf = Buffer.allocUnsafe(readLen);
        const { bytesRead } = await fh.read(buf, 0, readLen, readOffset);
        const decoded = decodeTailUtf8Slice(buf.subarray(0, bytesRead), readOffset);
        const overflow = Buffer.byteLength(decoded, "utf8") > maxBytes;
        const text = overflow ? truncateUtf8BytesFromEnd(decoded, maxBytes) : decoded;
        return {
          text,
          truncated: readOffset > 0 || overflow,
        };
      } finally {
        await fh.close();
      }
    } catch {
      return { text: "", truncated: false };
    }
  }

  async killJob(jobId: string): Promise<
    { ok: true; job: RemoteJobSnapshot } | { ok: false; code: ManagerErrorCode; message: string }
  > {
    await this.startupPromise;
    let canonicalJobId = jobId;
    let liveToAbort: LiveExecution | null = null;
    let detachedToKill = false;
    let earlyReturn:
      | { ok: true; job: RemoteJobSnapshot }
      | { ok: false; code: ManagerErrorCode; message: string }
      | null = null;

    const nextPlans = await this.mutex.run(async () => {
      const resolved = this.resolveJobLocked(jobId);
      if (!resolved.ok) {
        earlyReturn = resolved;
        return [] as DispatchPlan[];
      }
      const { job, isActive } = resolved;
      canonicalJobId = job.jobId;
      if (!isActive) {
        earlyReturn = { ok: true, job: this.toSnapshot(job) };
        return [] as DispatchPlan[];
      }

      if (job.status === "queued") {
        const snap = this.finalizeJobLocked(job, { status: "canceled" });
        this.cleanupTransientJobFiles(job.jobId);
        const plans = this.drainQueueLocked();
        await this.persistStateLocked();
        earlyReturn = { ok: true, job: snap };
        return plans;
      }

      if (job.driverMode === "detached") {
        this.canceledDetachedJobs.add(canonicalJobId);
        detachedToKill = true;
        return [] as DispatchPlan[];
      }

      const live = this.liveExecutions.get(canonicalJobId);
      if (live) {
        live.cancelRequested = true;
        liveToAbort = live;
      }
      return [] as DispatchPlan[];
    });

    if (nextPlans.length > 0) this.launchDispatchPlans(nextPlans);
    if (earlyReturn) {
      this.emitChange();
      void this.flushPendingNotifications();
      return earlyReturn;
    }

    if (detachedToKill) {
      await this.killDetachedJob(canonicalJobId);
    } else if (liveToAbort) {
      await this.abortLiveExecution(liveToAbort, this.killTimeoutMs);
    }

    const updated = await this.getJobStatus(canonicalJobId);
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
    if (cleared > 0) this.emitChange();
    return { ok: true, cleared, remaining, details };
  }

  // ---------- Durable Notification Delivery ----------

  private async flushPendingNotifications(): Promise<void> {
    if (
      this.isStopped ||
      !this.runnerAvailable ||
      !this.initialized ||
      !this.daemonReadyResolved ||
      !this.paseo
    ) {
      return;
    }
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
    if (
      this.isStopped ||
      !this.runnerAvailable ||
      !this.initialized ||
      !this.daemonReadyResolved ||
      !this.paseo
    ) {
      return;
    }
    const item = this.state.pendingNotifications.find((n) => n.jobId === jobId);
    if (!item) return;

    try {
      const ref = this.paseo.agents.ref(item.agentId);
      if (item.delivery === "legacy-queue") {
        await ref.send(item.prompt, {
          messageId: item.messageId,
          activeTurnBehavior: "queue",
        });
      } else {
        if (typeof ref.notify !== "function") {
          // Fail closed on un-upgraded host without burning retry budget or downgrading to ref.send().
          if (!this.warnedNotifyUnsupported) {
            this.warnedNotifyUnsupported = true;
            console.warn(
              "[paseo-remote-exec] Paseo host does not support agents.ref(id).notify(); parking notifications until host is upgraded.",
            );
          }
          return;
        }
        await ref.notify(item.prompt, {
          messageId: item.messageId,
          ...(item.label ? { label: item.label } : {}),
          source: "paseo-remote-exec",
        });
      }
      await this.mutex.run(async () => {
        this.state.pendingNotifications = this.state.pendingNotifications.filter(
          (n) => n.jobId !== jobId,
        );
        await this.persistStateLocked();
      });
      this.notifyActivityListeners();
    } catch (err) {
      // Preserve pending notification untouched on shutdown / teardown or un-upgraded host
      if (this.isStopped || isNotifyUnsupportedError(err)) {
        if (!this.isStopped && !this.warnedNotifyUnsupported) {
          this.warnedNotifyUnsupported = true;
          console.warn(
            "[paseo-remote-exec] Paseo host rejected native agent notification; parking notifications until host is upgraded.",
          );
        }
        return;
      }

      if (isAgentNotFoundError(err) || isDeliveryUncertainReceiptError(err)) {
        await this.mutex.run(async () => {
          this.state.pendingNotifications = this.state.pendingNotifications.filter(
            (n) => n.jobId !== jobId,
          );
          await this.persistStateLocked();
        });
        this.notifyActivityListeners();
        return;
      }

      let dropped = false;
      await this.mutex.run(async () => {
        const target = this.state.pendingNotifications.find((n) => n.jobId === jobId);
        if (!target) return;
        target.attempts += 1;
        if (target.attempts >= MAX_NOTIFY_RETRIES) {
          this.state.pendingNotifications = this.state.pendingNotifications.filter(
            (n) => n.jobId !== jobId,
          );
          dropped = true;
        }
        await this.persistStateLocked();
      });
      if (dropped) this.notifyActivityListeners();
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
    if (this.driverPollTimer) {
      clearInterval(this.driverPollTimer);
      this.driverPollTimer = null;
    }
    if (this.changeTimer) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
    this.changeListeners.clear();
    this.activityListeners.clear();

    // Wake any in-flight short_wait callers with null so they never synchronously claim shutdown notifications
    for (const waiters of [...this.settlementWaiters.values()]) {
      for (const fn of [...waiters]) fn(null);
    }
    this.settlementWaiters.clear();

    // 1. Synchronously send SIGTERM only to legacy in-process ssh pgroups (NEVER kill detached drivers!)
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
    if (this.pendingDetachedSpawnByJob.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.pendingDetachedSpawnByJob.values()]),
        sleep(250),
      ]);
    }

    if (this.notifyTimer) {
      clearInterval(this.notifyTimer);
      this.notifyTimer = null;
    }
    if (this.driverPollTimer) {
      clearInterval(this.driverPollTimer);
      this.driverPollTimer = null;
    }
    if (this.changeTimer) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
    this.changeListeners.clear();
    this.activityListeners.clear();
    this.settingsUnsub?.();
    this.settingsUnsub = null;

    // 2. Inside StateMutex:
    //    - Detached-driver jobs (queued | syncing | running) SURVIVE reload untouched! Only promote
    //      short_wait -> background so the reloaded plugin delivers completion notifications.
    //    - Legacy in-process jobs fail cleanly with bounded remote kill & provisional quarantine.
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

      let stateMutated = false;
      for (const job of remaining) {
        if (job.waitMode === "short_wait") {
          job.waitMode = "background";
          stateMutated = true;
        }

        if (job.driverMode === "detached") {
          // If reload hit before the detached driver was spawned, re-queue so the next process dispatches it
          if (job.status === "syncing" && job.driverPid === null) {
            const hasMeta = Boolean(
              await readJsonIfExists<DetachedDriverMeta>(this.jobDriverMetaPath(job.jobId)).catch(
                () => null,
              ),
            );
            const hasExit = Boolean(
              await readJsonIfExists<DetachedDriverExit>(this.jobDriverExitPath(job.jobId)).catch(
                () => null,
              ),
            );
            if (!hasMeta && !hasExit) {
              job.status = "queued";
              job.slotId = null;
              job.startedAt = null;
              stateMutated = true;
            }
          }
          continue;
        }

        const wasRunning = job.status === "syncing" || job.status === "running";
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "interrupted_by_plugin_shutdown",
          quarantineReason: wasRunning ? "interrupted_by_plugin_shutdown" : undefined,
        });
        this.cleanupTransientJobFiles(job.jobId);
        stateMutated = true;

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
      if (stateMutated) {
        await this.persistStateLocked();
      }
    });

    // 3. Parallel fast remote kill (only for legacy in-process jobs!)
    if (activeLives.length > 0 || remoteKills.length > 0) {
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
    }

    this.liveExecutions.clear();
    this.settledSnapshots.clear();
    this.settlementWaiters.clear();
    await this.mutex.drain().catch(() => undefined);
    await this.lock.release();
  }
}
