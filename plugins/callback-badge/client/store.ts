import {
  groupSubscriptionsByWorkspace,
  type FinishSubscriptionItem,
} from "./select.ts";

export interface FinishSubscriptionsSource {
  subscribe(
    listener: (items: FinishSubscriptionItem[]) => void,
    options?: { onError?: (error: unknown) => void },
  ): () => void;
}

export interface CallbackStore {
  subscribe(listener: () => void): () => void;
  getWorkspaceSubscriptions(workspaceId: string): readonly FinishSubscriptionItem[];
  getAllWorkspaceSubscriptions(): ReadonlyMap<string, readonly FinishSubscriptionItem[]>;
  dispose(): void;
}

const EMPTY_SUBSCRIPTIONS: readonly FinishSubscriptionItem[] = Object.freeze([]);

function sameItem(left: FinishSubscriptionItem, right: FinishSubscriptionItem): boolean {
  return (
    left.id === right.id &&
    left.callerAgentId === right.callerAgentId &&
    left.callerWorkspaceId === right.callerWorkspaceId &&
    left.childAgentId === right.childAgentId &&
    left.serverId === right.serverId &&
    left.pending === right.pending &&
    left.createdAt === right.createdAt &&
    left.followingSince === right.followingSince
  );
}

function sameList(
  left: readonly FinishSubscriptionItem[],
  right: readonly FinishSubscriptionItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const candidate = right[index];
      return candidate !== undefined && sameItem(item, candidate);
    })
  );
}

export function createCallbackStore(
  source: FinishSubscriptionsSource | undefined,
): CallbackStore {
  let byWorkspace = new Map<string, readonly FinishSubscriptionItem[]>();
  const listeners = new Set<() => void>();
  let disposed = false;
  let unsubscribeSource: (() => void) | null = null;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const applyItems = (items: readonly FinishSubscriptionItem[]) => {
    if (disposed) return;
    const grouped = groupSubscriptionsByWorkspace(items);
    const next = new Map<string, readonly FinishSubscriptionItem[]>();
    let changed = grouped.size !== byWorkspace.size;

    for (const [workspaceId, list] of grouped) {
      const previous = byWorkspace.get(workspaceId);
      if (previous && sameList(previous, list)) {
        next.set(workspaceId, previous);
      } else {
        next.set(workspaceId, list);
        changed = true;
      }
    }

    if (!changed) return;
    byWorkspace = next;
    notify();
  };

  const clear = () => {
    if (disposed || byWorkspace.size === 0) return;
    byWorkspace = new Map();
    notify();
  };

  if (source) {
    try {
      unsubscribeSource = source.subscribe(applyItems, {
        onError: () => {
          clear();
        },
      });
    } catch {
      // Older daemons without `features.agentFinishSubscriptions` throw synchronously.
      unsubscribeSource = null;
    }
  }

  return {
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getWorkspaceSubscriptions(workspaceId) {
      return byWorkspace.get(workspaceId) ?? EMPTY_SUBSCRIPTIONS;
    },
    getAllWorkspaceSubscriptions() {
      return byWorkspace;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      byWorkspace = new Map();
      const release = unsubscribeSource;
      unsubscribeSource = null;
      if (release) {
        try {
          release();
        } catch {
          // Ignore cleanup errors during plugin teardown.
        }
      }
    },
  };
}
