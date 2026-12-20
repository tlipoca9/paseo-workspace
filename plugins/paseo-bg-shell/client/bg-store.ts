import type { PluginClientContext } from "@getpaseo/plugin/client";
import { bgTasksSubscribe, type BgTaskSnapshot } from "../shared/contracts.ts";

export interface BgStoreSnapshot {
  readonly tasks: readonly BgTaskSnapshot[];
  readonly selectedByAgent: Readonly<Record<string, string>>;
}

export interface BgTasksStore {
  getSnapshot(): readonly BgTaskSnapshot[];
  getState(): BgStoreSnapshot;
  selectTask(agentId: string, taskId: string): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

const INITIAL_STATE: BgStoreSnapshot = {
  tasks: [],
  selectedByAgent: {},
};

export function createBgTasksStore(client: PluginClientContext): BgTasksStore {
  let state: BgStoreSnapshot = INITIAL_STATE;
  const listeners = new Set<() => void>();
  let disposed = false;

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  };

  const handle = client.subscribe(bgTasksSubscribe, {}, (event) => {
    if (disposed) return;
    state = {
      ...state,
      tasks: event.tasks,
    };
    notify();
  });

  return {
    getSnapshot: () => state.tasks,
    getState: () => state,
    selectTask(agentId: string, taskId: string) {
      if (disposed) return;
      if (state.selectedByAgent[agentId] === taskId) return;
      state = {
        ...state,
        selectedByAgent: {
          ...state.selectedByAgent,
          [agentId]: taskId,
        },
      };
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      listeners.clear();
      try {
        handle();
      } catch {
        // Ignore unsubscribe error during teardown.
      }
    },
  };
}
