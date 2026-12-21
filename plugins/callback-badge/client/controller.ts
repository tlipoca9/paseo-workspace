import type {
  CallbackActivityIndicatorState,
  CallbackActivityIndicatorTone,
} from "./select.ts";

export interface ActivityIndicatorContributionInput<Label> {
  readonly id: string;
  readonly workspaceId: string;
  readonly tone: CallbackActivityIndicatorTone;
  readonly label?: Label;
}

export interface ActivityIndicatorHandle<Label> {
  update(
    patch: Partial<Pick<ActivityIndicatorContributionInput<Label>, "tone" | "label">>,
  ): void;
  remove(): void;
}

export interface ActivityIndicatorReconciler {
  sync(desired: ReadonlyMap<string, CallbackActivityIndicatorState>): void;
  dispose(): void;
}

interface TrackedIndicator<Label> {
  readonly handle: ActivityIndicatorHandle<Label>;
  state: CallbackActivityIndicatorState;
}

function sameState(
  left: CallbackActivityIndicatorState,
  right: CallbackActivityIndicatorState,
): boolean {
  return (
    left.tone === right.tone &&
    left.count === right.count &&
    left.childNames.length === right.childNames.length &&
    left.childNames.every((name, index) => name === right.childNames[index])
  );
}

export function createActivityIndicatorReconciler<Label>(options: {
  addActivityIndicator(
    contribution: ActivityIndicatorContributionInput<Label>,
  ): ActivityIndicatorHandle<Label>;
  formatLabel(state: CallbackActivityIndicatorState): Label;
}): ActivityIndicatorReconciler {
  const active = new Map<string, TrackedIndicator<Label>>();
  let disposed = false;

  return {
    sync(desired) {
      if (disposed) return;

      for (const [workspaceId, tracked] of active) {
        if (!desired.has(workspaceId)) {
          tracked.handle.remove();
          active.delete(workspaceId);
        }
      }

      for (const [workspaceId, nextState] of desired) {
        const existing = active.get(workspaceId);
        if (!existing) {
          const handle = options.addActivityIndicator({
            id: "waiting-callbacks",
            workspaceId,
            tone: nextState.tone,
            label: options.formatLabel(nextState),
          });
          active.set(workspaceId, { handle, state: nextState });
          continue;
        }

        if (sameState(existing.state, nextState)) continue;
        existing.handle.update({
          tone: nextState.tone,
          label: options.formatLabel(nextState),
        });
        existing.state = nextState;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const tracked of active.values()) {
        tracked.handle.remove();
      }
      active.clear();
    },
  };
}
