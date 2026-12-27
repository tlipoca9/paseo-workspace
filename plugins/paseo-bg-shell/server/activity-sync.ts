import type { PluginAgentActivities } from "@getpaseo/plugin/server";
import { TaskError, type BackgroundTaskManager, type BgTaskSnapshot } from "./manager.ts";

const MAX_ACTIVITY_LABEL_CHARS = 120;
const ACTIVITY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

interface PublishedEntry {
  readonly agentId: string;
  readonly label: string;
  readonly wakesAgent: boolean;
}

function formatActivityLabel(task: BgTaskSnapshot): string {
  const raw = task.name.trim() || task.command.trim() || task.id;
  return raw.replace(/\s+/g, " ").slice(0, MAX_ACTIVITY_LABEL_CHARS);
}

/**
 * Publishes live running background tasks to Paseo's server-side `server.activities` API.
 *
 * Ordering invariant:
 * - Only `task.status === "running"` tasks with a valid `agentId` are upserted.
 * - Removals happen strictly from `manager.onTerminalSettled(...)` so `notifyOnCompletion: true`
 *   tasks always finish awaiting `deliverTerminalNotification` (`ref.send(...)`) before dropping
 *   `wakesAgent` in the daemon's AttentionGate.
 */
export function bindServerActivities(
  manager: BackgroundTaskManager,
  activities: PluginAgentActivities | undefined,
): () => void {
  if (!activities) return () => {};

  const published = new Map<string, PublishedEntry>();
  let disposed = false;

  function upsertIfRunning(task: BgTaskSnapshot) {
    if (disposed || task.status !== "running") return;
    const agentId = task.agentId.trim();
    if (!agentId || !ACTIVITY_ID_PATTERN.test(task.id)) return;

    const label = formatActivityLabel(task);
    const wakesAgent = task.notifyOnCompletion;
    const current = published.get(task.id);
    if (
      current &&
      current.agentId === agentId &&
      current.label === label &&
      current.wakesAgent === wakesAgent
    ) {
      return;
    }

    activities!.upsert({
      id: task.id,
      agentId,
      state: "running",
      label,
      wakesAgent,
      countsAsRunning: true,
      onStop: () => {
        try {
          manager.kill(undefined, task.id);
        } catch (error) {
          if (
            error instanceof TaskError &&
            (error.code === "alreadyFinished" || error.code === "unknownTask")
          ) {
            return;
          }
          throw error;
        }
      },
    });
    published.set(task.id, { agentId, label, wakesAgent });
  }

  function removePublished(taskId: string) {
    const entry = published.get(taskId);
    if (!entry) return;
    published.delete(taskId);
    activities!.remove(entry.agentId, taskId);
  }

  // Publish tasks that survived restart and are still running after initial reconcileAll().
  for (const task of manager.listAll()) {
    upsertIfRunning(task);
  }

  const unsubTasks = manager.subscribe((tasks) => {
    for (const task of tasks) {
      upsertIfRunning(task);
    }
  });

  const unsubSettled = manager.onTerminalSettled((task) => {
    if (disposed) return;
    removePublished(task.id);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    unsubSettled();
    unsubTasks();
    for (const [taskId, entry] of published) {
      activities.remove(entry.agentId, taskId);
    }
    published.clear();
  };
}
