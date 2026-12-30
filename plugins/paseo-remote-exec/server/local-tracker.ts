import path from "node:path";
import {
  isTerminalJobStatus,
  REMOTE_EXEC_PLUGIN_ID,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import {
  HostClientPool,
  MAX_WATCH_LEASES,
  RouteBudgetError,
  type RpcSubscriptionHandle,
  type SchedulerPaseoApi,
} from "./host-pool.ts";
import { readJsonIfExists, StateMutex, writeJsonAtomic } from "./process-utils.ts";

export const MAX_TRACKED_JOBS = 100;
const CONVERGENCE_POLL_MS = 10_000;
const MAX_UNREACHABLE_TTL_MS = 24 * 60 * 60 * 1_000;
const OFFLINE_BACKOFF_STEPS_MS = [10_000, 30_000, 60_000] as const;
const MAX_NOTIFY_RETRIES = 5;
const MAX_OVERFLOW_CONCURRENCY = 2;

export type TrackedJobState = "submitting" | "tracking" | "pending_notify";

export interface FrozenNotification {
  messageId: string;
  activeTurnBehavior: "queue";
  text: string;
  kind: "terminal" | "not_submitted" | "outcome_unknown" | "lost_on_remote" | "unreachable_expired";
  attempts: number;
}

export interface TrackedJobEntry {
  submitId: string;
  jobId: string | null;
  serverId: string;
  hostLabel: string;
  agentId: string;
  name: string;
  state: TrackedJobState;
  waitMode: "short_wait" | "background";
  submittedAt: string;
  lastCheckedAt: string | null;
  lastKnownStatus: string | null;
  notification: FrozenNotification | null;
}

interface PersistedTrackedJobs {
  version: 1;
  entries: TrackedJobEntry[];
}

interface HostWatchSlot {
  serverId: string;
  releasePool: () => void;
  subscription: RpcSubscriptionHandle | null;
  pollTimer: ReturnType<typeof setInterval> | null;
}

interface HostHealthState {
  consecutiveFailures: number;
  nextRetryAtMs: number;
}

function isShutdownNotificationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /Agent message delivery is closed/i.test(msg) ||
    /Agent manager is shutting down/i.test(msg) ||
    /Paseo API is disposed/i.test(msg) ||
    /Client is closed|Not connected|WebSocket is closed|Channel closed/i.test(msg)
  );
}

function isAgentNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Agent not found/i.test(msg);
}

function isDeliveryUncertainReceiptError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err ? String(err.code) : "";
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "agent_request_key_conflict" ||
    code === "agent_request_outcome_unknown" ||
    /agent_request_key_conflict|agent_request_outcome_unknown/i.test(msg)
  );
}

function formatTerminalNotification(
  entry: TrackedJobEntry,
  job: RemoteJobSnapshot,
  tailLog: string,
): string {
  const lines = [
    `<remote-job-notification host="${entry.hostLabel}" serverId="${entry.serverId}" jobId="${job.jobId}" submitId="${job.submitId}" status="${job.status}">`,
    `Job "${entry.name}" (${job.jobId}) on ${entry.hostLabel} finished with status=${job.status}${job.exitCode !== null ? `, exitCode=${job.exitCode}` : ""}${job.signal ? `, signal=${job.signal}` : ""}, duration=${job.durationMs}ms.`,
  ];
  if (job.error) lines.push(`Error: ${job.error}`);
  if (tailLog.trim()) {
    lines.push("Tail output:");
    lines.push(tailLog.trimEnd());
  }
  lines.push(
    `Use remote_job({ host: "${entry.serverId}", jobId: "${job.jobId}", action: "logs" }) for full logs.`,
    "</remote-job-notification>",
  );
  return lines.join("\n");
}

