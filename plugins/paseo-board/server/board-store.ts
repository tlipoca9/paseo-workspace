import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  BOARD_TODO_LIMIT, boardStateSchema, isPendingDispatchStatus, nextOrder, reorder,
  type BoardMutation, type BoardState, type BoardTopic,
} from "../shared/contracts.ts";

const MAX_TODO_IDEMPOTENCY_ENTRIES = 500;

function resolveBoardPluginDir() {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugins", "paseo-board");
}

export function resolveDefaultBoardFilePath() {
  return path.join(resolveBoardPluginDir(), "board.json");
}

export function resolveDefaultBotDir() {
  return path.join(resolveBoardPluginDir(), "bot");
}

export function createInitialBoardState(updatedAt = new Date().toISOString()): BoardState {
  return {
    version: 1, defaultColumnId: "active", updatedAt, topics: [], standalone: {},
    bot: null, todos: [],
    columns: [
      { id: "backlog", title: "待办", color: "neutral" },
      { id: "active", title: "进行中", color: "blue" },
      { id: "review", title: "待 Review", color: "amber" },
      { id: "waiting", title: "等待反馈", color: "violet" },
      { id: "done", title: "已完成", color: "green" },
    ],
  };
}

export function findTopicByWorkspaceId(
  state: BoardState,
  workspaceId: string,
  options?: { includeArchived?: boolean },
): BoardTopic | undefined {
  const includeArchived = options?.includeArchived ?? false;
  return state.topics.find(topic =>
    (includeArchived || !topic.archived) && topic.workspaceIds.includes(workspaceId));
}

function load(file: string): BoardState {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return createInitialBoardState();
    throw error;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Refusing to overwrite corrupted board file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = boardStateSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(`Refusing to overwrite incompatible board file ${file}: ${parsed.error.issues[0]?.message ?? "invalid schema"}`);
  }
  const state = parsed.data;
  const columns = new Set(state.columns.map(c => c.id));
  if (!columns.has(state.defaultColumnId)) state.defaultColumnId = state.columns[0]!.id;
  const claimed = new Set<string>();
  for (const topic of state.topics) {
    if (!columns.has(topic.columnId)) topic.columnId = state.defaultColumnId;
    topic.workspaceIds = topic.workspaceIds.filter(id => !claimed.has(id) && claimed.add(id));
    const attached = new Set(topic.workspaceIds);
    topic.armedWorkspaceIds = [...new Set(topic.armedWorkspaceIds.filter(id => attached.has(id)))];
  }
  for (const [id, card] of Object.entries(state.standalone)) {
    if (claimed.has(id)) delete state.standalone[id];
    card.workspaceId = id;
    if (!columns.has(card.columnId)) card.columnId = state.defaultColumnId;
  }
  return state;
}

const makeId = (prefix: string) => `${prefix}_${randomBytes(6).toString("hex")}`;
const clean = (value?: string | null) => value?.trim() || null;

function pruneTodosForInsert(state: BoardState) {
  if (state.todos.length < BOARD_TODO_LIMIT) return;
  let candidateIndex = -1;
  let oldestCreatedAt = "";
  for (let i = 0; i < state.todos.length; i++) {
    const todo = state.todos[i]!;
    if (todo.status === "pending") continue;
    if (candidateIndex === -1 || todo.createdAt < oldestCreatedAt) {
      candidateIndex = i;
      oldestCreatedAt = todo.createdAt;
    }
  }
  if (candidateIndex === -1) {
    throw new Error(`待办队列已满（${BOARD_TODO_LIMIT} 条未整理），请先整理或清理部分待办后再添加`);
  }
  state.todos.splice(candidateIndex, 1);
}

