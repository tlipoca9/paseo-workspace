import React, { useMemo, useState } from "react";
import { Button, Icon, Modal, Popover, useToast } from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import type { ColumnAccent } from "../shared/contracts.ts";
import type { WorkspaceCardItem } from "./board-model.ts";
import { StageSelect, TitleInput, useRetainedOpen, useTask } from "./controls.tsx";
import { SessionPickerList, type SessionContext } from "./session-picker-list.tsx";

interface Props extends SessionContext {
  open: boolean;
  openTopic(id: string): void;
}

interface TopicOption {
  id: string;
  label: string;
  columnTitle: string;
  color: ColumnAccent;
}

function AttachTopicPopover({
  open,
  onOpenChange,
  topics,
  busy,
  onSelect,
}: {
  open: boolean;
  onOpenChange(next: boolean): void;
  topics: readonly TopicOption[];
  busy: boolean;
  onSelect(topic: TopicOption): void;
}) {
  const [filter, setFilter] = useState("");
  const ime = useImeGuard<HTMLInputElement>();
  const q = filter.trim().toLowerCase();
  const visible = q
    ? topics.filter(t => t.label.toLowerCase().includes(q) || t.columnTitle.toLowerCase().includes(q))
    : topics;

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        if (!next) setFilter("");
        onOpenChange(next);
      }}
      trigger={
        <button
          type="button"
          className="pb-row-act"
          data-active={open ? "true" : undefined}
          title="归入已有主题"
          aria-label="归入已有主题"
          disabled={busy}
          onClick={() => onOpenChange(!open)}
        >
          <Icon name="FolderInput" size={14} />
        </button>
      }
    >
      {open && (
        <div className="pb-topic-picker">
          <input
            className="pb-topic-picker-input"
            type="text"
            autoFocus
            value={filter}
            placeholder="搜索目标主题…"
            aria-label="搜索目标主题"
            onChange={e => setFilter(e.currentTarget.value)}
            {...ime.compositionProps}
            onKeyDown={e => {
              if (ime.isImeEvent(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onOpenChange(false);
              }
            }}
          />
          <div className="pb-topic-picker-list" role="listbox" aria-label="选择主题">
            {visible.length === 0 ? (
              <div className="pb-topic-picker-empty">没有匹配的主题</div>
            ) : (
              visible.map(topic => (
                <button
                  key={topic.id}
                  type="button"
                  role="option"
                  className="pb-menu-opt"
                  disabled={busy}
                  onClick={() => {
                    onSelect(topic);
                    onOpenChange(false);
                  }}
                >
                  <span className="pb-dot" data-color={topic.color} />
                  <span className="pb-topic-picker-label">{topic.label}</span>
                  <span className="pb-topic-picker-col">{topic.columnTitle}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </Popover>
  );
}

export function TempSessionsDrawer(props: Props) {
  const { open, close, board, state, openTopic, store, more } = props;
  const mounted = useRetainedOpen(open);
  const { temporary } = board.counts;
  const [promoteId, setPromoteId] = useState<string>();
  const [attachId, setAttachId] = useState<string>();
  const [confirmArchiveId, setConfirmArchiveId] = useState<string>();
  const [columnId, setColumn] = useState(state.defaultColumnId);
  const [title, setTitle] = useState("");
  const { busy, run } = useTask();
  const toast = useToast();

  const topics = useMemo<TopicOption[]>(
    () =>
      board.columns.flatMap(({ column, all }) =>
        all.map(topic => ({
          id: topic.id,
          label: topic.title,
          columnTitle: column.title,
          color: column.color,
        })),
      ),
    [board.columns],
  );

  function resetRowState() {
    setPromoteId(undefined);
    setAttachId(undefined);
    setConfirmArchiveId(undefined);
  }

  function beginPromote(ws: WorkspaceCardItem) {
    if (promoteId === ws.id) {
      setPromoteId(undefined);
      return;
    }
    setAttachId(undefined);
    setConfirmArchiveId(undefined);
    setPromoteId(ws.id);
    setColumn(state.standalone[ws.id]?.columnId ?? state.defaultColumnId);
    setTitle(ws.title.slice(0, 160));
  }

  function createTopicFromSession(ws: WorkspaceCardItem, shouldOpen: boolean) {
    if (!title.trim()) return;
    void run(async () => {
      const { topicId } = await store.mutate({
        type: "promoteWorkspace",
        workspaceId: ws.id,
        title,
        columnId,
        defaultProjectPath: ws.projectRootPath,
      });
      setPromoteId(undefined);
      if (shouldOpen && topicId) openTopic(topicId);
      else toast.show(`已转为主题「${title.trim()}」`, { variant: "success" });
    });
  }

  function archiveSession(ws: WorkspaceCardItem) {
    void run(async () => {
      await store.archiveWorkspace(ws.id);
      setConfirmArchiveId(undefined);
      if (promoteId === ws.id) setPromoteId(undefined);
      if (attachId === ws.id) setAttachId(undefined);
      toast.show(`已归档「${ws.title}」`, { variant: "default" });
    });
  }

  function renderActions(ws: WorkspaceCardItem) {
    if (confirmArchiveId === ws.id) {
      return (
        <div className="pb-row-confirm-group">
          <button
            type="button"
            className="pb-row-confirm"
            disabled={busy}
            onClick={() => archiveSession(ws)}
          >
            确认归档
          </button>
          <button
            type="button"
            className="pb-row-act"
            title="取消"
            aria-label="取消归档"
            disabled={busy}
            onClick={() => setConfirmArchiveId(undefined)}
          >
            <Icon name="X" size={13} />
          </button>
        </div>
      );
    }

    return (
      <>
        {topics.length > 0 && (
          <AttachTopicPopover
            open={attachId === ws.id}
            onOpenChange={next => {
              setConfirmArchiveId(undefined);
              if (next) setPromoteId(undefined);
              setAttachId(next ? ws.id : undefined);
            }}
            topics={topics}
            busy={busy}
            onSelect={topic => {
              void run(async () => {
                await store.mutate({
                  type: "attachWorkspace",
                  topicId: topic.id,
                  workspaceId: ws.id,
                  defaultProjectPath: ws.projectRootPath,
                });
                toast.show(`已归入「${topic.label}」`, { variant: "success" });
              });
            }}
          />
        )}
        <button
          type="button"
          className="pb-row-act"
          data-active={promoteId === ws.id ? "true" : undefined}
          title="转为新主题"
          aria-label="转为新主题"
          disabled={busy}
          onClick={() => beginPromote(ws)}
        >
          <Icon name="Layers" size={14} />
        </button>
        <button
          type="button"
          className="pb-row-act"
          data-tone="danger"
          title="归档此会话"
          aria-label="归档此会话"
          disabled={busy}
          onClick={() => {
            setAttachId(undefined);
            setPromoteId(undefined);
            setConfirmArchiveId(ws.id);
          }}
        >
          <Icon name="Archive" size={14} />
        </button>
      </>
    );
  }

  function renderExpanded(ws: WorkspaceCardItem) {
    if (promoteId !== ws.id) return null;
    return (
      <div className="pb-promote-form">
        <TitleInput
          label="新主题标题"
          autoFocus
          value={title}
          onChange={setTitle}
          onCancel={() => setPromoteId(undefined)}
          onEnter={() => createTopicFromSession(ws, true)}
        />
        <div className="pb-promote-bar">
          <StageSelect columns={state.columns} value={columnId} onChange={setColumn} />
          <div className="pb-promote-btns">
            <Button size="sm" variant="ghost" onPress={() => setPromoteId(undefined)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !title.trim()}
              onPress={() => createTopicFromSession(ws, false)}
            >
              创建
            </Button>
            <Button
              size="sm"
              disabled={busy || !title.trim()}
              onPress={() => createTopicFromSession(ws, true)}
            >
              创建并打开
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const modalTitle = temporary > 0 ? `临时会话 · ${temporary}${more ? "+" : ""}` : "临时会话";

  return (
    <Modal
      open={open}
      title={modalTitle}
      icon={<Icon name="Inbox" size={16} />}
      onOpenChange={next => {
        if (!next) {
          resetRowState();
          close();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        contentContainerStyle={{ padding: 0, gap: 0, flex: 1 }}
      >
        {mounted && (
          <SessionPickerList
            {...props}
            inboxLayout
            hoverActions
            isRowActionsOpen={ws =>
              attachId === ws.id || promoteId === ws.id || confirmArchiveId === ws.id
            }
            expandedRow={renderExpanded}
            actions={renderActions}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}
