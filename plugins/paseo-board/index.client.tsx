import React, { useSyncExternalStore } from "react";
import {
  useWorkspaces, type PluginButtonMenuEntry, type PluginButtonRegistration,
  type PluginClientContext, type PluginSidebarItemProps, type PluginText,
} from "@getpaseo/plugin/client";
import { Badge, SidebarRow } from "@getpaseo/plugin/client/ui";
import {
  BOARD_SCREEN_ID as screenId,
  BOARD_SETTINGS_ID,
  BOARD_TOPIC_CARD_KIND,
  BOT_SIDEBAR_ITEM_ID,
  boardBotOpenRpc,
  boardTopicCardDataSchema,
  type BoardTopic,
} from "./shared/contracts.ts";
import {
  displayName,
  getAssignedTopicWorkspaceIds,
  isBoardSidebarAttentionWorkspace,
  isBotWorkspace,
  toPluginButtonId,
  visible,
  type BoardWorkspaceInput,
} from "./client/board-model.ts";
import { BoardScreen } from "./client/board-screen.tsx";
import { BoardSettingsScreen } from "./client/board-settings.tsx";
import { createBoardClientStore, type BoardClientStore } from "./client/board-store.ts";
import { createBotHeaderButton, createBotSidebarEntry, openBotWorkspaceAndFocus } from "./client/bot-entry.tsx";
import { createBotTopicCardRenderer } from "./client/bot-topic-card.tsx";
import { createTodoSlashCommand } from "./client/todo-command.ts";
import boardCss from "./client/board.css";
import botCardCss from "./client/bot-card.css";

function createBoardSidebarEntry(store: Pick<BoardClientStore, "subscribe" | "getSnapshot">) {
  return function BoardSidebarEntry({ currentScreen, openScreen, closeScreen }: PluginSidebarItemProps) {
    const { state, botWorkspaceId, botProjectId } = useSyncExternalStore(
      store.subscribe,
      store.getSnapshot,
      store.getSnapshot,
    );
    const resolvedBotWorkspaceId = botWorkspaceId ?? state?.bot?.workspaceId ?? null;
    const resolvedBotProjectId = botProjectId ?? state?.bot?.projectId ?? null;
    const assignedWorkspaceIds = getAssignedTopicWorkspaceIds(state);
    const bot = {
      botWorkspaceId: resolvedBotWorkspaceId,
      botProjectId: resolvedBotProjectId,
    };
    const count = useWorkspaces({
      where: ws => isBoardSidebarAttentionWorkspace(ws, assignedWorkspaceIds, bot),
    }).length;
    const active = currentScreen?.screenId === screenId;
    return <SidebarRow icon="Kanban" label="看板" active={active}
      trailing={count ? <Badge label={String(count)} tone="warning" /> : undefined}
      onPress={() => active && closeScreen ? closeScreen() : openScreen({ screenId })} />;
  };
}

