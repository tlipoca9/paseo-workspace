import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginSurfaceProps,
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

  const cleanups = [
    client.addSettingsScreen({
      id: "connection",
      title: "分享服务",
      icon: "Link",
      Component: ConnectionSettings,
    }),
    client.addScreen({ id: "shares", title: "已分享链接", Component: Shares }),
    client.addAgentPanel({
      id: "share",
      title: "分享会话",
      icon: "Share2",
      Component: Preview,
    }),
    client.addSlashCommand({
      name: "share",
      description: "预览并分享当前会话",
      argumentHint: "",
      context: "agent",
      onSubmit({ openPanel }) {
        openPanel("share");
      },
    }),
    client.addCommandCenterItem({
      id: "share",
      title: "分享当前会话",
      icon: "Share2",
      context: "agent",
      onSelect({ openPanel }) {
        openPanel("share");
      },
    }),
    client.addCommandCenterItem({
      id: "shares",
      title: "管理已分享链接",
      icon: "Link",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "shares" });
      },
    }),
  ];

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
