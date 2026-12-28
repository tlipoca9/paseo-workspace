import type { WorkspaceIndicator } from "@getpaseo/plugin";
import { cardOrderKey, type BoardState, type SessionSearchHit } from "../shared/contracts.ts";
export { formatRelativeTime as formatRelativeActivity } from "@paseo-ws/kit/shared";

export type BoardFilterMode = "all" | "needs_attention" | "running";
export type CardIndicator = WorkspaceIndicator | "empty";

export interface BoardWorkspaceInput {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  projectKind: "git" | "non_git" | "directory";
  name: string;
  title?: string | null;
  branch?: string | null;
  status: WorkspaceIndicator;
  pinnedAt?: string | null;
  background?: boolean;
  parentWorkspaceId?: string | null;
  archivingAt?: string | null;
  createdAt?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  lastUserMessageAt?: string | null;
  diffStat?: { additions: number; deletions: number } | null;
}

export interface BoardProjectInfo {
  projectId: string;
  displayName: string;
  rootPath: string;
  kind: BoardWorkspaceInput["projectKind"];
}

export interface BotExclusion {
  botWorkspaceId?: string | null;
  botProjectId?: string | null;
  botDir?: string | null;
}

function normalizePath(value?: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/[\\/]+$/, "") : null;
}

export function isBotWorkspace(
  ws: Pick<BoardWorkspaceInput, "id" | "projectId" | "projectRootPath">,
  bot?: BotExclusion | null,
): boolean {
  if (!bot) return false;
  if (bot.botWorkspaceId && ws.id === bot.botWorkspaceId) return true;
  if (bot.botProjectId && ws.projectId === bot.botProjectId) return true;
  const botDir = normalizePath(bot.botDir);
  return !!botDir && normalizePath(ws.projectRootPath) === botDir;
}

export function isBotProject(
  project: Pick<BoardProjectInfo, "projectId" | "rootPath">,
  bot?: BotExclusion | null,
): boolean {
  if (!bot) return false;
  if (bot.botProjectId && project.projectId === bot.botProjectId) return true;
  const botDir = normalizePath(bot.botDir);
  return !!botDir && normalizePath(project.rootPath) === botDir;
}

const priority = { needs_input: 5, failed: 4, running: 3, attention: 2, done: 1, empty: 0 };
const labels = {
  needs_input: "等你确认", failed: "出错", running: "运行中", attention: "有新结果", done: "空闲", empty: "",
};
export const indicatorStatusLabel = (status: CardIndicator) => labels[status];
export const isAttentionIndicator = (status: CardIndicator) =>
  status === "needs_input" || status === "failed" || status === "attention";

export interface BoardSidebarWorkspaceSnapshot {
  id: string;
  projectId: string;
  projectRootPath?: string | null;
  background?: boolean;
  archivingAt?: string | null;
  parentWorkspace?: unknown | null;
  parentWorkspaceId?: string | null;
  indicator: WorkspaceIndicator;
}

export function getAssignedTopicWorkspaceIds(state: BoardState | null): Set<string> {
  const ids = new Set<string>();
  if (!state) return ids;
  for (const topic of state.topics) {
    if (topic.archived) continue;
    for (const workspaceId of topic.workspaceIds) {
      ids.add(workspaceId);
    }
  }
  return ids;
}

export function isBoardSidebarAttentionWorkspace(
  ws: BoardSidebarWorkspaceSnapshot,
  assignedWorkspaceIds: ReadonlySet<string>,
  bot?: BotExclusion | null,
): boolean {
  if (!assignedWorkspaceIds.has(ws.id)) return false;
  if (ws.background || ws.archivingAt || ws.parentWorkspace || ws.parentWorkspaceId) return false;
  if (
    isBotWorkspace(
      { id: ws.id, projectId: ws.projectId, projectRootPath: ws.projectRootPath ?? "" },
      bot,
    )
  ) {
    return false;
  }
  return isAttentionIndicator(ws.indicator);
}

