import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  canonicalJson,
  isSafeGitRefInput,
  isTerminalJobStatus,
  type JobOwner,
  type JobStatus,
  type JobSyncSpec,
  type JobWatchEvent,
  MAX_HISTORY_JOBS,
  MAX_QUEUED_JOBS,
  MAX_SUBMIT_RECEIPTS,
  MAX_TERMINAL_LOG_TOTAL_BYTES,
  REMOTE_EXEC_PLUGIN_VERSION,
  REMOTE_EXEC_PROTOCOL_VERSION,
  type RemoteExecSettings,
  remoteExecSettingsSchema,
  type RemoteJobSnapshot,
  type RunnerErrorCode,
  type RunnerInfo,
  sanitizeRemoteUrl,
  SUBMIT_RECEIPT_TTL_MS,
  SUPERVISOR_PROTOCOL_VERSION,
} from "../shared/contracts.ts";
import { PatchStore } from "./patch-store.ts";
import { readDiskStats, readMachineAndCpuStats, readMemoryStats, ToolchainProber } from "./probe.ts";
import {
  checkProcessIdentity,
  getBootEpoch,
  isEnoent,
  isPathEqualOrInside,
  isPathOverlapping,
  isProcessGroupAlive,
  isSameLiveProcess,
  readJsonIfExists,
  RunnerLock,
  sleep,
  StateMutex,
  terminateProcessGroupUntilEsrch,
  writeJsonAtomic,
} from "./process-utils.ts";
import {
  materializeSupervisorScript,
  type SupervisorExitFile,
  type SupervisorLaunchSpec,
  type SupervisorStateFile,
} from "./supervisor-script.ts";

interface PersistedJob {
  jobId: string;
  submitId: string;
  requestFingerprint: string;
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
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  logBytes: number;
  logTruncated: boolean;
  logEvicted: boolean;
  launchToken: string | null;
  supervisorPid: number | null;
  supervisorStartTime: string | null;
}

interface PersistedSubmitReceipt {
  submitId: string;
  fenced: boolean;
  fingerprint: string | null;
  recordedAt: string;
  snapshot: RemoteJobSnapshot | null;
}

interface PersistedQuarantineRecord {
  resourceKey: string;
  slotId: number | null;
  path: string;
  jobId: string;
  bootEpoch: string | null;
  quarantinedAt: string;
}

interface PersistedRunnerState {
  version: 1;
  bootEpoch: string | null;
  activeJobs: PersistedJob[];
  historyJobs: PersistedJob[];
  receipts: PersistedSubmitReceipt[];
  quarantined: PersistedQuarantineRecord[];
}

export interface RunnerManagerOptions {
  stateDir: string;
  settings: PluginSettings<typeof remoteExecSettingsSchema>;
  teardownSignal: AbortSignal;
  now?: () => number;
  bootEpochProvider?: () => Promise<string | null>;
  lockRetryMs?: number;
  startingConvergenceMs?: number;
  watchPollMs?: number;
}

export class RunnerManager {
  readonly stateDir: string;
  readonly statePath: string;
  readonly jobsDir: string;
  readonly reposDir: string;
  readonly cacheDir: string;
  readonly mutex = new StateMutex();
  readonly patchStore: PatchStore;
  readonly prober = new ToolchainProber();
  readonly lock: RunnerLock;

  private readonly settingsHandle: PluginSettings<typeof remoteExecSettingsSchema>;
  private readonly teardownSignal: AbortSignal;
  private readonly now: () => number;
  private readonly bootEpochProvider: () => Promise<string | null>;
  private readonly lockRetryMs: number;
  private readonly startingConvergenceMs: number;
  private readonly watchPollMs: number;

  private state: PersistedRunnerState = {
    version: 1,
    bootEpoch: null,
    activeJobs: [],
    historyJobs: [],
    receipts: [],
    quarantined: [],
  };
  private realStateDir: string;
  private currentSettings: RemoteExecSettings = remoteExecSettingsSchema.parse({});
  private settingsHealthy = false;
  private settingsError: string | null = "Settings not yet loaded";
  private runnerAvailable = false;
  private supervisorScriptPath: string | null = null;
  private accepting = true;
  private settingsUnsub: (() => void) | null = null;

  private readonly pendingJobEnvs = new Map<string, Record<string, string>>();
  private readonly cancelRequestedJobs = new Set<string>();
  private readonly startingChildren = new Map<
    string,
    { pid: number | undefined; exited: boolean; spawnError: string | null }
  >();
  private readonly watchers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly watchListeners = new Set<(job: RemoteJobSnapshot) => void>();

  readonly startupPromise: Promise<void>;

  constructor(options: RunnerManagerOptions) {
    this.stateDir = options.stateDir;
    this.realStateDir = options.stateDir;
    this.statePath = path.join(this.stateDir, "state.json");
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.reposDir = path.join(this.stateDir, "repos");
    this.cacheDir = path.join(this.stateDir, "cache");
    this.settingsHandle = options.settings;
    this.teardownSignal = options.teardownSignal;
    this.now = options.now ?? Date.now;
    this.bootEpochProvider = options.bootEpochProvider ?? getBootEpoch;
    this.lockRetryMs = options.lockRetryMs ?? 3_000;
    this.startingConvergenceMs = options.startingConvergenceMs ?? 2_000;
    this.watchPollMs = options.watchPollMs ?? 150;
    this.lock = new RunnerLock(this.stateDir);
    this.patchStore = new PatchStore({
      stateDir: this.stateDir,
      mutex: this.mutex,
      getPinnedHashes: () => this.getPinnedPatchHashes(),
      now: this.now,
    });
    this.startupPromise = this.initialize();
  }

  get isRunnerAvailable(): boolean {
    return this.runnerAvailable;
  }

  private getPinnedPatchHashes(): ReadonlySet<string> {
    const pinned = new Set<string>();
    for (const job of this.state.activeJobs) {
      if (
        (job.status === "queued" || job.status === "starting" || job.status === "syncing") &&
        job.sync.mode === "git-patch" &&
        job.sync.patchSha256
      ) {
        pinned.add(job.sync.patchSha256);
      }
    }
    return pinned;
  }

