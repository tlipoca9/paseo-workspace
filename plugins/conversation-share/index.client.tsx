import type {
  PluginClientContext,
  PluginButtonRegistration,
  PluginSurfaceProps,
  PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { ConnectionSettings } from "./client/settings";
import { SharePreview } from "./client/preview";
import { SharedLinks } from "./client/shares";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings("connection");
  const openShares = () => client.openScreen({ screenId: "shares" });
  const Shares = (props: PluginSurfaceProps) => (
    <SharedLinks {...props} openSettings={openSettings} />
  );
  const Preview = (props: PluginAgentPanelProps) => (
    <SharePreview
      {...props}
      openSettings={openSettings}
      openShares={openShares}
    />
  );
  client.addSettingsScreen({
    id: "connection",
    title: "分享服务",
    icon: "Link",
    Component: ConnectionSettings,
  });
  client.addScreen({ id: "shares", title: "已分享链接", Component: Shares });
  client.addAgentPanel({
    id: "share",
    title: "分享会话",
    icon: "Share2",
    Component: Preview,
  });
  client.addSlashCommand({
    name: "share",
    description: "预览并分享当前会话",
    argumentHint: "",
    context: "agent",
    onSubmit({ openPanel }) {
      openPanel("share");
    },
  });
  client.addCommandCenterItem({
    id: "share",
    title: "分享当前会话",
    icon: "Share2",
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("share");
    },
  });
  client.addCommandCenterItem({
    id: "shares",
    title: "管理已分享链接",
    icon: "Link",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "shares" });
    },
  });
  const buttons = new Map<string, PluginButtonRegistration>();
  const lifetime = new AbortController();
  let stopped = false;
  const register = (agent: { id: string; workspaceId?: string | null }) => {
    if (stopped || !agent.workspaceId || buttons.has(agent.id)) return;
    const workspaceId = agent.workspaceId;
    buttons.set(
      agent.id,
      client.addComposerPill({
        id: "share",
        workspaceId,
        agentId: agent.id,
        button: {
          title: "分享当前会话",
          icon: "Share2",
          label: "分享",
          behavior: {
            kind: "action",
            onPress() {
              client.openPanel("share", { workspaceId, agentId: agent.id });
            },
          },
        },
      }),
    );
  };
  const clear = () => {
    for (const button of buttons.values()) button.remove();
    buttons.clear();
  };
  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          clear();
          for (const { agent } of entries) register(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            buttons.get(update.agentId)?.remove();
            buttons.delete(update.agentId);
          } else register(update.agent);
        },
      });
    })
    .catch((error) => {
      if (!stopped)
        console.error("Conversation Share: agent observation failed", error);
    });
  return () => {
    stopped = true;
    lifetime.abort();
    clear();
  };
}