function apply(state: BoardState, action: BoardMutation): { columnId?: string; topicId?: string; todoId?: string } {
  const { columns, topics, standalone, todos, updatedAt } = state;
  const resolve = (id?: string) => columns.find(c => c.id === id)?.id ?? state.defaultColumnId;
  const find = <T extends { id: string }>(items: T[], id: string) => {
    const item = items.find(item => item.id === id);
    if (!item) throw new Error(`未找到看板项目：${id}`);
    return item;
  };
  function release(ids: Set<string>) {
    for (const topic of topics) {
      if (!topic.workspaceIds.some(id => ids.has(id))) continue;
      topic.workspaceIds = topic.workspaceIds.filter(id => !ids.has(id));
      topic.armedWorkspaceIds = topic.armedWorkspaceIds.filter(id => !ids.has(id));
      if (topic.workspaceIds.length === 0) topic.dispatch = null;
      topic.updatedAt = updatedAt;
    }
    for (const id of ids) delete standalone[id];
  }

  switch (action.type) {
    case "createColumn": {
      const columnId = makeId("col");
      columns.push({ id: columnId, title: action.title, color: action.color ?? "neutral" });
      return { columnId };
    }
    case "updateColumn": {
      const column = find(columns, action.columnId);
      column.title = action.title ?? column.title;
      column.color = action.color ?? column.color;
      return { columnId: column.id };
    }
    case "deleteColumn": {
      if (columns.length === 1) throw new Error("至少保留一列");
      const index = columns.indexOf(find(columns, action.columnId));
      columns.splice(index, 1);
      const columnId = columns.find(c => c.id === action.fallbackColumnId)?.id
        ?? columns[Math.max(0, index - 1)]!.id;
      if (action.columnId === state.defaultColumnId) state.defaultColumnId = columnId;
      let order = nextOrder(state, columnId);
      for (const card of [...topics, ...Object.values(standalone)]) {
        if (card.columnId !== action.columnId) continue;
        Object.assign(card, { columnId, order: order++, updatedAt });
        if (action.columnId === "active" && "dispatch" in card && isPendingDispatchStatus(card.dispatch?.status)) {
          card.dispatch = null;
        }
      }
      return {};
    }
    case "moveCard":
    case "reorderColumns":
      reorder(state, action, updatedAt);
      return {};
    case "mergeCard": {
      const { sourceWorkspaceId, targetId, defaultProjectPath } = action;
      if (action.targetKind === "topic") {
        return apply(state, { type: "attachWorkspace", topicId: targetId, workspaceId: sourceWorkspaceId, defaultProjectPath });
      }
      if (sourceWorkspaceId === targetId) throw new Error("不能将同一个会话合并到自身");
      return apply(state, {
        type: "promoteWorkspace", workspaceId: targetId, title: action.newTopicTitle ?? "新主题",
        additionalWorkspaceIds: [sourceWorkspaceId], defaultProjectPath,
      });
    }
    case "createTopic":
    case "promoteWorkspace":
    case "updateStandalone": {
      const ws = action.type === "createTopic" ? undefined : action.workspaceId;
      const previous = ws && Object.hasOwn(standalone, ws) ? standalone[ws] : undefined;
      const columnId = resolve(action.columnId ?? previous?.columnId);
      const fields = {
        columnId, updatedAt, note: action.note ?? previous?.note ?? "",
        dueDate: action.dueDate === undefined ? previous?.dueDate ?? null : clean(action.dueDate),
        order: previous?.columnId === columnId ? previous.order : nextOrder(state, columnId),
      };
      if (action.type === "updateStandalone") {
        const { workspaceId } = action;
        if (topics.some(t => t.workspaceIds.includes(workspaceId))) throw new Error("会话已归属主题");
        standalone[workspaceId] = { ...fields, workspaceId };
        return {};
      }
      const ids = new Set(action.type === "createTopic" ? action.workspaceIds
        : [action.workspaceId, ...action.additionalWorkspaceIds ?? []]);
      release(ids);
      const topicId = makeId("topic");
      topics.push({
        ...fields, id: topicId, title: action.title, defaultProjectPath: clean(action.defaultProjectPath),
        workspaceIds: [...ids], archived: false, createdAt: updatedAt,
        workerModel: action.type === "createTopic" ? (action.workerModel ?? null) : null,
        subagentModel: action.type === "createTopic" ? (action.subagentModel ?? null) : null,
        dispatch: null,
        armedWorkspaceIds: [],
      });
      return { topicId };
    }
    case "updateTopic": {
      const topic = find(topics, action.topicId);
      const wasActive = topic.columnId === "active";
      if (action.columnId && action.columnId !== topic.columnId) {
        const columnId = resolve(action.columnId);
        topic.order = nextOrder(state, columnId);
        topic.columnId = columnId;
      }
      topic.title = action.title ?? topic.title;
      topic.note = action.note ?? topic.note;
      topic.archived = action.archived ?? topic.archived;
      if (action.dueDate !== undefined) topic.dueDate = clean(action.dueDate);
      if (action.defaultProjectPath !== undefined) topic.defaultProjectPath = clean(action.defaultProjectPath);
      if (action.workerModel !== undefined) topic.workerModel = action.workerModel;
      if (action.subagentModel !== undefined) topic.subagentModel = action.subagentModel;
      if (action.dispatch !== undefined) topic.dispatch = action.dispatch;
      if (((wasActive && topic.columnId !== "active") || topic.archived) && isPendingDispatchStatus(topic.dispatch?.status)) {
        topic.dispatch = null;
      }
      topic.updatedAt = updatedAt;
      return { topicId: topic.id };
    }
    case "deleteTopic":
      topics.splice(topics.indexOf(find(topics, action.topicId)), 1);
      return {};
    case "attachWorkspace":
    case "detachWorkspace": {
      const { topicId, workspaceId } = action;
      const topic = find(topics, topicId);
      if (action.type === "attachWorkspace") {
        release(new Set([workspaceId]));
        topic.workspaceIds.push(workspaceId);
        topic.defaultProjectPath ??= clean(action.defaultProjectPath);
      } else {
        const attached = topic.workspaceIds.includes(workspaceId);
        const armed = topic.armedWorkspaceIds.includes(workspaceId);
        if (!attached && !armed) return { topicId };
        topic.workspaceIds = topic.workspaceIds.filter(id => id !== workspaceId);
        topic.armedWorkspaceIds = topic.armedWorkspaceIds.filter(id => id !== workspaceId);
        if (topic.workspaceIds.length === 0) topic.dispatch = null;
      }
      topic.updatedAt = updatedAt;
      return { topicId };
    }
    case "setBotSession": {
      state.bot = action.bot;
      return {};
    }
    case "addTodo": {
      pruneTodosForInsert(state);
      const todoId = makeId("todo");
      todos.push({
        id: todoId,
        text: action.text.trim(),
        sourceWorkspaceId: clean(action.sourceWorkspaceId),
        sourceWorkspaceTitle: clean(action.sourceWorkspaceTitle),
        sourceProjectPath: clean(action.sourceProjectPath),
        status: "pending",
        topicId: null,
        createdAt: updatedAt,
        updatedAt,
      });
      return { todoId };
    }
    case "triageTodo": {
      const uniqueTodoIds = [...new Set(action.todoIds)];
      const matched = uniqueTodoIds.map(todoId => {
        const todo = todos.find(item => item.id === todoId);
        if (!todo) throw new Error(`未找到待办：${todoId}`);
        return todo;
      });
      if (action.action === "dismiss") {
        for (const todo of matched) {
          todo.status = "dismissed";
          todo.topicId = null;
          todo.updatedAt = updatedAt;
        }
        return {};
      }
      if (action.action === "create_topic") {
        const topicTitle = action.title?.trim();
        if (!topicTitle) throw new Error("创建主题时必须提供标题");
        const columnId = resolve(action.columnId ?? "backlog");
        const note = action.note ?? matched.map(t => t.text).join("\n");
        const defaultProjectPath = clean(action.defaultProjectPath)
          ?? matched.find(t => t.sourceProjectPath)?.sourceProjectPath
          ?? null;
        const topicId = makeId("topic");
        topics.push({
          id: topicId,
          title: topicTitle,
          columnId,
          order: nextOrder(state, columnId),
          note,
          dueDate: null,
          defaultProjectPath,
          workspaceIds: [],
          archived: false,
          createdAt: updatedAt,
          updatedAt,
          workerModel: null,
          subagentModel: null,
          dispatch: null,
          armedWorkspaceIds: [],
        });
        for (const todo of matched) {
          todo.status = "triaged";
          todo.topicId = topicId;
          todo.updatedAt = updatedAt;
        }
        return { topicId };
      }
      if (!action.topicId) throw new Error("追加主题时必须提供 topicId");
      const topic = find(topics, action.topicId);
      const addition = action.note?.trim() || matched.map(t => t.text).join("\n");
      topic.note = topic.note.trim() ? `${topic.note.trimEnd()}\n\n${addition}` : addition;
      if (action.defaultProjectPath !== undefined && !topic.defaultProjectPath) {
        topic.defaultProjectPath = clean(action.defaultProjectPath);
      }
      topic.updatedAt = updatedAt;
      for (const todo of matched) {
        todo.status = "triaged";
        todo.topicId = topic.id;
        todo.updatedAt = updatedAt;
      }
      return { topicId: topic.id };
    }
    case "removeTodo": {
      const index = todos.findIndex(item => item.id === action.todoId);
      if (index === -1) throw new Error(`未找到待办：${action.todoId}`);
      todos.splice(index, 1);
      return {};
    }
    case "armWorker": {
      const topic = find(topics, action.topicId);
      if (!topic.workspaceIds.includes(action.workspaceId)) {
        throw new Error(`会话 ${action.workspaceId} 未归属主题 ${action.topicId}`);
      }
      if (!topic.armedWorkspaceIds.includes(action.workspaceId)) {
        topic.armedWorkspaceIds.push(action.workspaceId);
        topic.updatedAt = updatedAt;
      }
      return { topicId: topic.id };
    }
    case "disarmWorker": {
      const topic = find(topics, action.topicId);
      if (topic.armedWorkspaceIds.includes(action.workspaceId)) {
        topic.armedWorkspaceIds = topic.armedWorkspaceIds.filter(id => id !== action.workspaceId);
        topic.updatedAt = updatedAt;
      }
      return { topicId: topic.id };
    }
  }
}

