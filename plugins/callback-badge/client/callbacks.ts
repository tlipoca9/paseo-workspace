import { createActivityIndicatorReconciler, createSubscriptionStore } from "@paseo-ws/kit/client";

export interface FinishSubscriptionItem {
  readonly id: string;
  readonly callerAgentId: string;
  readonly callerWorkspaceId?: string;
  readonly childAgentId: string;
  readonly serverId?: string;
  readonly pending: boolean;
  readonly createdAt?: string;
  readonly followingSince?: string;
}

export interface WatchedChildSummary {
  readonly id: string;
  readonly title: string | null;
  readonly needsAttention: boolean;
}

export type CallbackActivityIndicatorTone = "running" | "attention";

export interface CallbackActivityIndicatorState {
  readonly count: number;
  readonly tone: CallbackActivityIndicatorTone;
  readonly childNames: readonly string[];
}

export interface CallbackDerivationOptions {
  readonly backgroundCallerIds?: ReadonlySet<string>;
  readonly watchedChildrenById?: ReadonlyMap<string, WatchedChildSummary>;
}

export function groupSubscriptionsByWorkspace(
  items: readonly FinishSubscriptionItem[],
): ReadonlyMap<string, readonly FinishSubscriptionItem[]> {
  const grouped = new Map<string, FinishSubscriptionItem[]>();
  for (const item of items) {
    const workspaceId = item.callerWorkspaceId;
    if (!workspaceId) continue;
    const bucket = grouped.get(workspaceId) ?? [];
    bucket.push(item);
    grouped.set(workspaceId, bucket);
  }
  for (const bucket of grouped.values()) Object.freeze(bucket);
  return grouped;
}

// A local parent's watch covers nested waits in the same workspace.
export function deduplicateNestedCallbacks(items: readonly FinishSubscriptionItem[]) {
  const localChildren = new Set(items.filter(s => !s.serverId).map(s => s.childAgentId));
  const roots = items.filter(s => !localChildren.has(s.callerAgentId));
  return roots.length ? roots : items; // Keep cycles visible.
}

export function deriveCallbackActivityIndicator(
  items: readonly FinishSubscriptionItem[],
  { backgroundCallerIds, watchedChildrenById }: CallbackDerivationOptions = {},
): CallbackActivityIndicatorState | null {
  const visible = items.filter(s => !backgroundCallerIds?.has(s.callerAgentId));
  if (!visible.length) return null;
  const child = (s: FinishSubscriptionItem) =>
    s.serverId ? undefined : watchedChildrenById?.get(s.childAgentId);
  const roots = deduplicateNestedCallbacks(visible);
  const names = new Set<string>();
  for (const sub of roots) {
    const title = child(sub)?.title?.trim();
    if (title) names.add(title);
  }
  return {
    count: roots.length,
    // A blocked grandchild still needs attention even when its watch is collapsed.
    tone: visible.some(s => child(s)?.needsAttention) ? "attention" : "running",
    childNames: [...names],
  };
}

export function deriveWorkspaceActivityIndicators(
  byWorkspace: ReadonlyMap<string, readonly FinishSubscriptionItem[]>,
  options: CallbackDerivationOptions = {},
): ReadonlyMap<string, CallbackActivityIndicatorState> {
  const indicators = new Map<string, CallbackActivityIndicatorState>();
  for (const [workspaceId, workspaceSubs] of byWorkspace) {
    const state = deriveCallbackActivityIndicator(workspaceSubs, options);
    if (state) {
      indicators.set(workspaceId, state);
    }
  }
  return indicators;
}

export interface FinishSubscriptionsSource {
  subscribe(
    listener: (items: FinishSubscriptionItem[]) => void,
    options?: { onError?: (error: unknown) => void },
  ): () => void;
}


type Groups = ReadonlyMap<string, readonly FinishSubscriptionItem[]>;
const empty: readonly FinishSubscriptionItem[] = Object.freeze([]);

function sameItem(a: FinishSubscriptionItem, b: FinishSubscriptionItem) {
  return a.id === b.id && a.callerAgentId === b.callerAgentId &&
    a.callerWorkspaceId === b.callerWorkspaceId && a.childAgentId === b.childAgentId &&
    a.serverId === b.serverId && a.pending === b.pending &&
    a.createdAt === b.createdAt && a.followingSince === b.followingSince;
}

export function createCallbackStore(source?: FinishSubscriptionsSource) {
  const store = createSubscriptionStore<Groups>(new Map());
  const cleared: Groups = new Map();
  let disposed = false;
  const snapshot = () => disposed ? cleared : store.getSnapshot();
  function receive(items: FinishSubscriptionItem[]) {
    if (disposed) return;
    const previous = store.getSnapshot();
    const next = new Map(groupSubscriptionsByWorkspace(items));
    let changed = previous.size !== next.size;
    for (const [id, list] of next) {
      const old = previous.get(id);
      if (old?.length === list.length && list.every((item, i) => sameItem(item, old[i]!))) {
        next.set(id, old);
      } else {
        changed = true;
      }
    }
    if (changed) store.setSnapshot(next);
  }

  let release: (() => void) | undefined;
  try {
    release = source?.subscribe(receive, { onError: () => receive([]) });
  } catch {
    // Older hosts reject finish subscriptions synchronously.
  }
  return {
    subscribe: store.subscribe,
    getAllWorkspaceSubscriptions: snapshot,
    getWorkspaceSubscriptions: (id: string) => snapshot().get(id) ?? empty,
    dispose() {
      if (disposed) return;
      disposed = true;
      store.dispose();
      try { release?.(); } catch { /* The host may already be disconnected. */ }
      release = undefined;
    },
  };
}

type IndicatorOptions<Label> = Parameters<
  typeof createActivityIndicatorReconciler<CallbackActivityIndicatorState, Label>
>[0];

export function createCallbackIndicators<Label>(
  addActivityIndicator: IndicatorOptions<Label>["addActivityIndicator"],
  formatLabel: (state: CallbackActivityIndicatorState) => Label,
) {
  return createActivityIndicatorReconciler<CallbackActivityIndicatorState, Label>({
    id: "waiting-callbacks",
    addActivityIndicator,
    describe: state => ({ tone: state.tone, label: formatLabel(state) }),
    equal: (a, b) => a.tone === b.tone && a.count === b.count &&
      a.childNames.length === b.childNames.length &&
      a.childNames.every((name, i) => name === b.childNames[i]),
  });
}
