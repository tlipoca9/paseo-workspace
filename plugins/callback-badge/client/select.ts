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
    const bucket = grouped.get(workspaceId);
    if (bucket) {
      bucket.push(item);
    } else {
      grouped.set(workspaceId, [item]);
    }
  }
  const frozen = new Map<string, readonly FinishSubscriptionItem[]>();
  for (const [workspaceId, bucket] of grouped) {
    frozen.set(workspaceId, Object.freeze(bucket));
  }
  return frozen;
}

/**
 * Exclude nested same-workspace delegations (e.g. M -> S1 -> G1 inside one workspace)
 * from the top-level count, because M's watch on S1 already covers S1's wait on G1.
 * Cross-workspace watches (M in W1 -> S1 in W2 -> G1 in W2) stay independent per workspace.
 */
export function deduplicateNestedCallbacks(
  workspaceSubs: readonly FinishSubscriptionItem[],
): readonly FinishSubscriptionItem[] {
  if (workspaceSubs.length <= 1) return workspaceSubs;

  const watchedLocalChildren = new Set<string>();
  for (const sub of workspaceSubs) {
    if (!sub.serverId) {
      watchedLocalChildren.add(sub.childAgentId);
    }
  }

  const topLevel = workspaceSubs.filter((sub) => !watchedLocalChildren.has(sub.callerAgentId));
  // Guard against degenerate cycles (A -> B and B -> A) erasing all entries.
  return topLevel.length > 0 ? topLevel : workspaceSubs;
}

export function deriveCallbackActivityIndicator(
  workspaceSubs: readonly FinishSubscriptionItem[],
  options: CallbackDerivationOptions = {},
): CallbackActivityIndicatorState | null {
  const { backgroundCallerIds, watchedChildrenById } = options;
  const visibleSubs = backgroundCallerIds?.size
    ? workspaceSubs.filter((sub) => !backgroundCallerIds.has(sub.callerAgentId))
    : workspaceSubs;
  if (visibleSubs.length === 0) return null;

  const topLevelSubs = deduplicateNestedCallbacks(visibleSubs);

  let needsAttention = false;
  if (watchedChildrenById?.size) {
    // Check all visible watches (including nested grandchildren) so a blocked grandchild
    // still surfaces as attention on the workspace indicator.
    for (const sub of visibleSubs) {
      if (sub.serverId) continue;
      if (watchedChildrenById.get(sub.childAgentId)?.needsAttention) {
        needsAttention = true;
        break;
      }
    }
  }

  const childNames: string[] = [];
  if (watchedChildrenById?.size) {
    const seenNames = new Set<string>();
    for (const sub of topLevelSubs) {
      if (sub.serverId) continue;
      const rawTitle = watchedChildrenById.get(sub.childAgentId)?.title;
      const title = rawTitle?.trim();
      if (title && !seenNames.has(title)) {
        seenNames.add(title);
        childNames.push(title);
      }
    }
  }

  return {
    count: topLevelSubs.length,
    tone: needsAttention ? "attention" : "running",
    childNames,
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
