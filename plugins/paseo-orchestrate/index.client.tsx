import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ORCHESTRATE_METADATA_KEY } from "./shared/contracts.ts";
import { OrchestrateComposerToggle, OrchestrateSettingsScreen } from "./client/controls.tsx";

export default function contribute(client: PluginClientContext) {
  const removeComposerToggle = client.addComposerItem({
    id: "paseo-orchestrate-toggle",
    Component: OrchestrateComposerToggle,
  });

  const removeSettings = client.addSettingsScreen({
    id: "paseo-orchestrate-settings",
    title: "Orchestrate",
    icon: "GitBranch",
    Component: OrchestrateSettingsScreen,
  });

  const removeSlash = client.addSlashCommand({
    name: "orchestrate",
    description: "Toggle Orchestrate mode for this session (/orchestrate on | off)",
    argumentHint: "[on|off]",
    context: "agent",
    async onSubmit({ args, agent, composers }) {
      const normalized = args.trim().toLowerCase();
      const targetComposers = composers({ agentId: agent.id });
      for (const composer of targetComposers) {
        if (normalized === "on") {
          await composer.setMetadata({ [ORCHESTRATE_METADATA_KEY]: true });
        } else if (normalized === "off") {
          await composer.setMetadata({ [ORCHESTRATE_METADATA_KEY]: false });
        } else {
          const current = composer.agent.metadata[ORCHESTRATE_METADATA_KEY] === true;
          await composer.setMetadata({ [ORCHESTRATE_METADATA_KEY]: !current });
        }
      }
    },
  });

  return () => {
    removeSlash();
    removeSettings();
    removeComposerToggle();
  };
}