  private async initialize(): Promise<void> {
    if (this.teardownSignal.aborted || !this.accepting) return;
    await mkdir(this.stateDir, { recursive: true });
    this.realStateDir = await realpath(this.stateDir).catch(() => this.stateDir);
    const acquired = await this.lock.acquire({
      retryMs: this.lockRetryMs,
      signal: this.teardownSignal,
    });
    if (!acquired || this.teardownSignal.aborted || !this.accepting) {
      this.runnerAvailable = false;
      this.settingsHealthy = false;
      this.settingsError = acquired
        ? "Runner is shutting down"
        : "Runner state directory is locked by another live process";
      return;
    }

    this.runnerAvailable = true;
    await Promise.all([
      mkdir(this.jobsDir, { recursive: true }),
      mkdir(this.reposDir, { recursive: true }),
      mkdir(this.cacheDir, { recursive: true }),
    ]);

    this.supervisorScriptPath = await materializeSupervisorScript(this.stateDir);
    await this.refreshSettings();
    if (this.teardownSignal.aborted || !this.accepting) return;

    this.settingsUnsub = this.settingsHandle.subscribe((next) => {
      if (this.teardownSignal.aborted || !this.accepting) return;
      this.applySettingsState(next);
      void this.mutex.run(() => this.drainQueueLocked()).catch(() => undefined);
    });

    await this.mutex.run(async () => {
      if (this.teardownSignal.aborted || !this.accepting) return;
      await this.reconcileOnStartupLocked();
    });
    if (this.teardownSignal.aborted || !this.accepting) return;
    await this.patchStore.initAndPrune();
    await this.mutex.run(async () => {
      if (this.teardownSignal.aborted || !this.accepting) return;
      await this.drainQueueLocked();
    });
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

  private async refreshSettings(): Promise<boolean> {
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

  private async persistStateLocked(): Promise<void> {
    this.pruneReceiptsLocked();
    await writeJsonAtomic(this.statePath, this.state);
  }

  private pruneReceiptsLocked(): void {
    const nowMs = this.now();
    this.state.receipts = this.state.receipts.filter((r) => {
      const ts = Date.parse(r.recordedAt);
      return !Number.isFinite(ts) || nowMs - ts <= SUBMIT_RECEIPT_TTL_MS;
    });
    if (this.state.receipts.length > MAX_SUBMIT_RECEIPTS) {
      this.state.receipts = this.state.receipts.slice(
        this.state.receipts.length - MAX_SUBMIT_RECEIPTS,
      );
    }
  }

  private jobDir(jobId: string): string {
    return path.join(this.jobsDir, jobId);
  }

  private toSnapshot(job: PersistedJob): RemoteJobSnapshot {
    let queuePosition: number | null = null;
    if (job.status === "queued") {
      const queuedList = this.state.activeJobs.filter((j) => j.status === "queued");
      const idx = queuedList.findIndex((j) => j.jobId === job.jobId);
      queuePosition = idx >= 0 ? idx + 1 : null;
    }
    const startMs = job.startedAt ? Date.parse(job.startedAt) : null;
    const endMs = job.finishedAt ? Date.parse(job.finishedAt) : null;
    let durationMs = 0;
    if (startMs !== null && Number.isFinite(startMs)) {
      const refEnd = endMs !== null && Number.isFinite(endMs) ? endMs : this.now();
      durationMs = Math.max(0, Math.floor(refEnd - startMs));
    }
    return {
      jobId: job.jobId,
      submitId: job.submitId,
      name: job.name,
      command: job.command,
      syncMode: job.sync.mode,
      repoKey: job.repoKey,
      repoName: job.repoName,
      cwd: job.cwd,
      slotId: job.slotId,
      status: job.status,
      queuePosition,
      owner: job.owner,
      enqueuedAt: job.enqueuedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs,
      exitCode: job.exitCode,
      signal: job.signal,
      error: job.error,
      logBytes: job.logBytes,
      logTruncated: job.logTruncated,
      logEvicted: job.logEvicted,
    };
  }

  private emitJobUpdate(job: RemoteJobSnapshot): void {
    for (const listener of this.watchListeners) {
      try {
        listener(job);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private addQuarantineLocked(job: PersistedJob, targetPath: string): void {
    const exists = this.state.quarantined.some(
      (q) => q.resourceKey === job.resourceKey && q.slotId === job.slotId && q.path === targetPath,
    );
    if (exists) return;
    this.state.quarantined.push({
      resourceKey: job.resourceKey,
      slotId: job.slotId,
      path: targetPath,
      jobId: job.jobId,
      bootEpoch: this.state.bootEpoch,
      quarantinedAt: new Date(this.now()).toISOString(),
    });
  }

  private quarantineTargetPath(job: PersistedJob): string {
    if (job.sync.mode === "none") return job.cwd ?? job.resourceKey;
    return path.join(this.reposDir, job.repoKey!, "worktrees", `slot-${job.slotId ?? 0}`);
  }

  private finalizeJobLocked(
    job: PersistedJob,
    outcome: {
      status: "succeeded" | "failed" | "timed_out" | "canceled";
      exitCode?: number | null;
      signal?: string | null;
      error?: string | null;
      logBytes?: number;
      logTruncated?: boolean;
      startedAt?: string | null;
      finishedAt?: string;
      quarantine?: boolean;
    },
  ): RemoteJobSnapshot {
    this.stopWatcher(job.jobId);
    this.pendingJobEnvs.delete(job.jobId);
    this.cancelRequestedJobs.delete(job.jobId);
    this.startingChildren.delete(job.jobId);

    job.status = outcome.status;
    if (outcome.exitCode !== undefined) job.exitCode = outcome.exitCode;
    if (outcome.signal !== undefined) job.signal = outcome.signal;
    if (outcome.error !== undefined) job.error = outcome.error;
    if (outcome.logBytes !== undefined) job.logBytes = outcome.logBytes;
    if (outcome.logTruncated !== undefined) job.logTruncated = outcome.logTruncated;
    if (outcome.startedAt !== undefined && !job.startedAt) job.startedAt = outcome.startedAt;
    job.finishedAt = outcome.finishedAt ?? new Date(this.now()).toISOString();

    if (outcome.quarantine) {
      this.addQuarantineLocked(job, this.quarantineTargetPath(job));
    }

    this.state.activeJobs = this.state.activeJobs.filter((j) => j.jobId !== job.jobId);
    this.state.historyJobs.unshift(job);
    const snapshot = this.toSnapshot(job);

    // Upsert terminal receipt atomically in the same state.json write
    const existingIdx = this.state.receipts.findIndex((r) => r.submitId === job.submitId);
    const receipt: PersistedSubmitReceipt = {
      submitId: job.submitId,
      fenced: false,
      fingerprint: job.requestFingerprint,
      recordedAt: job.finishedAt,
      snapshot,
    };
    if (existingIdx >= 0) this.state.receipts[existingIdx] = receipt;
    else this.state.receipts.push(receipt);

    // Bound historyJobs to MAX_HISTORY_JOBS
    if (this.state.historyJobs.length > MAX_HISTORY_JOBS) {
      const removed = this.state.historyJobs.splice(MAX_HISTORY_JOBS);
      for (const old of removed) {
        void rm(this.jobDir(old.jobId), { recursive: true, force: true }).catch(() => undefined);
      }
    }

    this.pruneReceiptsLocked();
    return snapshot;
  }

  private async reconcileOnStartupLocked(): Promise<void> {
    const currentBootEpoch = await this.bootEpochProvider();
    const persisted = await readJsonIfExists<PersistedRunnerState>(this.statePath).catch(() => null);
    if (persisted && persisted.version === 1) {
      this.state = {
        version: 1,
        bootEpoch: currentBootEpoch,
        activeJobs: Array.isArray(persisted.activeJobs) ? persisted.activeJobs : [],
        historyJobs: Array.isArray(persisted.historyJobs) ? persisted.historyJobs : [],
        receipts: Array.isArray(persisted.receipts) ? persisted.receipts : [],
        quarantined: Array.isArray(persisted.quarantined) ? persisted.quarantined : [],
      };
    } else {
      this.state.bootEpoch = currentBootEpoch;
    }

    // Auto-clear quarantined entries ONLY when OS boot epoch positively proves a host reboot
    if (currentBootEpoch !== null) {
      this.state.quarantined = this.state.quarantined.filter(
        (rec) => rec.bootEpoch === null || rec.bootEpoch === currentBootEpoch,
      );
    }

    const toReconcile = [...this.state.activeJobs];
    for (const job of toReconcile) {
      if (job.status === "queued") {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "runner_restarted_before_execution",
        });
        continue;
      }
      await this.reconcileRunningJobLocked(job);
    }

    await this.enforceTerminalLogBudgetLocked();
    await this.cleanupOrphanJobDirsLocked();
    await this.persistStateLocked();
  }

  private async reconcileRunningJobLocked(
    job: PersistedJob,
    options?: { supervisorAlreadyExited?: boolean },
  ): Promise<void> {
    const dir = this.jobDir(job.jobId);
    const exitPath = path.join(dir, "exit.json");
    const supPath = path.join(dir, "supervisor.json");
    const launchPath = path.join(dir, "launch.json");
    const claimedPath = path.join(dir, "launch.claimed");
    const cancelPath = path.join(dir, "cancel");

    const applyExitIfPresent = async (): Promise<boolean> => {
      const exitFile = await readJsonIfExists<SupervisorExitFile>(exitPath).catch(() => null);
      if (!exitFile) return false;
      if (
        exitFile.supervisorProtocolVersion !== SUPERVISOR_PROTOCOL_VERSION ||
        exitFile.launchToken !== job.launchToken
      ) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "ownership_lost: unrecognized or mismatched supervisor exit file",
          quarantine: true,
        });
        return true;
      }
      this.finalizeJobLocked(job, {
        status: exitFile.status,
        exitCode: exitFile.exitCode,
        signal: exitFile.signal,
        error: exitFile.error,
        logBytes: exitFile.logBytes,
        logTruncated: exitFile.logTruncated,
        startedAt: exitFile.startedAt,
        finishedAt: exitFile.finishedAt,
        quarantine: exitFile.ownershipUncertain,
      });
      return true;
    };

    const handleSupervisorFile = async (sup: SupervisorStateFile): Promise<void> => {
      if (
        sup.supervisorProtocolVersion !== SUPERVISOR_PROTOCOL_VERSION ||
        sup.launchToken !== job.launchToken
      ) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "ownership_lost: unrecognized or mismatched supervisor state file",
          quarantine: true,
        });
        return;
      }
      job.supervisorPid = sup.supervisorPid;
      job.supervisorStartTime = sup.supervisorStartTime;
      job.status = sup.phase;

      const supIdentity = await checkProcessIdentity(sup.supervisorPid, sup.supervisorStartTime);
      if (supIdentity === "same") {
        // Re-attach live supervisor; if cancel sentinel exists, immediately send SIGTERM
        const hasCancel = await stat(cancelPath).then(() => true, () => false);
        if (hasCancel) {
          try {
            process.kill(sup.supervisorPid, "SIGTERM");
          } catch {
            // ignore
          }
        }
        this.startWatcher(job.jobId);
        return;
      }
      if (supIdentity === "unknown") {
        // PID is alive but startTime could not be verified: fail closed & quarantine rather than assuming dead
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "ownership_lost: cannot verify live supervisor identity",
          quarantine: true,
        });
        return;
      }

      // Supervisor exited — re-check exit.json once in case it finished right before check
      if (await applyExitIfPresent()) return;

      if (sup.phaseSpawnPending) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "ownership_lost: supervisor died mid-spawn before recording childPgid",
          quarantine: true,
        });
        return;
      }

      if (sup.childPgid !== null) {
        // Strict positive-proof PID check: signal -childPgid ONLY if childStartTime proves exact process
        const positivelySameChild =
          sup.childStartTime !== null &&
          (await isSameLiveProcess(sup.childPgid, sup.childStartTime));
        if (positivelySameChild) {
          const dead = await terminateProcessGroupUntilEsrch(sup.childPgid);
          this.finalizeJobLocked(job, {
            status: "failed",
            error: dead ? "supervisor_crashed" : "ownership_lost: process group did not reach ESRCH",
            quarantine: !dead,
          });
        } else {
          // NEVER signal -childPgid without positive proof; probe ESRCH only!
          const stillAlive = isProcessGroupAlive(sup.childPgid);
          this.finalizeJobLocked(job, {
            status: "failed",
            error: stillAlive
              ? "ownership_lost: cannot prove childPgid identity; quarantined"
              : "supervisor_crashed",
            quarantine: stillAlive,
          });
        }
        return;
      }

      this.finalizeJobLocked(job, {
        status: "failed",
        error: "supervisor_crashed",
      });
    };

    // Step 1: exit.json
    if (await applyExitIfPresent()) return;

    // Step 2: supervisor.json
    const sup = await readJsonIfExists<SupervisorStateFile>(supPath).catch(() => null);
    if (sup) {
      await handleSupervisorFile(sup);
      return;
    }

    // Step 3: starting with neither exit.json nor supervisor.json -> Dekker cancel barrier first!
    await mkdir(dir, { recursive: true }).catch(() => undefined);
    await writeFile(cancelPath, "canceled-on-recovery\n", { mode: 0o600 }).catch(() => undefined);

    try {
      await unlink(launchPath);
      // Unlink succeeded => supervisor never claimed launch.json => provably zero child spawned!
      const wasCanceled = this.cancelRequestedJobs.has(job.jobId);
      this.finalizeJobLocked(job, {
        status: wasCanceled ? "canceled" : "failed",
        error: wasCanceled
          ? null
          : options?.supervisorAlreadyExited
            ? "supervisor_exited_before_start"
            : "runner_crashed_before_start",
      });
      return;
    } catch (err) {
      if (!isEnoent(err)) {
        this.finalizeJobLocked(job, {
          status: "failed",
          error: "ownership_lost: failed to cancel launch.json",
          quarantine: true,
        });
        return;
      }
    }

    // ENOENT => supervisor already claimed launch.json; converge briefly for exit.json or supervisor.json
    // If we already observed the spawned supervisor process exit, check once without stalling mutex.
    if (options?.supervisorAlreadyExited) {
      if (await applyExitIfPresent()) return;
      const appearedSup = await readJsonIfExists<SupervisorStateFile>(supPath).catch(() => null);
      if (appearedSup) {
        await handleSupervisorFile(appearedSup);
        return;
      }
    } else {
      const deadline = this.now() + this.startingConvergenceMs;
      while (this.now() < deadline) {
        if (await applyExitIfPresent()) return;
        const appearedSup = await readJsonIfExists<SupervisorStateFile>(supPath).catch(() => null);
        if (appearedSup) {
          await handleSupervisorFile(appearedSup);
          return;
        }
        await sleep(100);
      }
    }

    await unlink(claimedPath).catch(() => undefined);
    this.finalizeJobLocked(job, {
      status: "failed",
      error: "ownership_lost: supervisor claimed launch.json without converging",
      quarantine: true,
    });
  }

  private async drainQueueLocked(): Promise<void> {
    if (!this.runnerAvailable || !this.accepting || !this.supervisorScriptPath) return;

    // First fail any queued sync:"none" job whose target cwd became quarantined
    const quarantinedCwds = new Set(
      this.state.quarantined.filter((q) => q.slotId === null).map((q) => q.resourceKey),
    );
    let mutated = false;
    const queuedUpdates: RemoteJobSnapshot[] = [];

    for (const job of [...this.state.activeJobs]) {
      if (job.status === "queued" && job.sync.mode === "none" && quarantinedCwds.has(job.resourceKey)) {
        const snap = this.finalizeJobLocked(job, {
          status: "failed",
          error: "cwd_quarantined: target directory was quarantined by an earlier job",
        });
        queuedUpdates.push(snap);
        mutated = true;
      }
    }

    const activeNonQueued = () => this.state.activeJobs.filter((j) => j.status !== "queued");
    const activeCountForResource = (key: string) =>
      this.state.activeJobs.filter((j) => j.status !== "queued" && j.resourceKey === key).length;

    while (activeNonQueued().length < this.currentSettings.maxHostConcurrency) {
      const candidate = this.state.activeJobs.find((job) => {
        if (job.status !== "queued") return false;
        const cap = job.sync.mode === "none" ? 1 : this.currentSettings.maxRepoConcurrency;
        return activeCountForResource(job.resourceKey) < cap;
      });
      if (!candidate) break;

      await this.dispatchJobLocked(candidate);
      queuedUpdates.push(this.toSnapshot(candidate));
      mutated = true;
    }

    if (mutated) {
      await this.persistStateLocked();
      for (const snap of queuedUpdates) this.emitJobUpdate(snap);
      // Also notify remaining queued jobs whose queuePosition shifted
      for (const job of this.state.activeJobs) {
        if (job.status === "queued") this.emitJobUpdate(this.toSnapshot(job));
      }
    }
  }

  private allocateSlotLocked(repoKey: string): number {
    const busy = new Set<number>();
    for (const job of this.state.activeJobs) {
      if (job.repoKey === repoKey && job.slotId !== null) busy.add(job.slotId);
    }
    for (const q of this.state.quarantined) {
      if (q.resourceKey === `repo:${repoKey}` && q.slotId !== null) busy.add(q.slotId);
    }
    let slot = 0;
    while (busy.has(slot)) slot++;
    return slot;
  }

  private async dispatchJobLocked(job: PersistedJob): Promise<void> {
    const dir = this.jobDir(job.jobId);
    await mkdir(dir, { recursive: true });

    const launchToken = randomUUID();
    const slotId = job.sync.mode === "none" ? null : this.allocateSlotLocked(job.repoKey!);
    job.launchToken = launchToken;
    job.slotId = slotId;
    job.status = "starting";
    job.startedAt = new Date(this.now()).toISOString();

    const jobEnv = this.pendingJobEnvs.get(job.jobId) ?? {};
    this.pendingJobEnvs.delete(job.jobId);

    const launchSpec: SupervisorLaunchSpec = {
      supervisorProtocolVersion: SUPERVISOR_PROTOCOL_VERSION,
      launchToken,
      jobId: job.jobId,
      stateDir: this.stateDir,
      jobDir: dir,
      command: job.command,
      timeoutSeconds: job.timeoutSeconds,
      sync:
        job.sync.mode === "none"
          ? { mode: "none", cwd: job.cwd! }
          : job.sync.mode === "git-patch"
            ? {
                mode: "git-patch",
                cloneUrl: job.cloneUrl!,
                remoteUrlSanitized: job.sync.remoteUrl,
                repoKey: job.repoKey!,
                repoName: job.repoName!,
                objectFormat: job.sync.objectFormat,
                baseSha: job.sync.baseSha,
                fetchRef: job.sync.fetchRef ?? null,
                subdir: job.sync.subdir || ".",
                slotId: slotId!,
                patchPath: job.sync.patchSha256
                  ? this.patchStore.patchPath(job.sync.patchSha256)
                  : null,
              }
            : {
                mode: "branch",
                cloneUrl: job.cloneUrl!,
                remoteUrlSanitized: job.sync.remoteUrl,
                repoKey: job.repoKey!,
                repoName: job.repoName!,
                objectFormat: job.sync.objectFormat ?? "sha1",
                ref: job.sync.ref,
                subdir: job.sync.subdir || ".",
                slotId: slotId!,
              },
      settingsEnv: { ...this.currentSettings.env },
      jobEnv,
    };

    // Pre-spawn reservation: write launch.json + persist state.json ("starting") BEFORE spawn!
    await writeJsonAtomic(path.join(dir, "launch.json"), launchSpec, 0o600);
    await this.persistStateLocked();

    const spawnEnv = process.versions.electron
      ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      : process.env;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, [this.supervisorScriptPath!, dir], {
        detached: true,
        stdio: "ignore",
        env: spawnEnv,
      });
    } catch (err) {
      await unlink(path.join(dir, "launch.json")).catch(() => undefined);
      const snap = this.finalizeJobLocked(job, {
        status: "failed",
        error: `supervisor_spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      await this.persistStateLocked();
      this.emitJobUpdate(snap);
      return;
    }

    const tracked = { pid: child.pid, exited: false, spawnError: null as string | null };
    this.startingChildren.set(job.jobId, tracked);

    child.on("error", (err) => {
      tracked.exited = true;
      tracked.spawnError = err instanceof Error ? err.message : String(err);
      void this.reconcileStartingExit(job.jobId, tracked.spawnError);
    });
    child.on("exit", () => {
      tracked.exited = true;
      void this.reconcileStartingExit(job.jobId, null);
    });

    child.unref();
    this.startWatcher(job.jobId);
  }

  private async reconcileStartingExit(jobId: string, spawnError: string | null): Promise<void> {
    if (this.teardownSignal.aborted) return;
    let needDrain = false;
    await this.mutex.run(async () => {
      const job = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (!job) {
        this.startingChildren.delete(jobId);
        return;
      }

      if (spawnError) {
        await unlink(path.join(this.jobDir(jobId), "launch.json")).catch(() => undefined);
        const snap = this.finalizeJobLocked(job, {
          status: "failed",
          error: `supervisor_spawn_failed: ${spawnError}`,
        });
        await this.persistStateLocked();
        this.emitJobUpdate(snap);
        needDrain = true;
        return;
      }

      await this.reconcileRunningJobLocked(job, { supervisorAlreadyExited: true });
      const finalJob = this.state.historyJobs.find((j) => j.jobId === jobId);
      if (finalJob) {
        await this.enforceTerminalLogBudgetLocked();
        await this.enforceRepoCacheBudgetLocked();
        await this.enforceBuildCacheBudgetLocked();
        await this.persistStateLocked();
        this.emitJobUpdate(this.toSnapshot(finalJob));
        needDrain = true;
      }
    });

    if (needDrain && !this.teardownSignal.aborted) {
      await this.mutex.run(async () => {
        await this.patchStore.pruneUnpinnedLocked();
        await this.drainQueueLocked();
      });
    }
  }

  private startWatcher(jobId: string): void {
    if (this.teardownSignal.aborted || !this.accepting) return;
    if (this.watchers.has(jobId)) return;
    let polling = false;
    const timer = setInterval(() => {
      if (polling || this.teardownSignal.aborted) return;
      polling = true;
      void this.pollJobProgress(jobId)
        .finally(() => {
          polling = false;
        })
        .catch(() => undefined);
    }, this.watchPollMs);
    timer.unref?.();
    this.watchers.set(jobId, timer);
  }

  private stopWatcher(jobId: string): void {
    const timer = this.watchers.get(jobId);
    if (timer) {
      clearInterval(timer);
      this.watchers.delete(jobId);
    }
  }

  private async pollJobProgress(jobId: string): Promise<void> {
    if (this.teardownSignal.aborted) return;
    const dir = this.jobDir(jobId);
    const exitFile = await readJsonIfExists<SupervisorExitFile>(path.join(dir, "exit.json")).catch(
      () => null,
    );
    const supFile = exitFile
      ? null
      : await readJsonIfExists<SupervisorStateFile>(path.join(dir, "supervisor.json")).catch(
          () => null,
        );

    let needDrain = false;
    await this.mutex.run(async () => {
      const job = this.state.activeJobs.find((j) => j.jobId === jobId);
      if (!job) {
        this.stopWatcher(jobId);
        return;
      }

      if (exitFile && exitFile.launchToken === job.launchToken) {
        const snap = this.finalizeJobLocked(job, {
          status: exitFile.status,
          exitCode: exitFile.exitCode,
          signal: exitFile.signal,
          error: exitFile.error,
          logBytes: exitFile.logBytes,
          logTruncated: exitFile.logTruncated,
          startedAt: exitFile.startedAt,
          finishedAt: exitFile.finishedAt,
          quarantine: exitFile.ownershipUncertain,
        });
        await this.enforceTerminalLogBudgetLocked();
        await this.enforceRepoCacheBudgetLocked();
        await this.enforceBuildCacheBudgetLocked();
        await this.persistStateLocked();
        this.emitJobUpdate(snap);
        needDrain = true;
        return;
      }

      if (supFile && supFile.launchToken === job.launchToken) {
        let changed = false;
        if (job.supervisorPid !== supFile.supervisorPid) {
          job.supervisorPid = supFile.supervisorPid;
          job.supervisorStartTime = supFile.supervisorStartTime;
          changed = true;
        }
        if (job.status !== supFile.phase && !isTerminalJobStatus(job.status)) {
          job.status = supFile.phase;
          changed = true;
        }
        // If kill arrived during starting before supervisor.json existed, send SIGTERM now!
        if (
          this.cancelRequestedJobs.has(jobId) &&
          (await isSameLiveProcess(supFile.supervisorPid, supFile.supervisorStartTime))
        ) {
          try {
            process.kill(supFile.supervisorPid, "SIGTERM");
          } catch {
            // ignore
          }
        }
        if (changed) {
          await this.persistStateLocked();
          this.emitJobUpdate(this.toSnapshot(job));
        }

        // Detect dead or recycled supervisor mid-run without exit.json
        // (never declare dead on "unknown" transient ps error while PID is alive)
        const identity = await checkProcessIdentity(supFile.supervisorPid, supFile.supervisorStartTime);
        if (identity === "dead" || identity === "different") {
          await this.reconcileRunningJobLocked(job, { supervisorAlreadyExited: true });
          await this.persistStateLocked();
          const finalJob = this.state.historyJobs.find((j) => j.jobId === jobId);
          if (finalJob) this.emitJobUpdate(this.toSnapshot(finalJob));
          needDrain = true;
        }
      } else if (this.startingChildren.get(jobId)?.exited) {
        const tracked = this.startingChildren.get(jobId);
        if (tracked?.spawnError) {
          await unlink(path.join(dir, "launch.json")).catch(() => undefined);
          const snap = this.finalizeJobLocked(job, {
            status: "failed",
            error: `supervisor_spawn_failed: ${tracked.spawnError}`,
          });
          await this.persistStateLocked();
          this.emitJobUpdate(snap);
          needDrain = true;
        } else {
          await this.reconcileRunningJobLocked(job, { supervisorAlreadyExited: true });
          await this.persistStateLocked();
          const finalJob = this.state.historyJobs.find((j) => j.jobId === jobId);
          if (finalJob) this.emitJobUpdate(this.toSnapshot(finalJob));
          needDrain = true;
        }
      }
    });

    if (needDrain) {
      await this.mutex.run(async () => {
        await this.patchStore.pruneUnpinnedLocked();
        await this.drainQueueLocked();
      });
    }
  }

  private async enforceTerminalLogBudgetLocked(): Promise<void> {
    let total = 0;
    const entries: Array<{ job: PersistedJob; logPath: string; size: number }> = [];
    // historyJobs is newest-first; scan oldest-first for eviction
    for (let i = this.state.historyJobs.length - 1; i >= 0; i--) {
      const job = this.state.historyJobs[i]!;
      if (job.logEvicted) continue;
      const lp = path.join(this.jobDir(job.jobId), "output.log");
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

  private async enforceRepoCacheBudgetLocked(): Promise<void> {
    const entries = await readdir(this.reposDir, { withFileTypes: true }).catch(() => []);
    const repos: Array<{ key: string; dir: string; lastUsedMs: number }> = [];
    const activeRepoKeys = new Set(
      this.state.activeJobs.map((j) => j.repoKey).filter((k): k is string => k !== null),
    );
    const quarantinedRepoKeys = new Set(
      this.state.quarantined
        .filter((q) => q.resourceKey.startsWith("repo:"))
        .map((q) => q.resourceKey.slice("repo:".length)),
    );

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const key = entry.name;
      const dir = path.join(this.reposDir, key);
      const meta = await readJsonIfExists<{ lastFetchedAt?: string }>(path.join(dir, "meta.json")).catch(
        () => null,
      );
      const st = await stat(dir).catch(() => null);
      const lastUsedMs =
        meta?.lastFetchedAt && Number.isFinite(Date.parse(meta.lastFetchedAt))
          ? Date.parse(meta.lastFetchedAt)
          : (st?.mtimeMs ?? 0);
      repos.push({ key, dir, lastUsedMs });
    }

    if (repos.length <= this.currentSettings.maxRepoCacheRepos) return;
    repos.sort((a, b) => a.lastUsedMs - b.lastUsedMs);

    let remaining = repos.length;
    for (const repo of repos) {
      if (remaining <= this.currentSettings.maxRepoCacheRepos) break;
      if (activeRepoKeys.has(repo.key) || quarantinedRepoKeys.has(repo.key)) continue;
      await rm(repo.dir, { recursive: true, force: true }).catch(() => undefined);
      remaining--;
    }
  }

  private async enforceBuildCacheBudgetLocked(): Promise<void> {
    if (this.state.activeJobs.length > 0) return;
    const total = await dirSizeBounded(this.cacheDir, this.currentSettings.maxCacheBytes + 1);
    if (total <= this.currentSettings.maxCacheBytes) return;
    for (const sub of ["gocache", "golangci-lint", "gomodcache"]) {
      await rm(path.join(this.cacheDir, sub), { recursive: true, force: true }).catch(
        () => undefined,
      );
      await mkdir(path.join(this.cacheDir, sub), { recursive: true }).catch(() => undefined);
    }
  }

  private async listCachedRepos(): Promise<RunnerInfo["cachedRepos"]> {
    const entries = await readdir(this.reposDir, { withFileTypes: true }).catch(() => []);
    const out: RunnerInfo["cachedRepos"] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.reposDir, entry.name);
      const meta = await readJsonIfExists<{
        repoKey?: string;
        repoName?: string;
        objectFormat?: "sha1" | "sha256";
        remoteUrlSanitized?: string;
        lastFetchedAt?: string | null;
      }>(path.join(dir, "meta.json")).catch(() => null);
      if (!meta?.repoKey) continue;
      const wtEntries = await readdir(path.join(dir, "worktrees"), { withFileTypes: true }).catch(
        () => [],
      );
      const slots = wtEntries.filter((e) => e.isDirectory() && e.name.startsWith("slot-")).length;
      out.push({
        repoKey: meta.repoKey,
        repoName: meta.repoName ?? entry.name,
        objectFormat: meta.objectFormat === "sha256" ? "sha256" : "sha1",
        remoteUrlSanitized: meta.remoteUrlSanitized ?? "",
        lastFetchedAt: meta.lastFetchedAt ?? null,
        worktreeSlots: slots,
      });
    }
    return out;
  }

  // ==================== Public RPC Handlers ====================

  async getRunnerInfo(input: { refreshToolchains?: boolean }): Promise<
    { ok: true; info: RunnerInfo } | { ok: false; code: RunnerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (this.runnerAvailable) {
      await this.refreshSettings();
    }
    const [{ machine, cpu }, memory, disk, tc, cachedRepos] = await Promise.all([
      Promise.resolve(readMachineAndCpuStats()),
      readMemoryStats(),
      readDiskStats(this.stateDir),
      this.prober.getToolchains(this.currentSettings.extraToolchains, {
        refresh: input.refreshToolchains,
      }),
      this.listCachedRepos(),
    ]);

    const { running, queued, quarantined } = await this.mutex.run(() => {
      const snaps = this.state.activeJobs.map((j) => this.toSnapshot(j));
      return {
        running: snaps.filter((s) => s.status !== "queued"),
        queued: snaps.filter((s) => s.status === "queued"),
        quarantined: this.state.quarantined.map((q) => ({
          resourceKey: q.resourceKey,
          slotId: q.slotId,
          path: q.path,
          jobId: q.jobId,
          quarantinedAt: q.quarantinedAt,
        })),
      };
    });

    return {
      ok: true,
      info: {
        protocolVersion: REMOTE_EXEC_PROTOCOL_VERSION,
        pluginVersion: REMOTE_EXEC_PLUGIN_VERSION,
        runnerStatus: this.runnerAvailable ? "ready" : "unavailable",
        settingsStatus: this.settingsHealthy ? "ready" : "invalid",
        settingsError: this.settingsError,
        machine,
        cpu,
        memory,
        disk,
        toolchains: tc.toolchains,
        toolchainsProbedAt: tc.probedAt,
        toolchainsProbing: tc.probing,
        limits: {
          maxHostConcurrency: this.currentSettings.maxHostConcurrency,
          maxRepoConcurrency: this.currentSettings.maxRepoConcurrency,
          runningCount: running.length,
          queuedCount: queued.length,
        },
        occupancy: { running, queued },
        cachedRepos,
        quarantinedResources: quarantined,
      },
    };
  }

  async patchHas(input: { sha256: string }) {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false as const, code: "runner_unavailable" as const, message: this.settingsError ?? "Runner is unavailable" };
    }
    return this.patchStore.has(input.sha256);
  }

  async patchUploadChunk(frame: Uint8Array) {
    await this.startupPromise;
    if (!this.runnerAvailable || !this.accepting) {
      return { ok: false as const, code: "runner_unavailable" as const, message: this.settingsError ?? "Runner is unavailable" };
    }
    if (!(await this.refreshSettings())) {
      return {
        ok: false as const,
        code: "invalid_settings" as const,
        message: `Runner settings are invalid: ${this.settingsError ?? "unknown error"}`,
      };
    }
    return this.patchStore.uploadChunk(frame);
  }

  async submitJob(input: {
    submitId: string;
    name: string;
    command: string;
    sync: JobSyncSpec;
    env?: Record<string, string>;
    timeoutSeconds?: number;
    owner: JobOwner;
  }): Promise<{ ok: true; job: RemoteJobSnapshot } | { ok: false; code: RunnerErrorCode; message: string }> {
    await this.startupPromise;
    if (!this.runnerAvailable || !this.accepting) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }

    const envDigest = createHash("sha256")
      .update(canonicalJson(input.env ?? {}))
      .digest("hex");
    const fingerprint = createHash("sha256")
      .update(
        canonicalJson({
          name: input.name,
          command: input.command,
          sync: input.sync,
          timeoutSeconds: input.timeoutSeconds ?? null,
          envDigest,
        }),
      )
      .digest("hex");

    return this.mutex.run(async () => {
      if (!this.runnerAvailable || !this.accepting) {
        return { ok: false, code: "runner_unavailable", message: "Runner is unavailable" };
      }

      this.pruneReceiptsLocked();

      // 1. Check submitId idempotency & fencing BEFORE settings validation
      const activeMatch = this.state.activeJobs.find((j) => j.submitId === input.submitId);
      if (activeMatch) {
        if (activeMatch.requestFingerprint !== fingerprint) {
          return {
            ok: false,
            code: "idempotency_conflict",
            message: `submitId ${input.submitId} already exists with different parameters`,
          };
        }
        return { ok: true, job: this.toSnapshot(activeMatch) };
      }

      const historyMatch = this.state.historyJobs.find((j) => j.submitId === input.submitId);
      if (historyMatch) {
        if (historyMatch.requestFingerprint !== fingerprint) {
          return {
            ok: false,
            code: "idempotency_conflict",
            message: `submitId ${input.submitId} already exists with different parameters`,
          };
        }
        return { ok: true, job: this.toSnapshot(historyMatch) };
      }

      const receiptMatch = this.state.receipts.find((r) => r.submitId === input.submitId);
      if (receiptMatch) {
        if (receiptMatch.fenced) {
          return {
            ok: false,
            code: "submit_fenced",
            message: `submitId ${input.submitId} was fenced before enqueue; retry with a new submitId`,
          };
        }
        if (receiptMatch.fingerprint !== fingerprint) {
          return {
            ok: false,
            code: "idempotency_conflict",
            message: `submitId ${input.submitId} already completed with different parameters`,
          };
        }
        if (receiptMatch.snapshot) {
          return { ok: true, job: receiptMatch.snapshot };
        }
      }

      // 2. Validate settings fail-closed
      if (!(await this.refreshSettings())) {
        return {
          ok: false,
          code: "invalid_settings",
          message: `Runner settings are invalid: ${this.settingsError ?? "unknown error"}`,
        };
      }

      // 3. Queue capacity check
      const queuedCount = this.state.activeJobs.filter((j) => j.status === "queued").length;
      if (queuedCount >= MAX_QUEUED_JOBS) {
        return {
          ok: false,
          code: "queue_full",
          message: `Runner queue is full (max ${MAX_QUEUED_JOBS} queued jobs)`,
        };
      }

      // 4. Resolve & freeze resource identity BEFORE queuing
      let cloneUrl: string | null = null;
      let repoKey: string | null = null;
      let repoName: string | null = null;
      let resourceKey: string;
      let resolvedCwd: string | null = null;
      let normalizedSync: JobSyncSpec = input.sync;

      if (input.sync.mode === "none") {
        let realCwd: string;
        try {
          realCwd = await realpath(input.sync.cwd);
          const st = await stat(realCwd);
          if (!st.isDirectory()) {
            return { ok: false, code: "cwd_not_found", message: `Not a directory: ${input.sync.cwd}` };
          }
        } catch {
          return { ok: false, code: "cwd_not_found", message: `Directory not found: ${input.sync.cwd}` };
        }
        if (isPathOverlapping(realCwd, this.realStateDir)) {
          return {
            ok: false,
            code: "cwd_not_allowed",
            message: `sync="none" cwd cannot overlap runner state directory (${this.realStateDir})`,
          };
        }
        if (this.currentSettings.allowedCwdRoots.length > 0) {
          let allowed = false;
          for (const root of this.currentSettings.allowedCwdRoots) {
            const realRoot = await realpath(root).catch(() => null);
            if (realRoot && isPathEqualOrInside(realCwd, realRoot)) {
              allowed = true;
              break;
            }
          }
          if (!allowed) {
            return {
              ok: false,
              code: "cwd_not_allowed",
              message: `cwd "${realCwd}" is outside runner allowedCwdRoots`,
            };
          }
        }
        resourceKey = `cwd:${realCwd}`;
        if (this.state.quarantined.some((q) => q.resourceKey === resourceKey && q.slotId === null)) {
          return {
            ok: false,
            code: "cwd_quarantined",
            message: `Directory "${realCwd}" is quarantined due to an unverified prior job; clear via runner.clear-quarantine or reboot`,
          };
        }
        resolvedCwd = realCwd;
        normalizedSync = { mode: "none", cwd: realCwd };
      } else {
        if (input.sync.mode === "branch" && !isSafeGitRefInput(input.sync.ref)) {
          return { ok: false, code: "invalid_input", message: `Invalid git ref: ${input.sync.ref}` };
        }
        if (input.sync.mode === "git-patch" && input.sync.fetchRef && !isSafeGitRefInput(input.sync.fetchRef)) {
          return {
            ok: false,
            code: "invalid_input",
            message: `Invalid fetchRef: ${input.sync.fetchRef}`,
          };
        }
        const sanitizedRemote = sanitizeRemoteUrl(input.sync.remoteUrl);
        let rewritten = sanitizedRemote;
        for (const rule of this.currentSettings.gitUrlRewrites) {
          if (rewritten.startsWith(rule.prefix)) {
            rewritten = rule.replacement + rewritten.slice(rule.prefix.length);
            break;
          }
        }
        const objectFormat =
          input.sync.mode === "git-patch" ? input.sync.objectFormat : (input.sync.objectFormat ?? "sha1");
        cloneUrl = rewritten;
        repoKey = createHash("sha256")
          .update(`${objectFormat}:${sanitizeRemoteUrl(rewritten)}`)
          .digest("hex")
          .slice(0, 16);
        repoName = input.sync.repoName;
        resourceKey = `repo:${repoKey}`;
        normalizedSync =
          input.sync.mode === "git-patch"
            ? { ...input.sync, remoteUrl: sanitizedRemote }
            : { ...input.sync, remoteUrl: sanitizedRemote };

        if (input.sync.mode === "git-patch" && input.sync.patchSha256) {
          const exists = await this.patchStore.existsLocked(input.sync.patchSha256);
          if (!exists) {
            return {
              ok: false,
              code: "patch_missing",
              message: `Patch ${input.sync.patchSha256} is not present in runner cache`,
            };
          }
        }
      }

      const timeoutSeconds = Math.min(
        this.currentSettings.maxTimeoutSeconds,
        Math.max(1, input.timeoutSeconds ?? this.currentSettings.defaultTimeoutSeconds),
      );
      const jobId = `rjob_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const job: PersistedJob = {
        jobId,
        submitId: input.submitId,
        requestFingerprint: fingerprint,
        name: input.name,
        command: input.command,
        sync: normalizedSync,
        cloneUrl,
        repoKey,
        repoName,
        resourceKey,
        cwd: resolvedCwd,
        slotId: null,
        timeoutSeconds,
        status: "queued",
        owner: input.owner,
        enqueuedAt: new Date(this.now()).toISOString(),
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        signal: null,
        error: null,
        logBytes: 0,
        logTruncated: false,
        logEvicted: false,
        launchToken: null,
        supervisorPid: null,
        supervisorStartTime: null,
      };

      this.state.activeJobs.push(job);
      if (input.env && Object.keys(input.env).length > 0) {
        this.pendingJobEnvs.set(jobId, { ...input.env });
      }
      await this.persistStateLocked();
      const queuedSnap = this.toSnapshot(job);
      this.emitJobUpdate(queuedSnap);

      await this.drainQueueLocked();
      const updated =
        this.state.activeJobs.find((j) => j.jobId === jobId) ??
        this.state.historyJobs.find((j) => j.jobId === jobId) ??
        job;
      return { ok: true, job: this.toSnapshot(updated) };
    });
  }

  async fenceSubmit(input: { submitId: string }): Promise<
    { ok: true; fenced: boolean; job: RemoteJobSnapshot | null } | { ok: false; code: RunnerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }
    return this.mutex.run(async () => {
      if (!this.runnerAvailable) {
        return { ok: false, code: "runner_unavailable", message: "Runner is unavailable" };
      }
      this.pruneReceiptsLocked();

      const active = this.state.activeJobs.find((j) => j.submitId === input.submitId);
      if (active) return { ok: true, fenced: false, job: this.toSnapshot(active) };

      const history = this.state.historyJobs.find((j) => j.submitId === input.submitId);
      if (history) return { ok: true, fenced: false, job: this.toSnapshot(history) };

      const existing = this.state.receipts.find((r) => r.submitId === input.submitId);
      if (existing) {
        if (existing.fenced) return { ok: true, fenced: true, job: null };
        return { ok: true, fenced: false, job: existing.snapshot };
      }

      this.state.receipts.push({
        submitId: input.submitId,
        fenced: true,
        fingerprint: null,
        recordedAt: new Date(this.now()).toISOString(),
        snapshot: null,
      });
      await this.persistStateLocked();
      return { ok: true, fenced: true, job: null };
    });
  }

  async getJobStatus(input: {
    jobId?: string;
    submitId?: string;
    includeRecent?: boolean;
    limit?: number;
  }): Promise<{ ok: true; jobs: RemoteJobSnapshot[] } | { ok: false; code: RunnerErrorCode; message: string }> {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }
    return this.mutex.run(() => {
      this.pruneReceiptsLocked();
      if (input.jobId) {
        const active = this.state.activeJobs.find((j) => j.jobId === input.jobId);
        if (active) return { ok: true, jobs: [this.toSnapshot(active)] };
        const hist = this.state.historyJobs.find((j) => j.jobId === input.jobId);
        if (hist) return { ok: true, jobs: [this.toSnapshot(hist)] };
        const rec = this.state.receipts.find((r) => !r.fenced && r.snapshot?.jobId === input.jobId);
        return { ok: true, jobs: rec?.snapshot ? [rec.snapshot] : [] };
      }
      if (input.submitId) {
        const active = this.state.activeJobs.find((j) => j.submitId === input.submitId);
        if (active) return { ok: true, jobs: [this.toSnapshot(active)] };
        const hist = this.state.historyJobs.find((j) => j.submitId === input.submitId);
        if (hist) return { ok: true, jobs: [this.toSnapshot(hist)] };
        const rec = this.state.receipts.find((r) => !r.fenced && r.submitId === input.submitId);
        return { ok: true, jobs: rec?.snapshot ? [rec.snapshot] : [] };
      }

      const limit = input.limit ?? 20;
      const results = this.state.activeJobs.map((j) => this.toSnapshot(j));
      if (input.includeRecent) {
        for (const hist of this.state.historyJobs) {
          if (results.length >= limit) break;
          results.push(this.toSnapshot(hist));
        }
      }
      return { ok: true, jobs: results.slice(0, limit) };
    });
  }

  async getJobLogs(input: {
    jobId: string;
    tail?: boolean;
    maxBytes?: number;
    offset?: number;
  }): Promise<
    | {
        ok: true;
        job: RemoteJobSnapshot;
        content: string;
        offset: number;
        totalBytes: number;
        truncated: boolean;
      }
    | { ok: false; code: RunnerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }
    const job = await this.mutex.run(() => {
      const found =
        this.state.activeJobs.find((j) => j.jobId === input.jobId) ??
        this.state.historyJobs.find((j) => j.jobId === input.jobId);
      if (found) return this.toSnapshot(found);
      const rec = this.state.receipts.find((r) => !r.fenced && r.snapshot?.jobId === input.jobId);
      return rec?.snapshot ?? null;
    });
    if (!job) {
      return { ok: false, code: "job_not_found", message: `Unknown job: ${input.jobId}` };
    }
    if (job.logEvicted) {
      return {
        ok: true,
        job,
        content: "",
        offset: 0,
        totalBytes: job.logBytes,
        truncated: true,
      };
    }

    const logPath = path.join(this.jobDir(input.jobId), "output.log");
    const st = await stat(logPath).catch(() => null);
    if (!st?.isFile()) {
      return { ok: true, job, content: "", offset: 0, totalBytes: 0, truncated: false };
    }
    const totalBytes = st.size;
    const maxBytes = Math.min(51200, Math.max(256, input.maxBytes ?? 16384));
    const useTail = input.offset === undefined ? (input.tail ?? true) : false;
    const readOffset = useTail
      ? Math.max(0, totalBytes - maxBytes)
      : Math.min(totalBytes, Math.max(0, input.offset ?? 0));
    const readLen = Math.min(maxBytes, Math.max(0, totalBytes - readOffset));

    if (readLen === 0) {
      return {
        ok: true,
        job,
        content: "",
        offset: readOffset,
        totalBytes,
        truncated: job.logTruncated,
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

  async killJob(input: { jobId: string }): Promise<
    { ok: true; job: RemoteJobSnapshot } | { ok: false; code: RunnerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }

    return this.mutex.run(async () => {
      const hist = this.state.historyJobs.find((j) => j.jobId === input.jobId);
      if (hist) return { ok: true, job: this.toSnapshot(hist) };
      const rec = this.state.receipts.find((r) => !r.fenced && r.snapshot?.jobId === input.jobId);
      if (rec?.snapshot) return { ok: true, job: rec.snapshot };

      const job = this.state.activeJobs.find((j) => j.jobId === input.jobId);
      if (!job) {
        return { ok: false, code: "job_not_found", message: `Unknown job: ${input.jobId}` };
      }

      if (job.status === "queued") {
        const snap = this.finalizeJobLocked(job, { status: "canceled" });
        await this.persistStateLocked();
        this.emitJobUpdate(snap);
        await this.patchStore.pruneUnpinnedLocked();
        await this.drainQueueLocked();
        return { ok: true, job: snap };
      }

      // Strict Dekker order for starting / syncing / running:
      // 1. Write cancel sentinel FIRST
      const dir = this.jobDir(job.jobId);
      await mkdir(dir, { recursive: true }).catch(() => undefined);
      await writeFile(path.join(dir, "cancel"), "canceled\n", { mode: 0o600 }).catch(() => undefined);
      this.cancelRequestedJobs.add(job.jobId);

      // 2. If starting, attempt unlink(launch.json); success proves supervisor never claimed it!
      if (job.status === "starting") {
        try {
          await unlink(path.join(dir, "launch.json"));
          const snap = this.finalizeJobLocked(job, { status: "canceled" });
          await this.persistStateLocked();
          this.emitJobUpdate(snap);
          await this.patchStore.pruneUnpinnedLocked();
          await this.drainQueueLocked();
          return { ok: true, job: snap };
        } catch (err) {
          if (!isEnoent(err)) {
            // Fall through to supervisor signal path
          }
        }
      }

      // 3. Read supervisor.json if needed, verify start time, and send SIGTERM
      const sup = await readJsonIfExists<SupervisorStateFile>(path.join(dir, "supervisor.json")).catch(
        () => null,
      );
      const pid = sup?.supervisorPid ?? job.supervisorPid;
      const startTime = sup?.supervisorStartTime ?? job.supervisorStartTime;
      if (pid && (await isSameLiveProcess(pid, startTime))) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // ignore
        }
      } else if (!sup && job.status === "starting") {
        // Never send SIGTERM to tracked.pid before supervisor.json exists; the <jobDir>/cancel
        // Dekker barrier and cancelRequestedJobs watcher handle live starting supervisors cleanly.
        const tracked = this.startingChildren.get(job.jobId);
        if (tracked?.exited) {
          await this.reconcileRunningJobLocked(job, { supervisorAlreadyExited: true });
          const finalJob = this.state.historyJobs.find((j) => j.jobId === job.jobId);
          if (finalJob) {
            await this.persistStateLocked();
            const snap = this.toSnapshot(finalJob);
            this.emitJobUpdate(snap);
            await this.patchStore.pruneUnpinnedLocked();
            await this.drainQueueLocked();
            return { ok: true, job: snap };
          }
        }
      }

      return { ok: true, job: this.toSnapshot(job) };
    });
  }

  async clearQuarantine(input: { resourceKey?: string }): Promise<
    { ok: true; cleared: number; remaining: number } | { ok: false; code: RunnerErrorCode; message: string }
  > {
    await this.startupPromise;
    if (!this.runnerAvailable) {
      return { ok: false, code: "runner_unavailable", message: this.settingsError ?? "Runner is unavailable" };
    }
    return this.mutex.run(async () => {
      const before = this.state.quarantined.length;
      if (input.resourceKey) {
        this.state.quarantined = this.state.quarantined.filter(
          (q) => q.resourceKey !== input.resourceKey,
        );
      } else {
        this.state.quarantined = [];
      }
      const cleared = before - this.state.quarantined.length;
      if (cleared > 0) await this.persistStateLocked();
      return { ok: true, cleared, remaining: this.state.quarantined.length };
    });
  }

  /**
   * Long-lived native-Promise subscription handler for `job.watch`.
   * Stays open until `signal` aborts, or rejects with `runner_unavailable` if runner failed closed.
   */
  watchJobs(
    input: { jobIds?: string[] },
    context: { push(event: JobWatchEvent): Promise<void>; signal: AbortSignal },
  ): Promise<void> {
    const filterIds = input.jobIds && input.jobIds.length > 0 ? new Set(input.jobIds) : null;

    return new Promise<void>((resolve, reject) => {
      let listener: ((job: RemoteJobSnapshot) => void) | null = null;
      let finished = false;

      const finish = (err?: Error) => {
        if (finished) return;
        finished = true;
        if (listener) {
          this.watchListeners.delete(listener);
          listener = null;
        }
        context.signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => finish();
      if (context.signal.aborted) {
        finish();
        return;
      }
      context.signal.addEventListener("abort", onAbort, { once: true });

      void (async () => {
        try {
          await this.startupPromise;
          if (finished || context.signal.aborted) return;
          if (!this.runnerAvailable) {
            finish(new Error("runner_unavailable"));
            return;
          }

          const buffered: RemoteJobSnapshot[] = [];
          let snapshotSent = false;
          let pushChain = Promise.resolve();

          const enqueuePush = (event: JobWatchEvent) => {
            pushChain = pushChain
              .then(async () => {
                if (finished || context.signal.aborted) return;
                await context.push(event);
              })
              .catch(() => undefined);
          };

          // Register live listener BEFORE capturing snapshot so zero updates can be lost
          listener = (job) => {
            if (filterIds && !filterIds.has(job.jobId)) return;
            if (!snapshotSent) {
              buffered.push(job);
            } else {
              enqueuePush({ type: "job.updated", job });
            }
          };
          this.watchListeners.add(listener);

          const snapshotJobs = await this.mutex.run(() => {
            const list: RemoteJobSnapshot[] = [];
            const seen = new Set<string>();
            for (const job of this.state.activeJobs) {
              if (!filterIds || filterIds.has(job.jobId)) {
                list.push(this.toSnapshot(job));
                seen.add(job.jobId);
              }
            }
            if (filterIds) {
              for (const job of this.state.historyJobs) {
                if (filterIds.has(job.jobId) && !seen.has(job.jobId)) {
                  list.push(this.toSnapshot(job));
                  seen.add(job.jobId);
                }
              }
              for (const rec of this.state.receipts) {
                if (!rec.fenced && rec.snapshot && filterIds.has(rec.snapshot.jobId) && !seen.has(rec.snapshot.jobId)) {
                  list.push(rec.snapshot);
                  seen.add(rec.snapshot.jobId);
                }
              }
            }
            return list;
          });

          if (finished || context.signal.aborted) return;
          snapshotSent = true;
          enqueuePush({ type: "snapshot", jobs: snapshotJobs });
          for (const pending of buffered.splice(0)) {
            enqueuePush({ type: "job.updated", job: pending });
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  /**
   * Deterministic cleanup order:
   * 1. Stop accepting new mutations
   * 2. Drain StateMutex
   * 3. Stop watchers and settings subscription
   * 4. Release runner.lock (only if instanceId matches)
   */
  async dispose(): Promise<void> {
    this.accepting = false;
    await this.startupPromise.catch(() => undefined);
    await this.mutex.drain().catch(() => undefined);
    this.settingsUnsub?.();
    this.settingsUnsub = null;
    for (const timer of this.watchers.values()) clearInterval(timer);
    this.watchers.clear();
    this.watchListeners.clear();
    this.startingChildren.clear();
    await this.lock.release();
  }
}

async function dirSizeBounded(dirPath: string, stopAboveBytes: number): Promise<number> {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0 && total < stopAboveBytes) {
    const current = stack.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (total >= stopAboveBytes) break;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const st = await stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
  }
  return total;
}
