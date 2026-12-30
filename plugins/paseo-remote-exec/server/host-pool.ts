import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import { sleep } from "./process-utils.ts";

export type SchedulerPaseoApi = Omit<PluginServerPaseoApi, "sessions">;
export type RpcSubscriptionHandle = ReturnType<SchedulerPaseoApi["plugins"]["observeRpc"]>;

export const MAX_ACTIVE_LEASES = 16;
export const MAX_WATCH_LEASES = 8;
export const CONNECT_TIMEOUT_MS = 5_000;
export const IDLE_POOLED_TTL_MS = 5 * 60 * 1_000;
const RESOURCE_LIMIT_BACKOFF_MS = [150, 400, 800] as const;

export class RouteBudgetError extends Error {
  readonly code = "route_budget_exhausted";
  constructor(message: string) {
    super(message);
    this.name = "RouteBudgetError";
  }
}

export class HostConnectTimeoutError extends Error {
  readonly code = "host_connect_timeout";
  constructor(serverId: string, timeoutMs: number) {
    super(`Timed out connecting to host ${serverId} after ${timeoutMs}ms`);
    this.name = "HostConnectTimeoutError";
  }
}

interface PooledEntry {
  serverId: string;
  client: SchedulerPaseoApi;
  pinnedForWatch: boolean;
  refCount: number;
  lastUsedMs: number;
  disposing: boolean;
  protocolVersion: number | null;
}

function isResourceLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String(err.code) : "";
  const msg = err instanceof Error ? err.message : String(err);
  return code === "resource_limit" || /resource_limit/i.test(msg);
}

export class HostClientPool {
  private readonly paseo: SchedulerPaseoApi;
  private readonly now: () => number;
  private readonly connectTimeoutMs: number;
  private readonly maxActiveLeases: number;
  private readonly maxWatchLeases: number;
  private readonly idleTtlMs: number;

