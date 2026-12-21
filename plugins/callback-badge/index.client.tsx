import {
  defineTranslations,
  type PluginClientContext,
  type PluginText,
} from "@getpaseo/plugin/client";
import { createActivityIndicatorReconciler } from "./client/controller";
import {
  deriveWorkspaceActivityIndicators,
  type CallbackActivityIndicatorState,
  type WatchedChildSummary,
} from "./client/select";
import { createCallbackStore } from "./client/store";

const messages = defineTranslations({
  resources: {
    en: {
      accessible_one: "Waiting on {{count}} callback",
      accessible_other: "Waiting on {{count}} callbacks",
      accessibleWithNames_one: "Waiting on {{count}} callback: {{names}}",
      accessibleWithNames_other: "Waiting on {{count}} callbacks: {{names}}",
    },
    "zh-CN": {
      accessible_other: "正在等待 {{count}} 个回调",
      accessibleWithNames_other: "正在等待 {{count}} 个回调：{{names}}",
    },
  },
});

interface ObservedAgent {
  readonly id: string;
  readonly background?: boolean;
  readonly title?: string | null;
  readonly status?: string;
  readonly attentionReason?: string | null;
}

function formatIndicatorLabel(state: CallbackActivityIndicatorState): PluginText {
  return state.childNames.length > 0
    ? messages.message("accessibleWithNames", {
        count: state.count,
        names: state.childNames.join(", "),
      })
    : messages.message("accessible", { count: state.count });
}

export default function contribute(client: PluginClientContext) {
  const store = createCallbackStore(client.paseo.agents.finishSubscriptions);
  const backgroundCallerIds = new Set<string>();
  const watchedChildrenById = new Map<string, WatchedChildSummary>();
  const lifetime = new AbortController();
  let stopped = false;

  const reconciler = createActivityIndicatorReconciler<PluginText>({
    addActivityIndicator: (contribution) => client.addActivityIndicator(contribution),
    formatLabel: formatIndicatorLabel,
  });

  const syncIndicators = () => {
    if (stopped) return;
    const desired = deriveWorkspaceActivityIndicators(store.getAllWorkspaceSubscriptions(), {
      backgroundCallerIds,
      watchedChildrenById,
    });
    reconciler.sync(desired);
  };

  const applyAgent = (agent: ObservedAgent) => {
    if (agent.background) {
      backgroundCallerIds.add(agent.id);
    } else {
      backgroundCallerIds.delete(agent.id);
    }
    watchedChildrenById.set(agent.id, {
      id: agent.id,
      title: agent.title ?? null,
      needsAttention: agent.status === "error" || agent.attentionReason === "permission",
    });
  };

  const unsubscribeStore = store.subscribe(syncIndicators);

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (stopped) return;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          if (stopped) return;
          backgroundCallerIds.clear();
          watchedChildrenById.clear();
          for (const { agent } of entries) {
            applyAgent(agent);
          }
          syncIndicators();
        },
        update: (message) => {
          if (stopped || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            backgroundCallerIds.delete(update.agentId);
            watchedChildrenById.delete(update.agentId);
          } else {
            applyAgent(update.agent);
          }
          syncIndicators();
        },
      });
    })
    .catch((error) => {
      if (!stopped) {
        console.error("Callback Badge: agent observation failed", error);
      }
    });

  syncIndicators();

  return () => {
    stopped = true;
    lifetime.abort();
    unsubscribeStore();
    reconciler.dispose();
    store.dispose();
  };
}
