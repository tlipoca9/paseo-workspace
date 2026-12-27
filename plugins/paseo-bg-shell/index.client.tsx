import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { bgTasksSubscribe, BG_TASKS_PANEL_ID, type BgTaskSnapshot } from "./shared/contracts.ts";
import { bgMessages } from "./client/bg-i18n.ts";
import bgCss from "./client/bg-panel.css";
import { BgPanel } from "./client/bg-panel.tsx";
import { createActivityIndicatorReconciler, createSubscriptionStore } from "@paseo-ws/kit/client";
import {
  collectWorkspaceActivityIndicators,
  type WorkspaceActivityIndicatorState,
} from "./client/bg-utils.ts";

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("bg-shell", bgCss);
  const store = createSubscriptionStore<BgTaskSnapshot[]>([], publish =>
    client.subscribe(bgTasksSubscribe, {}, event => publish(event.tasks)));
  const selection = createSubscriptionStore(new Map<string, string>());
  const PanelComponent = (props: PluginAgentPanelProps) => (
    <BgPanel key={props.params.agentId} {...props} store={store} selection={selection} />
  );
  const removePanel = client.addAgentPanel({
    id: BG_TASKS_PANEL_ID,
    title: bgMessages.message("panelTitle"),
    icon: "Layers",
    locations: ["drawer"],
    Component: PanelComponent,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-bg-tasks",
    context: "agent",
    title: bgMessages.message("commandOpen"),
    icon: "Layers",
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
      label: bgMessages.message("activityAttention", { count }),
    }),
    equal: (a, b) => a.tone === b.tone && a.count === b.count,
  });

  function sync() {
    indicators.sync(collectWorkspaceActivityIndicators(store.getSnapshot()));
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
