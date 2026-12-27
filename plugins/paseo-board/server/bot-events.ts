import { randomBytes } from "node:crypto";
import type { PluginHookEvents, PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  BOARD_TODO_LIMIT,
  formatProviderModel,
  type BoardMutation,
  type BoardSettings,
  type BoardState,
  type BoardTodo,
  type BoardTopic,
  type ModelProfile,
  type SubagentModelProfile,
} from "../shared/contracts.ts";
import type { BoardStore } from "./board-store.ts";
import type { BotSessionManager } from "./bot-session.ts";

const DEFAULT_TODO_DEBOUNCE_MS = 800;
const DEFAULT_DISPATCH_DEBOUNCE_MS = 1500;
const DEFAULT_DEDUP_LIMIT = 200;
const PERMISSION_SUMMARY_MAX_CHARS = 300;
const TURN_SUMMARY_MAX_CHARS = 600;
const DISPATCH_NOTE_MAX_CHARS = 2000;

export interface BotEventCoordinatorOptions {
  store: BoardStore;
  getSettings: () => BoardSettings;
  botSession: Pick<BotSessionManager, "sendToBot" | "appendBotCard">;
  todoDebounceMs?: number;
  dispatchDebounceMs?: number;
  dedupLimit?: number;
}

export type TodoAddInput = Omit<Extract<BoardMutation, { type: "addTodo" }>, "type">;

export interface TodoRetryInput {
  todoId?: string;
}

export interface BoardMutationEvent {
  before: BoardState;
  after: BoardState;
  action: BoardMutation;
  paseo: PluginServerPaseoApi;
}

