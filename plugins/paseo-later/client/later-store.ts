import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  countOpenLaterItems,
  getAgentLaterItems,
  getDoneLaterItems,
  getOpenLaterItems,
  laterMutateRpc,
  laterSubscribe,
  type LaterItem,
  type LaterMutateData,
  type LaterMutation,
  type LaterStoreSnapshot,
} from "../shared/contracts.ts";

export interface TrackedAgent {
  readonly agentId: string;
  readonly workspaceId: string;
}

export interface LaterClientSnapshot {
  readonly initialized: boolean;
  readonly storeSnapshot: LaterStoreSnapshot;
  readonly activeAgents: ReadonlyMap<string, TrackedAgent>;
  readonly subscriptionError: string | null;
}

export interface LaterStoreScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LaterClientStoreOptions {
  readonly scheduler?: LaterStoreScheduler;
  readonly retryDelaysMs?: readonly number[];
}

export interface LaterClientStore {
  getSnapshot(): LaterClientSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(mutation: LaterMutation): Promise<LaterMutateData>;
  registerDiscoveredAgent(agentId: string, workspaceId: string): void;
  getOpenItems(agentId: string): readonly LaterItem[];
  getDoneItems(agentId: string): readonly LaterItem[];
  getOpenCount(agentId: string): number;
  dispose(): void;
}

type Unit = void;
type AgentId = string;

interface ObservedAgent {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly background?: boolean;
  readonly archivedAt?: string | null;
}

interface AgentSubscriptionHandle {
  release(): Promise<Unit>;
}

const AGENT_PAGE_LIMIT = 200;
const MAX_AGENT_PAGES = 10;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000] as const;

function isNewerTimestamp(nextValue: string, currentValue: string): boolean {
  const nextMs = Date.parse(nextValue);
  if (!Number.isFinite(nextMs)) {
    return false;
  }
  const currentMs = Date.parse(currentValue);
  if (!Number.isFinite(currentMs)) {
    return true;
  }
  return nextMs > currentMs;
}

function isTrackedAgent(
  agent: ObservedAgent,
): agent is ObservedAgent & { readonly workspaceId: string } {
  return !agent.background && !agent.archivedAt && Boolean(agent.workspaceId);
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") {
      unref.call(timer);
    }
  }
}

