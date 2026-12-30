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
 * Publishes live running background tasks (and terminal tasks still awaiting completion
 * notification delivery) to Paseo's server-side `server.activities` API.
 *
 * Ordering invariant:
 * - Running tasks are published with `wakesAgent: task.notifyOnCompletion`.
 * - Terminal tasks with `notifyOnCompletion && !notificationDelivered && !notificationAbandoned`
 *   stay published with `wakesAgent: true` across cold starts and retries until
 *   `deliverTerminalNotification` (`ref.notify(...)`) succeeds or exhausts retries, so Paseo's
 *   AttentionGate observes the queued turn before `wakesAgent` drops.
 */
export function bindServerActivities(
  manager: BackgroundTaskManager,
  activities: PluginAgentActivities | undefined,
): () => void {
  if (!activities) return () => {};

  const published = new Map<string, PublishedEntry>();
  let disposed = false;

  function shouldPublish(task: BgTaskSnapshot): { wakesAgent: boolean } | null {
    if (task.status === "running") {
      return { wakesAgent: task.notifyOnCompletion };
    }
    if (task.notifyOnCompletion && !task.notificationDelivered && !task.notificationAbandoned) {
      return { wakesAgent: true };
    }
    return null;
  }

  function sync(tasks: readonly BgTaskSnapshot[]) {
    if (disposed) return;
    const desired = new Map<string, PublishedEntry>();

    for (const task of tasks) {
      const decision = shouldPublish(task);
      if (!decision) continue;
      const agentId = task.agentId.trim();
      if (!agentId || !ACTIVITY_ID_PATTERN.test(task.id)) continue;
      desired.set(task.id, {
        agentId,
        label: formatActivityLabel(task),
        wakesAgent: decision.wakesAgent,
      });
    }

    for (const [taskId, entry] of [...published.entries()]) {
      if (!desired.has(taskId)) {
        published.delete(taskId);
        activities!.remove(entry.agentId, taskId);
      }
    }

    for (const [taskId, next] of desired.entries()) {
      const current = published.get(taskId);
      if (
        current &&
        current.agentId === next.agentId &&
        current.label === next.label &&
        current.wakesAgent === next.wakesAgent
      ) {
        continue;
      }
      if (current && current.agentId !== next.agentId) {
        activities!.remove(current.agentId, taskId);
      }

      activities!.upsert({
        id: taskId,
        agentId: next.agentId,
        state: "running",
        label: next.label,
        wakesAgent: next.wakesAgent,
        countsAsRunning: true,
        onStop: () => {
          try {
            manager.kill(undefined, taskId);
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
      published.set(taskId, next);
    }
  }

  // Publish tasks that survived restart (running or awaiting cold-start notification delivery).
  sync(manager.listAll());

  const unsubTasks = manager.subscribe((tasks) => {
    sync(tasks);
  });

  const unsubSettled = manager.onTerminalSettled(() => {
    sync(manager.listAll());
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
