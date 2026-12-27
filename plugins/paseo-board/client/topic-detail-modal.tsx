import React, { useEffect, useRef, useState } from "react";
import { usePaseo } from "@getpaseo/plugin/client";
import {
  Button, Combobox, EmptyState, Icon, IconButton, Modal, SegmentedControl, useToast,
} from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import type { BoardCardView } from "./board-model.ts";
import { SessionStatus, StageSelect, TitleInput, useTask } from "./controls.tsx";
import { DatePickerPopover } from "./date-picker-popover.tsx";
import { SessionPickerList, SessionRow, type SessionContext } from "./session-picker-list.tsx";

interface Props extends SessionContext {
  open: boolean;
  card: BoardCardView;
}

function CreateSession({ projects, card, store, openWorkspace, close }: Props) {
  const paseo = usePaseo();
  const { busy, run } = useTask();
  const [title, setTitle] = useState("");
  const [created, setCreated] = useState<{ id: string; path: string }>();
  const [mode, setMode] = useState<"worktree" | "directory">("directory");
  const [selected, setSelected] = useState("");
  const path = card.defaultProjectPath ?? card.workspaces[0]?.projectRootPath;
  const project = projects.find(p => p.projectId === selected) ??
    projects.find(p => p.rootPath === path) ?? projects[0];
  const options = projects.map(p => ({ id: p.projectId, label: p.displayName, description: p.rootPath }));
  if (!project) return <EmptyState icon="Folder" title="请先在 Paseo 中添加项目" />;
  const { projectId, rootPath, kind } = project;
  const create = () => run(async () => {
    let session = created;
    if (!session) {
      const handle = await paseo.workspaces.create({
        source: kind === "git" && mode === "worktree"
          ? { kind: "worktree", cwd: rootPath, projectId }
          : { kind: "directory", path: rootPath, projectId },
        title: title.trim() || undefined,
      });
      session = { id: handle.id, path: rootPath };
      setCreated(session);
      const snapshot = handle.current();
      if (snapshot) store.upsertWorkspace(snapshot);
    }
    await store.mutate({
      type: "attachWorkspace", topicId: card.id, workspaceId: session.id, defaultProjectPath: session.path,
    });
    if (openWorkspace) openWorkspace(session.id);
    else close();
  });
  if (created) return <Button loading={busy} onPress={create}>继续关联已创建的会话</Button>;
  return <div className="pb-stack">
    <Combobox title="选择项目" icon="Folder" disabled={busy}
      value={options.find(o => o.id === projectId) ?? null}
      search={async ({ query }) => options.filter(o =>
        [o.label, o.description].some(s => s.toLowerCase().includes(query.trim().toLowerCase())))}
      onSelect={({ item }) => setSelected(item.id)} />
    <span className="pb-meta">{rootPath}</span>
    {kind === "git" && <div className="pb-row"><SegmentedControl<"worktree" | "directory"> size="sm" value={mode} onValueChange={setMode} options={[
      { value: "directory", label: "当前目录" }, { value: "worktree", label: "新建 Worktree" },
    ]} /></div>}
    <TitleInput value={title} onChange={setTitle} label="会话标题，留空自动命名" onEnter={create} />
    <Button icon="Plus" loading={busy} onPress={create}>创建并打开会话</Button>
  </div>;
}

// Keep edits local until acknowledged. Watch events from an earlier save must not replace a newer draft.
function useDraft(original: string, save: (value: string) => Promise<unknown>) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const pending = useRef<string | undefined>(undefined);
  const inFlight = useRef<Promise<void> | undefined>(undefined);
  const toast = useToast();

  function edit(value: string) {
    pending.current = value;
    setDraft(value);
  }
  function flush() {
    const value = pending.current;
    if (value === undefined) return inFlight.current;
    pending.current = undefined;
    setSaving(true);
    const request = save(value).then(() => {
      if (inFlight.current === request && pending.current === undefined) setDraft(undefined);
    }).catch(error => {
      if (inFlight.current === request && pending.current === undefined) pending.current = value;
      toast.error(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (inFlight.current === request) {
        inFlight.current = undefined;
        setSaving(false);
      }
    });
    inFlight.current = request;
    return request;
  }
  function discard() {
    pending.current = undefined;
    setDraft(undefined);
  }
  return { value: draft ?? original, edit, flush, discard, saving, dirty: () => pending.current !== undefined || !!inFlight.current };
}

