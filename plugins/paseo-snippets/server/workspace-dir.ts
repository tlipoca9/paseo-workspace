import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";

export const WORKSPACE_DIR_CACHE_TTL_MS = 60_000;
export const MAX_WORKSPACE_DIR_CACHE_ENTRIES = 200;

export type PaseoDirectoryLookupApi = Pick<PluginServerPaseoApi, "workspaces" | "agents">;

export interface WorkspaceDirLookupInput {
  workspaceId?: string;
  agentId?: string;
}

export interface WorkspaceDirResolverOptions {
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

export interface WorkspaceDirResolver {
  resolve(
    input: WorkspaceDirLookupInput,
    paseo?: PaseoDirectoryLookupApi,
  ): Promise<string | undefined>;
  invalidate(input: WorkspaceDirLookupInput): void;
  clear(): void;
  readonly size: number;
}

interface CacheEntry {
  directory: string | undefined;
  expiresAt: number;
}

function cacheKeyFor(input: WorkspaceDirLookupInput): string | null {
  if (input.workspaceId) return `ws:${input.workspaceId}`;
  if (input.agentId) return `ag:${input.agentId}`;
  return null;
}

export function createWorkspaceDirResolver(
  options: WorkspaceDirResolverOptions = {},
): WorkspaceDirResolver {
  const clock = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? WORKSPACE_DIR_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_WORKSPACE_DIR_CACHE_ENTRIES;
  const cache = new Map<string, CacheEntry>();

  function pruneExpired(nowMs: number): void {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= nowMs) {
        cache.delete(key);
      }
    }
  }

  function setCached(key: string, directory: string | undefined, nowMs: number): void {
    cache.delete(key);
    if (cache.size >= maxEntries) {
      pruneExpired(nowMs);
    }
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(key, { directory, expiresAt: nowMs + ttlMs });
  }

  return {
    get size(): number {
      return cache.size;
    },

    async resolve(
      input: WorkspaceDirLookupInput,
      paseo?: PaseoDirectoryLookupApi,
    ): Promise<string | undefined> {
      if (!paseo) return undefined;
      const key = cacheKeyFor(input);
      if (!key) return undefined;

      const nowMs = clock();
      const cached = cache.get(key);
      if (cached !== undefined) {
        if (cached.expiresAt > nowMs) {
          // Refresh insertion order for LRU eviction.
          cache.delete(key);
          cache.set(key, cached);
          return cached.directory;
        }
        cache.delete(key);
      }

      let directory: string | undefined;
      try {
        if (input.workspaceId) {
          const ws = paseo.workspaces.ref(input.workspaceId);
          await ws.refresh();
          const dir = ws.directory;
          directory = typeof dir === "string" && dir.length > 0 ? dir : undefined;
        } else if (input.agentId) {
          const res = await paseo.agents.ref(input.agentId).refresh();
          const cwd = res?.agent && !res.agent.archivedAt ? res.agent.cwd : undefined;
          directory = typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
        }
      } catch {
        return undefined;
      }

      setCached(key, directory, clock());
      return directory;
    },

    invalidate(input: WorkspaceDirLookupInput): void {
      const key = cacheKeyFor(input);
      if (key) {
        cache.delete(key);
      }
    },

    clear(): void {
      cache.clear();
    },
  };
}
