interface Indicator<Label> {
  tone: "running" | "attention";
  label: Label;
  panelId?: string;
}

interface Registration<Label> {
  update(patch: Indicator<Label>): void;
  remove(): void;
}

export function createActivityIndicatorReconciler<State, Label>(options: {
  id: string;
  addActivityIndicator(input: Indicator<Label> & {
    id: string;
    workspaceId: string;
  }): Registration<Label>;
  describe(state: State): Indicator<Label>;
  equal?(previous: State, next: State): boolean;
}) {
  const active = new Map<string, { handle: Registration<Label>; state: State }>();
  const equal = options.equal ?? Object.is;
  let disposed = false;

  function remove(handle: Registration<Label>) {
    try {
      handle.remove();
    } catch (error) {
      console.error("Plugin indicator removal failed", error);
    }
  }

  return {
    sync(desired: ReadonlyMap<string, State>) {
      if (disposed) return;
      for (const [workspaceId, { handle }] of active) {
        if (desired.has(workspaceId)) continue;
        active.delete(workspaceId);
        remove(handle);
      }
      for (const [workspaceId, state] of desired) {
        const current = active.get(workspaceId);
        if (current && equal(current.state, state)) continue;
        const patch = options.describe(state);
        if (current) {
          current.handle.update(patch);
          current.state = state;
        } else {
          const handle = options.addActivityIndicator({ ...patch, id: options.id, workspaceId });
          active.set(workspaceId, { handle, state });
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { handle } of active.values()) remove(handle);
      active.clear();
    },
  };
}
