import React, { useRef, useSyncExternalStore, type ComponentType } from "react";
import type {
  PluginButton,
  PluginButtonMenuEntry,
  PluginClientContext,
  PluginSidebarItemProps,
  PluginText,
} from "@getpaseo/plugin/client";
import { Badge, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOARD_SCREEN_ID,
  boardBotOpenRpc,
  type BoardState,
} from "../shared/contracts.ts";
import { visible, type BoardWorkspaceInput } from "./board-model.ts";
import type { BoardClientStore } from "./board-store.ts";

export interface BotOpenTarget {
  workspaceId: string;
  agentId: string;
}

export function openBotWorkspaceAndFocus(
  client: Pick<PluginClientContext, "workspaceLayout" | "openWorkspace" | "openScreen">,
  result: BotOpenTarget,
  fallbackScreenId = BOARD_SCREEN_ID,
): void {
  try {
    client.workspaceLayout(result.workspaceId).open({
      panelId: "paseo/agent",
      params: { agentId: result.agentId },
    });
  } catch {
    // Cold workspaces may not have a live layout handle yet.
  }

  if (client.openWorkspace) {
    client.openWorkspace({ workspaceId: result.workspaceId });
  } else {
    client.openScreen({
      screenId: fallbackScreenId,
      params: { jumpWorkspaceId: result.workspaceId },
    });
  }
}

export function countBotAttentionItems(snapshot: {
  state: BoardState | null;
  workspaces: readonly BoardWorkspaceInput[];
}): number {
  const { state, workspaces } = snapshot;
  if (!state) return 0;

  const pendingTodos = state.todos.filter(todo => todo.status === "pending").length;
  const needsInputWorkspaces = new Set(
    workspaces
      .filter(ws => visible(ws) && ws.status === "needs_input")
      .map(ws => ws.id),
  );
  const attentionTopics = state.topics.filter(topic => {
    if (topic.archived) return false;
    if (topic.dispatch?.status === "needs_clarification") return true;
    return topic.workspaceIds.some(id => needsInputWorkspaces.has(id));
  }).length;

  return pendingTodos + attentionTopics;
}

export function createBotSidebarEntry({
  client,
  store,
}: {
  client: PluginClientContext;
  store: Pick<BoardClientStore, "subscribe" | "getSnapshot">;
}): ComponentType<PluginSidebarItemProps> {
  return function BotSidebarEntry(_props: PluginSidebarItemProps) {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const toast = useToast();
    const openingRef = useRef(false);
    const count = countBotAttentionItems(snapshot);

    async function handlePress() {
      if (openingRef.current) return;
      openingRef.current = true;
      try {
        const response = await client.rpc(boardBotOpenRpc, {});
        if (!response.ok) throw new Error(response.error);
        openBotWorkspaceAndFocus(client, response.data);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        openingRef.current = false;
      }
    }

    return (
      <SidebarRow
        icon="Bot"
        label="Bot"
        trailing={count > 0 ? <Badge label={String(count)} tone="warning" /> : undefined}
        onPress={handlePress}
      />
    );
  };
}

export function createBotHeaderButton({
  client,
  openBoard,
  onError,
}: {
  client: PluginClientContext;
  openBoard: () => void;
  onError?: (error: unknown) => void;
}): PluginButton<PluginText> {
  const items: PluginButtonMenuEntry<PluginText>[] = [
    {
      kind: "item",
      id: "bot-open-board",
      title: "打开看板",
      icon: "Kanban",
      behavior: {
        kind: "action",
        onPress: () => openBoard(),
      },
    },
    {
      kind: "item",
      id: "bot-reset-conversation",
      title: "开启新对话（重置上下文）",
      icon: "RotateCcw",
      behavior: {
        kind: "action",
        onPress: async () => {
          try {
            const response = await client.rpc(boardBotOpenRpc, { reset: true });
            if (!response.ok) throw new Error(response.error);
            openBotWorkspaceAndFocus(client, response.data);
          } catch (error) {
            onError?.(error);
          }
        },
      },
    },
  ];

  return {
    title: "Bot",
    label: "Bot",
    icon: "Bot",
    behavior: {
      kind: "menu",
      items,
    },
  };
}