function formatSyntheticNotification(
  entry: TrackedJobEntry,
  kind: "not_submitted" | "outcome_unknown" | "lost_on_remote" | "unreachable_expired",
  detail: string,
): string {
  return [
    `<remote-job-notification host="${entry.hostLabel}" serverId="${entry.serverId}"${entry.jobId ? ` jobId="${entry.jobId}"` : ""} submitId="${entry.submitId}" status="${kind}">`,
    `Job "${entry.name}" (submitId=${entry.submitId}) on ${entry.hostLabel}: ${detail}`,
    `Use remote_job({ host: "${entry.serverId}", submitId: "${entry.submitId}", action: "status" }) to inspect if needed.`,
    "</remote-job-notification>",
  ].join("\n");
}

export interface LocalJobTrackerOptions {
  stateDir: string;
  paseo: SchedulerPaseoApi;
  pool: HostClientPool;
  teardownSignal: AbortSignal;
  daemonReady?: Promise<void>;
  isStateLockHeld: () => boolean;
  waitForLockReady: () => Promise<void>;
  now?: () => number;
  convergencePollMs?: number;
}

export class LocalJobTracker {
  readonly filePath: string;
  private readonly paseo: SchedulerPaseoApi;
  private readonly pool: HostClientPool;
  private readonly teardownSignal: AbortSignal;
  private readonly daemonReady: Promise<void>;
  private readonly isStateLockHeld: () => boolean;
  private readonly waitForLockReady: () => Promise<void>;
  private readonly now: () => number;
  private readonly convergencePollMs: number;

  private readonly mutex = new StateMutex();
  private entries: TrackedJobEntry[] = [];
  private readonly watchSlots = new Map<string, HostWatchSlot>();
  private readonly inFlightWatch = new Set<string>();
  private readonly hostHealth = new Map<string, HostHealthState>();
  private readonly settlementWaiters = new Map<
    string,
    Set<(job: RemoteJobSnapshot) => void>
  >();
  private readonly settledSnapshots = new Map<string, RemoteJobSnapshot>();
  private readonly notifyingIds = new Set<string>();

  private overflowCursor = 0;
  private overflowTimer: ReturnType<typeof setInterval> | null = null;
  private hostsUnsub: (() => void) | null = null;
  private daemonReadyResolved = false;
  private started = false;
  private disposed = false;

  readonly readyPromise: Promise<void>;

  private get isDisposed(): boolean {
    return this.disposed || this.teardownSignal.aborted;
  }

  constructor(options: LocalJobTrackerOptions) {
    this.filePath = path.join(options.stateDir, "tracked-jobs.json");
    this.paseo = options.paseo;
    this.pool = options.pool;
    this.teardownSignal = options.teardownSignal;
    this.daemonReady = options.daemonReady ?? Promise.resolve();
    this.isStateLockHeld = options.isStateLockHeld;
    this.waitForLockReady = options.waitForLockReady;
    this.now = options.now ?? Date.now;
    this.convergencePollMs = options.convergencePollMs ?? CONVERGENCE_POLL_MS;
    this.readyPromise = this.start();
  }

  private async start(): Promise<void> {
    await this.waitForLockReady();
    if (this.isDisposed || !this.isStateLockHeld()) return;

    const loaded = await readJsonIfExists<PersistedTrackedJobs>(this.filePath).catch(() => null);
    if (loaded && loaded.version === 1 && Array.isArray(loaded.entries)) {
      this.entries = loaded.entries.map((e) => ({
        ...e,
        // Any short_wait entry surviving a restart lost its synchronous tool caller -> promote to background
        waitMode: e.waitMode === "short_wait" ? "background" : e.waitMode,
      }));
      await this.persistLocked();
    }

    if (this.isDisposed) return;
    this.started = true;

    // Wait for daemonReady before delivering any persisted or newly-settled notifications
    void this.daemonReady.then(() => {
      if (this.isDisposed) return;
      this.daemonReadyResolved = true;
      void this.flushPendingNotifications();
    });

    // Subscribe to host online transitions so cold-boot reconciliation fires immediately when hosts connect
    if (this.isDisposed) return;
    try {
      const obs = this.paseo.hosts.observe?.();
      if (obs && typeof obs.subscribe === "function") {
        obs.subscribe({
          snapshot: (snap) => {
            for (const h of snap.hosts ?? []) {
              if (h.status === "online" && h.serverId) {
                this.onHostOnline(h.serverId);
              }
            }
          },
          update: (msg) => {
            if (msg.type === "hosts.changed") {
              for (const h of msg.payload.directory.hosts ?? []) {
                if (h.status === "online" && h.serverId) {
                  this.onHostOnline(h.serverId);
                }
              }
            }
          },
        });
        this.hostsUnsub = () => {
          void obs.release?.().catch(() => undefined);
        };
      }
    } catch {
      // Optional observation; periodic convergence poll still reconciles
    }

    if (this.isDisposed) return;
    this.overflowTimer = setInterval(() => {
      if (this.isDisposed) return;
      void this.rebalanceAndPollOverflow();
      void this.flushPendingNotifications();
    }, this.convergencePollMs);
    this.overflowTimer.unref?.();

    await this.rebalanceAndPollOverflow();
  }

