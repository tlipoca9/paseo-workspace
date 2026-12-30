import type { PluginAgentActivities } from "@getpaseo/plugin/server";
import type { RemoteExecActivityEntry, RemoteExecManager } from "./manager.ts";

const ACTIVITY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_ACTIVITY_LABEL_CHARS = 120;

interface PublishedEntry {
  readonly agentId: string;
  readonly label: string;
  readonly wakesAgent: boolean;
}

function sanitizeLabel(raw: string, fallbackId: string): string {
  const compact = raw.replace(/\s+/g, " ").trim() || fallbackId;
  return compact.slice(0, MAX_ACTIVITY_LABEL_CHARS);
}

/**
 * Publishes live remote jobs (and terminal jobs awaiting completion wake-up delivery)
 * to Paseo's server-side `server.activities` API.
 *
 * Ordering contract:
 * - Active jobs (`queued | syncing | running`) with a valid `owner.agentId` are published
 *   with `countsAsRunning: true`, `wakesAgent: notifyOnCompletion && waitMode === "background"`,
 *   and `onStop` wired to `manager.killJob(jobId)`.
 * - Terminal jobs still present in `pendingNotifications` stay published with `wakesAgent: true`
 *   until `paseo.agents.ref(agentId).notify(...)` finishes enqueuing the wake-up prompt (or drops
 *   the notification), so Paseo's AttentionGate observes the queued turn before `wakesAgent` drops.
 */
export function bindRemoteExecActivities(
  manager: RemoteExecManager,
  activities: PluginAgentActivities | undefined,
): () => void {
  if (!activities) return () => {};

  const published = new Map<string, PublishedEntry>();
  let disposed = false;

  function sync(): void {
    if (disposed) return;
    const desiredList: RemoteExecActivityEntry[] = manager.getAgentActivityEntries();
    const desiredById = new Map<string, PublishedEntry>();

    for (const entry of desiredList) {
      const agentId = entry.agentId.trim();
      if (!agentId || !ACTIVITY_ID_PATTERN.test(entry.id)) continue;
      desiredById.set(entry.id, {
        agentId,
        label: sanitizeLabel(entry.label, entry.id),
        wakesAgent: entry.wakesAgent,
      });
    }

    // Remove entries that are no longer active and no longer awaiting notification delivery
    for (const [id, prev] of [...published.entries()]) {
      if (!desiredById.has(id)) {
        published.delete(id);
        try {
          activities!.remove(prev.agentId, id);
        } catch {
          // Best-effort cleanup
        }
      }
    }

    // Upsert new or changed entries
    for (const [id, next] of desiredById.entries()) {
      const prev = published.get(id);
      if (
        prev &&
        prev.agentId === next.agentId &&
        prev.label === next.label &&
        prev.wakesAgent === next.wakesAgent
      ) {
        continue;
      }
      if (prev && prev.agentId !== next.agentId) {
        try {
          activities!.remove(prev.agentId, id);
        } catch {
          // Ignore stale removal failure
        }
      }
      try {
        activities!.upsert({
          id,
          agentId: next.agentId,
          state: "running",
          label: next.label,
          wakesAgent: next.wakesAgent,
          countsAsRunning: true,
          onStop: async () => {
            const res = await manager.killJob(id);
            if (!res.ok && res.code !== "job_not_found") {
              throw new Error(res.message);
            }
          },
        });
        published.set(id, next);
      } catch {
        // Ignore transient activity bus failure during shutdown
      }
    }
  }

  const unsub = manager.subscribeActivities(sync);
  sync();
  void manager.startupPromise.then(() => sync()).catch(() => undefined);

  return () => {
    if (disposed) return;
    disposed = true;
    unsub();
    for (const [id, entry] of published) {
      try {
        activities.remove(entry.agentId, id);
      } catch {
        // Best-effort cleanup
      }
    }
    published.clear();
  };
}