type Entry = PluginButtonMenuEntry<PluginText>;
function item(id: string, title: string, icon: string, onPress: () => void | Promise<void>, disabled = false): Entry {
  return { kind: "item", id, title, icon, disabled, behavior: { kind: "action", onPress } };
}
function menu(id: string, title: string, icon: string, items: Entry[]): Entry {
  return { kind: "item", id, title, icon, behavior: { kind: "menu", items } };
}
const shorten = (s: string, n = 18) => s.length > n ? s.slice(0, n - 1) + "…" : s;

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("board", boardCss);
  client.addStylesheet("board-bot-card", botCardCss);
  const store = createBoardClientStore(client);
  const screen = client.addScreen({
    id: screenId, title: "看板", Component: props => <BoardScreen {...props} store={store} />,
  });
  const botSidebar = client.addSidebarHeaderItem({
    id: BOT_SIDEBAR_ITEM_ID,
    title: "Bot",
    Component: createBotSidebarEntry({ client, store }),
  });
  const boardSidebar = client.addSidebarHeaderItem({
    id: screenId,
    title: "看板",
    Component: createBoardSidebarEntry(store),
  });
  const slashCommand = client.addSlashCommand(createTodoSlashCommand());
  const settingsScreen = client.addSettingsScreen({
    id: BOARD_SETTINGS_ID,
    title: "Board & Bot",
    icon: "Bot",
    Component: BoardSettingsScreen,
  });
  const command = client.addCommandCenterItem({
    id: "open-board", context: "global", title: "打开看板", icon: "Kanban",
    keywords: ["board", "kanban", "trello", "topic", "看板", "主题"],
    onSelect: ({ openScreen }) => openScreen({ screenId }),
  });
  const botCommand = client.addCommandCenterItem({
    id: "open-bot", context: "global", title: "打开 Bot", icon: "Bot",
    keywords: ["bot", "todo", "assistant", "board", "看板", "待办"],
    onSelect: async () => {
      const response = await client.rpc(boardBotOpenRpc, {});
      if (!response.ok) throw new Error(response.error);
      openBotWorkspaceAndFocus(client, response.data);
    },
  });

  const registrations = new Map<string, PluginButtonRegistration<PluginText>>();
  const botRegistrations = new Map<string, PluginButtonRegistration<PluginText>>();
  function jump(workspaceId: string) {
    if (client.openWorkspace) client.openWorkspace({ workspaceId });
    else client.openScreen({ screenId, params: { jumpWorkspaceId: workspaceId } });
  }

  const timelineRenderer = client.addTimelineRenderer({
    kind: BOARD_TOPIC_CARD_KIND,
    version: 1,
    schema: boardTopicCardDataSchema,
    Component: createBotTopicCardRenderer({
      store,
      openBoardTopic: topicId => client.openScreen({ screenId, params: { topicId } }),
      openWorkspace: jump,
    }),
  });

  function sync() {
    const { state, workspaces, botWorkspaceId, botProjectId } = store.getSnapshot();
    const botExclusion = {
      botWorkspaceId: botWorkspaceId ?? state?.bot?.workspaceId ?? null,
      botProjectId: botProjectId ?? state?.bot?.projectId ?? null,
    };
    const knownById = new Map<string, BoardWorkspaceInput>();
    for (const ws of workspaces) knownById.set(ws.id, ws);
    const botIds = new Set<string>();
    if (botExclusion.botWorkspaceId) {
      const knownBotWs = knownById.get(botExclusion.botWorkspaceId);
      if (!knownBotWs || visible(knownBotWs)) {
        botIds.add(botExclusion.botWorkspaceId);
      }
    }
    const live = new Map<string, BoardWorkspaceInput>();
    for (const ws of workspaces) {
      if (!visible(ws)) continue;
      if (isBotWorkspace(ws, botExclusion)) botIds.add(ws.id);
      else live.set(ws.id, ws);
    }

    for (const workspaceId of botIds) {
      const staleTopicNav = registrations.get(workspaceId);
      if (staleTopicNav) {
        staleTopicNav.remove();
        registrations.delete(workspaceId);
      }
      const botButton = createBotHeaderButton({
        client,
        openBoard: () => client.openScreen({ screenId }),
        onError: error => console.warn("Bot header action failed", error),
      });
      const current = botRegistrations.get(workspaceId);
      if (current) current.update(botButton);
      else botRegistrations.set(workspaceId, client.addHeaderButton({ id: "board-bot-nav", workspaceId, button: botButton }));
    }
    for (const [id, reg] of botRegistrations) {
      if (botIds.has(id)) continue;
      reg.remove();
      botRegistrations.delete(id);
    }

    const topics = state?.topics.filter(t => !t.archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) ?? [];
    const owners = new Map<string, BoardTopic>();
    for (const topic of topics) for (const id of topic.workspaceIds) owners.set(id, topic);

    for (const [workspaceId, ws] of live) {
      const topic = owners.get(workspaceId);
      const items = [item("go-board", "回到看板", "Kanban", () => client.openScreen({ screenId }))];
      if (topic) {
        const topicId = topic.id;
        items.push(item("edit-topic", `编辑主题「${shorten(topic.title)}」`, "SlidersHorizontal",
          () => client.openScreen({ screenId, params: { topicId } })));
        const siblings = topic.workspaceIds.flatMap(id => live.get(id) ?? []);
        if (siblings.length > 1) {
          items.push({ kind: "separator", id: "siblings" });
          for (const sibling of siblings) {
            const current = sibling.id === workspaceId;
            items.push(item(toPluginButtonId("sib", sibling.id), shorten(displayName(sibling), 26),
              current ? "Check" : "MessageSquare", () => jump(sibling.id), current));
          }
        }
        items.push({ kind: "separator", id: "detach" },
          item("detach-from-topic", "移出主题（退回临时会话）", "LogOut", async () => {
            await store.mutate({ type: "detachWorkspace", topicId, workspaceId });
          }));
      } else if (state) {
        const defaultProjectPath = ws.projectRootPath;
        items.push(menu("promote-topic", "转为看板主题…", "Layers", state.columns.map(col =>
          item(toPluginButtonId("promote", col.id), `放到「${col.title}」`, "Plus", async () => {
            await store.mutate({ type: "promoteWorkspace", workspaceId, columnId: col.id,
              title: displayName(ws).slice(0, 160), defaultProjectPath });
          }))));
        if (topics.length) items.push(menu("assign-topic", "归入已有主题…", "FolderInput",
          topics.slice(0, 40).map(t => item(toPluginButtonId("assign", t.id), shorten(t.title, 24), "Layers", async () => {
            await store.mutate({ type: "attachWorkspace", topicId: t.id, workspaceId, defaultProjectPath });
          }))));
      }
      const button = {
        title: topic ? `主题：${topic.title}` : "看板", label: topic ? shorten(topic.title) : "看板",
        icon: "Kanban", behavior: { kind: "menu" as const, items },
      };
      const current = registrations.get(workspaceId);
      if (current) current.update(button);
      else registrations.set(workspaceId, client.addHeaderButton({ id: "board-topic-nav", workspaceId, button }));
    }
    for (const [id, reg] of registrations) {
      if (live.has(id)) continue;
      reg.remove();
      registrations.delete(id);
    }
  }
  const unsubscribe = store.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    for (const reg of registrations.values()) reg.remove();
    for (const reg of botRegistrations.values()) reg.remove();
    timelineRenderer();
    botCommand();
    command();
    settingsScreen();
    slashCommand();
    boardSidebar();
    botSidebar();
    screen();
    store.dispose();
  };
}