  private onHostOnline(serverId: string): void {
    if (this.isDisposed) return;
    this.hostHealth.delete(serverId);
    if (this.entries.some((e) => e.serverId === serverId && e.state !== "pending_notify")) {
      void this.reconcileHost(serverId);
    }
  }

  private async persistLocked(): Promise<void> {
    if (this.disposed || !this.isStateLockHeld()) return;
    const payload: PersistedTrackedJobs = { version: 1, entries: this.entries };
    await writeJsonAtomic(this.filePath, payload);
  }

  async beginSubmit(input: {
    submitId: string;
    serverId: string;
    hostLabel: string;
    agentId: string;
    name: string;
    waitMode: "short_wait" | "background";
  }): Promise<void> {
    await this.readyPromise;
    if (!this.isStateLockHeld()) {
      throw new Error("Local remote-exec state lock is unavailable");
    }
    await this.mutex.run(async () => {
      if (this.entries.length >= MAX_TRACKED_JOBS) {
        throw new Error(
          `Tracked remote jobs limit reached (${MAX_TRACKED_JOBS}). Wait for existing jobs or set notifyOnCompletion: false.`,
        );
      }
      this.entries.push({
        submitId: input.submitId,
        jobId: null,
        serverId: input.serverId,
        hostLabel: input.hostLabel,
        agentId: input.agentId,
        name: input.name,
        state: "submitting",
        waitMode: input.waitMode,
        submittedAt: new Date(this.now()).toISOString(),
        lastCheckedAt: null,
        lastKnownStatus: null,
        notification: null,
      });
      await this.persistLocked();
    });
  }

