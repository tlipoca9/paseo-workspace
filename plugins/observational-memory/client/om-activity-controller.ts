import type {
  PluginActivityIndicatorRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { deriveWorkspaceOmIndicator } from "../shared/om-activity.ts";
import { omSubscribeAgent, type OmWorkerActivity } from "../shared/om-contracts.ts";
import { omMessages } from "./i18n.ts";

interface TrackedAgent {
  agentId: string;
  workspaceId: string;
  activity: OmWorkerActivity;
  unsubscribe: () => void;
}

const INDICATOR_ID = "om-activity";

/**
 * Publishes quiet workspace-scoped activity indicators only while Observational Memory
 * is actively observing, reflecting, dropping, or rolling over. Removes the indicator
 * immediately when idle so the canvas stays quiet by default.
 */
export function createOmActivityController(
  client: PluginClientContext,
  panelId: string,
): () => void {
  const agents = new Map<string, TrackedAgent>();
  const indicatorsByWorkspace = new Map<
    string,
    { registration: PluginActivityIndicatorRegistration<PluginText>; agentId?: string }
  >();
  const qualifiedPanelId = `observational-memory/${panelId}`;
  let disposed = false;

  const syncWorkspaceIndicator = (workspaceId: string) => {
    const workspaceAgents: { agentId: string; activity: OmWorkerActivity }[] = [];
    for (const tracked of agents.values()) {
      if (tracked.workspaceId === workspaceId) {
        workspaceAgents.push({ agentId: tracked.agentId, activity: tracked.activity });
      }
    }

    const derived = deriveWorkspaceOmIndicator(workspaceAgents);
    const existing = indicatorsByWorkspace.get(workspaceId);

    if (!derived.active || !derived.labelKey) {
      if (existing) {
        indicatorsByWorkspace.delete(workspaceId);
        existing.registration.remove();
      }
      return;
    }

    const label = omMessages.message(derived.labelKey);
    if (existing && existing.agentId === derived.agentId) {
      existing.registration.update({
        tone: derived.tone,
        panelId: qualifiedPanelId,
        label,
      });
      return;
    }

    if (existing) {
      indicatorsByWorkspace.delete(workspaceId);
      existing.registration.remove();
    }

    const registration = client.addActivityIndicator({
      id: INDICATOR_ID,
      workspaceId,
      agentId: derived.agentId,
      tone: derived.tone,
      panelId: qualifiedPanelId,
      label,
    });
    indicatorsByWorkspace.set(workspaceId, { registration, agentId: derived.agentId });
  };

  const detachAgent = (agentId: string) => {
    const existing = agents.get(agentId);
    if (!existing) return;
    agents.delete(agentId);
    existing.unsubscribe();
    syncWorkspaceIndicator(existing.workspaceId);
  };

  const attachAgent = (agentId: string, workspaceId: string) => {
    if (disposed) return;
    const existing = agents.get(agentId);
    if (existing) {
      if (existing.workspaceId === workspaceId) return;
      const prevWorkspaceId = existing.workspaceId;
      existing.workspaceId = workspaceId;
      syncWorkspaceIndicator(prevWorkspaceId);
      syncWorkspaceIndicator(workspaceId);
      return;
    }

    const tracked: TrackedAgent = {
      agentId,
      workspaceId,
      activity: "idle",
      unsubscribe: () => {},
    };

    const subHandle = client.subscribe(omSubscribeAgent, { agentId }, (snapshot) => {
      if (disposed) return;
      const current = agents.get(agentId);
      if (!current) return;
      if (current.activity === snapshot.activity) return;
      current.activity = snapshot.activity;
      syncWorkspaceIndicator(current.workspaceId);
    });
    tracked.unsubscribe = () => subHandle();
    agents.set(agentId, tracked);
  };

  const lifetime = new AbortController();

  const applyAgent = (agent: {
    id: string;
    background?: boolean;
    archivedAt?: string | null;
    workspaceId?: string | null;
  }) => {
    if (agent.background || agent.archivedAt || !agent.workspaceId) {
      detachAgent(agent.id);
    } else {
      attachAgent(agent.id, agent.workspaceId);
    }
  };

  // Subscribe to the live daemon agent list so newly created and archived agents stay synced.
  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (disposed) return;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          if (disposed) return;
          const seenIds = new Set<string>();
          for (const { agent } of entries) {
            seenIds.add(agent.id);
            applyAgent(agent);
          }
          for (const existingId of [...agents.keys()]) {
            if (!seenIds.has(existingId)) {
              detachAgent(existingId);
            }
          }
        },
        update: (message) => {
          if (disposed || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            detachAgent(update.agentId);
          } else {
            applyAgent(update.agent);
          }
        },
      });
    })
    .catch(() => {});

  return () => {
    disposed = true;
    lifetime.abort();
    for (const agentId of [...agents.keys()]) {
      const tracked = agents.get(agentId);
      agents.delete(agentId);
      tracked?.unsubscribe();
    }
    for (const [workspaceId, entry] of [...indicatorsByWorkspace.entries()]) {
      indicatorsByWorkspace.delete(workspaceId);
      entry.registration.remove();
    }
  };
}
