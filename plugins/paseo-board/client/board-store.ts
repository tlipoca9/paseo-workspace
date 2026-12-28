import type { PaseoProject, PaseoWorkspace } from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createSubscriptionStore } from "@paseo-ws/kit/client";
import {
  boardMutateRpc, boardSubscribe, boardSearchSessionsRpc, reorder,
  type BoardState, type BoardMutation, type Reorder, type SessionSearchHit,
} from "../shared/contracts.ts";
import {
  isBotProject, type BoardWorkspaceInput, type BoardProjectInfo, type BotExclusion,
} from "./board-model.ts";

interface SessionPage {
  items: SessionSearchHit[];
  next?: () => Promise<SessionPage>;
}

interface Snapshot {
  state: BoardState | null;
  workspaces: BoardWorkspaceInput[];
  projects: BoardProjectInfo[];
  botWorkspaceId: string | null;
  botProjectId: string | null;
  more: boolean;
  retryPage: boolean;
  error: string | null;
}

export type BoardClientStore = ReturnType<typeof createBoardClientStore>;

function workspace(ws: PaseoWorkspace): BoardWorkspaceInput {
  return {
    id: ws.id, name: ws.name, title: ws.title, status: ws.status,
    projectId: ws.projectId, projectDisplayName: ws.projectDisplayName,
    projectKind: ws.projectKind, projectRootPath: ws.projectRootPath,
    branch: ws.gitRuntime?.currentBranch, diffStat: ws.diffStat, pinnedAt: ws.pinnedAt,
    background: ws.background, parentWorkspaceId: ws.parentWorkspaceId, archivingAt: ws.archivingAt, createdAt: ws.createdAt,
    activityAt: ws.activityAt, lastUserMessageAt: ws.lastUserMessageAt, statusEnteredAt: ws.statusEnteredAt,
  };
}