  async markRejected(submitId: string): Promise<void> {
    await this.mutex.run(async () => {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.submitId !== submitId);
      if (this.entries.length !== before) await this.persistLocked();
    });
    this.settledSnapshots.delete(submitId);
    this.settlementWaiters.delete(submitId);
  }

  async markSubmitted(submitId: string, job: RemoteJobSnapshot): Promise<void> {
    let serverId: string | null = null;
    await this.mutex.run(async () => {
      const entry = this.entries.find((e) => e.submitId === submitId);
      if (!entry) return;
      entry.jobId = job.jobId;
      entry.lastKnownStatus = job.status;
      entry.lastCheckedAt = new Date(this.now()).toISOString();
      if (!isTerminalJobStatus(job.status)) {
        entry.state = "tracking";
      }
      serverId = entry.serverId;
      await this.persistLocked();
    });

    if (isTerminalJobStatus(job.status)) {
      await this.handleObservedJob(submitId, job);
      return;
    }

    if (serverId) {
      void this.ensureWatchOrSchedule(serverId);
      // Immediate post-submit confirmation closes the fast-completion race before watch registration!
      void this.confirmJobOnce(serverId, job.jobId, submitId);
    }
  }

  async reconcileSubmitting(
    submitId: string,
    options: { synchronousCaller: boolean },
  ): Promise<
    | { outcome: "attached"; job: RemoteJobSnapshot }
    | { outcome: "fenced" }
    | { outcome: "still_unknown" }
  > {
    const entry = this.entries.find((e) => e.submitId === submitId);
    if (!entry) return { outcome: "still_unknown" };

    try {
      const res = await this.pool.withEphemeralClient(
        entry.serverId,
        this.now() + 8_000,
        async (client, remainingMs) => {
          return (await client.plugins.invokeRpc(
            REMOTE_EXEC_PLUGIN_ID,
            "job.fence",
            { submitId },
            { timeout: Math.min(5_000, remainingMs) },
          )) as
            | { ok: true; fenced: boolean; job: RemoteJobSnapshot | null }
            | { ok: false; code: string; message: string };
        },
      );

      if (!res.ok) return { outcome: "still_unknown" };

      if (!res.fenced && res.job) {
        await this.markSubmitted(submitId, res.job);
        return { outcome: "attached", job: res.job };
      }

      if (res.fenced) {
        if (options.synchronousCaller) {
          // Synchronous remote_run caller reports failure directly; suppress duplicate async notification!
          await this.markRejected(submitId);
        } else {
          await this.transitionToSyntheticNotification(
            submitId,
            "not_submitted",
            "Submission was fenced on runner before enqueue; safe to retry with a new submitId.",
          );
        }
        return { outcome: "fenced" };
      }
    } catch {
      // Host unreachable — keep in submitting for background/online reconciliation
    }

    return { outcome: "still_unknown" };
  }

  async waitForShortSettlement(
    submitId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<RemoteJobSnapshot | null> {
    const existing = this.settledSnapshots.get(submitId);
    if (existing) return existing;
    if (waitMs <= 0 || signal?.aborted) return null;

    return new Promise<RemoteJobSnapshot | null>((resolve) => {
      let done = false;
      const finish = (snap: RemoteJobSnapshot | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.settlementWaiters.get(submitId);
        set?.delete(onSettled);
        if (set && set.size === 0) this.settlementWaiters.delete(submitId);
        resolve(snap);
      };
      const onSettled = (snap: RemoteJobSnapshot) => finish(snap);
      const onAbort = () => finish(null);

      let set = this.settlementWaiters.get(submitId);
      if (!set) {
        set = new Set();
        this.settlementWaiters.set(submitId, set);
      }
      set.add(onSettled);
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();

      const raced = this.settledSnapshots.get(submitId);
      if (raced) finish(raced);
    });
  }

  async claimSynchronously(submitId: string): Promise<void> {
    await this.mutex.run(async () => {
      this.entries = this.entries.filter((e) => e.submitId !== submitId);
      await this.persistLocked();
    });
    this.settledSnapshots.delete(submitId);
    this.settlementWaiters.delete(submitId);
    void this.rebalanceAndPollOverflow();
  }

  async promoteToBackground(submitId: string): Promise<void> {
    let settledSnap: RemoteJobSnapshot | null = null;
    await this.mutex.run(async () => {
      const entry = this.entries.find((e) => e.submitId === submitId);
      if (!entry) return;
      entry.waitMode = "background";
      settledSnap = this.settledSnapshots.get(submitId) ?? null;
      await this.persistLocked();
    });
    if (settledSnap) {
      await this.prepareTerminalNotification(submitId, settledSnap);
    }
  }

  private async confirmJobOnce(serverId: string, jobId: string, submitId: string): Promise<void> {
    if (this.isDisposed) return;
    try {
      const res = await this.pool.withEphemeralClient(
        serverId,
        this.now() + 6_000,
        async (client, remainingMs) => {
          return (await client.plugins.invokeRpc(
            REMOTE_EXEC_PLUGIN_ID,
            "job.status",
            { jobId },
            { timeout: Math.min(5_000, remainingMs) },
          )) as { ok: true; jobs: RemoteJobSnapshot[] } | { ok: false };
        },
      );
      if (res.ok && res.jobs[0]) {
        await this.handleObservedJob(submitId, res.jobs[0]);
      }
    } catch {
      // Convergence poll / watch will retry
    }
  }

  private async handleObservedJob(submitIdOrJobId: string, job: RemoteJobSnapshot): Promise<void> {
    if (this.isDisposed) return;
    let matchedSubmitId: string | null = null;
    let shouldNotify = false;

    await this.mutex.run(async () => {
      const entry = this.entries.find(
        (e) =>
          e.submitId === job.submitId ||
          e.submitId === submitIdOrJobId ||
          (e.jobId !== null && e.jobId === job.jobId),
      );
      if (!entry) return;
      const changed = entry.jobId !== job.jobId || entry.lastKnownStatus !== job.status;
      entry.jobId = job.jobId;
      entry.lastKnownStatus = job.status;
      entry.lastCheckedAt = new Date(this.now()).toISOString();
      matchedSubmitId = entry.submitId;
      if (isTerminalJobStatus(job.status) && entry.state !== "pending_notify") {
        if (entry.waitMode === "background") {
          shouldNotify = true;
        }
      }
      if (changed) await this.persistLocked();
    });

    if (!matchedSubmitId || !isTerminalJobStatus(job.status)) return;

    this.settledSnapshots.set(matchedSubmitId, job);
    const waiters = this.settlementWaiters.get(matchedSubmitId);
    if (waiters) {
      for (const fn of [...waiters]) fn(job);
    }

    if (shouldNotify) {
      await this.prepareTerminalNotification(matchedSubmitId, job);
    }
  }

  private async prepareTerminalNotification(submitId: string, job: RemoteJobSnapshot): Promise<void> {
    const entry = this.entries.find((e) => e.submitId === submitId);
    if (!entry || entry.state === "pending_notify") return;

    // Best-effort tail log <= 4 KiB
    let tailLog = "";
    if (!job.logEvicted) {
      try {
        const res = await this.pool.withEphemeralClient(
          entry.serverId,
          this.now() + 5_000,
          async (client, remainingMs) => {
            return (await client.plugins.invokeRpc(
              REMOTE_EXEC_PLUGIN_ID,
              "job.logs",
              { jobId: job.jobId, tail: true, maxBytes: 4096 },
              { timeout: Math.min(4_000, remainingMs) },
            )) as { ok: true; content: string } | { ok: false };
          },
        );
        if (res.ok) tailLog = res.content;
      } catch {
        // Proceed without tail log
      }
    }

    await this.mutex.run(async () => {
      const target = this.entries.find((e) => e.submitId === submitId);
      if (!target || target.state === "pending_notify" || target.waitMode !== "background") return;
      const messageId = `remote-exec:notify:${target.serverId}:${job.jobId}`;
      target.state = "pending_notify";
      target.notification = {
        messageId,
        activeTurnBehavior: "queue",
        text: formatTerminalNotification(target, job, tailLog),
        kind: "terminal",
        attempts: 0,
      };
      await this.persistLocked();
    });

    this.settledSnapshots.delete(submitId);
    void this.rebalanceAndPollOverflow();
    void this.flushPendingNotifications();
  }

  private async transitionToSyntheticNotification(
    submitId: string,
    kind: "not_submitted" | "outcome_unknown" | "lost_on_remote" | "unreachable_expired",
    detail: string,
  ): Promise<void> {
    await this.mutex.run(async () => {
      const target = this.entries.find((e) => e.submitId === submitId);
      if (!target || target.state === "pending_notify") return;
      target.state = "pending_notify";
      target.notification = {
        messageId: `remote-exec:notify:${target.serverId}:${target.jobId ?? target.submitId}`,
        activeTurnBehavior: "queue",
        text: formatSyntheticNotification(target, kind, detail),
        kind,
        attempts: 0,
      };
      await this.persistLocked();
    });
    void this.rebalanceAndPollOverflow();
    void this.flushPendingNotifications();
  }

  private async flushPendingNotifications(): Promise<void> {
    if (this.isDisposed || !this.daemonReadyResolved || !this.started) return;

    const pending = this.entries.filter(
      (e) => e.state === "pending_notify" && e.notification !== null,
    );

    for (const entry of pending) {
      if (this.isDisposed) return;
      if (this.notifyingIds.has(entry.submitId)) continue;
      this.notifyingIds.add(entry.submitId);
      void this.deliverOneNotification(entry.submitId)
        .finally(() => {
          this.notifyingIds.delete(entry.submitId);
        })
        .catch(() => undefined);
    }
  }

  private async deliverOneNotification(submitId: string): Promise<void> {
    const snapshotEntry = this.entries.find((e) => e.submitId === submitId);
    if (!snapshotEntry?.notification || this.isDisposed || !this.daemonReadyResolved) {
      return;
    }

    const { agentId, notification } = snapshotEntry;
    try {
      await this.paseo.agents.ref(agentId).send(notification.text, {
        activeTurnBehavior: "queue",
        messageId: notification.messageId,
      });
      // Accepted into durable queue!
      await this.mutex.run(async () => {
        this.entries = this.entries.filter((e) => e.submitId !== submitId);
        await this.persistLocked();
      });
    } catch (err) {
      // Shutdown / plugin teardown interruption -> preserve pending_notify UNTOUCHED!
      if (this.teardownSignal.aborted || isShutdownNotificationError(err)) {
        return;
      }

      if (isAgentNotFoundError(err)) {
        console.warn(`[paseo-remote-exec] Target agent ${agentId} gone; dropping notification for ${submitId}`);
        await this.mutex.run(async () => {
          this.entries = this.entries.filter((e) => e.submitId !== submitId);
          await this.persistLocked();
        });
        return;
      }

      if (isDeliveryUncertainReceiptError(err)) {
        console.warn(
          `[paseo-remote-exec] Delivery uncertain for ${submitId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        await this.mutex.run(async () => {
          this.entries = this.entries.filter((e) => e.submitId !== submitId);
          await this.persistLocked();
        });
        return;
      }

      // Transient transport error -> increment attempt, retry next tick up to MAX_NOTIFY_RETRIES
      await this.mutex.run(async () => {
        const target = this.entries.find((e) => e.submitId === submitId);
        if (!target?.notification) return;
        target.notification.attempts += 1;
        if (target.notification.attempts >= MAX_NOTIFY_RETRIES) {
          console.warn(
            `[paseo-remote-exec] Marking notification delivery_uncertain after ${MAX_NOTIFY_RETRIES} retries for ${submitId}`,
          );
          this.entries = this.entries.filter((e) => e.submitId !== submitId);
        }
        await this.persistLocked();
      });
    }
  }

  private getActiveHostsOrdered(): string[] {
    const earliest = new Map<string, number>();
    for (const e of this.entries) {
      if (e.state === "pending_notify") continue;
      const ts = Date.parse(e.submittedAt) || 0;
      const prev = earliest.get(e.serverId);
      if (prev === undefined || ts < prev) earliest.set(e.serverId, ts);
    }
    return [...earliest.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  }

  private async ensureWatchOrSchedule(serverId: string): Promise<void> {
    if (this.isDisposed) return;
    if (this.watchSlots.has(serverId) || this.inFlightWatch.has(serverId)) return;
    if (this.watchSlots.size + this.inFlightWatch.size >= MAX_WATCH_LEASES) return;

    const health = this.hostHealth.get(serverId);
    if (health && this.now() < health.nextRetryAtMs) return;

    this.inFlightWatch.add(serverId);
    try {
      const handle = await this.pool.acquirePooled(serverId, { pinForWatch: true });
      const stillActive = this.entries.some(
        (e) => e.serverId === serverId && e.state !== "pending_notify",
      );
      if (this.isDisposed || this.watchSlots.has(serverId) || !stillActive) {
        if (!this.watchSlots.has(serverId)) {
          this.pool.unpinWatch(serverId);
        }
        handle.release();
        return;
      }
      let slot: HostWatchSlot | null = null;
      const sub = handle.client.plugins.observeRpc(
        REMOTE_EXEC_PLUGIN_ID,
        "job.watch",
        {},
        {
          event: (ev) => {
            const parsed = ev as { type?: string; jobs?: RemoteJobSnapshot[]; job?: RemoteJobSnapshot };
            if (parsed.type === "snapshot" && Array.isArray(parsed.jobs)) {
              for (const job of parsed.jobs) void this.handleObservedJob(job.jobId, job);
            } else if (parsed.type === "job.updated" && parsed.job) {
              void this.handleObservedJob(parsed.job.jobId, parsed.job);
            }
          },
          closed: () => {
            if (!slot || this.watchSlots.get(serverId) === slot) {
              void this.releaseWatchSlot(serverId);
            }
          },
        },
        { signal: this.teardownSignal },
      );

      const pollTimer = setInterval(() => {
        if (this.isDisposed) return;
        void this.reconcileHost(serverId);
      }, this.convergencePollMs);
      pollTimer.unref?.();

      slot = {
        serverId,
        releasePool: () => {
          this.pool.unpinWatch(serverId);
          handle.release();
        },
        subscription: sub,
        pollTimer,
      };
      this.watchSlots.set(serverId, slot);

      this.hostHealth.delete(serverId);
      const currentSlot = slot;
      void sub.ready.catch(() => {
        if (this.watchSlots.get(serverId) !== currentSlot) return;
        this.recordHostFailure(serverId);
        void this.releaseWatchSlot(serverId);
      });
    } catch (err) {
      if (!(err instanceof RouteBudgetError)) {
        this.recordHostFailure(serverId);
      }
    } finally {
      this.inFlightWatch.delete(serverId);
    }
  }

  private async releaseWatchSlot(serverId: string): Promise<void> {
    const slot = this.watchSlots.get(serverId);
    if (!slot) return;
    this.watchSlots.delete(serverId);
    if (slot.pollTimer) clearInterval(slot.pollTimer);
    await slot.subscription?.release().catch(() => undefined);
    slot.releasePool();
  }

  private recordHostFailure(serverId: string): void {
    const prev = this.hostHealth.get(serverId) ?? { consecutiveFailures: 0, nextRetryAtMs: 0 };
    prev.consecutiveFailures += 1;
    const backoffIdx = Math.min(prev.consecutiveFailures - 1, OFFLINE_BACKOFF_STEPS_MS.length - 1);
    prev.nextRetryAtMs = this.now() + OFFLINE_BACKOFF_STEPS_MS[backoffIdx]!;
    this.hostHealth.set(serverId, prev);
    // After 3 consecutive failures, release watch slot so healthy hosts aren't starved
    if (prev.consecutiveFailures >= 3 && this.watchSlots.has(serverId)) {
      void this.releaseWatchSlot(serverId);
    }
  }

  private async rebalanceAndPollOverflow(): Promise<void> {
    if (this.isDisposed || !this.started) return;

    // Expire entries past 24h unreachable TTL
    const nowMs = this.now();
    for (const entry of [...this.entries]) {
      if (entry.state === "pending_notify") continue;
      const submittedMs = Date.parse(entry.submittedAt);
      if (Number.isFinite(submittedMs) && nowMs - submittedMs > MAX_UNREACHABLE_TTL_MS) {
        if (entry.state === "submitting") {
          await this.transitionToSyntheticNotification(
            entry.submitId,
            "outcome_unknown",
            "Remote host stayed unreachable for 24h; submission outcome could not be confirmed.",
          );
        } else {
          await this.transitionToSyntheticNotification(
            entry.submitId,
            "unreachable_expired",
            "Remote host stayed unreachable for 24h while tracking job.",
          );
        }
      }
    }

    const activeHosts = this.getActiveHostsOrdered();
    const activeSet = new Set(activeHosts);

    // Release watch slots for hosts that drained to 0 tracked jobs
    for (const watchedId of [...this.watchSlots.keys()]) {
      if (!activeSet.has(watchedId)) {
        await this.releaseWatchSlot(watchedId);
      }
    }

    // Promote eligible hosts up to MAX_WATCH_LEASES
    for (const hostId of activeHosts) {
      if (this.watchSlots.size >= MAX_WATCH_LEASES) break;
      if (!this.watchSlots.has(hostId)) {
        await this.ensureWatchOrSchedule(hostId);
      }
    }

    // Fair round-robin short-poll for overflow hosts (> MAX_WATCH_LEASES)
    const overflowHosts = activeHosts.filter(
      (id) => !this.watchSlots.has(id) && !this.inFlightWatch.has(id),
    );
    if (overflowHosts.length === 0) return;

    const len = overflowHosts.length;
    const start = this.overflowCursor % len;
    const batch: string[] = [];
    let scanned = 0;
    while (scanned < len && batch.length < MAX_OVERFLOW_CONCURRENCY) {
      const idx = (start + scanned) % len;
      scanned += 1;
      const hostId = overflowHosts[idx]!;
      const health = this.hostHealth.get(hostId);
      if (!health || nowMs >= health.nextRetryAtMs) {
        batch.push(hostId);
      }
    }
    this.overflowCursor = (start + scanned) % len;

    if (batch.length > 0) {
      await Promise.all(batch.map((hostId) => this.reconcileHost(hostId)));
    }
  }

  private async reconcileHost(serverId: string): Promise<void> {
    if (this.isDisposed) return;
    const hostEntries = this.entries.filter(
      (e) => e.serverId === serverId && e.state !== "pending_notify",
    );
    if (hostEntries.length === 0) return;

    for (const entry of hostEntries) {
      if (this.isDisposed) return;
      if (entry.state === "submitting") {
        // Do not race and fence an active synchronous remote_run submission still in-flight
        if (entry.waitMode !== "background") continue;
        const res = await this.reconcileSubmitting(entry.submitId, { synchronousCaller: false });
        if (res.outcome === "still_unknown") {
          this.recordHostFailure(serverId);
          return;
        }
        this.hostHealth.delete(serverId);
        continue;
      }

      if (entry.state === "tracking") {
        try {
          const res = await this.pool.withEphemeralClient(
            serverId,
            this.now() + 6_000,
            async (client, remainingMs) => {
              return (await client.plugins.invokeRpc(
                REMOTE_EXEC_PLUGIN_ID,
                "job.status",
                entry.jobId ? { jobId: entry.jobId } : { submitId: entry.submitId },
                { timeout: Math.min(5_000, remainingMs) },
              )) as { ok: true; jobs: RemoteJobSnapshot[] } | { ok: false; code: string };
            },
          );
          if (!res.ok) continue;
          this.hostHealth.delete(serverId);
          if (res.jobs[0]) {
            await this.handleObservedJob(entry.submitId, res.jobs[0]);
          } else {
            await this.transitionToSyntheticNotification(
              entry.submitId,
              "lost_on_remote",
              "Tracked job is no longer present in runner active jobs, history, or receipts.",
            );
          }
        } catch {
          this.recordHostFailure(serverId);
          return;
        }
      }
    }
  }

  private clearTimersAndHosts(): void {
    if (this.overflowTimer) {
      clearInterval(this.overflowTimer);
      this.overflowTimer = null;
    }
    this.hostsUnsub?.();
    this.hostsUnsub = null;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearTimersAndHosts();
    await this.readyPromise.catch(() => undefined);
    this.clearTimersAndHosts();
    const slotIds = [...this.watchSlots.keys()];
    await Promise.all(slotIds.map((id) => this.releaseWatchSlot(id)));
    this.settlementWaiters.clear();
    await this.mutex.drain().catch(() => undefined);
  }
}
