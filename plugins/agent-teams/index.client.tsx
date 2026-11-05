import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TeamPanel } from "./client/panel";
import { messages } from "./client/messages";
import { getTeam } from "./shared/contracts";
import { TeamSettingsScreen } from "./client/settings";
import { addTeamComposerPills } from "./client/composer-pill";
import { captainPlanningInstructions } from "./shared/captain";

export default function contribute(client: PluginClientContext) {
  const settings = client.addSettingsScreen({
    id: "teams",
    title: messages.message("templateSettings"),
    icon: "SlidersHorizontal",
    Component: TeamSettingsScreen,
  });
  const panel = client.addAgentPanel({
    id: "team",
    title: messages.message("title"),
    icon: "Users",
    Component: TeamPanel,
  });
  const command = client.addCommandCenterItem({
    id: "team",
    title: messages.message("open"),
    icon: "Users",
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("team");
    },
  });
  const slash = client.addSlashCommand({
    name: "team",
    description: messages.message("command"),
    argumentHint: "[goal]",
    context: "agent",
    async onSubmit({ args, agent, paseo, rpc, openPanel }) {
      openPanel("team");
      if (args) {
        if (!(await rpc(getTeam, { agentId: agent.id })).nativeToolsEnabled)
          throw new Error(client.i18n.t(messages, "toolsDisabled"));
        await paseo.agents
          .ref(agent.id)
          .send(
            (/^(?:立即执行(?:团队任务)?|(?:plan and )?execute (?:the team )?now|start (?:the )?team immediately|重新创建团队|新建团队|create a new team|start a new team)\s*[:：]/iu.test(
              args.trim()
            )
              ? args.trim()
              : `Work toward this team goal: ${args}`) +
              `\n${captainPlanningInstructions}`
          );
      }
    },
  });
  const pills = addTeamComposerPills(client);
  return () => {
    pills();
    settings();
    panel();
    command();
    slash();
  };
}
