import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SnippetListItem, SnippetScope } from "../shared/contracts.ts";
import type { ParsedSnippet } from "./parser.ts";

export const FRECENCY_HALF_LIFE_MS = 14 * 86_400_000;
export const MAX_FRECENCY_ENTRIES = 500;

export interface FrecencyEntry {
  count: number;
  lastUsedAt: number;
}

export interface FrecencyStoreOptions {
  /** Override persistence file path (defaults to ~/.local/state/paseo-snippets/frecency.json). */
  filePath?: string;
  /** Injectable clock for deterministic tests (defaults to Date.now). */
  now?: () => number;
  /** Warning logger (defaults to console.warn). */
  warn?: (message: string) => void;
}

export interface FrecencyStore {
  readonly filePath: string;
  getScore(id: string, nowMs?: number): Promise<number>;
  getScores(nowMs?: number): Promise<Map<string, number>>;
  recordUse(id: string, nowMs?: number): Promise<void>;
  flush(): Promise<void>;
}

export interface RankableSnippet extends ParsedSnippet {
  scope: SnippetScope;
  mtimeMs: number;
}

interface PersistedFrecencyFile {
  version: 1;
  entries: Record<string, FrecencyEntry>;
}

const FRECENCY_SCHEMA_VERSION = 1;

let tmpFileSequence = 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

export function computeFrecencyScore(entry: FrecencyEntry, nowMs: number): number {
  if (!Number.isFinite(entry.count) || entry.count <= 0 || !Number.isFinite(entry.lastUsedAt)) {
    return 0;
  }
  const elapsedMs = Math.max(0, nowMs - entry.lastUsedAt);
  return entry.count * Math.pow(0.5, elapsedMs / FRECENCY_HALF_LIFE_MS);
}

export function defaultFrecencyPath(): string {
  return path.join(os.homedir(), ".local", "state", "paseo-snippets", "frecency.json");
}

function pruneEntries(entries: Map<string, FrecencyEntry>, nowMs: number): void {
  if (entries.size <= MAX_FRECENCY_ENTRIES) {
    return;
  }

  const ranked = Array.from(entries.entries()).sort(([keyA, entryA], [keyB, entryB]) => {
    const scoreDiff = computeFrecencyScore(entryB, nowMs) - computeFrecencyScore(entryA, nowMs);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    const lastUsedDiff = entryB.lastUsedAt - entryA.lastUsedAt;
    if (lastUsedDiff !== 0) {
      return lastUsedDiff;
    }
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });

  entries.clear();
  for (let i = 0; i < MAX_FRECENCY_ENTRIES; i += 1) {
    const pair = ranked[i];
    if (pair !== undefined) {
      entries.set(pair[0], pair[1]);
    }
  }
}

async function persistAtomic(filePath: string, entries: Map<string, FrecencyEntry>): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });

  const base = path.basename(filePath);
  tmpFileSequence += 1;
  const tmpPath = path.join(dir, `${base}.${process.pid}.${tmpFileSequence}.tmp`);

  const payload: PersistedFrecencyFile = {
    version: FRECENCY_SCHEMA_VERSION,
    entries: Object.fromEntries(entries),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    await writeFile(tmpPath, serialized, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export function createFrecencyStore(options?: FrecencyStoreOptions): FrecencyStore {
  const filePath = options?.filePath ?? defaultFrecencyPath();
  const clock = options?.now ?? (() => Date.now());
  const warn = options?.warn ?? ((message: string) => console.warn(message));

  const entries = new Map<string, FrecencyEntry>();
  let loadPromise: Promise<void> | null = null;
  let writeQueue: Promise<unknown> = Promise.resolve();

  function ensureLoaded(): Promise<void> {
    if (loadPromise === null) {
      loadPromise = loadFromDisk();
    }
    return loadPromise;
  }

  async function loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        entries.clear();
        return;
      }
      warn(`Failed to read frecency file "${filePath}": ${String(error)}`);
      entries.clear();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      warn(`Corrupt frecency JSON at "${filePath}", resetting: ${String(error)}`);
      entries.clear();
      return;
    }

    if (
      !isPlainObject(parsed) ||
      parsed.version !== FRECENCY_SCHEMA_VERSION ||
      !isPlainObject(parsed.entries)
    ) {
      warn(`Invalid frecency schema or version at "${filePath}", resetting.`);
      entries.clear();
      return;
    }

    entries.clear();
    for (const [rawKey, rawEntry] of Object.entries(parsed.entries)) {
      const key = normalizeId(rawKey);
      if (key.length === 0 || !isPlainObject(rawEntry)) {
        continue;
      }
      const { count, lastUsedAt } = rawEntry;
      if (
        typeof count !== "number" ||
        !Number.isFinite(count) ||
        count <= 0 ||
        typeof lastUsedAt !== "number" ||
        !Number.isFinite(lastUsedAt)
      ) {
        continue;
      }
      const existing = entries.get(key);
      if (existing === undefined || lastUsedAt >= existing.lastUsedAt) {
        entries.set(key, { count, lastUsedAt });
      }
    }
  }

  return {
    filePath,

    async getScore(id: string, nowMs?: number): Promise<number> {
      await ensureLoaded();
      const key = normalizeId(id);
      if (key.length === 0) {
        return 0;
      }
      const entry = entries.get(key);
      if (entry === undefined) {
        return 0;
      }
      return computeFrecencyScore(entry, nowMs ?? clock());
    },

    async getScores(nowMs?: number): Promise<Map<string, number>> {
      await ensureLoaded();
      const now = nowMs ?? clock();
      const scores = new Map<string, number>();
      for (const [key, entry] of entries) {
        scores.set(key, computeFrecencyScore(entry, now));
      }
      return scores;
    },

    recordUse(id: string, nowMs?: number): Promise<void> {
      const key = normalizeId(id);
      if (key.length === 0) {
        return Promise.resolve();
      }

      const run = async (): Promise<void> => {
        await ensureLoaded();
        const now = nowMs ?? clock();
        const prev = entries.get(key);
        const next: FrecencyEntry = {
          count: (prev !== undefined ? computeFrecencyScore(prev, now) : 0) + 1,
          lastUsedAt: now,
        };
        entries.set(key, next);
        pruneEntries(entries, now);
        await persistAtomic(filePath, entries);
      };

      const op = writeQueue.then(run);
      writeQueue = op.catch(() => {});
      return op;
    },

    async flush(): Promise<void> {
      await writeQueue;
    },
  };
}

