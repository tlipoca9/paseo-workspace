import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { Platform, Text } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Alert, Badge, Button, Card, EmptyState, Icon, IconButton, Loading, Modal, Popover, ScrollView,
  SearchField, Select, useToast,
} from "@getpaseo/plugin/client/ui";
import { isGlobalImeKeyEvent, useImeGuard } from "@paseo-ws/kit/client";
import {
  boardTodoRetryRpc, columnAccentSchema,
  type BoardColumn, type BoardState, type BoardTodo, type ColumnAccent,
} from "../shared/contracts.ts";
import {
  projectBoard, mergeColumnOrderKeys, formatRelativeActivity, indicatorStatusLabel,
  miniSessionLabel, cardSessionDisplayMeta, inlineSessionRepoLabel,
  type BoardCardView, type BoardFilterMode, type BoardProjection,
} from "./board-model.ts";
import type { BoardClientStore } from "./board-store.ts";
import { SessionStatus, StageSelect, StatusFilter, TitleInput, trackPointerGlow, useRetainedOpen, useTask } from "./controls.tsx";
import { TopicDetailModal } from "./topic-detail-modal.tsx";
import { TempSessionsDrawer } from "./temp-sessions-drawer.tsx";

type ColumnView = BoardProjection["columns"][number];
type BoardProps = { store: BoardClientStore; state: BoardState };
type Overlay = "create" | "temporary" | "archive" | "column" | { topicId: string } | null;
const colors = { neutral: "中性", amber: "琥珀", blue: "蓝色", green: "绿色", rose: "玫红", violet: "紫色" };

function ColumnEditor({ store, state, column, close }: BoardProps & { column?: BoardColumn; close(): void }) {
  const [title, setTitle] = useState(column?.title ?? "");
  const [color, setColor] = useState<ColumnAccent>(column?.color ?? "blue");
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useTask();
  const ids = state.columns.map(c => c.id);
  const index = column ? ids.indexOf(column.id) : -1;
  const save = () => run(async () => {
    if (!title.trim()) return;
    await store.mutate(column
      ? { type: "updateColumn", columnId: column.id, title, color }
      : { type: "createColumn", title, color });
    close();
  });

  function shift(direction: number) {
    if (!column) return;
    const columnIds = mergeColumnOrderKeys({
      unfilteredKeys: ids, sourceKey: column.id, targetCardKey: ids[index + direction],
      zone: direction < 0 ? "before" : "after",
    });
    void run(() => store.mutate({ type: "reorderColumns", columnIds }));
  }

  return <div className="pb-stack">
    <TitleInput label="列名称" autoFocus value={title} maxLength={60}
      onChange={setTitle} onEnter={save} onCancel={close} />
    <Select<ColumnAccent> icon="Palette" title="列颜色" value={color}
      options={columnAccentSchema.options.map(value => ({ value, label: colors[value] }))}
      onValueChange={e => setColor(e.value)} />
    <div className="pb-row">
      {column && <>
        <IconButton icon="ArrowLeft" label="左移列" disabled={busy || index === 0} onPress={() => shift(-1)} />
        <IconButton icon="ArrowRight" label="右移列" disabled={busy || index === ids.length - 1}
          onPress={() => shift(1)} />
      </>}
      <Button size="sm" variant="ghost" onPress={close}>取消</Button>
      <Button size="sm" disabled={busy || !title.trim()} onPress={save}>{column ? "保存" : "新建列"}</Button>
    </div>
    {column && ids.length > 1 && (confirm ? <>
      <span>删除后，卡片将移至「{state.columns[index > 0 ? index - 1 : 1]?.title}」。</span>
      <div className="pb-row">
        <Button size="sm" variant="ghost" onPress={() => setConfirm(false)}>保留</Button>
        <Button size="sm" variant="destructive" disabled={busy} onPress={() => run(async () => {
          await store.mutate({ type: "deleteColumn", columnId: column.id });
          close();
        })}>确认删除</Button>
      </div>
    </> : <Button size="sm" variant="danger-subtle" onPress={() => setConfirm(true)}>删除列</Button>)}
  </div>;
}