type Listener = (state: BoardState) => void;

export class BoardStore {
  private readonly listeners = new Set<Listener>();
  private readonly todoIdempotency = new Map<string, string>();
  private state: BoardState;
  private readonly file: string;

  constructor(file = resolveDefaultBoardFilePath()) {
    this.file = file;
    this.state = load(file);
  }

  getState() { return structuredClone(this.state); }

  findTopicByWorkspaceId(workspaceId: string, options?: { includeArchived?: boolean }): BoardTopic | undefined {
    const found = findTopicByWorkspaceId(this.state, workspaceId, options);
    return found ? structuredClone(found) : undefined;
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  mutate(action: BoardMutation) {
    if (action.type === "addTodo" && action.idempotencyKey) {
      const existingId = this.todoIdempotency.get(action.idempotencyKey);
      if (existingId && this.state.todos.some(todo => todo.id === existingId)) {
        return { todoId: existingId, state: this.getState() };
      }
    }
    const state = this.getState();
    // RPC responses and watch events may arrive in either order.
    state.updatedAt = new Date(Math.max(Date.now(), (Date.parse(state.updatedAt) || 0) + 1)).toISOString();
    const ids = apply(state, action);
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = makeId(this.file + ".tmp");
    try {
      writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
    this.state = state;
    if (action.type === "addTodo" && action.idempotencyKey && ids.todoId) {
      this.todoIdempotency.delete(action.idempotencyKey);
      if (this.todoIdempotency.size >= MAX_TODO_IDEMPOTENCY_ENTRIES) {
        this.todoIdempotency.delete(this.todoIdempotency.keys().next().value!);
      }
      this.todoIdempotency.set(action.idempotencyKey, ids.todoId);
    }
    for (const notify of this.listeners) {
      try { notify(this.getState()); } catch (error) { console.warn("Board subscriber failed", error); }
    }
    return { ...ids, state: this.getState() };
  }
}
