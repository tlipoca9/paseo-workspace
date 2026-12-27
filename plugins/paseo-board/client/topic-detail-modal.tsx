import React, { useEffect, useRef, useState } from "react";
import { usePaseo, useSettings } from "@getpaseo/plugin/client";
import {
  Button, Combobox, EmptyState, Icon, IconButton, Modal, SegmentedControl, Select, useToast,
} from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import {
  BOARD_BOT_ROLE_KEY, BOARD_SETTINGS_DEFAULTS, BOARD_TOPIC_ID_KEY, boardSettings, formatProviderModel,
  type ModelProfile,
} from "../shared/contracts.ts";
import { isBotProject, type BoardCardView } from "./board-model.ts";
import { SessionStatus, StageSelect, TitleInput, useTask } from "./controls.tsx";
import { DatePickerPopover } from "./date-picker-popover.tsx";
import {
  buildModelOptions, buildThinkingOptions, encodeModelValue, formatInheritedModelLabel,
  formatModelSummary, hasSubagentModels, parseModelValue, useModelCatalog,
} from "./model-picker.tsx";
import { SessionPickerList, SessionRow, type SessionContext } from "./session-picker-list.tsx";

interface Props extends SessionContext {
  open: boolean;
  card: BoardCardView;
}

function CreateSession({
  projects, state, card, store, openWorkspace, close, effectiveWorkerModel,
}: Props & { effectiveWorkerModel: ModelProfile | null }) {
  const paseo = usePaseo();
  const { busy, run } = useTask();
  const [title, setTitle] = useState("");
  const [created, setCreated] = useState<{ id: string; path: string; agentCreated: boolean }>();
  const [mode, setMode] = useState<"worktree" | "directory">("directory");
  const [selected, setSelected] = useState("");
  const availableProjects = projects.filter(p => !isBotProject(p, { botProjectId: state.bot?.projectId ?? null }));
  const path = card.defaultProjectPath ?? card.workspaces[0]?.projectRootPath;
  const project = availableProjects.find(p => p.projectId === selected) ??
    availableProjects.find(p => p.rootPath === path) ?? availableProjects[0];
  const options = availableProjects.map(p => ({ id: p.projectId, label: p.displayName, description: p.rootPath }));
  if (!project) return <EmptyState icon="Folder" title="请先在 Paseo 中添加项目" />;
  const { projectId, rootPath, kind } = project;
  const create = () => run(async () => {
    let session = created;
    let wsHandle: Awaited<ReturnType<typeof paseo.workspaces.create>> | null = null;
    if (!session) {
      wsHandle = await paseo.workspaces.create({
        source: kind === "git" && mode === "worktree"
          ? { kind: "worktree", cwd: rootPath, projectId }
          : { kind: "directory", path: rootPath, projectId },
        title: title.trim() || undefined,
        metadata: { [BOARD_TOPIC_ID_KEY]: card.id, [BOARD_BOT_ROLE_KEY]: "worker" },
      });
      session = { id: wsHandle.id, path: rootPath, agentCreated: !effectiveWorkerModel };
      setCreated(session);
      const snapshot = wsHandle.current();
      if (snapshot) store.upsertWorkspace(snapshot);
    }
    if (effectiveWorkerModel && !session.agentCreated) {
      const target = wsHandle ?? paseo.workspaces.ref(session.id);
      await target.agents.create({
        config: {
          provider: formatProviderModel(effectiveWorkerModel),
          ...(effectiveWorkerModel.thinkingOptionId
            ? { thinkingOptionId: effectiveWorkerModel.thinkingOptionId }
            : {}),
        },
        title: title.trim() || undefined,
        labels: { "paseo.board.role": "worker" },
        metadata: { [BOARD_TOPIC_ID_KEY]: card.id, [BOARD_BOT_ROLE_KEY]: "worker" },
      });
      session = { ...session, agentCreated: true };
      setCreated(session);
    }
    await store.mutate({
      type: "attachWorkspace", topicId: card.id, workspaceId: session.id, defaultProjectPath: session.path,
    });
    if (openWorkspace) openWorkspace(session.id);
    else close();
  });
  if (created) {
    return <Button loading={busy} onPress={create}>
      {created.agentCreated ? "继续关联已创建的会话" : "继续初始化并关联已创建的会话"}
    </Button>;
  }
  return <div className="pb-stack">
    <Combobox title="选择项目" icon="Folder" disabled={busy}
      value={options.find(o => o.id === projectId) ?? null}
      search={async ({ query }) => options.filter(o =>
        [o.label, o.description].some(s => s.toLowerCase().includes(query.trim().toLowerCase())))}
      onSelect={({ item }) => setSelected(item.id)} />
    <span className="pb-meta">{rootPath}</span>
    {effectiveWorkerModel && (
      <span className="pb-meta">Worker 模型：{formatModelSummary(effectiveWorkerModel, "")}</span>
    )}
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
  const settingsState = useSettings(boardSettings);
  const globalSettings = settingsState.status === "ready" ? settingsState.values : BOARD_SETTINGS_DEFAULTS;
  const { catalog, loading: catalogLoading, error: catalogError } = useModelCatalog();
  const [panel, setPanel] = useState<"list" | "create" | "link">("list");
  const [deleting, setDeleting] = useState(false);
  const noteIme = useImeGuard<HTMLTextAreaElement>();
  const title = useDraft(card.title, value => store.mutate({ type: "updateTopic", topicId, title: value }));
  const note = useDraft(card.note, value => store.mutate({ type: "updateTopic", topicId, note: value }));
  const effectiveWorkerModel = card.workerModel ?? globalSettings.defaultWorkerModel ?? null;
  const workerModelOptions = buildModelOptions(
    catalog, "full", formatInheritedModelLabel(globalSettings.defaultWorkerModel), card.workerModel,
  );
  const workerThinkingOptions = buildThinkingOptions(catalog, card.workerModel, "full");
  const showWorkerThinking = Boolean(
    card.workerModel && (workerThinkingOptions.length > 1 || card.workerModel.thinkingOptionId),
  );
  const subagentModelOptions = buildModelOptions(
    catalog, "subagent", formatInheritedModelLabel(globalSettings.defaultSubagentModel), card.subagentModel,
  );
  const subagentThinkingOptions = buildThinkingOptions(catalog, card.subagentModel, "subagent");
  const showSubagentThinking = Boolean(
    card.subagentModel && (subagentThinkingOptions.length > 1 || card.subagentModel.thinkingOptionId),
  );
  const noSubagentModels = !catalogLoading && !catalogError && !hasSubagentModels(catalog);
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
          {panel === "create" && (
            <CreateSession {...props} effectiveWorkerModel={effectiveWorkerModel} openWorkspace={navigate} />
          )}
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
            <span className="pb-section-title">模型配置</span>
            {catalogError && <span className="pb-inbox-err">{catalogError}</span>}
          </div>
          <div className="pb-model-grid">
            <div className="pb-model-row">
              <div className="pb-model-row-head">
                <span className="pb-model-label">Worker 模型</span>
                <span className="pb-model-summary">
                  {card.workerModel
                    ? formatModelSummary(card.workerModel, "")
                    : formatInheritedModelLabel(globalSettings.defaultWorkerModel)}
                </span>
              </div>
              <div className="pb-model-controls">
                <Select
                  icon="Cpu"
                  title="Worker 模型"
                  value={encodeModelValue(card.workerModel)}
                  options={workerModelOptions}
                  disabled={busy}
                  onValueChange={e => {
                    const parsed = parseModelValue(e.value);
                    const next = parsed ? { ...parsed, thinkingOptionId: null } : null;
                    void store.mutate({ type: "updateTopic", topicId, workerModel: next })
                      .catch(error => toast.error(error instanceof Error ? error.message : String(error)));
                  }}
                />
                {showWorkerThinking && card.workerModel && (
                  <Select
                    icon="Sparkles"
                    title="Worker 思考强度"
                    value={card.workerModel.thinkingOptionId ?? ""}
                    options={workerThinkingOptions}
                    disabled={busy}
                    onValueChange={e => {
                      if (!card.workerModel) return;
                      void store.mutate({
                        type: "updateTopic",
                        topicId,
                        workerModel: { ...card.workerModel, thinkingOptionId: e.value || null },
                      }).catch(error => toast.error(error instanceof Error ? error.message : String(error)));
                    }}
                  />
                )}
              </div>
            </div>

            <div className="pb-model-row">
              <div className="pb-model-row-head">
                <span className="pb-model-label">Subagent 模型</span>
                <span className="pb-model-summary">
                  {card.subagentModel
                    ? formatModelSummary(card.subagentModel, "")
                    : formatInheritedModelLabel(globalSettings.defaultSubagentModel)}
                </span>
              </div>
              <div className="pb-model-controls">
                <Select
                  icon="GitBranch"
                  title="Subagent 模型"
                  value={encodeModelValue(card.subagentModel)}
                  options={subagentModelOptions}
                  disabled={busy}
                  onValueChange={e => {
                    const parsed = parseModelValue(e.value);
                    const next = parsed
                      ? {
                          ...parsed,
                          thinkingOptionId: null,
                          mode: card.subagentModel?.mode ?? "default",
                        }
                      : null;
                    void store.mutate({ type: "updateTopic", topicId, subagentModel: next })
                      .catch(error => toast.error(error instanceof Error ? error.message : String(error)));
                  }}
                />
                {showSubagentThinking && card.subagentModel && (
                  <Select
                    icon="Sparkles"
                    title="Subagent 思考强度"
                    value={card.subagentModel.thinkingOptionId ?? ""}
                    options={subagentThinkingOptions}
                    disabled={busy}
                    onValueChange={e => {
                      if (!card.subagentModel) return;
                      void store.mutate({
                        type: "updateTopic",
                        topicId,
                        subagentModel: { ...card.subagentModel, thinkingOptionId: e.value || null },
                      }).catch(error => toast.error(error instanceof Error ? error.message : String(error)));
                    }}
                  />
                )}
                {card.subagentModel && (
                  <SegmentedControl<"default" | "force">
                    size="sm"
                    value={card.subagentModel.mode}
                    onValueChange={mode => {
                      if (!card.subagentModel) return;
                      void store.mutate({
                        type: "updateTopic",
                        topicId,
                        subagentModel: { ...card.subagentModel, mode },
                      }).catch(error => toast.error(error instanceof Error ? error.message : String(error)));
                    }}
                    options={[
                      { value: "default", label: "默认" },
                      { value: "force", label: "强制" },
                    ]}
                  />
                )}
              </div>
              {noSubagentModels && (
                <span className="pb-meta">
                  暂无可选 Subagent 模型，请先在 Paseo Provider 设置中配置 shownModels 白名单。
                </span>
              )}
            </div>
          </div>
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