function ColumnMenu(props: BoardProps & { column: BoardColumn }) {
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}
    trigger={<IconButton label="列设置" icon="Ellipsis" onPress={() => setOpen(true)} />}>
    {open && <ColumnEditor {...props} close={() => setOpen(false)} />}
  </Popover>;
}

function TopicForm({ inline, store, state, close, openTopic }: BoardProps & {
  inline?: string; close(): void; openTopic(id: string): void;
}) {
  const [columnId, setColumn] = useState(inline ?? state.defaultColumnId);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const ime = useImeGuard<HTMLTextAreaElement>();
  const { busy, run } = useTask();
  function submit(open: boolean) {
    if (!title.trim()) return;
    void run(async () => {
      const { topicId } = await store.mutate({ type: "createTopic", title, columnId, note: note.trim() });
      if (open && topicId) openTopic(topicId);
      else if (inline) setTitle("");
      else close();
    });
  }
  return <div className="pb-stack">
    <TitleInput autoFocus label="主题标题" value={title} onChange={setTitle}
      onEnter={() => submit(!inline)} onCancel={close} />
    {!inline && <>
      <StageSelect columns={state.columns} value={columnId} onChange={setColumn} />
      <textarea aria-label="备注" className="paseo-input" placeholder="背景链接、检查项或说明…"
        rows={4} maxLength={10000} {...ime.compositionProps} value={note}
        onChange={e => setNote(e.currentTarget.value)} onKeyDown={e => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !ime.isImeEvent(e)) submit(true);
        }} />
    </>}
    <div className="pb-row">
      <Button size="sm" variant="ghost" onPress={close}>取消</Button>
      <Button size="sm" disabled={busy || !title.trim()} variant={inline ? "primary" : "outline"}
        onPress={() => submit(false)}>创建</Button>
      <Button size="sm" disabled={busy || !title.trim()} variant={inline ? "outline" : "primary"}
        onPress={() => submit(true)}>创建并打开</Button>
    </div>
  </div>;
}

type DragSource = { kind: "column"; id: string } | { kind: "topic"; id: string; key: string };
type Drop = { columnId: string; kind: DragSource["kind"]; targetCardKey?: string; zone: "before" | "after" };

function locate(event: DragEvent<HTMLElement>, columnId: string, source: DragSource): Drop | null {
  if (source.kind === "column") {
    if (columnId === source.id) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    const zone = event.clientX < rect.left + rect.width / 2 ? "before" : "after";
    return { columnId, kind: "column", zone };
  }
  const card = (event.target as HTMLElement).closest<HTMLElement>("[data-card]");
  const targetCardKey = card?.dataset.card;
  if (targetCardKey === source.key) return null;
  const rect = card?.getBoundingClientRect();
  const zone = rect && event.clientY < rect.top + rect.height / 2 ? "before" : "after";
  return { columnId, kind: "topic", targetCardKey, zone };
}

