import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { bgTasksSubscribe, BG_TASKS_PANEL_ID, type BgTaskSnapshot } from "./shared/contracts.ts";
import { bgMessages } from "./client/bg-i18n.ts";
import { BgPanel } from "./client/bg-panel.tsx";
import { createActivityIndicatorReconciler, createSubscriptionStore } from "@paseo-ws/kit/client";
import { resolveWorkspaceActivityIndicator, type WorkspaceActivityIndicatorState } from "./client/bg-utils.ts";

export default function contribute(client: PluginClientContext) {
  const store = createSubscriptionStore<BgTaskSnapshot[]>([], publish =>
    client.subscribe(bgTasksSubscribe, {}, event => publish(event.tasks)));
  const selection = createSubscriptionStore(new Map<string, string>());
  const PanelComponent = (props: PluginAgentPanelProps) => (
    <BgPanel key={props.params.agentId} {...props} store={store} selection={selection} />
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

  const indicators = createActivityIndicatorReconciler<WorkspaceActivityIndicatorState, PluginText>({
    id: "bg-tasks-activity",
    addActivityIndicator: input => client.addActivityIndicator(input),
    describe: ({ tone, count }) => ({
      tone, panelId: BG_TASKS_PANEL_ID,
      label: bgMessages.message(tone === "running" ? "activityRunning" : "activityAttention", { count }),
    }),
    equal: (a, b) => a.tone === b.tone && a.count === b.count,
  });

  function sync() {
    const groups = new Map<string, BgTaskSnapshot[]>();
    for (const task of store.getSnapshot()) {
      if (!task.workspaceId) continue;
      const group = groups.get(task.workspaceId) ?? [];
      group.push(task);
      groups.set(task.workspaceId, group);
    }
    const desired = new Map<string, WorkspaceActivityIndicatorState>();
    for (const [id, tasks] of groups) {
      const state = resolveWorkspaceActivityIndicator(tasks);
      if (state) desired.set(id, state);
    }
    indicators.sync(desired);
  }

  sync();
  const unsubscribe = store.subscribe(sync);
  const expiry = setInterval(sync, 60_000);
  return () => {
    clearInterval(expiry);
    unsubscribe();
    indicators.dispose();
    removeCommand();
    removePanel();
    selection.dispose();
    store.dispose();
  };
}
