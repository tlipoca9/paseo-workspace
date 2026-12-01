import type { PluginClientContext } from "@getpaseo/plugin/client";
import { omTriggerActionRpc } from "./shared/om-contracts.ts";
import { omMessages } from "./client/i18n.ts";
import { createOmComposerController } from "./client/om-composer-controller.tsx";
import { OmAgentPanel } from "./client/om-panel.tsx";
import { OmSettingsScreen } from "./client/om-settings.tsx";

const MEMORY_PANEL_ID = "memory";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "om-settings",
    title: omMessages.message("plugin.settingsTitle"),
    icon: "Brain",
    Component: OmSettingsScreen,
  });

  const removePanel = client.addAgentPanel({
    id: MEMORY_PANEL_ID,
    title: omMessages.message("plugin.panelTitle"),
    icon: "Brain",
    Component: OmAgentPanel,
  });

  const removeCommandCenter = client.addCommandCenterItem({
    id: "open-om-memory",
    context: "agent",
    title: omMessages.message("plugin.commandOpenTitle"),
    icon: "Brain",
    keywords: ["memory", "om", "observations", "reflections", "rollover", "观察记忆", "记忆"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open({
        panelId: `observational-memory/${MEMORY_PANEL_ID}`,
        params: { agentId: agent.id },
      });
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    context: "agent",
    name: "om",
    description: omMessages.message("plugin.slashDescription"),
    argumentHint: omMessages.message("plugin.slashHint"),
    async onSubmit({ agent, args, rpc, workspaceLayout }) {
      const sub = args.trim().toLowerCase();
      if (sub === "observe" || sub === "reflect" || sub === "rollover" || sub === "reset") {
        await rpc(omTriggerActionRpc, { agentId: agent.id, action: sub });
      }
      workspaceLayout.open({
        panelId: `observational-memory/${MEMORY_PANEL_ID}`,
        params: { agentId: agent.id },
      });
    },
  });

  const removePills = createOmComposerController(client, MEMORY_PANEL_ID);

  return () => {
    removePills();
    removeSlashCommand();
    removeCommandCenter();
    removePanel();
    removeSettings();
  };
}