function useBoardDrag({ store, state }: BoardProps) {
  const source = useRef<DragSource | null>(null);
  const [target, setTarget] = useState<Drop | null>(null);
  const toast = useToast();

  function start(event: DragEvent, item: DragSource) {
    source.current = item;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", item.kind === "column" ? "col:" + item.id : item.key);
  }
  function end() {
    source.current = null;
    setTarget(null);
  }
  function over(event: DragEvent<HTMLElement>, id: string) {
    if (!source.current) return;
    event.preventDefault();
    const next = locate(event, id, source.current);
    setTarget(prev => prev?.columnId === next?.columnId && prev?.targetCardKey === next?.targetCardKey
      && prev?.zone === next?.zone && prev?.kind === next?.kind ? prev : next);
  }
  function drop(event: DragEvent<HTMLElement>, view: ColumnView) {
    const item = source.current;
    if (!item) return;
    event.preventDefault();
    const dest = locate(event, view.column.id, item);
    end();
    if (!dest) return;
    const request = item.kind === "column"
      ? store.mutate({
          type: "reorderColumns",
          columnIds: mergeColumnOrderKeys({
            unfilteredKeys: state.columns.map(c => c.id), sourceKey: item.id,
            targetCardKey: dest.columnId, zone: dest.zone,
          }),
        })
      : store.mutate({
          type: "moveCard", cardKind: "topic", id: item.id, targetColumnId: dest.columnId,
          targetOrderKeys: mergeColumnOrderKeys({
            unfilteredKeys: view.unfilteredCardKeys, sourceKey: item.key,
            targetCardKey: dest.targetCardKey, zone: dest.zone,
          }),
        });
    void request.catch(error => toast.error(error.message));
  }
  function scroll(event: DragEvent<HTMLDivElement>) {
    if (!source.current) return;
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    if (event.clientX < rect.left + 72) canvas.scrollLeft -= 14;
    else if (event.clientX > rect.right - 72) canvas.scrollLeft += 14;
  }
  function leave(event: DragEvent<HTMLElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(null);
  }
  return { target, start, end, over, drop, scroll, leave };
}

function TopicCard({ card, openWorkspace }: {
  card: BoardCardView; openWorkspace?: (id: string) => void;
}) {
  const due = card.dueMeta;
  const { visible: visibleSessions, overflowCount, sharedRepo, isMultiRepo } =
    cardSessionDisplayMeta(card.workspaces, 3);
  const showStatus = card.indicator !== "done" && card.indicator !== "empty";
  const statusText =
    card.indicator === "running" && card.runningCount > 1
      ? `${card.runningCount} 运行中`
      : indicatorStatusLabel(card.indicator);

  return <div className="pb-topic-card" data-status={card.indicator} onPointerMove={trackPointerGlow}>
    <div className="pb-card-top">
      <div className="pb-card-title">{card.title}</div>
      {showStatus && (
        <span className="pb-card-status" data-status={card.indicator}>
          <span className="pb-card-dot" data-status={card.indicator} aria-hidden />
          <span>{statusText}</span>
        </span>
      )}
    </div>
    {card.notePreview && <div className="pb-preview">{card.notePreview}</div>}
    {visibleSessions.length > 0 && (
      <div className="pb-card-sessions">
        {visibleSessions.map(ws => {
          const label = miniSessionLabel(ws);
          const inlineRepo = inlineSessionRepoLabel(ws, isMultiRepo);
          const isIdle = ws.indicator === "done";
          return <button
            key={ws.id}
            type="button"
            className="pb-mini-session"
            data-active={!isIdle ? "true" : undefined}
            title={`进入会话「${ws.title}」 (${ws.projectDisplayName})`}
            onClick={event => {
              event.stopPropagation();
              openWorkspace?.(ws.id);
            }}
          >
            <span className="pb-mini-slot" aria-hidden>
              <span className="pb-mini-dot" data-status={ws.indicator} />
            </span>
            <span className="pb-mini-title">{label}</span>
            {inlineRepo && <span className="pb-mini-repo">{inlineRepo}</span>}
            <span className="pb-mini-arrow" aria-hidden>
              <Icon name="ArrowUpRight" size={11} />
            </span>
          </button>;
        })}
      </div>
    )}
    <div className="pb-card-footer">
      <div className="pb-card-meta-left">
        {card.workspaces.length === 0 && <span className="pb-card-empty">暂无会话</span>}
        {sharedRepo && <span className="pb-card-repo">{sharedRepo}</span>}
        {overflowCount > 0 && <span className="pb-card-more">+{overflowCount}</span>}
        {due && <span className="pb-due-tag" data-state={due.state}>{due.label}</span>}
      </div>
      <span className="pb-card-time">{formatRelativeActivity(card.lastActivityMs)}</span>
    </div>
  </div>;
}