export function countBoardSidebarAttention(input: {
  state: BoardState | null;
  workspaces: readonly BoardSidebarWorkspaceSnapshot[];
  bot?: BotExclusion | null;
}): number {
  const { state, workspaces } = input;
  if (!state) return 0;
  const assignedWorkspaceIds = getAssignedTopicWorkspaceIds(state);
  if (assignedWorkspaceIds.size === 0) return 0;
  const bot: BotExclusion = {
    botWorkspaceId: input.bot?.botWorkspaceId ?? state.bot?.workspaceId ?? null,
    botProjectId: input.bot?.botProjectId ?? state.bot?.projectId ?? null,
    botDir: input.bot?.botDir ?? null,
  };
  let count = 0;
  for (const ws of workspaces) {
    if (isBoardSidebarAttentionWorkspace(ws, assignedWorkspaceIds, bot)) count += 1;
  }
  return count;
}

export function aggregateIndicator(items: readonly { indicator: WorkspaceIndicator }[]) {
  return items.reduce<CardIndicator>((best, item) =>
    priority[item.indicator] > priority[best] ? item.indicator : best, "empty");
}

function latest(times: (number | null)[]) {
  return times.reduce<number | null>((best, ms) =>
    ms !== null && Number.isFinite(ms) && (best === null || ms > best) ? ms : best, null);
}
export const visible = (ws: BoardWorkspaceInput) => !ws.background && !ws.parentWorkspaceId && !ws.archivingAt;
export const displayName = (ws: BoardWorkspaceInput) =>
  ws.title?.trim() || ws.name?.trim() || ws.projectDisplayName || ws.id;

export function toPluginButtonId(prefix: string, rawId: string): string {
  const safePrefix =
    prefix.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z]+/, "") || "item";
  const encoded = rawId.replace(/[^a-z0-9]/g, ch => `-${ch.charCodeAt(0).toString(16)}-`);
  return `${safePrefix}-${encoded}`;
}

export function miniSessionLabel(ws: WorkspaceCardItem): string {
  const title = ws.title.trim();
  const repo = ws.projectDisplayName.trim();
  if (title && title.toLowerCase() !== repo.toLowerCase()) return title;
  return ws.branch?.trim() || title || repo || ws.id;
}

export function cardSessionDisplayMeta(workspaces: readonly WorkspaceCardItem[], visibleLimit = 3) {
  const repos = new Set(workspaces.map(ws => ws.projectDisplayName.trim()).filter(Boolean));
  const sharedRepo = repos.size === 1 ? [...repos][0] : undefined;
  const isMultiRepo = repos.size > 1;
  const visible = workspaces.slice(0, visibleLimit);
  const allLabelsMatchSharedRepo = Boolean(
    sharedRepo &&
      visible.length > 0 &&
      visible.every(ws => miniSessionLabel(ws).toLowerCase() === sharedRepo.toLowerCase()),
  );
  return {
    visible,
    overflowCount: Math.max(0, workspaces.length - visible.length),
    sharedRepo: allLabelsMatchSharedRepo ? undefined : sharedRepo,
    isMultiRepo,
  };
}

export function formatCompactDiffCount(count: number): string {
  const n = Math.max(0, Math.round(count));
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1_000;
    return `${(k >= 100 ? k.toFixed(0) : k.toFixed(1)).replace(/\.0$/, "")}k`;
  }
  const m = n / 1_000_000;
  return `${(m >= 100 ? m.toFixed(0) : m.toFixed(1)).replace(/\.0$/, "")}M`;
}

export function sessionMetaParts(ws: WorkspaceCardItem): string[] {
  const parts: string[] = [];
  const project = ws.projectDisplayName.trim();
  const branch = ws.branch?.trim();
  if (project) parts.push(project);
  if (
    branch &&
    branch.toLowerCase() !== project.toLowerCase() &&
    branch.toLowerCase() !== ws.title.trim().toLowerCase()
  ) {
    parts.push(branch);
  }
  return parts;
}

