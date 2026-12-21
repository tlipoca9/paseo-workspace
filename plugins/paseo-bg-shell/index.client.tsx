import type {
  PluginActivityIndicatorRegistration,
  PluginAgentPanelProps,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { BG_TASKS_PANEL_ID, type BgTaskSnapshot } from "./shared/contracts.ts";
import { bgMessages } from "./client/bg-i18n.ts";
import { BgTasksAgentPanel } from "./client/bg-panel.tsx";
import { createBgTasksStore } from "./client/bg-store.ts";
import { resolveWorkspaceActivityIndicator } from "./client/bg-utils.ts";

const ACTIVITY_INDICATOR_ID = "bg-tasks-activity";

function activityLabelForState(state: {
  readonly tone: "running" | "attention";
  readonly count: number;
}): PluginText {
  return bgMessages.message(
    state.tone === "running" ? "activityRunning" : "activityAttention",
    { count: state.count },
  );
}

export default function contribute(client: PluginClientContext) {
  const store = createBgTasksStore(client);

  const PanelComponent = (props: PluginAgentPanelProps) => (
    <BgTasksAgentPanel {...props} store={store} />
  );
  const removePanel = client.addAgentPanel({
    id: BG_TASKS_PANEL_ID,
    title: bgMessages.message("panelTitle"),
    icon: "Terminal",
    locations: ["drawer"],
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

  // Workspace-scoped quiet activity indicators: running / attention / removed when clean.
  const indicators = new Map<string, PluginActivityIndicatorRegistration<PluginText>>();

  const syncIndicators = () => {
    const byWorkspace = new Map<string, BgTaskSnapshot[]>();
    for (const task of store.getSnapshot()) {
      if (!task.workspaceId) continue;
      const list = byWorkspace.get(task.workspaceId) ?? [];
      list.push(task);
      byWorkspace.set(task.workspaceId, list);
    }

    const nowMs = Date.now();

    for (const [workspaceId, reg] of indicators.entries()) {
      const list = byWorkspace.get(workspaceId);
      const next = list ? resolveWorkspaceActivityIndicator(list, nowMs) : null;
      if (!next) {
        reg.remove();
        indicators.delete(workspaceId);
      } else {
        reg.update({
          tone: next.tone,
          panelId: BG_TASKS_PANEL_ID,
          label: activityLabelForState(next),
        });
      }
    }

    for (const [workspaceId, list] of byWorkspace.entries()) {
      if (indicators.has(workspaceId)) continue;
      const next = resolveWorkspaceActivityIndicator(list, nowMs);
      if (!next) continue;

      const reg = client.addActivityIndicator({
        id: ACTIVITY_INDICATOR_ID,
        workspaceId,
        tone: next.tone,
        panelId: BG_TASKS_PANEL_ID,
        label: activityLabelForState(next),
      });
      indicators.set(workspaceId, reg);
    }
  };

  syncIndicators();
  const unsubIndicators = store.subscribe(syncIndicators);

  return () => {
    unsubIndicators();
    for (const reg of indicators.values()) {
      reg.remove();
    }
    indicators.clear();
    removeCommand();
    removePanel();
    store.dispose();
  };
}