function projectBasename(projectPath?: string | null): string | null {
  const trimmed = projectPath?.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

function PendingTodoStrip({ todos, store }: { todos: readonly BoardTodo[]; store: BoardClientStore }) {
  const retryTodo = useRpc(boardTodoRetryRpc);
  const { busy, run } = useTask();
  const toast = useToast();

  if (todos.length === 0) return null;

  const handleRetry = () => run(async () => {
    const result = await retryTodo({});
    if (!result.ok) throw new Error(result.error);
    toast.show(result.data.queued > 0 ? `已通知 Bot 整理 ${result.data.queued} 条待办` : "暂无待整理的待办");
  });

  return <div className="pb-todo-strip" aria-label={`待 Bot 整理 (${todos.length})`}>
    <div className="pb-todo-head">
      <span className="pb-todo-title">
        <Icon name="Sparkles" size={12} />
        <span>待 Bot 整理 ({todos.length})</span>
      </span>
      <button type="button" className="pb-todo-retry" disabled={busy} onClick={handleRetry}>
        重试整理
      </button>
    </div>
    <div className="pb-todo-list">
      {todos.map(todo => {
        const repo = projectBasename(todo.sourceProjectPath);
        return <div key={todo.id} className="pb-todo-item">
          <div className="pb-todo-main">
            <span className="pb-todo-text" title={todo.text}>{todo.text}</span>
            {repo && <span className="pb-todo-project" title={todo.sourceProjectPath ?? undefined}>{repo}</span>}
          </div>
          <div className="pb-todo-delete">
            <IconButton
              size="sm"
              icon="Trash2"
              label="删除待办"
              disabled={busy}
              onPress={() => run(() => store.mutate({ type: "removeTodo", todoId: todo.id }))}
            />
          </div>
        </div>;
      })}
    </div>
  </div>;
}

interface CanvasProps extends BoardProps {
  board: BoardProjection;
  openTopic(id: string): void;
  openWorkspace?: (id: string) => void;
}

function Canvas({ board, store, state, openTopic, openWorkspace }: CanvasProps) {
  const [adding, setAdding] = useState<string>();
  const drag = useBoardDrag({ store, state });
  const canvas = useRef<HTMLDivElement>(null);
  const previous = useRef(state.columns.length);
  const pendingTodos = useMemo(
    () => state.todos.filter(todo => todo.status === "pending"),
    [state.todos],
  );
  useEffect(() => {
    if (canvas.current && previous.current < state.columns.length) canvas.current.scrollLeft = canvas.current.scrollWidth;
    previous.current = state.columns.length;
  }, [state.columns.length]);

  function activate(card: BoardCardView, event: React.MouseEvent | React.KeyboardEvent) {
    const first = card.workspaces[0];
    if (first && openWorkspace && (event.metaKey || event.ctrlKey)) openWorkspace(first.id);
    else openTopic(card.id);
  }

  return <div className="pb-canvas" ref={canvas} onDragOver={drag.scroll}
    onDragEnd={drag.end} onDragLeave={drag.leave}>
    {board.columns.map(view => {
      const { column, cards, unfilteredCardKeys } = view;
      const { id } = column;
      const target = drag.target?.columnId === id ? drag.target : null;
      const begin = () => setAdding(id);
      return <section key={id} className="pb-column" data-color={column.color} aria-label={column.title}
        data-drop={target?.kind === "column" ? target.zone : undefined}
        onDragOver={e => drag.over(e, id)} onDrop={e => drag.drop(e, view)}>
        <div className="pb-col-header">
          <div className="pb-col-title-wrap">
            <strong draggable className="pb-grip" data-color={column.color} title="拖动以调整列顺序"
              onDragStart={e => drag.start(e, { kind: "column", id })}>{column.title}</strong>
            <span className="pb-col-count">
              {cards.length === unfilteredCardKeys.length ? String(cards.length)
                : `${cards.length}/${unfilteredCardKeys.length}`}
            </span>
          </div>
          <div className="pb-col-actions">
            <IconButton size="sm" label="在此列添加主题" icon="Plus" onPress={begin} />
            <ColumnMenu column={column} store={store} state={state} />
          </div>
        </div>
        <div className="pb-cards">
          {id === "backlog" && pendingTodos.length > 0 && (
            <PendingTodoStrip todos={pendingTodos} store={store} />
          )}
          {cards.map(card => <article key={card.key} className="pb-card" data-card={card.key}
            data-drop={target?.targetCardKey === card.key ? target.zone : undefined}
            draggable onDragStart={e => drag.start(e, { kind: "topic", id: card.id, key: card.key })}
            tabIndex={0} aria-label={card.title} onClick={e => activate(card, e)} onKeyDown={e => {
              if (e.target !== e.currentTarget || isGlobalImeKeyEvent(e) || e.key !== "Enter") return;
              activate(card, e);
            }}>
            <TopicCard card={card} openWorkspace={openWorkspace} />
          </article>)}
          <div className="pb-card" data-drop={target?.kind === "topic" && !target.targetCardKey ? "before" : undefined} />
        </div>
        <div className="pb-col-footer">
          {adding === id
            ? <TopicForm inline={id} store={store} state={state} close={() => setAdding(undefined)}
                openTopic={id => { setAdding(undefined); openTopic(id); }} />
            : <button type="button" className="pb-add-btn" onClick={begin}>
                <Icon name="Plus" size={14} />
                <span>添加主题</span>
              </button>}
        </div>
      </section>;
    })}
  </div>;
}

export function BoardScreen({ store, navigation, theme, params }: PluginScreenProps & { store: BoardClientStore }) {
  const { state, workspaces, projects, error, more, retryPage } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [filter, setFilter] = useState<BoardFilterMode>("all");
  const [query, setQuery] = useState("");
  const [overlay, setOverlay] = useState<Overlay>(null);
  const search = useRef<HTMLDivElement>(null);
  const retainedCard = useRef<BoardCardView | null>(null);
  const createMounted = useRetainedOpen(overlay === "create");
  const columnMounted = useRetainedOpen(overlay === "column");
  const archiveMounted = useRetainedOpen(overlay === "archive");
  const board = useMemo(() => state && projectBoard({ state, workspaces, filter, searchQuery: query }),
    [state, workspaces, filter, query]);
  const { run, busy } = useTask();
  const close = () => setOverlay(null);
  const openTopic = (topicId: string) => setOverlay({ topicId });
  const openWorkspace = navigation && ((workspaceId: string) => {
    close();
    navigation.openWorkspace({ workspaceId });
  });

  const handled = useRef("");
  useEffect(() => {
    const route = params.jumpWorkspaceId ? "jump:" + params.jumpWorkspaceId : params.topicId ?? "";
    if (handled.current === route || (params.jumpWorkspaceId && !navigation)) return;
    handled.current = route;
    if (params.jumpWorkspaceId) navigation?.openWorkspace({ workspaceId: params.jumpWorkspaceId });
    else if (params.topicId) setOverlay({ topicId: params.topicId });
  }, [params.jumpWorkspaceId, params.topicId, navigation]);

  useEffect(() => {
    if (Platform.OS !== "web" || overlay) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.altKey || event.ctrlKey || event.defaultPrevented) return;
      if (isGlobalImeKeyEvent(event) || (event.target as HTMLElement)?.closest?.("input,textarea,select,[contenteditable]")) return;
      event.preventDefault();
      search.current?.querySelector("input")?.focus();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [overlay]);

  if (!state || !board) return error ? <EmptyState title="看板加载失败" description={error} /> : <Loading />;
  if (Platform.OS !== "web") return <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
    {board.columns.map(({ column, cards }) => <Card key={column.id}>
      <Text style={{ color: theme.colors.foreground }}>{column.title} ({cards.length})</Text>
      {cards.map(card => <Button key={card.id} variant="secondary" disabled={!card.workspaces.length || !openWorkspace}
        onPress={() => openWorkspace?.(card.workspaces[0]!.id)}>{card.title}</Button>)}
    </Card>)}
  </ScrollView>;

  const { counts } = board;
  const context = { board, state, store, projects, more, openWorkspace, close };
  const selected = overlay && typeof overlay === "object" ? board.byId.get(overlay.topicId) ?? null : null;
  if (selected) retainedCard.current = selected;
  const activeDetailCard = selected ?? retainedCard.current;
  const dismiss = (open: boolean) => { if (!open) close(); };
  return <div className="pb-board">
    {error && <Alert tone="error" title="看板同步失败" description={error}>
      {retryPage && <Button variant="outline" onPress={store.loadPage}>重试加载工作区</Button>}
    </Alert>}
    <header className="pb-toolbar">
      <div className="pb-toolbar-group">
        <StatusFilter value={filter} onChange={setFilter} total={counts.total}
          attention={counts.needsAttention} running={counts.running} />
        <div className="pb-search" ref={search}>
          <SearchField fullWidth value={query} onChangeText={setQuery} clearOnEscape
            accessibilityLabel="筛选主题" placeholder="筛选主题、会话或仓库 (/)" />
        </div>
      </div>
      <div className="pb-toolbar-group">
        <Button variant="secondary" icon="Inbox" size="sm" onPress={() => setOverlay("temporary")}
          trailing={counts.temporaryNeedsAttention ? <Badge size="xs" tone="warning" label={String(counts.temporaryNeedsAttention)} /> : null}>
          临时会话 {counts.temporary}{more ? "+" : ""}
        </Button>
        {!!counts.archived && <Button variant="ghost" size="sm" icon="Archive"
          onPress={() => setOverlay("archive")}>已归档 {counts.archived}</Button>}
        <Button variant="ghost" size="sm" onPress={() => setOverlay("column")}>新建列</Button>
        <Button variant="primary" icon="Plus" size="sm" onPress={() => setOverlay("create")}>新建主题</Button>
      </div>
    </header>
    {(query.trim() || filter !== "all") && !board.columns.some(c => c.cards.length) &&
      <EmptyState title="没有匹配的主题" action={<Button variant="outline" onPress={() => {
        setFilter("all");
        setQuery("");
      }}>清除筛选</Button>} />}
    <Canvas {...context} openTopic={openTopic} />
    <Modal open={overlay === "create"} title="新建主题" onOpenChange={dismiss}>
      <Modal.Content>
        {createMounted && <TopicForm {...context} openTopic={openTopic} />}
      </Modal.Content>
    </Modal>
    <Modal open={overlay === "column"} title="新建列" onOpenChange={dismiss}>
      <Modal.Content>
        {columnMounted && <ColumnEditor {...context} />}
      </Modal.Content>
    </Modal>
    <TempSessionsDrawer open={overlay === "temporary"} {...context} openTopic={openTopic} />
    <Modal open={overlay === "archive"} title="已归档主题" onOpenChange={dismiss}>
      <Modal.Content>
        {archiveMounted && board.archivedTopics.map(card => <div className="pb-row" key={card.id}>
          <Button variant="ghost" onPress={() => openTopic(card.id)}>{card.title}</Button>
          <Button size="sm" variant="outline" disabled={busy} onPress={() => run(async () => {
            await store.mutate({ type: "updateTopic", topicId: card.id, archived: false });
            if (counts.archived === 1) close();
          })}>恢复</Button>
        </div>)}
      </Modal.Content>
    </Modal>
    {activeDetailCard && (
      <TopicDetailModal
        key={activeDetailCard.id}
        open={Boolean(selected)}
        card={activeDetailCard}
        {...context}
      />
    )}
  </div>;
}