  private readonly pooled = new Map<string, PooledEntry>();
  private readonly inFlightPooled = new Map<string, Promise<PooledEntry>>();
  private readonly watchPinnedHosts = new Set<string>();
  private readonly disposeController = new AbortController();
  private activeLeases = 0;
  private disposed = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    paseo: SchedulerPaseoApi,
    options?: {
      now?: () => number;
      connectTimeoutMs?: number;
      maxActiveLeases?: number;
      maxWatchLeases?: number;
      idleTtlMs?: number;
    },
  ) {
    this.paseo = paseo;
    this.now = options?.now ?? Date.now;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.maxActiveLeases = options?.maxActiveLeases ?? MAX_ACTIVE_LEASES;
    this.maxWatchLeases = options?.maxWatchLeases ?? MAX_WATCH_LEASES;
    this.idleTtlMs = options?.idleTtlMs ?? IDLE_POOLED_TTL_MS;

    this.sweepTimer = setInterval(() => {
      void this.evictIdleExpired();
    }, 30_000);
    this.sweepTimer.unref?.();
  }

  get activeLeaseCount(): number {
    return this.activeLeases;
  }

  get watchLeaseCount(): number {
    return this.watchPinnedHosts.size;
  }

  getCachedProtocolVersion(serverId: string): number | null {
    return this.pooled.get(serverId)?.protocolVersion ?? null;
  }

  setCachedProtocolVersion(serverId: string, version: number): void {
    const entry = this.pooled.get(serverId);
    if (entry) entry.protocolVersion = version;
  }

  async withEphemeralClient<T>(
    serverId: string,
    deadlineMs: number,
    fn: (client: SchedulerPaseoApi, remainingMs: number) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) throw new Error("HostClientPool is disposed");

    // Reuse an existing pooled client without taking a new lease
    const existing = this.pooled.get(serverId);
    if (existing && !existing.disposing) {
      existing.refCount++;
      existing.lastUsedMs = this.now();
      try {
        const remaining = Math.max(1, deadlineMs - this.now());
        return await fn(existing.client, remaining);
      } finally {
        existing.refCount--;
        existing.lastUsedMs = this.now();
      }
    }

    const leaseAcquired = await this.reserveLeaseSlot();
    if (!leaseAcquired) {
      throw new RouteBudgetError(
        `Local host route lease budget exhausted (${this.activeLeases}/${this.maxActiveLeases})`,
      );
    }
    if (this.disposed) {
      this.releaseLeaseSlot();
      throw new Error("HostClientPool is disposed");
    }

    const remainingBeforeConnect = Math.max(1, deadlineMs - this.now());
    const connectBudget = Math.min(this.connectTimeoutMs, remainingBeforeConnect);
    let client: SchedulerPaseoApi;
    try {
      client = await this.connectWithTimeoutAndRetry(serverId, connectBudget, deadlineMs);
    } catch (err) {
      // If timed out, connectWithTimeoutAndRetry already attached late-connect disposal + lease release!
      if (!(err instanceof HostConnectTimeoutError)) {
        this.releaseLeaseSlot();
      }
      throw err;
    }

    try {
      const remaining = Math.max(1, deadlineMs - this.now());
      return await fn(client, remaining);
    } finally {
      await client.dispose().catch(() => undefined);
      this.releaseLeaseSlot();
    }
  }

  async acquirePooled(
    serverId: string,
    options?: { pinForWatch?: boolean },
  ): Promise<{ client: SchedulerPaseoApi; release(): void }> {
    if (this.disposed) throw new Error("HostClientPool is disposed");

    const pinForWatch = options?.pinForWatch === true;
    let reservedWatchHere = false;

    if (pinForWatch && !this.watchPinnedHosts.has(serverId)) {
      if (this.watchPinnedHosts.size >= this.maxWatchLeases) {
        throw new RouteBudgetError(
          `Watch lease cap reached (${this.watchPinnedHosts.size}/${this.maxWatchLeases})`,
        );
      }
      this.watchPinnedHosts.add(serverId);
      reservedWatchHere = true;
    }

    const existing = this.pooled.get(serverId);
    if (existing && !existing.disposing) {
      if (pinForWatch) existing.pinnedForWatch = true;
      existing.refCount++;
      existing.lastUsedMs = this.now();
      return this.wrapHandle(existing);
    }

    let pending = this.inFlightPooled.get(serverId);
    if (!pending) {
      pending = this.openPooledEntry(serverId);
      this.inFlightPooled.set(serverId, pending);
      void pending
        .finally(() => {
          if (this.inFlightPooled.get(serverId) === pending) {
            this.inFlightPooled.delete(serverId);
          }
        })
        .catch(() => undefined);
    }

    let entry: PooledEntry;
    try {
      entry = await pending;
    } catch (err) {
      if (reservedWatchHere && !this.pooled.get(serverId)?.pinnedForWatch) {
        this.watchPinnedHosts.delete(serverId);
      }
      throw err;
    }

    if (this.disposed || entry.disposing) {
      if (reservedWatchHere) this.watchPinnedHosts.delete(serverId);
      throw new Error("HostClientPool is disposed");
    }

    if (pinForWatch) {
      if (!this.watchPinnedHosts.has(serverId)) {
        if (this.watchPinnedHosts.size >= this.maxWatchLeases) {
          throw new RouteBudgetError(
            `Watch lease cap reached (${this.watchPinnedHosts.size}/${this.maxWatchLeases})`,
          );
        }
        this.watchPinnedHosts.add(serverId);
      }
      entry.pinnedForWatch = true;
    }
    entry.refCount++;
    entry.lastUsedMs = this.now();
    return this.wrapHandle(entry);
  }

  unpinWatch(serverId: string): void {
    this.watchPinnedHosts.delete(serverId);
    const entry = this.pooled.get(serverId);
    if (entry) {
      entry.pinnedForWatch = false;
      entry.lastUsedMs = this.now();
    }
  }

  async dropHost(serverId: string): Promise<void> {
    const entry = this.pooled.get(serverId);
    if (!entry || entry.disposing) return;
    await this.disposeEntry(entry);
  }

  private wrapHandle(entry: PooledEntry): { client: SchedulerPaseoApi; release(): void } {
    let released = false;
    return {
      client: entry.client,
      release: () => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        entry.lastUsedMs = this.now();
      },
    };
  }

  private async openPooledEntry(serverId: string): Promise<PooledEntry> {
    const reserved = await this.reserveLeaseSlot();
    if (!reserved) {
      throw new RouteBudgetError(
        `Local host route lease budget exhausted (${this.activeLeases}/${this.maxActiveLeases})`,
      );
    }
    if (this.disposed) {
      this.releaseLeaseSlot();
      throw new Error("HostClientPool is disposed");
    }
    const deadlineMs = this.now() + this.connectTimeoutMs + 2_000;
    let client: SchedulerPaseoApi;
    try {
      client = await this.connectWithTimeoutAndRetry(serverId, this.connectTimeoutMs, deadlineMs);
    } catch (err) {
      if (!(err instanceof HostConnectTimeoutError)) {
        this.releaseLeaseSlot();
      }
      throw err;
    }
    if (this.disposed) {
      await client.dispose().catch(() => undefined);
      this.releaseLeaseSlot();
      throw new Error("HostClientPool is disposed");
    }
    const entry: PooledEntry = {
      serverId,
      client,
      pinnedForWatch: this.watchPinnedHosts.has(serverId),
      refCount: 0,
      lastUsedMs: this.now(),
      disposing: false,
      protocolVersion: null,
    };
    this.pooled.set(serverId, entry);
    return entry;
  }

  private async reserveLeaseSlot(): Promise<boolean> {
    if (this.activeLeases < this.maxActiveLeases) {
      this.activeLeases++;
      return true;
    }
    // Evict oldest idle unpinned pooled client
    const evictable = [...this.pooled.values()]
      .filter((e) => !e.pinnedForWatch && e.refCount === 0 && !e.disposing)
      .sort((a, b) => a.lastUsedMs - b.lastUsedMs);

    const victim = evictable[0];
    if (!victim) return false;
    await this.disposeEntry(victim);
    if (this.activeLeases < this.maxActiveLeases) {
      this.activeLeases++;
      return true;
    }
    return false;
  }

  private releaseLeaseSlot(): void {
    this.activeLeases = Math.max(0, this.activeLeases - 1);
  }

  private async disposeEntry(entry: PooledEntry): Promise<void> {
    if (entry.disposing) return;
    entry.disposing = true;
    if (entry.pinnedForWatch) {
      entry.pinnedForWatch = false;
      this.watchPinnedHosts.delete(entry.serverId);
    }
    if (this.pooled.get(entry.serverId) === entry) {
      this.pooled.delete(entry.serverId);
    }
    try {
      await entry.client.dispose();
    } catch {
      // Ignore cleanup errors
    } finally {
      this.releaseLeaseSlot();
    }
  }

  private async connectWithTimeoutAndRetry(
    serverId: string,
    connectBudgetMs: number,
    overallDeadlineMs: number,
  ): Promise<SchedulerPaseoApi> {
    let attempt = 0;
    while (true) {
      if (this.disposed) throw new Error("HostClientPool is disposed");
      try {
        return await this.connectOnceWithLeakGuard(serverId, connectBudgetMs);
      } catch (err) {
        if (this.disposed) throw new Error("HostClientPool is disposed");
        if (!isResourceLimitError(err) || attempt >= RESOURCE_LIMIT_BACKOFF_MS.length) {
          if (isResourceLimitError(err)) {
            throw new RouteBudgetError(`Daemon reported resource_limit for host ${serverId}`);
          }
          throw err;
        }
        const waitMs = RESOURCE_LIMIT_BACKOFF_MS[attempt++]!;
        if (this.now() + waitMs >= overallDeadlineMs) {
          throw new RouteBudgetError(`Daemon resource_limit retry budget exhausted for ${serverId}`);
        }
        await sleep(waitMs, this.disposeController.signal);
      }
    }
  }

  private connectOnceWithLeakGuard(serverId: string, timeoutMs: number): Promise<SchedulerPaseoApi> {
    if (this.disposed) {
      return Promise.reject(new Error("HostClientPool is disposed"));
    }
    return new Promise<SchedulerPaseoApi>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let disposedEarly = false;

      const onDispose = () => {
        if (settled) return;
        settled = true;
        disposedEarly = true;
        clearTimeout(timer);
        reject(new Error("HostClientPool is disposed"));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOut = true;
        this.disposeController.signal.removeEventListener("abort", onDispose);
        reject(new HostConnectTimeoutError(serverId, timeoutMs));
      }, Math.max(1, timeoutMs));
      timer.unref?.();

      this.disposeController.signal.addEventListener("abort", onDispose, { once: true });

      void this.paseo.hosts
        .client(serverId)
        .then(
          async (client) => {
            clearTimeout(timer);
            this.disposeController.signal.removeEventListener("abort", onDispose);
            if (timedOut || disposedEarly || this.disposed) {
              // Late-resolving connect after local timeout or pool dispose: dispose client immediately.
              // For timedOut, caller kept the lease slot until late disposal; for disposedEarly/disposed,
              // caller's catch block releases the lease slot on rejection.
              await client.dispose().catch(() => undefined);
              if (timedOut) {
                this.releaseLeaseSlot();
              } else if (!settled) {
                settled = true;
                reject(new Error("HostClientPool is disposed"));
              }
              return;
            }
            settled = true;
            resolve(client);
          },
          (err) => {
            clearTimeout(timer);
            this.disposeController.signal.removeEventListener("abort", onDispose);
            if (timedOut) {
              this.releaseLeaseSlot();
              return;
            }
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
    });
  }

  private async evictIdleExpired(): Promise<void> {
    if (this.disposed) return;
    const cutoff = this.now() - this.idleTtlMs;
    const expired = [...this.pooled.values()].filter(
      (e) => !e.pinnedForWatch && e.refCount === 0 && !e.disposing && e.lastUsedMs < cutoff,
    );
    await Promise.all(expired.map((e) => this.disposeEntry(e)));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.watchPinnedHosts.clear();
    const entries = [...this.pooled.values()];
    this.pooled.clear();
    await Promise.all(entries.map((e) => this.disposeEntry(e)));
  }
}
