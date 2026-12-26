import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  boardStateSchema, nextOrder, reorder, type BoardState, type BoardMutation,
} from "../shared/contracts.ts";

export function resolveDefaultBoardFilePath() {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugins", "paseo-board", "board.json");
}

export function createInitialBoardState(updatedAt = new Date().toISOString()): BoardState {
  return {
    version: 1, defaultColumnId: "active", updatedAt, topics: [], standalone: {},
    columns: [
      { id: "backlog", title: "待办", color: "neutral" },
      { id: "active", title: "进行中", color: "blue" },
      { id: "review", title: "待 Review", color: "amber" },
      { id: "waiting", title: "等待反馈", color: "violet" },
      { id: "done", title: "已完成", color: "green" },
    ],
  };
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

function apply(state: BoardState, action: BoardMutation): { columnId?: string; topicId?: string } {
  const { columns, topics, standalone, updatedAt } = state;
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
        if (card.columnId === action.columnId) Object.assign(card, { columnId, order: order++, updatedAt });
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
      });
      return { topicId };
    }
    case "updateTopic": {
      const topic = find(topics, action.topicId);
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
        if (!topic.workspaceIds.includes(workspaceId)) return { topicId };
        topic.workspaceIds = topic.workspaceIds.filter(id => id !== workspaceId);
      }
      topic.updatedAt = updatedAt;
      return { topicId };
    }
  }
}

type Listener = (state: BoardState) => void;

export class BoardStore {
  private readonly listeners = new Set<Listener>();
  private state: BoardState;
  private readonly file: string;

  constructor(file = resolveDefaultBoardFilePath()) {
    this.file = file;
    this.state = load(file);
  }

  getState() { return structuredClone(this.state); }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  mutate(action: BoardMutation) {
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
    for (const notify of this.listeners) {
      try { notify(this.getState()); } catch (error) { console.warn("Board subscriber failed", error); }
    }
    return { ...ids, state: this.getState() };
  }
}