function scopePriority(scope: SnippetScope): number {
  switch (scope) {
    case "project":
      return 0;
    case "global":
      return 1;
    case "auto":
      return 2;
  }
}

export function toSnippetListItem(snippet: RankableSnippet): SnippetListItem {
  return {
    id: snippet.id,
    title: snippet.title,
    keywords: [...snippet.keywords],
    body: snippet.body,
    scope: snippet.scope,
  };
}

function computeTokenWeight(
  token: string,
  idLower: string,
  titleLower: string,
  keywordsLower: readonly string[],
  bodyLower: string,
): number {
  if (idLower.startsWith(token)) {
    return 4;
  }
  if (titleLower.includes(token) || idLower.includes(token)) {
    return 3;
  }
  if (keywordsLower.some((keyword) => keyword.includes(token))) {
    return 2;
  }
  if (bodyLower.includes(token)) {
    return 1;
  }
  return 0;
}

export function rankSnippets(
  snippets: readonly RankableSnippet[],
  query: string,
  scores: ReadonlyMap<string, number>,
): SnippetListItem[] {
  const trimmedQuery = query.trim();

  if (trimmedQuery.length === 0) {
    const scored = snippets.map((snippet) => ({
      snippet,
      score: scores.get(normalizeId(snippet.id)) ?? 0,
      isAuto: snippet.scope === "auto",
    }));

    scored.sort((a, b) => {
      if (a.isAuto !== b.isAuto) {
        return a.isAuto ? 1 : -1;
      }
      const scoreDiff = b.score - a.score;
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      if (!a.isAuto) {
        const scopeDiff = scopePriority(a.snippet.scope) - scopePriority(b.snippet.scope);
        if (scopeDiff !== 0) {
          return scopeDiff;
        }
        return a.snippet.title.localeCompare(b.snippet.title);
      }
      const mtimeDiff = b.snippet.mtimeMs - a.snippet.mtimeMs;
      if (mtimeDiff !== 0) {
        return mtimeDiff;
      }
      return a.snippet.title.localeCompare(b.snippet.title);
    });

    return scored.map((entry) => toSnippetListItem(entry.snippet));
  }

  const tokens = trimmedQuery.toLowerCase().split(/\s+/);
  const matched: Array<{ snippet: RankableSnippet; weight: number; score: number }> = [];

  for (const snippet of snippets) {
    const idLower = normalizeId(snippet.id);
    const titleLower = snippet.title.toLowerCase();
    const keywordsLower = snippet.keywords.map((keyword) => keyword.toLowerCase());
    const bodyLower = snippet.body.toLowerCase();

    let totalWeight = 0;
    let allMatched = true;

    for (const token of tokens) {
      const weight = computeTokenWeight(
        token,
        idLower,
        titleLower,
        keywordsLower,
        bodyLower,
      );
      if (weight === 0) {
        allMatched = false;
        break;
      }
      totalWeight += weight;
    }

    if (allMatched) {
      matched.push({
        snippet,
        weight: totalWeight,
        score: scores.get(idLower) ?? 0,
      });
    }
  }

  matched.sort((a, b) => {
    const weightDiff = b.weight - a.weight;
    if (weightDiff !== 0) {
      return weightDiff;
    }
    const scoreDiff = b.score - a.score;
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    const scopeDiff = scopePriority(a.snippet.scope) - scopePriority(b.snippet.scope);
    if (scopeDiff !== 0) {
      return scopeDiff;
    }
    return a.snippet.title.localeCompare(b.snippet.title);
  });

  return matched.map((entry) => toSnippetListItem(entry.snippet));
}