export function inlineSessionRepoLabel(ws: WorkspaceCardItem, isMultiRepo: boolean): string | undefined {
  if (!isMultiRepo) return undefined;
  const repo = ws.projectDisplayName.trim();
  if (!repo) return undefined;
  if (miniSessionLabel(ws).toLowerCase() === repo.toLowerCase()) return undefined;
  return repo;
}

export function toWorkspaceCardItem(ws: BoardWorkspaceInput) {
  const timestamps = [ws.lastUserMessageAt, ws.activityAt, ws.statusEnteredAt, ws.createdAt];
  return {
    ...ws, title: displayName(ws), indicator: ws.status,
    lastActivityMs: latest(timestamps.map(t => t ? Date.parse(t) : null)),
  };
}
export type WorkspaceCardItem = ReturnType<typeof toWorkspaceCardItem>;

const dayNumber = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;

export function groupByHistoryDateBucket<T>(items: readonly T[], time: (item: T) => number | null, now = new Date()) {
  const groups = ["今天", "昨天", "过去 7 天", "更早"].map(label => ({ label, items: [] as T[] }));
  for (const item of items) {
    const ms = time(item);
    const age = ms === null ? Infinity : dayNumber(now) - dayNumber(new Date(ms));
    groups[age <= 0 ? 0 : age === 1 ? 1 : age <= 7 ? 2 : 3]!.items.push(item);
  }
  return groups.filter(group => group.items.length);
}

export function formatDueDate(value: string | null, now = new Date()) {
  const date = value?.trim();
  if (!date) return null;
  const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(date);
  if (!match) return { state: "normal", label: date };
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  const days = Date.UTC(year, month - 1, day) / 86_400_000 - dayNumber(now);
  if (days < 0) return { state: "overdue", label: `逾期 ${-days} 天` };
  return {
    state: days <= 3 ? "soon" : "normal",
    label: days === 0 ? "今天截止" : days === 1 ? "明天截止" : `${month}/${day}`,
  };
}

export function mergeColumnOrderKeys({ unfilteredKeys, sourceKey, targetCardKey, zone }: {
  unfilteredKeys: readonly string[]; sourceKey: string; targetCardKey?: string; zone?: "before" | "after";
}) {
  if (sourceKey === targetCardKey) return [...unfilteredKeys];
  const result = unfilteredKeys.filter(key => key !== sourceKey);
  const index = targetCardKey ? result.indexOf(targetCardKey) : -1;
  result.splice(index < 0 ? result.length : index + (zone === "before" ? 0 : 1), 0, sourceKey);
  return result;
}

type Activity = { lastActivityMs: number | null };
const recent = (a: Activity, b: Activity) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0);
const searchable = (ws: WorkspaceCardItem) => [ws.title, ws.projectDisplayName, ws.branch];
const matches = (text: (string | null | undefined)[], q: string) =>
  text.some(value => value?.toLowerCase().includes(q));

