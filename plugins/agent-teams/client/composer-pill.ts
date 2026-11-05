import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";

export function addTeamComposerPills(client: PluginClientContext) {
  const pills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  const lifetime = new AbortController();
  let stopped = false;
  const remove = (agentId: string) => {
    pills.get(agentId)?.button.remove();
    pills.delete(agentId);
  };
  const clear = () => {
    for (const { button } of pills.values()) button.remove();
    pills.clear();
  };
  const register = (agent: { id: string; workspaceId?: string | null }) => {
    if (stopped) return;
    const workspaceId = agent.workspaceId;
    if (workspaceId && pills.get(agent.id)?.workspaceId === workspaceId) return;
    remove(agent.id);
    if (!workspaceId) return;
    const button = client.addComposerPill({
      id: "team",
      workspaceId,
      agentId: agent.id,
      button: {
        title: "Agent Teams",
        icon: "Users",
        label: "Agent Teams",
        behavior: {
          kind: "action",
          onPress() {
            client.openPanel("team", { workspaceId, agentId: agent.id });
          },
        },
      },
    });
    pills.set(agent.id, { workspaceId, button });
  };
  // Sync snapshots include the full active directory instead of only the first page.
  void client.paseo.agents
    .list({ scope: "active", sync: {}, subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (stopped) return;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          clear();
          for (const { agent } of entries) register(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") remove(update.agentId);
          else register(update.agent);
        },
      });
    })
    .catch((error) => {
      if (!stopped) console.error("Agent Teams: agent observation failed", error);
    });
  return () => {
    stopped = true;
    lifetime.abort();
    clear();
  };
}