const DEFAULT_SCHEDULER: LaterStoreScheduler = {
  setTimeout(callback, delayMs) {
    const timer = globalThis.setTimeout(callback, delayMs);
    unrefTimer(timer);
    return timer;
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

function normalizeCursor(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createLaterClientStore(
  client: Pick<PluginClientContext, "paseo" | "rpc" | "subscribe">,
  options?: LaterClientStoreOptions,
): LaterClientStore {
  const scheduler = options?.scheduler ?? DEFAULT_SCHEDULER;
  const retryDelaysMs =
    options?.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;

  const lifetime = new AbortController();
  const listeners = new Set<() => void>();

  let disposed = false;
  let snapshot: LaterClientSnapshot = {
    initialized: false,
    storeSnapshot: {
      status: "ready",
      state: { version: 1, agents: {}, updatedAt: "" },
    },
    activeAgents: new Map<string, TrackedAgent>(),
    subscriptionError: null,
  };

  let agentSubscription: AgentSubscriptionHandle | null = null;
  let unsubscribeAgentEvents: (() => void) | null = null;
  let connectInFlight = false;
  let retryAttempt = 0;
  let retryTimer: unknown = null;

  let watchUnsubscribe: (() => void) | null = null;
  let watchAttemptController: AbortController | null = null;
  let watchConnectInFlight = false;
  let watchRetryAttempt = 0;
  let watchRetryTimer: unknown = null;
  let watchGeneration = 0;

  let syncEpoch = 0;
  let seenInEpoch = new Set<AgentId>();
  let removedInEpoch = new Set<AgentId>();

  const emit = () => {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        console.warn("paseo-later: store listener failed", error);
      }
    }
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      const handle = retryTimer;
      retryTimer = null;
      scheduler.clearTimeout(handle);
    }
  };

  const clearWatchRetryTimer = () => {
    if (watchRetryTimer !== null) {
      const handle = watchRetryTimer;
      watchRetryTimer = null;
      scheduler.clearTimeout(handle);
    }
  };

  const teardownWatchSubscription = () => {
    const controller = watchAttemptController;
    watchAttemptController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    const unsub = watchUnsubscribe;
    watchUnsubscribe = null;
    if (typeof unsub === "function") {
      try {
        unsub();
      } catch {
        // Ignore teardown errors from a stale watch subscription.
      }
    }
  };

  const setSubscriptionError = (message: string) => {
    if (snapshot.subscriptionError === message) return;
    snapshot = {
      ...snapshot,
      subscriptionError: message,
    };
    emit();
  };

  const teardownAgentSubscription = () => {
    const unsub = unsubscribeAgentEvents;
    unsubscribeAgentEvents = null;
    if (unsub) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors from a stale subscription listener.
      }
    }
    const sub = agentSubscription;
    agentSubscription = null;
    if (sub) {
      void sub.release().catch(() => {});
    }
  };

  const applyReadySnapshot = (
    next: Extract<LaterStoreSnapshot, { status: "ready" }>,
    applyOptions: { readonly clearSubscriptionError: boolean },
  ) => {
    const current = snapshot.storeSnapshot;
    const shouldApplyState =
      !snapshot.initialized ||
      current.status !== "ready" ||
      isNewerTimestamp(next.state.updatedAt, current.state.updatedAt);
    const shouldClearError =
      applyOptions.clearSubscriptionError && snapshot.subscriptionError !== null;

    if (!shouldApplyState && !shouldClearError) return;

    snapshot = {
      ...snapshot,
      initialized: shouldApplyState ? true : snapshot.initialized,
      storeSnapshot: shouldApplyState ? next : snapshot.storeSnapshot,
      subscriptionError: applyOptions.clearSubscriptionError
        ? null
        : snapshot.subscriptionError,
    };
    emit();
  };

  const applyCorruptedSnapshot = (next: Extract<LaterStoreSnapshot, { status: "corrupted" }>) => {
    snapshot = {
      ...snapshot,
      initialized: true,
      storeSnapshot: next,
      subscriptionError: null,
    };
    emit();
  };

  const applyAgentEntries = (
    entries: readonly { readonly agent: ObservedAgent }[],
    epoch: number,
    sweep: boolean,
  ) => {
    if (disposed || epoch !== syncEpoch) return;

    const nextAgents = new Map(snapshot.activeAgents);
    let changed = false;

    for (const { agent } of entries) {
      if (removedInEpoch.has(agent.id)) continue;
      if (isTrackedAgent(agent)) {
        seenInEpoch.add(agent.id);
        const existing = nextAgents.get(agent.id);
        if (!existing || existing.workspaceId !== agent.workspaceId) {
          nextAgents.set(agent.id, {
            agentId: agent.id,
            workspaceId: agent.workspaceId,
          });
          changed = true;
        }
      } else {
        seenInEpoch.delete(agent.id);
        if (nextAgents.delete(agent.id)) {
          changed = true;
        }
      }
    }

    if (sweep) {
      for (const agentId of nextAgents.keys()) {
        if (!seenInEpoch.has(agentId)) {
          nextAgents.delete(agentId);
          changed = true;
        }
      }
    }

    if (!changed) return;

    snapshot = {
      ...snapshot,
      activeAgents: nextAgents,
    };
    emit();
  };

  const fetchRemainingPages = async (initialCursor: string, epoch: number) => {
    let cursor: string | null = initialCursor;
    let pageCount = 1;

    while (cursor && pageCount < MAX_AGENT_PAGES) {
      if (disposed || lifetime.signal.aborted || epoch !== syncEpoch) return;

      const currentCursor: string = cursor;
      const page = await client.paseo.agents.list({
        scope: "active",
        page: { limit: AGENT_PAGE_LIMIT, cursor: currentCursor },
        signal: lifetime.signal,
      });

      if (disposed || lifetime.signal.aborted || epoch !== syncEpoch) return;

      pageCount += 1;
      const hasMore = Boolean(page.pageInfo?.hasMore);
      const nextCursor = hasMore ? normalizeCursor(page.pageInfo?.nextCursor) : null;

      applyAgentEntries(page.entries, epoch, !hasMore);

      if (!hasMore || !nextCursor || nextCursor === currentCursor) {
        return;
      }
      cursor = nextCursor;
    }
  };

  const scheduleAgentReconnect = () => {
    if (disposed || lifetime.signal.aborted || retryTimer !== null || connectInFlight) {
      return;
    }
    const delayMs =
      retryDelaysMs[Math.min(retryAttempt, retryDelaysMs.length - 1)] ?? 30000;
    retryAttempt += 1;
    retryTimer = scheduler.setTimeout(() => {
      retryTimer = null;
      connectAgents();
    }, delayMs);
  };

  const connectAgents = () => {
    if (disposed || lifetime.signal.aborted || connectInFlight || agentSubscription !== null) {
      return;
    }
    clearRetryTimer();
    connectInFlight = true;

    void client.paseo.agents
      .list({
        subscribe: {},
        scope: "active",
        page: { limit: AGENT_PAGE_LIMIT },
        signal: lifetime.signal,
      })
      .then((result) => {
        connectInFlight = false;
        if (disposed || lifetime.signal.aborted) {
          void result.subscription.release().catch(() => {});
          return;
        }

        const subscription = result.subscription;
        let subscribeFailed = false;
        let returnedUnsub: (() => void) | null = null;
        agentSubscription = subscription;

        try {
          returnedUnsub = subscription.subscribe({
            snapshot: (snap) => {
              if (disposed || lifetime.signal.aborted || agentSubscription !== subscription) {
                return;
              }
              syncEpoch += 1;
              const epoch = syncEpoch;
              seenInEpoch = new Set<AgentId>();
              removedInEpoch = new Set<AgentId>();

              const hasMore = Boolean(snap.pageInfo?.hasMore);
              const nextCursor = hasMore ? normalizeCursor(snap.pageInfo?.nextCursor) : null;

              applyAgentEntries(snap.entries, epoch, !hasMore);

              if (hasMore && nextCursor) {
                void fetchRemainingPages(nextCursor, epoch).catch((err) => {
                  if (!disposed && !lifetime.signal.aborted) {
                    console.warn("paseo-later: failed to fetch remaining active agent pages", err);
                  }
                });
              }
            },
            update: (message) => {
              if (disposed || lifetime.signal.aborted || agentSubscription !== subscription) {
                return;
              }
              if (message.type !== "agent_update") return;
              const payload = message.payload;

              if (payload.kind === "remove") {
                removedInEpoch.add(payload.agentId);
                seenInEpoch.delete(payload.agentId);
                if (!snapshot.activeAgents.has(payload.agentId)) {
                  return;
                }
                const nextAgents = new Map(snapshot.activeAgents);
                nextAgents.delete(payload.agentId);
                snapshot = {
                  ...snapshot,
                  activeAgents: nextAgents,
                };
                emit();
                return;
              }

              const agent: ObservedAgent = payload.agent;
              if (isTrackedAgent(agent)) {
                removedInEpoch.delete(agent.id);
                seenInEpoch.add(agent.id);
                if (snapshot.activeAgents.get(agent.id)?.workspaceId === agent.workspaceId) {
                  return;
                }
                const nextAgents = new Map(snapshot.activeAgents);
                nextAgents.set(agent.id, {
                  agentId: agent.id,
                  workspaceId: agent.workspaceId,
                });
                snapshot = {
                  ...snapshot,
                  activeAgents: nextAgents,
                };
                emit();
              } else {
                removedInEpoch.add(agent.id);
                seenInEpoch.delete(agent.id);
                if (!snapshot.activeAgents.has(agent.id)) {
                  return;
                }
                const nextAgents = new Map(snapshot.activeAgents);
                nextAgents.delete(agent.id);
                snapshot = {
                  ...snapshot,
                  activeAgents: nextAgents,
                };
                emit();
              }
            },
            error: (err) => {
              if (disposed || lifetime.signal.aborted || agentSubscription !== subscription) {
                return;
              }
              subscribeFailed = true;
              console.warn("paseo-later: active agents subscription error", err);
              teardownAgentSubscription();
              scheduleAgentReconnect();
            },
          });
        } catch (err) {
          subscribeFailed = true;
          console.warn("paseo-later: failed to attach active agents subscription", err);
          teardownAgentSubscription();
          scheduleAgentReconnect();
          return;
        }

        if (
          subscribeFailed ||
          disposed ||
          lifetime.signal.aborted ||
          agentSubscription !== subscription
        ) {
          if (typeof returnedUnsub === "function") {
            try {
              returnedUnsub();
            } catch {
              // Ignore cleanup error for already-failed or disposed subscription.
            }
          }
          if (agentSubscription === subscription) {
            teardownAgentSubscription();
          }
          return;
        }

        unsubscribeAgentEvents = returnedUnsub;
        retryAttempt = 0;
      })
      .catch((err) => {
        connectInFlight = false;
        if (disposed || lifetime.signal.aborted) return;
        console.warn("paseo-later: failed to subscribe to active agents", err);
        scheduleAgentReconnect();
      });
  };

  const scheduleWatchReconnect = () => {
    if (disposed || lifetime.signal.aborted || watchRetryTimer !== null || watchConnectInFlight) {
      return;
    }
    const delayMs =
      retryDelaysMs[Math.min(watchRetryAttempt, retryDelaysMs.length - 1)] ?? 30000;
    watchRetryAttempt += 1;
    watchRetryTimer = scheduler.setTimeout(() => {
      watchRetryTimer = null;
      connectWatch();
    }, delayMs);
  };

  const connectWatch = () => {
    if (disposed || lifetime.signal.aborted || watchConnectInFlight || watchUnsubscribe !== null) {
      return;
    }
    clearWatchRetryTimer();
    watchConnectInFlight = true;
    const generation = ++watchGeneration;
    const attemptController = new AbortController();
    watchAttemptController = attemptController;
    let closedSynchronously = false;
    let returnedHandle: ReturnType<typeof client.subscribe> | null = null;

    const handleWatchClosed = (error?: Error) => {
      if (disposed || lifetime.signal.aborted || generation !== watchGeneration) {
        return;
      }
      closedSynchronously = true;
      teardownWatchSubscription();
      if (error) {
        console.warn("paseo-later: later.watch subscription closed", error);
      }
      setSubscriptionError(error?.message || "later.watch subscription closed");
      if (!watchConnectInFlight) {
        scheduleWatchReconnect();
      }
    };

    try {
      returnedHandle = client.subscribe(
        laterSubscribe,
        {},
        (event) => {
          if (disposed || lifetime.signal.aborted || generation !== watchGeneration) {
            return;
          }
          watchRetryAttempt = 0;
          if (event.status === "corrupted") {
            applyCorruptedSnapshot(event);
          } else {
            applyReadySnapshot(event, { clearSubscriptionError: true });
          }
          if (agentSubscription === null && !connectInFlight) {
            connectAgents();
          }
        },
        {
          signal: attemptController.signal,
          onClosed: (closed) => {
            handleWatchClosed(closed.error);
          },
        },
      );
    } catch (err) {
      watchConnectInFlight = false;
      console.warn("paseo-later: failed to subscribe to later.watch", err);
      teardownWatchSubscription();
      const message =
        err instanceof Error && err.message
          ? err.message
          : "later.watch subscription closed";
      setSubscriptionError(message);
      scheduleWatchReconnect();
      return;
    }

    watchConnectInFlight = false;

    if (
      closedSynchronously ||
      disposed ||
      lifetime.signal.aborted ||
      generation !== watchGeneration
    ) {
      if (typeof returnedHandle === "function") {
        try {
          returnedHandle();
        } catch {
          // Ignore cleanup error for already-closed or disposed watch subscription.
        }
      }
      if (!disposed && !lifetime.signal.aborted && generation === watchGeneration) {
        scheduleWatchReconnect();
      }
      return;
    }

    watchUnsubscribe = typeof returnedHandle === "function" ? returnedHandle : null;

    if (returnedHandle && "ready" in returnedHandle && returnedHandle.ready) {
      void returnedHandle.ready.catch((err) => {
        if (!disposed && !lifetime.signal.aborted && generation === watchGeneration) {
          console.warn("paseo-later: later.watch failed to become ready", err);
        }
      });
    }
  };

  connectWatch();
  connectAgents();

  return {
    getSnapshot(): LaterClientSnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async mutate(mutation: LaterMutation): Promise<LaterMutateData> {
      const res = await client.rpc(laterMutateRpc, mutation);
      if (!res.ok) {
        throw new Error(res.error);
      }
      if (!disposed) {
        applyReadySnapshot(
          { status: "ready", state: res.data.state },
          { clearSubscriptionError: false },
        );
      }
      return res.data;
    },

    registerDiscoveredAgent(agentId: string, workspaceId: string): void {
      if (disposed) return;
      const trimmedAgentId = agentId.trim();
      const trimmedWorkspaceId = workspaceId.trim();
      if (!trimmedAgentId || !trimmedWorkspaceId) return;

      removedInEpoch.delete(trimmedAgentId);
      seenInEpoch.add(trimmedAgentId);

      if (snapshot.activeAgents.get(trimmedAgentId)?.workspaceId === trimmedWorkspaceId) {
        return;
      }
      const nextAgents = new Map(snapshot.activeAgents);
      nextAgents.set(trimmedAgentId, {
        agentId: trimmedAgentId,
        workspaceId: trimmedWorkspaceId,
      });
      snapshot = {
        ...snapshot,
        activeAgents: nextAgents,
      };
      emit();
    },

    getOpenItems(agentId: string): readonly LaterItem[] {
      if (snapshot.storeSnapshot.status !== "ready") return [];
      return getOpenLaterItems(getAgentLaterItems(snapshot.storeSnapshot.state, agentId));
    },

    getDoneItems(agentId: string): readonly LaterItem[] {
      if (snapshot.storeSnapshot.status !== "ready") return [];
      return getDoneLaterItems(getAgentLaterItems(snapshot.storeSnapshot.state, agentId));
    },

    getOpenCount(agentId: string): number {
      if (snapshot.storeSnapshot.status !== "ready") return 0;
      return countOpenLaterItems(snapshot.storeSnapshot.state, agentId);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearRetryTimer();
      clearWatchRetryTimer();
      lifetime.abort();

      teardownWatchSubscription();
      teardownAgentSubscription();
      listeners.clear();
    },
  };
}
