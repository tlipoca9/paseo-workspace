import React from "react";
import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { omSubscribeAgent, type OmAgentStatusSnapshot } from "../shared/om-contracts.ts";
import { omMessages } from "./i18n.ts";
import { OmPopoverContent } from "./om-panel.tsx";

function formatPillLabel(status: OmAgentStatusSnapshot): PluginText {
  if (status.activity === "observing") return omMessages.message("pill.observing");
  if (status.activity === "reflecting") return omMessages.message("pill.reflecting");
  if (status.activity === "dropping") return omMessages.message("pill.dropping");
  if (status.activity === "rolling_over") return omMessages.message("pill.rollingOver");
  if (status.activeObservations === 0 && status.recordedReflections === 0) {
    return omMessages.message("pill.idleEmpty");
  }
  return omMessages.message("pill.idleCounts", {
    obs: status.activeObservations,
    ref: status.recordedReflections,
  });
}

export function createOmComposerController(
  client: PluginClientContext,
  panelId: string,
): () => void {
  const pills = new Map<
    string,
    {
      registration: PluginButtonRegistration<PluginText>;
      unsubscribe: () => void;
    }
  >();
  let disposed = false;

  const openPanel = (workspaceId: string, agentId: string) => {
    try {
      client.workspaceLayout(workspaceId).open({
        panelId: `observational-memory/${panelId}`,
        params: { agentId },
      });
    } catch {
      // Workspace layout unavailable.
    }
  };

  const attachPill = (agentId: string, workspaceId: string) => {
    if (disposed || pills.has(agentId)) return;

    const PopoverComponent = (props: PluginButtonContentProps) => (
      <OmPopoverContent {...props} onOpenPanel={openPanel} />
    );

    const registration = client.addComposerPill({
      id: "om-pill",
      workspaceId,
      agentId,
      button: {
        title: omMessages.message("pill.title"),
        label: omMessages.message("pill.idleEmpty"),
        icon: "Brain",
        behavior: {
          kind: "popover",
          Content: PopoverComponent,
        },
      },
    });

    const subHandle = client.subscribe(omSubscribeAgent, { agentId }, (snapshot) => {
      if (disposed) return;
      registration.update({
        label: formatPillLabel(snapshot),
      });
    });

    pills.set(agentId, {
      registration,
      unsubscribe: () => subHandle(),
    });
  };

  const detachPill = (agentId: string) => {
    const entry = pills.get(agentId);
    if (!entry) return;
    pills.delete(agentId);
    entry.unsubscribe();
    entry.registration.remove();
  };

  // Seed pills for existing active non-background agents.
  void client.paseo.agents
    .list()
    .then((result) => {
      if (disposed) return;
      for (const entry of result.entries) {
        const agent = entry.agent;
        if (agent.background || agent.archivedAt || !agent.workspaceId) continue;
        attachPill(agent.id, agent.workspaceId);
      }
    })
    .catch(() => {});

  const unsubscribeAgents = client.paseo.agents.subscribe((event) => {
    if (disposed) return;
    if (event.kind === "upsert") {
      const a = event.agent;
      if (a.background || a.archivedAt || !a.workspaceId) {
        detachPill(a.id);
      } else {
        attachPill(a.id, a.workspaceId);
      }
    } else if (event.kind === "remove") {
      detachPill(event.agentId);
    }
  });

  return () => {
    disposed = true;
    unsubscribeAgents();
    for (const agentId of [...pills.keys()]) {
      detachPill(agentId);
    }
  };
}
