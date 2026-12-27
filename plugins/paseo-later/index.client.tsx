import {
  defineTranslations,
  type PluginClientContext,
  type PluginText,
} from "@getpaseo/plugin/client";
import { createIdempotencyKey, LATER_PILL_ID } from "./shared/contracts.ts";
import { parkCurrentDraft } from "./client/composer-actions.ts";
import { createLaterPopover } from "./client/later-popover.tsx";
import { createLaterClientStore } from "./client/later-store.ts";
import { createLaterPillIcon } from "./client/pill-icon.tsx";
import { createPillReconciler, type PillTarget } from "./client/pill-reconciler.ts";

const messages = defineTranslations({
  resources: {
    en: {
      pillEmpty: "Later",
      pillCount: "Later {{count}}",
      commandDescription: "Park a follow-up item without interrupting the agent",
      commandHint: "<item text>",
      parkDraftTitle: "Park current draft to Later",
    },
    "zh-CN": {
      pillEmpty: "待议",
      pillCount: "待议 {{count}}",
      commandDescription: "记一笔待议事项（不打断当前对话）",
      commandHint: "<待议内容>",
      parkDraftTitle: "暂存当前草稿到待议",
    },
  },
});

function formatPillText(openCount: number): PluginText {
  return openCount > 0
    ? messages.message("pillCount", { count: openCount })
    : messages.message("pillEmpty");
}

export default function contribute(client: PluginClientContext) {
  const store = createLaterClientStore(client);
  const icon = createLaterPillIcon(store);
  const PopoverContent = createLaterPopover(store, client);

  const reconciler = createPillReconciler({
    id: LATER_PILL_ID,
    addComposerPill: (contribution) => client.addComposerPill(contribution),
    icon,
    Content: PopoverContent,
    formatLabel: formatPillText,
    formatTitle: formatPillText,
  });

  const syncPills = () => {
    const { activeAgents } = store.getSnapshot();
    const targets = new Map<string, PillTarget>();
    for (const [agentId, tracked] of activeAgents) {
      targets.set(agentId, {
        agentId: tracked.agentId,
        workspaceId: tracked.workspaceId,
        openCount: store.getOpenCount(agentId),
      });
    }
    reconciler.sync(targets);
  };

  const unsubscribeStore = store.subscribe(syncPills);
  syncPills();

  const removeSlashCommand = client.addSlashCommand({
    name: "later",
    context: "agent",
    description: messages.message("commandDescription"),
    argumentHint: messages.message("commandHint"),
    async onSubmit({ args, agent, composers }) {
      const trimmed = args.trim();
      if (!trimmed) {
        throw new Error("请输入待议内容，例如：/later 检查边界条件");
      }
      store.registerDiscoveredAgent(agent.id, agent.workspaceId);
      try {
        await store.mutate({
          type: "add",
          agentId: agent.id,
          text: trimmed,
          idempotencyKey: createIdempotencyKey(),
        });
      } catch (error) {
        const composer = composers({ agentId: agent.id })[0];
        if (composer && composer.prompt.trim() === "") {
          composer.setPrompt(`/later ${args}`);
        }
        throw error;
      }
    },
  });

  const removeParkDraftCommand = client.addCommandCenterItem({
    id: "park-draft",
    title: messages.message("parkDraftTitle"),
    icon: "Clock",
    keywords: ["later", "draft", "park", "待议", "暂存", "草稿"],
    context: "agent",
    async onSelect({ agent, composers }) {
      store.registerDiscoveredAgent(agent.id, agent.workspaceId);
      const result = await parkCurrentDraft({
        agentId: agent.id,
        getComposer: () => composers({ agentId: agent.id })[0],
        mutate: (mutation) => store.mutate(mutation),
      });
      if (result.status === "empty") {
        throw new Error("当前输入框为空，没有可暂存的草稿");
      }
    },
  });

  return () => {
    removeParkDraftCommand();
    removeSlashCommand();
    unsubscribeStore();
    reconciler.dispose();
    store.dispose();
  };
}
