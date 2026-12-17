import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  defineTranslations,
  useAgents,
  useTranslation,
  type PluginClientContext,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import {
  deriveCallbackBadgeState,
  type FinishSubscriptionItem,
  type WatchedChildSummary,
} from "./client/select";
import { createCallbackStore } from "./client/store";

const messages = defineTranslations({
  resources: {
    en: {
      toggleTitle: "Waiting callbacks",
      badge_one: "{{count}} callback",
      badge_other: "{{count}} callbacks",
      accessibleWithNames_one: "Waiting on {{count}} callback: {{names}}",
      accessibleWithNames_other: "Waiting on {{count}} callbacks: {{names}}",
    },
    "zh-CN": {
      toggleTitle: "等待回调",
      badge_other: "等 {{count}} 个回调",
      accessibleWithNames_other: "等待 {{count}} 个回调：{{names}}",
    },
  },
});

const CHILD_TONE_WARNING = "warning";
const CHILD_TONE_INFO = "info";

function ActiveWorkspaceCallbackBadge({
  hostId,
  workspaceSubs,
}: {
  hostId: string;
  workspaceSubs: readonly FinishSubscriptionItem[];
}) {
  const { t } = useTranslation(messages);

  const callerIds = useMemo(
    () => new Set(workspaceSubs.map((sub) => sub.callerAgentId)),
    [workspaceSubs],
  );
  const localChildIds = useMemo(
    () => new Set(workspaceSubs.filter((sub) => !sub.serverId).map((sub) => sub.childAgentId)),
    [workspaceSubs],
  );

  const backgroundCallerQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (agent: { readonly id: string; readonly background: boolean }) =>
        callerIds.has(agent.id) && agent.background,
    }),
    [hostId, callerIds],
  );
  const backgroundCallerRefs = useAgents(backgroundCallerQuery);

  const watchedChildQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (agent: { readonly id: string }) => localChildIds.has(agent.id),
      groupBy: (agent: {
        readonly id: string;
        readonly title: string | null;
        readonly status: string;
        readonly attentionReason: string | null;
      }) => ({
        key: agent.id,
        title: agent.title ?? undefined,
        color:
          agent.status === "error" || agent.attentionReason === "permission"
            ? CHILD_TONE_WARNING
            : CHILD_TONE_INFO,
      }),
    }),
    [hostId, localChildIds],
  );
  const watchedChildGroups = useAgents(watchedChildQuery);

  const badge = useMemo(() => {
    const backgroundCallerIds = new Set(backgroundCallerRefs.map((ref) => ref.id));
    const watchedChildrenById = new Map<string, WatchedChildSummary>();
    for (const group of watchedChildGroups) {
      watchedChildrenById.set(group.key, {
        id: group.key,
        title: group.title,
        needsAttention: group.color === CHILD_TONE_WARNING,
      });
    }
    return deriveCallbackBadgeState(workspaceSubs, {
      backgroundCallerIds,
      watchedChildrenById,
    });
  }, [workspaceSubs, backgroundCallerRefs, watchedChildGroups]);

  if (!badge) return null;

  const label = t("badge", { count: badge.count });
  const accessibilityLabel =
    badge.childNames.length > 0
      ? t("accessibleWithNames", {
          count: badge.count,
          names: badge.childNames.join(", "),
        })
      : label;

  return (
    <WorkspaceRowBadge
      icon="Clock"
      label={label}
      tone={badge.tone}
      accessibilityLabel={accessibilityLabel}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const store = createCallbackStore(client.paseo.agents.finishSubscriptions);

  function WorkspaceCallbackBadge({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const getSnapshot = useCallback(
      () => store.getWorkspaceSubscriptions(workspaceId),
      [workspaceId],
    );
    const workspaceSubs = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
    if (workspaceSubs.length === 0) return null;
    return <ActiveWorkspaceCallbackBadge hostId={host.id} workspaceSubs={workspaceSubs} />;
  }

  const removeBadge = client.addWorkspaceRowBadgeItem({
    id: "waiting-callbacks",
    title: messages.message("toggleTitle"),
    icon: "Clock",
    Component: WorkspaceCallbackBadge,
  });

  return () => {
    removeBadge();
    store.dispose();
  };
}