export function projectBoard({ state, workspaces, filter, searchQuery, now, botWorkspaceId, botProjectId, botDir }: {
  state: BoardState; workspaces: readonly BoardWorkspaceInput[]; filter: BoardFilterMode;
  searchQuery: string; now?: Date;
  botWorkspaceId?: string | null; botProjectId?: string | null; botDir?: string | null;
}) {
  const bot: BotExclusion = {
    botWorkspaceId: botWorkspaceId ?? state.bot?.workspaceId ?? null,
    botProjectId: botProjectId ?? state.bot?.projectId ?? null,
    botDir: botDir ?? null,
  };
  const sessions = workspaces
    .filter(ws => visible(ws) && !isBotWorkspace(ws, bot))
    .map(toWorkspaceCardItem)
    .sort(recent);
  const live = new Map(sessions.map(ws => [ws.id, ws]));
  const owners = new Map<string, string>();
  const cards = state.topics.map(topic => {
    for (const id of topic.workspaceIds) owners.set(id, topic.id);
    const workspaces = topic.workspaceIds.flatMap(id => live.get(id) ?? [])
      .sort((a, b) => priority[b.indicator] - priority[a.indicator] || recent(a, b));
    const primary = workspaces[0];
    const note = topic.note.split(/\r?\n/).map(s => s.replace(/^#+\s*/, "").trim()).find(Boolean);
    const subtitle = note ?? (primary?.title.toLowerCase() === topic.title.toLowerCase()
      ? [primary.projectDisplayName, primary.branch].filter(Boolean).join(" · ") : primary?.title);
    return {
      ...topic, key: cardOrderKey("topic", topic.id), workspaces, subtitle, notePreview: note,
      rawWorkspaceIds: topic.workspaceIds,
      missingWorkspaceCount: topic.workspaceIds.length - workspaces.length,
      dueMeta: formatDueDate(topic.dueDate, now), indicator: aggregateIndicator(workspaces),
      needsAttentionCount: workspaces.filter(ws => isAttentionIndicator(ws.indicator)).length,
      runningCount: workspaces.filter(ws => ws.indicator === "running").length,
      lastActivityMs: latest(workspaces.map(ws => ws.lastActivityMs)) ?? latest([Date.parse(topic.updatedAt)]),
    };
  });
  const active = cards.filter(c => !c.archived).sort((a, b) => a.order - b.order || recent(a, b));
  const archivedTopics = cards.filter(c => c.archived).sort(recent);
  const unassignedWorkspaces = sessions.filter(ws => !owners.has(ws.id));
  const q = searchQuery.trim().toLowerCase();
  const columns = state.columns.map(column => {
    const all = active.filter(c => c.columnId === column.id);
    return {
      column, all, unfilteredCardKeys: all.map(c => c.key),
      cards: all.filter(c =>
        (filter === "all" || (filter === "running" ? c.runningCount : c.needsAttentionCount)) &&
        (!q || matches([c.title, c.note, c.dueDate], q) || c.workspaces.some(ws => matches(searchable(ws), q)))),
    };
  });
  return {
    columns, archivedTopics, sessions, owners, unassignedWorkspaces,
    byId: new Map(cards.map(card => [card.id, card])),
    counts: {
      total: active.length, archived: archivedTopics.length, temporary: unassignedWorkspaces.length,
      needsAttention: active.filter(c => c.needsAttentionCount).length,
      running: active.filter(c => c.runningCount).length,
      temporaryNeedsAttention: unassignedWorkspaces.filter(ws => isAttentionIndicator(ws.indicator)).length,
      temporaryRunning: unassignedWorkspaces.filter(ws => ws.indicator === "running").length,
    },
  };
}

export type BoardProjection = ReturnType<typeof projectBoard>;
export type BoardCardView = BoardProjection["archivedTopics"][number];

export function pickerCandidates(board: BoardProjection, topicId: string | undefined, ungrouped: boolean,
  projectId: string, filter: BoardFilterMode) {
  return board.sessions.filter(ws => {
    const owner = board.owners.get(ws.id);
    return (!owner || (!ungrouped && owner !== topicId)) && (!projectId || projectId === ws.projectId)
      && (filter === "all" || (filter === "running" ? ws.indicator === "running" : isAttentionIndicator(ws.indicator)));
  });
}

export function matchSessions(candidates: WorkspaceCardItem[], query: string, hits: SessionSearchHit[]) {
  const indexed = new Map(hits.map(hit => [hit.workspaceId, hit]));
  const q = query.trim().toLowerCase();
  return candidates.flatMap(ws => {
    const hit = indexed.get(ws.id);
    if (!q) return [{ ws, hit, rank: 0 }];
    const fields = [...searchable(ws), ws.projectRootPath, ws.name, ws.id];
    const rank = ws.title.toLowerCase().startsWith(q) ? 3 : matches(fields, q) ? 2
      : q.split(/\s+/).every(term => matches(fields, term)) ? 1 : 0;
    return rank || hit ? [{ ws, hit, rank }] : [];
  }).sort((a, b) => b.rank - a.rank);
}