export function TopicDetailModal(props: Props) {
  const { open, card, store, state, close, openWorkspace } = props;
  const topicId = card.id;
  const toast = useToast();
  const { busy, run } = useTask();
  const [panel, setPanel] = useState<"list" | "create" | "link">("list");
  const [deleting, setDeleting] = useState(false);
  const noteIme = useImeGuard<HTMLTextAreaElement>();
  const title = useDraft(card.title, value => store.mutate({ type: "updateTopic", topicId, title: value }));
  const note = useDraft(card.note, value => store.mutate({ type: "updateTopic", topicId, note: value }));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveTitle = () => {
    if (!title.value.trim()) title.discard();
    return title.flush();
  };
  const saveNote = () => {
    clearTimeout(timer.current);
    return note.flush();
  };
  function scheduleNote() {
    clearTimeout(timer.current);
    timer.current = setTimeout(saveNote, 500);
  }
  const flush = useRef(() => {});
  flush.current = () => { void saveTitle(); void saveNote(); };
  useEffect(() => () => flush.current(), []);

  async function leave(next: () => void) {
    await Promise.all([saveTitle(), saveNote()]);
    if (!title.dirty() && !note.dirty()) next();
  }
  const navigate = openWorkspace && ((id: string) => { void leave(() => openWorkspace(id)); });

  return <Modal open={open} title={card.archived ? "已归档主题" : "主题详情"}
    onOpenChange={next => { if (!next) void leave(close); }}>
    <Modal.Content>
      <div className="pb-detail-body">
        <div className="pb-detail-hero">
          <TitleInput heading value={title.value} label="主题标题" onChange={title.edit} onBlur={saveTitle} onEnter={saveTitle}
            onCancel={title.discard} />
          <div className="pb-prop-bar">
            <StageSelect columns={state.columns} value={card.columnId}
              onChange={columnId => store.mutate({ type: "updateTopic", topicId, columnId }).catch(error => toast.error(error.message))} />
            <DatePickerPopover
              value={card.dueDate}
              label={card.dueMeta?.label}
              tone={card.dueMeta?.state}
              onChange={dueDate => store.mutate({ type: "updateTopic", topicId, dueDate }).catch(error => toast.error(error.message))}
            />
            {card.indicator !== "done" && card.indicator !== "empty" && (
              <span className="pb-status-pill" data-status={card.indicator}>
                <SessionStatus indicator={card.indicator} />
              </span>
            )}
          </div>
        </div>

        <div className="pb-section">
          <div className="pb-section-head">
            <div className="pb-section-title">
              <span>关联会话</span>
              <span className="pb-col-count">{card.workspaceIds.length}</span>
            </div>
            <div className="pb-action-group">
              <button type="button" className="pb-action-pill" data-active={panel === "link" ? "true" : undefined}
                onClick={() => setPanel(panel === "link" ? "list" : "link")}>
                <Icon name="Link2" size={13} />
                <span>{panel === "link" ? "收起" : "关联已有"}</span>
              </button>
              <button type="button" className="pb-action-pill" data-tone="accent" data-active={panel === "create" ? "true" : undefined}
                onClick={() => setPanel(panel === "create" ? "list" : "create")}>
                <Icon name="Plus" size={13} />
                <span>{panel === "create" ? "取消" : "新增会话"}</span>
              </button>
            </div>
          </div>
          {panel === "create" && <CreateSession {...props} openWorkspace={navigate} />}
          {panel === "link" && <SessionPickerList {...props} topicId={topicId} openWorkspace={navigate}
            actions={ws => <Button size="sm" variant="secondary" disabled={busy}
              onPress={() => run(() => store.mutate({
                type: "attachWorkspace", topicId, workspaceId: ws.id, defaultProjectPath: ws.projectRootPath,
              }))}>{props.board.owners.has(ws.id) ? "移入" : "关联"}</Button>} />}
          {panel === "list" && !card.workspaceIds.length &&
            <EmptyState title="暂无会话" description="新增会话或关联历史会话后，点击卡片即可直接进入。" />}
          <div className="pb-session-list">
            {card.workspaces.map(ws => <SessionRow key={ws.id} ws={ws} openWorkspace={navigate}>
              <div className="pb-session-detach">
                <IconButton size="sm" icon="Unlink" label={`将「${ws.title}」移回临时会话`} disabled={busy}
                  onPress={() => run(() => store.mutate({ type: "detachWorkspace", topicId, workspaceId: ws.id }))} />
              </div>
            </SessionRow>)}
          </div>
          {!!card.missingWorkspaceCount && <span className="pb-meta">
            {card.missingWorkspaceCount} 个会话未加载或已归档
          </span>}
        </div>

        <div className="pb-section">
          <div className="pb-section-head">
            <span className="pb-section-title">备注</span>
            <span className="pb-save-hint" role="status">
              {note.saving ? "正在保存…" : note.dirty() ? "未保存" : "已保存"}
            </span>
          </div>
          <textarea className="pb-note-input" aria-label="备注" rows={4} maxLength={10000}
            placeholder="补充背景、MR 链接或交付检查项…" value={note.value}
            {...noteIme.compositionProps}
            onCompositionStart={() => { clearTimeout(timer.current); noteIme.compositionProps.onCompositionStart(); }}
            onCompositionEnd={e => { noteIme.compositionProps.onCompositionEnd(e); scheduleNote(); }}
            onChange={e => {
              note.edit(e.currentTarget.value);
              if (!noteIme.isComposing()) scheduleNote();
            }}
            onBlur={() => { noteIme.reset(); void saveNote(); }} />
        </div>

        <div className="pb-modal-foot">
          <button type="button" className="pb-foot-btn" disabled={busy} onClick={() => void run(async () => {
            await store.mutate({ type: "updateTopic", topicId, archived: !card.archived });
            await leave(close);
          })}>
            <Icon name="Archive" size={13} />
            <span>{card.archived ? "恢复主题" : "归档主题"}</span>
          </button>
          {deleting ? <div className="pb-row">
            <span className="pb-meta">会话将退回临时会话</span>
            <Button size="sm" variant="ghost" onPress={() => setDeleting(false)}>取消</Button>
            <Button size="sm" variant="destructive" disabled={busy} onPress={() => run(async () => {
              await store.mutate({ type: "deleteTopic", topicId });
              close();
            })}>确认删除</Button>
          </div> : <button type="button" className="pb-danger-link" onClick={() => setDeleting(true)}>
            删除主题
          </button>}
        </div>
      </div>
    </Modal.Content>
  </Modal>;
}