function createBoundedSet(limit: number) {
  const entries = new Set<string>();
  return {
    has(key: string): boolean {
      return entries.has(key);
    },
    add(key: string): void {
      if (limit <= 0) return;
      if (entries.has(key)) return;
      if (entries.size >= limit) {
        const oldest = entries.values().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.add(key);
    },
    tryClaim(key: string): boolean {
      if (limit <= 0) return true;
      if (entries.has(key)) return false;
      if (entries.size >= limit) {
        const oldest = entries.values().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.add(key);
      return true;
    },
  };
}

function truncateText(input: string, maxChars: number): string {
  const trimmed = input.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatModelForPrompt(profile: ModelProfile | null): string {
  if (!profile) return "default";
  const base = formatProviderModel(profile);
  return profile.thinkingOptionId ? `${base} (thinking=${profile.thinkingOptionId})` : base;
}

function formatSubagentModelForPrompt(profile: SubagentModelProfile | null): string {
  if (!profile) return "default";
  const base = formatProviderModel(profile);
  const parts = [`mode=${profile.mode}`];
  if (profile.thinkingOptionId) parts.push(`thinking=${profile.thinkingOptionId}`);
  return `${base} (${parts.join(", ")})`;
}

function buildTodoTriagePrompt(todos: readonly BoardTodo[]): string {
  const lines = [
    "[paseo-board] 有新的待办需要整理进看板。请先调用 board_get_state 查看现有主题与项目，再调用 board_triage_todo 将每条待办整理到合适的待办（backlog）主题或追加到已有主题。切勿在整理阶段自动派发 Worker。",
    "",
    "待整理列表：",
  ];
  for (const todo of todos) {
    const hints: string[] = [];
    if (todo.sourceWorkspaceTitle) hints.push(`workspace=${todo.sourceWorkspaceTitle}`);
    if (todo.sourceWorkspaceId) hints.push(`workspaceId=${todo.sourceWorkspaceId}`);
    if (todo.sourceProjectPath) hints.push(`projectPath=${todo.sourceProjectPath}`);
    const meta = hints.length > 0 ? ` (${hints.join(", ")})` : "";
    lines.push(`- [${todo.id}]${meta}: ${todo.text}`);
  }
  return lines.join("\n");
}

function buildDragDispatchPrompt(
  topic: BoardTopic,
  dispatchToken: string,
  effectiveWorkerModel: ModelProfile | null,
  effectiveSubagentModel: SubagentModelProfile | null,
): string {
  const noteExcerpt = topic.note.trim()
    ? truncateText(topic.note, DISPATCH_NOTE_MAX_CHARS)
    : "(无备注)";
  return [
    "[paseo-board] 用户已将主题拖入「进行中」，请评估并决定是否派发独立 Worker：",
    `- topicId: ${topic.id}`,
    `- dispatchToken: ${dispatchToken}`,
    `- title: ${topic.title}`,
    `- defaultProjectPath: ${topic.defaultProjectPath ?? "(未指定)"}`,
    `- workerModel: ${formatModelForPrompt(effectiveWorkerModel)}`,
    `- subagentModel: ${formatSubagentModelForPrompt(effectiveSubagentModel)}`,
    `- note: ${noteExcerpt}`,
    "",
    "如果 defaultProjectPath 对应有效的 Paseo 项目且目标清晰，请调用 board_dispatch_worker（传入 dispatchReason=\"auto_column\" 与上述 dispatchToken）。",
    "如果缺少有效项目路径或需求不明确，请调用 board_upsert_topic 将 dispatchStatus 设为 \"needs_clarification\"，并在对话中提出一个简短澄清问题（不要创建工作区）。",
  ].join("\n");
}

function isEligibleForDragDispatch(state: BoardState, topic: BoardTopic | undefined): topic is BoardTopic {
  if (!topic) return false;
  if (!state.columns.some(col => col.id === "active")) return false;
  if (topic.archived) return false;
  if (topic.columnId !== "active") return false;
  if (topic.workspaceIds.length > 0) return false;
  if (topic.dispatch?.status === "dispatched" || topic.dispatch?.status === "queued") return false;
  return true;
}

function isWorkerHookEligible(
  agent: PluginHookEvents["agent.turn.after"]["agent"],
  state: BoardState,
): agent is PluginHookEvents["agent.turn.after"]["agent"] & { workspaceId: string } {
  if (agent.background) return false;
  if (agent.parentAgentId != null) return false;
  if (!agent.workspaceId) return false;
  if (agent.id === state.bot?.agentId) return false;
  if (agent.workspaceId === state.bot?.workspaceId) return false;
  return true;
}

function formatPermissionSummary(
  request: PluginHookEvents["agent.permission.before"]["request"],
): string {
  const parts = [request.title, request.description].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const raw = parts.length > 0
    ? parts.join(" — ")
    : `请求权限：${request.name} (${request.kind})`;
  return truncateText(raw, PERMISSION_SUMMARY_MAX_CHARS);
}

export function createBotEventCoordinator(options: BotEventCoordinatorOptions) {
  const {
    store,
    getSettings,
    botSession,
    todoDebounceMs = DEFAULT_TODO_DEBOUNCE_MS,
    dispatchDebounceMs = DEFAULT_DISPATCH_DEBOUNCE_MS,
    dedupLimit = DEFAULT_DEDUP_LIMIT,
  } = options;

  let disposed = false;
  let todoTimer: ReturnType<typeof setTimeout> | null = null;
  const dispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightTodoIds = new Set<string>();
  const seenPermissionIds = createBoundedSet(dedupLimit);
  const seenTurnIds = createBoundedSet(dedupLimit);
  const archivedWorkspaceIds = createBoundedSet(dedupLimit);

  function cancelDispatchTimer(topicId: string) {
    const existing = dispatchTimers.get(topicId);
    if (existing !== undefined) {
      clearTimeout(existing);
      dispatchTimers.delete(topicId);
    }
  }

  function pruneInFlightTodos(state: BoardState) {
    if (inFlightTodoIds.size === 0) return;
    const pendingIds = new Set(
      state.todos.filter(todo => todo.status === "pending").map(todo => todo.id),
    );
    for (const id of inFlightTodoIds) {
      if (!pendingIds.has(id)) inFlightTodoIds.delete(id);
    }
  }

  async function flushTodoWakeup(paseo: PluginServerPaseoApi) {
    if (disposed) return;
    const state = store.getState();
    pruneInFlightTodos(state);
    const pending = state.todos.filter(
      todo => todo.status === "pending" && !inFlightTodoIds.has(todo.id),
    );
    if (pending.length === 0) return;

    const batchIds: string[] = [];
    for (const todo of pending) {
      if (inFlightTodoIds.size >= BOARD_TODO_LIMIT) {
        const oldest = inFlightTodoIds.values().next().value;
        if (oldest !== undefined) inFlightTodoIds.delete(oldest);
      }
      inFlightTodoIds.add(todo.id);
      batchIds.push(todo.id);
    }

    try {
      await botSession.sendToBot(paseo, buildTodoTriagePrompt(pending));
    } catch (error) {
      for (const id of batchIds) inFlightTodoIds.delete(id);
      console.warn("Failed to wake Bot for pending todos", error);
    }
  }

  function scheduleTodoWakeup(paseo: PluginServerPaseoApi) {
    if (disposed) return;
    if (todoTimer !== null) clearTimeout(todoTimer);
    todoTimer = setTimeout(() => {
      todoTimer = null;
      void flushTodoWakeup(paseo);
    }, todoDebounceMs);
  }

  function handleTodoAdd(input: TodoAddInput, paseo: PluginServerPaseoApi) {
    const result = store.mutate({ type: "addTodo", ...input });
    scheduleTodoWakeup(paseo);
    return { todoId: result.todoId!, state: result.state };
  }

  function handleTodoRetry(input: TodoRetryInput, paseo: PluginServerPaseoApi) {
    const state = store.getState();
    pruneInFlightTodos(state);
    const matched = state.todos.filter(
      todo => todo.status === "pending" && (!input.todoId || todo.id === input.todoId),
    );
    for (const todo of matched) {
      inFlightTodoIds.delete(todo.id);
    }
    if (matched.length > 0 && !disposed) {
      if (todoTimer !== null) {
        clearTimeout(todoTimer);
        todoTimer = null;
      }
      void flushTodoWakeup(paseo);
    }
    return { queued: matched.length };
  }

  async function fireDragDispatch(topicId: string, paseo: PluginServerPaseoApi) {
    dispatchTimers.delete(topicId);
    if (disposed) return;

    const freshState = store.getState();
    const topic = freshState.topics.find(t => t.id === topicId);
    if (!isEligibleForDragDispatch(freshState, topic)) return;

    const token = randomBytes(6).toString("hex");
    store.mutate({
      type: "updateTopic",
      topicId,
      origin: "bot",
      dispatch: {
        status: "queued",
        token,
        updatedAt: new Date().toISOString(),
      },
    });

    const settings = getSettings();
    const effectiveWorkerModel = topic.workerModel ?? settings.defaultWorkerModel ?? null;
    const effectiveSubagentModel = topic.subagentModel ?? settings.defaultSubagentModel ?? null;
    const prompt = buildDragDispatchPrompt(
      topic,
      token,
      effectiveWorkerModel,
      effectiveSubagentModel,
    );

    try {
      await botSession.sendToBot(paseo, prompt);
    } catch (error) {
      console.warn("Failed to wake Bot for column drag dispatch", topicId, error);
      const current = store.getState().topics.find(t => t.id === topicId);
      if (current?.dispatch?.status === "queued" && current.dispatch.token === token) {
        store.mutate({
          type: "updateTopic",
          topicId,
          origin: "bot",
          dispatch: null,
        });
      }
    }
  }

  function onBoardMutation({ before, after, action, paseo }: BoardMutationEvent) {
    if (disposed) return;

    if (action.type === "deleteTopic") {
      cancelDispatchTimer(action.topicId);
      return;
    }
    if (action.type === "attachWorkspace") {
      cancelDispatchTimer(action.topicId);
      return;
    }
    if (action.type === "mergeCard" && action.targetKind === "topic") {
      cancelDispatchTimer(action.targetId);
      return;
    }

    if (action.type !== "moveCard" && action.type !== "updateTopic") {
      return;
    }

    const topicId = action.type === "updateTopic"
      ? action.topicId
      : action.cardKind === "topic"
        ? action.id
        : null;
    if (!topicId) return;

    const beforeTopic = before.topics.find(t => t.id === topicId);
    const afterTopic = after.topics.find(t => t.id === topicId);

    if (
      !afterTopic
      || afterTopic.archived
      || afterTopic.columnId !== "active"
      || afterTopic.workspaceIds.length > 0
    ) {
      cancelDispatchTimer(topicId);
      return;
    }

    if (action.origin !== "ui") {
      return;
    }

    if (
      beforeTopic
      && beforeTopic.columnId !== "active"
      && isEligibleForDragDispatch(after, afterTopic)
    ) {
      cancelDispatchTimer(topicId);
      const timer = setTimeout(() => {
        void fireDragDispatch(topicId, paseo);
      }, dispatchDebounceMs);
      dispatchTimers.set(topicId, timer);
    }
  }

  async function handleWorkerPermissionBefore(
    payload: PluginHookEvents["agent.permission.before"],
    paseo: PluginServerPaseoApi,
  ) {
    const { agent, request } = payload;
    const state = store.getState();
    if (!isWorkerHookEligible(agent, state)) return;

    const topic = state.topics.find(
      t => !t.archived && t.columnId === "active" && t.armedWorkspaceIds.includes(agent.workspaceId),
    );
    if (!topic) return;

    if (!seenPermissionIds.tryClaim(request.id)) return;

    let currentState = state;
    if (getSettings().autoMoveOnWorkerTurn && state.columns.some(col => col.id === "waiting")) {
      currentState = store.mutate({
        type: "moveCard",
        cardKind: "topic",
        id: topic.id,
        targetColumnId: "waiting",
        origin: "bot",
      }).state;
    }

    const currentTopic = currentState.topics.find(t => t.id === topic.id) ?? topic;
    const currentColumnId = currentTopic.columnId;
    const columnTitle = currentState.columns.find(col => col.id === currentColumnId)?.title;
    const summary = formatPermissionSummary(request);

    const notice = [
      `[paseo-board] Worker 需要审批/反馈：`,
      `- 主题：${topic.title} (${topic.id})`,
      `- 工作区：${agent.workspaceId}`,
      `- 权限请求：${request.name} (${request.kind})`,
      `- 摘要：${summary}`,
    ].join("\n");

    const bot = await botSession.sendToBot(paseo, notice);

    try {
      await botSession.appendBotCard(
        paseo,
        `topic-perm:${topic.id}:${request.id}`,
        {
          topicId: topic.id,
          title: topic.title,
          columnId: currentColumnId,
          columnTitle,
          workspaceId: agent.workspaceId,
          status: "needs_input",
          summary,
          eventKind: "permission",
        },
        bot.agentId,
      );
    } catch (error) {
      console.warn("Failed to append permission card to Bot timeline", topic.id, error);
    }
  }

  async function handleWorkerTurnAfter(
    payload: PluginHookEvents["agent.turn.after"],
    paseo: PluginServerPaseoApi,
  ) {
    const { agent, turnId, outcome } = payload;
    const state = store.getState();
    if (!isWorkerHookEligible(agent, state)) return;

    const topic = state.topics.find(
      t =>
        !t.archived
        && (t.columnId === "active" || t.columnId === "waiting")
        && t.armedWorkspaceIds.includes(agent.workspaceId),
    );
    if (!topic) return;

    if (turnId != null && !seenTurnIds.tryClaim(turnId)) return;

    let currentState = store.mutate({
      type: "disarmWorker",
      topicId: topic.id,
      workspaceId: agent.workspaceId,
    }).state;

    if (outcome.kind === "canceled") return;

    let assistantExcerpt = "";
    try {
      const turn = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const matchingEntries = turnId != null
        ? turn.entries.filter(entry => entry.turnId === turnId)
        : turn.entries;
      for (let i = matchingEntries.length - 1; i >= 0; i--) {
        const item = matchingEntries[i]?.item;
        if (item?.type === "assistant_message" && item.text.trim()) {
          assistantExcerpt = truncateText(item.text, TURN_SUMMARY_MAX_CHARS);
          break;
        }
      }
    } catch (error) {
      console.warn("Failed to refetch worker timeline for turn summary", agent.id, error);
    }

    const summary = assistantExcerpt
      || (outcome.kind === "failed"
        ? truncateText(outcome.error.message || "Worker 执行失败", TURN_SUMMARY_MAX_CHARS)
        : "Worker 已完成本轮执行");

    const updatedTopic = currentState.topics.find(t => t.id === topic.id);
    if (getSettings().autoMoveOnWorkerTurn) {
      if (outcome.kind === "failed" && currentState.columns.some(col => col.id === "waiting")) {
        currentState = store.mutate({
          type: "moveCard",
          cardKind: "topic",
          id: topic.id,
          targetColumnId: "waiting",
          origin: "bot",
        }).state;
      } else if (
        outcome.kind === "completed"
        && currentState.columns.some(col => col.id === "review")
        && updatedTopic
        && updatedTopic.armedWorkspaceIds.length === 0
      ) {
        currentState = store.mutate({
          type: "moveCard",
          cardKind: "topic",
          id: topic.id,
          targetColumnId: "review",
          origin: "bot",
        }).state;
      }
    }

    const finalTopic = currentState.topics.find(t => t.id === topic.id) ?? topic;
    const currentColumnId = finalTopic.columnId;
    const columnTitle = currentState.columns.find(col => col.id === currentColumnId)?.title;
    const status = outcome.kind === "failed" ? "failed" : "done";

    const digestLines = [
      `[paseo-board] Worker 本轮执行${outcome.kind === "failed" ? "失败" : "完成"}：`,
      `- 主题：${topic.title} (${topic.id})`,
      `- 当前列：${columnTitle ?? currentColumnId} (${currentColumnId})`,
      `- 工作区：${agent.workspaceId}`,
      ...(outcome.kind === "failed" ? [`- 错误：${outcome.error.message}`] : []),
      `- 摘要：${summary}`,
    ];

    const bot = await botSession.sendToBot(paseo, digestLines.join("\n"));

    try {
      await botSession.appendBotCard(
        paseo,
        `topic-turn:${topic.id}:${turnId ?? Date.now()}`,
        {
          topicId: topic.id,
          title: topic.title,
          columnId: currentColumnId,
          columnTitle,
          workspaceId: agent.workspaceId,
          status,
          summary,
          eventKind: "turn",
        },
        bot.agentId,
      );
    } catch (error) {
      console.warn("Failed to append turn card to Bot timeline", topic.id, error);
    }
  }

  function handleWorkspaceArchiveAfter(payload: PluginHookEvents["workspace.archive.after"]) {
    const workspaceId = payload.workspace.id;
    archivedWorkspaceIds.add(workspaceId);

    const state = store.getState();
    for (const topic of state.topics) {
      const hasWorkspace = topic.workspaceIds.includes(workspaceId);
      const isArmed = topic.armedWorkspaceIds.includes(workspaceId);
      if (!hasWorkspace && !isArmed) continue;

      cancelDispatchTimer(topic.id);

      if (isArmed) {
        store.mutate({ type: "disarmWorker", topicId: topic.id, workspaceId });
      }

      const remainingLiveWorkspaces = topic.workspaceIds.filter(
        id => id !== workspaceId && !archivedWorkspaceIds.has(id),
      );
      if (remainingLiveWorkspaces.length === 0 && topic.dispatch !== null) {
        store.mutate({
          type: "updateTopic",
          topicId: topic.id,
          origin: "bot",
          dispatch: null,
        });
      }
    }

    if (state.bot?.workspaceId === workspaceId) {
      store.mutate({ type: "setBotSession", bot: null });
    }
  }

  function dispose() {
    disposed = true;
    if (todoTimer !== null) {
      clearTimeout(todoTimer);
      todoTimer = null;
    }
    for (const timer of dispatchTimers.values()) {
      clearTimeout(timer);
    }
    dispatchTimers.clear();
  }

  return {
    handleTodoAdd,
    handleTodoRetry,
    onBoardMutation,
    handleWorkerPermissionBefore,
    handleWorkerTurnAfter,
    handleWorkspaceArchiveAfter,
    dispose,
  };
}

export type BotEventCoordinator = ReturnType<typeof createBotEventCoordinator>;