export function createBoardClientStore(client: PluginClientContext) {
  const { workspaces, projects } = client.paseo;
  const live = new Map<string, BoardWorkspaceInput>();
  const knownProjects = new Map<string, BoardProjectInfo>();
  let confirmed: BoardState | null = null;
  const pending = new Set<Reorder>();
  let queue = Promise.resolve();
  let disposed = false;
  let cursor: string | null = null;
  let subscription: { release(): Promise<void> } | undefined;
  let loading = false;

  const store = createSubscriptionStore<Snapshot>({
    state: null, workspaces: [], projects: [], botWorkspaceId: null, botProjectId: null,
    more: false, retryPage: false, error: null,
  });
  const patch = (change: Partial<Snapshot>) => store.setSnapshot({ ...store.getSnapshot(), ...change });
  let watchError: string | null = null;
  let pageError: string | null = null;
  const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
  function reportWatchError(error: unknown) {
    watchError = describe(error);
    patch({ error: watchError });
  }

  function currentBotExclusion(): BotExclusion & { botWorkspaceId: string | null; botProjectId: string | null } {
    const botWorkspaceId = confirmed?.bot?.workspaceId ?? null;
    const botProjectId = confirmed?.bot?.projectId
      ?? (botWorkspaceId ? live.get(botWorkspaceId)?.projectId ?? null : null);
    return { botWorkspaceId, botProjectId };
  }

  function addProject(p: PaseoProject) {
    knownProjects.set(p.projectId, {
      projectId: p.projectId, displayName: p.projectDisplayName, rootPath: p.projectRootPath, kind: p.projectKind,
    });
  }

  function publishWorkspaces() {
    const bot = currentBotExclusion();
    const merged = new Map(knownProjects);
    for (const ws of live.values()) {
      if (!merged.has(ws.projectId)) merged.set(ws.projectId, {
        projectId: ws.projectId, displayName: ws.projectDisplayName, rootPath: ws.projectRootPath, kind: ws.projectKind,
      });
    }
    patch({
      workspaces: [...live.values()], more: !!cursor,
      botWorkspaceId: bot.botWorkspaceId,
      botProjectId: bot.botProjectId,
      projects: [...merged.values()]
        .filter(project => !isBotProject(project, bot))
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    });
  }

  // Keep event removes authoritative even if a page or a targeted refresh returns later.
  const reads = new Set<Set<string>>();
  async function readPage(read: () => ReturnType<typeof workspaces.list>) {
    const removed = new Set<string>();
    reads.add(removed);
    try {
      const result = await read();
      if (!disposed) {
        for (const ws of result.entries) {
          if (!removed.has(ws.id) && !live.has(ws.id)) live.set(ws.id, workspace(ws));
        }
      }
      return result;
    } finally {
      reads.delete(removed);
    }
  }

  const hydration = new Map<string, Promise<void>>();
  const waiting: (() => void)[] = [];
  let active = 0;
  function hydrate(id: string) {
    if (disposed || live.has(id)) return;
    if (hydration.has(id)) return hydration.get(id);
    const request = new Promise<void>(resolve => {
      if (active < 6) {
        active++;
        resolve();
      } else waiting.push(resolve);
    }).then(async () => {
      if (disposed || live.has(id)) return;
      const removed = new Set<string>();
      reads.add(removed);
      try {
        const ws = await workspaces.ref(id).refresh();
        if (ws && !disposed && !removed.has(id) && !live.has(id)) live.set(id, workspace(ws));
      } finally {
        reads.delete(removed);
      }
    }).finally(() => {
      hydration.delete(id);
      const next = waiting.shift();
      if (next) next();
      else active--;
    });
    hydration.set(id, request);
    return request;
  }

  let referenced = new Set<string>();
  function fillMissing() {
    if (disposed || loading || !confirmed) return;
    const ids = new Set(confirmed.topics.flatMap(t => t.workspaceIds));
    if (confirmed.bot?.workspaceId) ids.add(confirmed.bot.workspaceId);
    const missing = [...ids].filter(id => !live.has(id) && !referenced.has(id));
    referenced = ids;
    if (missing.length) void Promise.all(missing.map(async id => {
      try { await hydrate(id); }
      catch (error) {
        referenced.delete(id);
        console.warn("Unable to load board workspace", id, error);
      }
    })).then(publishWorkspaces);
  }

  // The initial page owns the live subscription. Older pages are user-requested.
  async function loadPage() {
    if (disposed || loading || (subscription && !cursor)) return;
    loading = true;
    try {
      const page = { limit: 200, cursor: cursor ?? undefined };
      const result = await readPage(() => cursor ? workspaces.list({ page })
        : workspaces.list({ subscribe: {}, page }));
      if (disposed) return await result.subscription?.release();
      if (result.subscription) subscription = result.subscription;
      cursor = result.pageInfo.hasMore ? result.pageInfo.nextCursor : null;
      pageError = null;
      patch({ error: watchError, retryPage: false });
      publishWorkspaces();
    } catch (error) {
      pageError = describe(error);
      patch({ error: watchError ?? pageError, retryPage: true });
    } finally {
      loading = false;
      fillMissing();
    }
  }

  function upsertWorkspace(ws: PaseoWorkspace) {
    live.set(ws.id, workspace(ws));
    publishWorkspaces();
  }

  const unsubscribeWorkspaces = workspaces.subscribe(event => {
    if (event.kind === "upsert") return upsertWorkspace(event.workspace);
    if (event.kind !== "remove") return;
    for (const removed of reads) removed.add(event.id);
    live.delete(event.id);
    if (event.emptyProject) addProject(event.emptyProject);
    if (event.removedProjectId) knownProjects.delete(event.removedProjectId);
    publishWorkspaces();
  });
  const projectChanges = new Set<string>();
  let projectsLoading = true;
  const unsubscribeProjects = projects.subscribe(event => {
    if (event.kind === "remove") knownProjects.delete(event.projectId);
    else if (event.kind === "upsert") addProject(event.project);
    else return;
    if (projectsLoading) projectChanges.add(event.kind === "remove" ? event.projectId : event.project.projectId);
    publishWorkspaces();
  });
  void projects.list().then(result => {
    if (disposed) return;
    for (const p of result.projects) if (!projectChanges.has(p.projectId)) addProject(p);
    publishWorkspaces();
  }).catch(error => console.warn("Unable to load board projects", error)).finally(() => {
    projectsLoading = false;
    projectChanges.clear();
  });
  void loadPage();

  function publishBoard() {
    if (!confirmed) return;
    const state = pending.size ? structuredClone(confirmed) : confirmed;
    for (const action of pending) {
      try { reorder(state, action, state.updatedAt); }
      catch { /* A concurrent deletion invalidates the preview. The RPC reports the conflict. */ }
    }
    patch({ state });
  }

  function accept(state: BoardState) {
    if (!confirmed || state.updatedAt >= confirmed.updatedAt) {
      const prevBot = confirmed?.bot;
      confirmed = state;
      fillMissing();
      if (prevBot?.workspaceId !== state.bot?.workspaceId || prevBot?.projectId !== state.bot?.projectId) {
        publishWorkspaces();
      }
    }
  }
  const unwatch = client.subscribe(boardSubscribe, {}, ({ state }) => {
    if (watchError) {
      watchError = null;
      patch({ error: pageError });
    }
    accept(state);
    publishBoard();
  }, { onClosed({ error }) { if (error) reportWatchError(error); } });
  void unwatch.ready.catch(reportWatchError);

  function mutate(action: BoardMutation) {
    const taggedAction: BoardMutation =
      (action.type === "moveCard" || action.type === "updateTopic") && action.origin === undefined
        ? { ...action, origin: "ui" }
        : action;
    const preview = taggedAction.type === "moveCard" || taggedAction.type === "reorderColumns" ? taggedAction : null;
    if (preview) {
      pending.add(preview);
      publishBoard();
    }
    const request = queue.then(async () => {
      try {
        const response = await client.rpc(boardMutateRpc, taggedAction);
        if (!response.ok) throw new Error(response.error);
        accept(response.data.state);
        return response.data;
      } finally {
        if (preview) pending.delete(preview);
        publishBoard();
      }
    });
    queue = request.then(() => {}, () => {});
    return request;
  }

  async function searchSessions(query: string, workspaceIds?: string[]): Promise<SessionPage> {
    const result = await client.rpc(boardSearchSessionsRpc, { query, workspaceIds, limit: 100 });
    if (!result.ok) throw new Error(result.error);
    const { items, saturated } = result.data;
    if (!saturated || !workspaceIds || !items.length) return { items };
    // The SDK caps agents per request. Ask for the remaining workspaces only on explicit expansion.
    const seen = new Set(items.map(hit => hit.workspaceId));
    const rest = workspaceIds.filter(id => !seen.has(id));
    if (!rest.length || rest.length === workspaceIds.length) return { items };
    return { items, next: () => searchSessions(query, rest) };
  }

  async function archiveWorkspace(workspaceId: string): Promise<void> {
    const previous = live.get(workspaceId);
    if (previous) {
      live.delete(workspaceId);
      publishWorkspaces();
    }
    try {
      const result = await workspaces.archive(workspaceId);
      if (result && "accepted" in result && result.accepted === false) {
        throw new Error(result.error ?? "归档会话失败");
      }
    } catch (error) {
      if (previous && !disposed && !live.has(workspaceId)) {
        live.set(workspaceId, previous);
        publishWorkspaces();
      }
      throw error;
    }
  }

  return {
    subscribe: store.subscribe, getSnapshot: store.getSnapshot, mutate, upsertWorkspace, loadPage,
    searchSessions, archiveWorkspace,
    async loadProject(projectId: string, cursor?: string) {
      const result = await readPage(() => workspaces.list({ filter: { projectId }, page: { limit: 200, cursor } }));
      publishWorkspaces();
      return result.pageInfo.hasMore ? result.pageInfo.nextCursor : null;
    },
    async discoverSessions(query: string) {
      if (!cursor || !query || disposed) return;
      // Discovery only adds candidates. Filtered search always gets its own SDK result budget.
      const [matches] = await Promise.allSettled([
        searchSessions(query),
        readPage(() => workspaces.list({ filter: { query }, page: { limit: 100 } })),
      ]);
      if (matches.status === "fulfilled") {
        await Promise.allSettled(matches.value.items.map(hit => hydrate(hit.workspaceId)));
      }
      publishWorkspaces();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      store.dispose();
      unwatch();
      unsubscribeProjects();
      unsubscribeWorkspaces();
      void subscription?.release().catch(error => console.warn("Board subscription release failed", error));
    },
  };
}
