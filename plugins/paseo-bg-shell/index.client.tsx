import { useMemo, useSyncExternalStore } from "react";
import {
  useAgents,
  useTranslation,
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginText,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { BG_TASKS_PANEL_ID, type BgTaskSnapshot } from "./shared/contracts.ts";
import { bgMessages } from "./client/bg-i18n.ts";
import { BgTasksAgentPanel, BgTasksPopoverContent } from "./client/bg-panel.tsx";
import { createBgTasksStore, type BgTasksStore } from "./client/bg-store.ts";
import { resolveComposerPillState, resolveWorkspaceBadgeState } from "./client/bg-utils.ts";

function BgWorkspaceRowBadge({
  host,
  workspaceId,
  store,
}: PluginWorkspaceRowBadgeItemProps & { store: BgTasksStore }) {
  const { t } = useTranslation(bgMessages);
  const allTasks = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const workspaceAgentsQuery = useMemo(
    () => ({
      hosts: [host.id],
      where: (agent: { readonly workspaceId?: string | null }) =>
        agent.workspaceId === workspaceId,
    }),
    [host.id, workspaceId],
  );
  const workspaceAgents = useAgents(workspaceAgentsQuery);

  const agentIds = useMemo(
    () => new Set(workspaceAgents.map((a) => a.id)),
    [workspaceAgents],
  );

  const matching = useMemo(
    () =>
      allTasks.filter(
        (task) => task.workspaceId === workspaceId || agentIds.has(task.agentId),
      ),
    [allTasks, workspaceId, agentIds],
  );

  const badge = resolveWorkspaceBadgeState(matching);
  if (!badge) {
    return null;
  }

  return (
    <WorkspaceRowBadge
      icon="Terminal"
      label={t("badgeRunning", { count: badge.runningCount })}
      tone="info"
    />
  );
}

function pillPresentationForTasks(tasks: readonly BgTaskSnapshot[]): {
  label: PluginText;
  icon: "Terminal";
} {
  const pill = resolveComposerPillState(tasks);
  if (pill?.kind === "running") {
    return { icon: "Terminal", label: bgMessages.message("pillRunning", { count: pill.count }) };
  }
  return {
    icon: "Terminal",
    label: bgMessages.message("pillTasks", { count: pill?.count ?? tasks.length }),
  };
}

export default function contribute(client: PluginClientContext) {
  const store = createBgTasksStore(client);

  const openPanel = (workspaceId: string, agentId: string, taskId?: string) => {
    if (taskId) {
      store.selectTask(agentId, taskId);
    }
    try {
      client.workspaceLayout(workspaceId).open({
        panelId: `paseo-bg-shell/${BG_TASKS_PANEL_ID}`,
        params: { agentId },
      });
    } catch {
      // Layout unavailable.
    }
  };

  const BadgeComponent = (props: PluginWorkspaceRowBadgeItemProps) => (
    <BgWorkspaceRowBadge {...props} store={store} />
  );
  const removeBadge = client.addWorkspaceRowBadgeItem({
    id: "bg-tasks",
    title: bgMessages.message("badgeToggle"),
    icon: "Terminal",
    Component: BadgeComponent,
  });

  const PanelComponent = (props: PluginAgentPanelProps) => (
    <BgTasksAgentPanel {...props} store={store} />
  );
  const removePanel = client.addAgentPanel({
    id: BG_TASKS_PANEL_ID,
    title: bgMessages.message("panelTitle"),
    icon: "Terminal",
    Component: PanelComponent,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-bg-tasks",
    context: "agent",
    title: bgMessages.message("commandOpen"),
    icon: "Terminal",
    keywords: ["bg", "background", "shell", "tasks", "logs", "后台", "任务"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open({
        panelId: `paseo-bg-shell/${BG_TASKS_PANEL_ID}`,
        params: { agentId: agent.id },
      });
    },
  });

  // Dynamically attach composer pills only for agents that actually have tasks.
  const pills = new Map<string, PluginButtonRegistration<PluginText>>();

  const syncPills = () => {
    const byAgent = new Map<string, BgTaskSnapshot[]>();
    for (const task of store.getSnapshot()) {
      const list = byAgent.get(task.agentId) ?? [];
      list.push(task);
      byAgent.set(task.agentId, list);
    }

    for (const [agentId, reg] of pills.entries()) {
      const list = byAgent.get(agentId);
      if (!list || list.length === 0) {
        reg.remove();
        pills.delete(agentId);
      } else {
        const next = pillPresentationForTasks(list);
        reg.update({ label: next.label, icon: next.icon });
      }
    }

    for (const [agentId, list] of byAgent.entries()) {
      if (pills.has(agentId)) continue;
      const workspaceId = list.find((t) => t.workspaceId)?.workspaceId;
      if (!workspaceId) continue;

      const PopoverComponent = (props: PluginButtonContentProps) => (
        <BgTasksPopoverContent
          {...props}
          agentId={agentId}
          workspaceId={workspaceId}
          store={store}
          onOpenPanel={openPanel}
        />
      );

      const pres = pillPresentationForTasks(list);
      const reg = client.addComposerPill({
        id: "bg-tasks-pill",
        workspaceId,
        agentId,
        button: {
          title: bgMessages.message("pillTitle"),
          label: pres.label,
          icon: pres.icon,
          behavior: {
            kind: "popover",
            Content: PopoverComponent,
          },
        },
      });
      pills.set(agentId, reg);
    }
  };

  syncPills();
  const unsubPills = store.subscribe(syncPills);

  return () => {
    unsubPills();
    for (const reg of pills.values()) {
      reg.remove();
    }
    pills.clear();
    removeCommand();
    removePanel();
    removeBadge();
    store.dispose();
  };
}
