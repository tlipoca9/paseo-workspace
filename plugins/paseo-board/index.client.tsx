import React from "react";
import {
  useWorkspaces, type PluginButtonMenuEntry, type PluginButtonRegistration,
  type PluginClientContext, type PluginSidebarItemProps, type PluginText,
} from "@getpaseo/plugin/client";
import { Badge, SidebarRow } from "@getpaseo/plugin/client/ui";
import { BOARD_SCREEN_ID as screenId, type BoardTopic } from "./shared/contracts.ts";
import { displayName, isAttentionIndicator, visible } from "./client/board-model.ts";
import { BoardScreen } from "./client/board-screen.tsx";
import { createBoardClientStore } from "./client/board-store.ts";
import boardCss from "./client/board.css";

function BoardSidebarEntry({ currentScreen, openScreen, closeScreen }: PluginSidebarItemProps) {
  const count = useWorkspaces({
    where: ws => !ws.background && !ws.archivingAt && isAttentionIndicator(ws.indicator),
  }).length;
  const active = currentScreen?.screenId === screenId;
  return <SidebarRow icon="Kanban" label="看板" active={active}
    trailing={count ? <Badge label={String(count)} tone="warning" /> : undefined}
    onPress={() => active && closeScreen ? closeScreen() : openScreen({ screenId })} />;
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
  const store = createBoardClientStore(client);
  const screen = client.addScreen({
    id: screenId, title: "看板", Component: props => <BoardScreen {...props} store={store} />,
  });
  const sidebar = client.addSidebarHeaderItem({ id: screenId, title: "看板", Component: BoardSidebarEntry });
  const command = client.addCommandCenterItem({
    id: "open-board", context: "global", title: "打开看板", icon: "Kanban",
    keywords: ["board", "kanban", "trello", "topic", "看板", "主题"],
    onSelect: ({ openScreen }) => openScreen({ screenId }),
  });

  const registrations = new Map<string, PluginButtonRegistration<PluginText>>();
  function jump(workspaceId: string) {
    if (client.openWorkspace) client.openWorkspace({ workspaceId });
    else client.openScreen({ screenId, params: { jumpWorkspaceId: workspaceId } });
  }

  function sync() {
    const { state, workspaces } = store.getSnapshot();
    const live = new Map(workspaces.filter(visible).map(ws => [ws.id, ws]));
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
            items.push(item("sib-" + sibling.id, shorten(displayName(sibling), 26),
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
          item("promote-" + col.id, `放到「${col.title}」`, "Plus", async () => {
            await store.mutate({ type: "promoteWorkspace", workspaceId, columnId: col.id,
              title: displayName(ws).slice(0, 160), defaultProjectPath });
          }))));
        if (topics.length) items.push(menu("assign-topic", "归入已有主题…", "FolderInput",
          topics.slice(0, 40).map(t => item("assign-" + t.id, shorten(t.title, 24), "Layers", async () => {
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
    command();
    sidebar();
    screen();
    store.dispose();
  };
}
