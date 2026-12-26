import React, { useState } from "react";
import { Button, Combobox, Modal, useToast } from "@getpaseo/plugin/client/ui";
import type { WorkspaceCardItem } from "./board-model.ts";
import { StageSelect, TitleInput, useTask } from "./controls.tsx";
import { SessionPickerList, type SessionContext } from "./session-picker-list.tsx";

interface Props extends SessionContext {
  openTopic(id: string): void;
}

export function TempSessionsDrawer(props: Props) {
  const { close, board, state, openTopic, store } = props;
  const { temporary, temporaryNeedsAttention, temporaryRunning } = board.counts;
  const [promote, setPromote] = useState<string>();
  const [columnId, setColumn] = useState(state.defaultColumnId);
  const [title, setTitle] = useState("");
  const { busy, run } = useTask();
  const toast = useToast();

  const topics = board.columns.flatMap(({ column, all }) =>
    all.map(topic => ({ id: topic.id, label: topic.title, description: column.title })));

  function begin(ws: WorkspaceCardItem) {
    setPromote(ws.id);
    setColumn(state.standalone[ws.id]?.columnId ?? state.defaultColumnId);
    setTitle(ws.title.slice(0, 160));
  }

  function create(ws: WorkspaceCardItem, open: boolean) {
    if (!title.trim()) return;
    void run(async () => {
      const { topicId } = await store.mutate({
        type: "promoteWorkspace", workspaceId: ws.id, title, columnId, defaultProjectPath: ws.projectRootPath,
      });
      setPromote(undefined);
      if (open && topicId) openTopic(topicId);
      else toast.show(`已转为主题「${title}」`, { variant: "success" });
    });
  }

  function actions(ws: WorkspaceCardItem) {
    if (promote === ws.id) return <div className="pb-stack pb-wide">
      <TitleInput label="新主题标题" autoFocus value={title} onChange={setTitle}
        onCancel={() => setPromote(undefined)} onEnter={() => create(ws, true)} />
      <StageSelect columns={state.columns} value={columnId} onChange={setColumn} />
      <div className="pb-row">
        <Button size="sm" variant="ghost" onPress={() => setPromote(undefined)}>取消</Button>
        <Button size="sm" variant="outline" disabled={busy || !title.trim()}
          onPress={() => create(ws, false)}>创建</Button>
        <Button size="sm" disabled={busy || !title.trim()} onPress={() => create(ws, true)}>创建并打开</Button>
      </div>
    </div>;
    return <>
      {!!topics.length && <Combobox title="归入已有主题" icon="FolderInput" value={null} disabled={busy}
        search={async ({ query }) => topics.filter(t =>
          [t.label, t.description].some(s => s.toLowerCase().includes(query.trim().toLowerCase())))}
        onSelect={({ item }) => run(async () => {
          await store.mutate({
            type: "attachWorkspace", topicId: item.id, workspaceId: ws.id, defaultProjectPath: ws.projectRootPath,
          });
          toast.show(`已归入「${item.label}」`, { variant: "success" });
        })} />}
      <Button size="sm" variant="outline" icon="Layers" disabled={busy}
        onPress={() => begin(ws)}>转为主题</Button>
    </>;
  }

  return <Modal open title="临时会话" onOpenChange={open => { if (!open) close(); }}>
    <Modal.Content>
      <div className="pb-meta">
        {temporary} 个未归组会话 · {temporaryNeedsAttention} 个待处理 · {temporaryRunning} 个运行中
      </div>
      <SessionPickerList {...props} actions={actions} />
    </Modal.Content>
  </Modal>;
}
