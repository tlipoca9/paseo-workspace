import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import type {
  SnippetDeleteInput,
  SnippetListItem,
  SnippetPromoteInput,
  SnippetSaveInput,
  SnippetScope,
  SnippetSearchInput,
} from "../shared/contracts.ts";
import {
  createFrecencyStore,
  rankSnippets,
  toSnippetListItem,
  type RankableSnippet,
} from "./frecency.ts";
import {
  MAX_SNIPPET_BYTES,
  parseSnippetMarkdown,
  serializeSnippetMarkdown,
  type ParsedSnippet,
} from "./parser.ts";
import {
  createWorkspaceDirResolver,
  type WorkspaceDirLookupInput,
  type WorkspaceDirResolver,
} from "./workspace-dir.ts";

export const MAX_SNIPPETS_PER_DIR = 200;
export const MAX_PARSE_CACHE_ENTRIES = 500;

export interface CatalogServiceOptions {
  globalDir?: string;
  autoDir?: string;
  frecencyPath?: string;
  now?: () => number;
  warn?: (message: string) => void;
  workspaceDirResolver?: WorkspaceDirResolver;
}

export interface CatalogService {
  readonly globalDir: string;
  search(input: SnippetSearchInput, paseo?: PluginServerPaseoApi): Promise<SnippetListItem[]>;
  recordUse(id: string): Promise<boolean>;
  save(input: SnippetSaveInput): Promise<SnippetListItem>;
  delete(input: SnippetDeleteInput): Promise<boolean>;
  promote(input: SnippetPromoteInput): Promise<SnippetListItem>;
  dispose(): void;
}

interface DirFileEntry {
  filename: string;
  fullPath: string;
}

interface CachedParseEntry {
  signature: string;
  parsed: ParsedSnippet | null;
}

let tmpWriteSequence = 0;

function defaultGlobalDir(): string {
  return path.join(os.homedir(), ".agents", "snippets");
}

function normalizeBodyForDedup(body: string): string {
  return body.trim().replace(/\s+/g, " ").toLowerCase();
}

function isNotFoundCode(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch {
    return null;
  }
}

function canonicalIdFromFilename(filename: string): string {
  return filename.replace(/\.md$/i, "").trim().toLowerCase();
}

function collectMarkdownEntries(normalizedDir: string, rawEntries: readonly string[]): DirFileEntry[] {
  return rawEntries
    .filter((name) => !name.startsWith(".") && name.toLowerCase().endsWith(".md"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((filename) => ({ filename, fullPath: path.join(normalizedDir, filename) }));
}

async function findMatchingFileById(dir: string, canonicalId: string): Promise<string | null> {
  const normalizedDir = path.resolve(dir);
  let rawEntries: string[];
  try {
    rawEntries = await readdir(normalizedDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (isNotFoundCode(code)) return null;
    throw error;
  }

  for (const entry of collectMarkdownEntries(normalizedDir, rawEntries)) {
    if (canonicalIdFromFilename(entry.filename) !== canonicalId) {
      continue;
    }
    try {
      const info = await stat(entry.fullPath);
      if (info.isFile()) {
        return entry.fullPath;
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function collectCanonicalIdsInDir(dir: string): Promise<Set<string>> {
  const normalizedDir = path.resolve(dir);
  let rawEntries: string[];
  try {
    rawEntries = await readdir(normalizedDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (isNotFoundCode(code)) return new Set();
    throw error;
  }

  const ids = new Set<string>();
  for (const entry of collectMarkdownEntries(normalizedDir, rawEntries)) {
    const id = canonicalIdFromFilename(entry.filename);
    if (id.length > 0) {
      ids.add(id);
    }
  }
  return ids;
}

function validateSafeSnippetId(rawId: string): string {
  const trimmed = rawId.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid snippet id "${rawId}".`);
  }
  return trimmed.toLowerCase();
}

function resolveSnippetPathInDir(dir: string, safeId: string): string {
  const normalizedDir = path.resolve(dir);
  const targetPath = path.resolve(normalizedDir, `${safeId}.md`);
  if (path.dirname(targetPath) !== normalizedDir) {
    throw new Error(`Snippet path escapes target directory for id "${safeId}".`);
  }
  return targetPath;
}

function slugifyTitle(title: string, now: () => number): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : `snippet-${now().toString(36)}`;
}

async function pickUniqueId(dir: string, baseId: string): Promise<string> {
  const existingIds = await collectCanonicalIdsInDir(dir);
  let candidate = baseId;
  let suffix = 2;
  while (existingIds.has(candidate)) {
    candidate = `${baseId}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  tmpWriteSequence += 1;
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${tmpWriteSequence}.tmp`);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export function createCatalogService(options: CatalogServiceOptions = {}): CatalogService {
  const globalDir = path.resolve(options.globalDir ?? defaultGlobalDir());
  const autoDir = path.resolve(options.autoDir ?? path.join(globalDir, "_auto"));
  const clock = options.now ?? (() => Date.now());
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const frecency = createFrecencyStore({
    filePath: options.frecencyPath,
    now: clock,
    warn,
  });
  const workspaceDirResolver =
    options.workspaceDirResolver ?? createWorkspaceDirResolver({ now: clock });

  const parseCache = new Map<string, CachedParseEntry>();
  let writeQueue: Promise<unknown> = Promise.resolve();

  function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const op = writeQueue.then(fn);
    writeQueue = op.catch(() => {});
    return op;
  }

  function getCachedParse(filePath: string): CachedParseEntry | undefined {
    const cached = parseCache.get(filePath);
    if (cached === undefined) return undefined;
    // Refresh insertion order for LRU eviction.
    parseCache.delete(filePath);
    parseCache.set(filePath, cached);
    return cached;
  }

  function setCachedParse(filePath: string, entry: CachedParseEntry): void {
    parseCache.delete(filePath);
    while (parseCache.size >= MAX_PARSE_CACHE_ENTRIES) {
      const oldestKey = parseCache.keys().next().value;
      if (oldestKey === undefined) break;
      parseCache.delete(oldestKey);
    }
    parseCache.set(filePath, entry);
  }

  function pruneParseCacheForDir(dir: string, activePaths: ReadonlySet<string>): void {
    const normalizedDir = path.resolve(dir);
    for (const cachedPath of parseCache.keys()) {
      if (path.dirname(cachedPath) === normalizedDir && !activePaths.has(cachedPath)) {
        parseCache.delete(cachedPath);
      }
    }
  }

  async function scanDir(dir: string, scope: SnippetScope): Promise<RankableSnippet[]> {
    const normalizedDir = path.resolve(dir);
    let rawEntries: string[];
    try {
      rawEntries = await readdir(normalizedDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      pruneParseCacheForDir(normalizedDir, new Set());
      if (isNotFoundCode(code)) return [];
      warn(`paseo-snippets: could not read directory ${normalizedDir}: ${String(error)}`);
      return [];
    }

    const mdFiles = collectMarkdownEntries(normalizedDir, rawEntries);

    if (mdFiles.length > MAX_SNIPPETS_PER_DIR) {
      warn(
        `paseo-snippets: directory ${normalizedDir} has ${mdFiles.length} markdown files; capping at ${MAX_SNIPPETS_PER_DIR}`,
      );
      mdFiles.length = MAX_SNIPPETS_PER_DIR;
    }

    const activePaths = new Set<string>();
    const seenIds = new Set<string>();
    const results: RankableSnippet[] = [];

    for (const entry of mdFiles) {
      let info;
      try {
        // Follow symlinks (e.g. chezmoi-managed snippets) and skip dangling targets.
        info = await stat(entry.fullPath);
      } catch (error) {
        warn(`paseo-snippets: skipping unreadable entry ${entry.fullPath}: ${String(error)}`);
        continue;
      }
      if (!info.isFile()) continue;
      if (info.size > MAX_SNIPPET_BYTES) {
        warn(
          `paseo-snippets: skipping ${entry.fullPath} (${info.size} bytes > ${MAX_SNIPPET_BYTES} byte limit)`,
        );
        continue;
      }

      activePaths.add(entry.fullPath);
      const signature = `${info.mtimeMs}:${info.size}`;
      const cached = getCachedParse(entry.fullPath);

      let parsed: ParsedSnippet | null;
      if (cached !== undefined && cached.signature === signature) {
        parsed = cached.parsed;
      } else {
        let raw: string;
        try {
          raw = await readFile(entry.fullPath, "utf8");
        } catch (error) {
          warn(`paseo-snippets: failed reading ${entry.fullPath}: ${String(error)}`);
          continue;
        }
        parsed = parseSnippetMarkdown(raw, entry.filename, { warn });
        setCachedParse(entry.fullPath, { signature, parsed });
      }

      if (!parsed) continue;

      if (seenIds.has(parsed.id)) {
        warn(
          `paseo-snippets: duplicate snippet id "${parsed.id}" in ${entry.fullPath}; skipping later file`,
        );
        continue;
      }
      seenIds.add(parsed.id);

      results.push({
        id: parsed.id,
        title: parsed.title,
        body: parsed.body,
        keywords: parsed.keywords,
        scope,
        mtimeMs: info.mtimeMs,
      });
    }

    pruneParseCacheForDir(normalizedDir, activePaths);
    return results;
  }

  async function resolveProjectSnippetsDir(
    lookup: WorkspaceDirLookupInput,
    paseo?: PluginServerPaseoApi,
  ): Promise<string | null> {
    const workspaceDir = await workspaceDirResolver.resolve(lookup, paseo);
    if (!workspaceDir) return null;

    try {
      const wsStat = await stat(workspaceDir);
      if (!wsStat.isDirectory()) {
        workspaceDirResolver.invalidate(lookup);
        return null;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (isNotFoundCode(code)) {
        workspaceDirResolver.invalidate(lookup);
      }
      return null;
    }

    const projectDir = path.resolve(workspaceDir, ".agents", "snippets");
    const projectReal = await safeRealpath(projectDir);
    if (!projectReal) return null;

    const globalReal = await safeRealpath(globalDir);
    if (globalReal && projectReal === globalReal) {
      return null;
    }

    return projectDir;
  }

  async function loadOverlaidSnippets(
    lookup: WorkspaceDirLookupInput,
    paseo: PluginServerPaseoApi | undefined,
  ): Promise<RankableSnippet[]> {
    const [globalSnippets, projectDir] = await Promise.all([
      scanDir(globalDir, "global"),
      resolveProjectSnippetsDir(lookup, paseo),
    ]);

    const mergedById = new Map<string, RankableSnippet>();
    for (const snippet of globalSnippets) {
      mergedById.set(snippet.id, snippet);
    }

    if (projectDir) {
      const projectSnippets = await scanDir(projectDir, "project");
      for (const snippet of projectSnippets) {
        mergedById.set(snippet.id, {
          id: snippet.id,
          title: snippet.title,
          body: snippet.body,
          keywords: snippet.keywords,
          scope: "project",
          mtimeMs: snippet.mtimeMs,
        });
      }
    }

    const combined = Array.from(mergedById.values());
    const seenBodies = new Set<string>(combined.map((s) => normalizeBodyForDedup(s.body)));
    const autoSnippets = await scanDir(autoDir, "auto");
    for (const snippet of autoSnippets) {
      if (mergedById.has(snippet.id)) continue;
      const normalizedBody = normalizeBodyForDedup(snippet.body);
      if (seenBodies.has(normalizedBody)) continue;
      seenBodies.add(normalizedBody);
      combined.push(snippet);
    }

    return combined;
  }

  return {
    globalDir,

    async search(input: SnippetSearchInput, paseo?: PluginServerPaseoApi): Promise<SnippetListItem[]> {
      const [snippets, scores] = await Promise.all([
        loadOverlaidSnippets(
          { workspaceId: input.workspaceId, agentId: input.agentId },
          paseo,
        ),
        frecency.getScores(),
      ]);
      return rankSnippets(snippets, input.query, scores);
    },

    async recordUse(id: string): Promise<boolean> {
      await frecency.recordUse(id);
      return true;
    },

    save(input: SnippetSaveInput): Promise<SnippetListItem> {
      return enqueueWrite(async () => {
        const title = input.title.trim();
        const body = input.body.trim();
        if (title.length === 0) {
          throw new Error("Snippet title must not be empty.");
        }
        if (body.length === 0) {
          throw new Error("Snippet body must not be empty.");
        }
        const keywords = (input.keywords ?? [])
          .map((keyword) => keyword.trim())
          .filter((keyword) => keyword.length > 0);

        const serialized = serializeSnippetMarkdown({ title, keywords, body });
        const byteLength = Buffer.byteLength(serialized, "utf8");
        if (byteLength > MAX_SNIPPET_BYTES) {
          throw new Error(
            `Snippet exceeds maximum size of ${MAX_SNIPPET_BYTES} bytes (${byteLength} bytes).`,
          );
        }

        await mkdir(globalDir, { recursive: true });

        let targetId: string;
        let targetPath: string;
        if (input.id !== undefined) {
          targetId = validateSafeSnippetId(input.id);
          const existingPath = await findMatchingFileById(globalDir, targetId);
          targetPath = existingPath ?? resolveSnippetPathInDir(globalDir, targetId);
        } else {
          targetId = await pickUniqueId(globalDir, slugifyTitle(title, clock));
          targetPath = resolveSnippetPathInDir(globalDir, targetId);
        }

        await writeFileAtomic(targetPath, serialized);
        parseCache.delete(targetPath);

        const parsed = parseSnippetMarkdown(serialized, path.basename(targetPath), { warn });
        if (!parsed) {
          throw new Error(`Failed to parse saved snippet "${targetId}".`);
        }

        return toSnippetListItem({
          ...parsed,
          scope: "global",
          mtimeMs: clock(),
        });
      });
    },

    delete(input: SnippetDeleteInput): Promise<boolean> {
      return enqueueWrite(async () => {
        if (input.scope !== "global" && input.scope !== "auto") {
          throw new Error(`Cannot delete snippet in scope "${String(input.scope)}".`);
        }
        const targetDir = input.scope === "global" ? globalDir : autoDir;
        const canonicalId = validateSafeSnippetId(input.id);
        const existingPath = await findMatchingFileById(targetDir, canonicalId);
        if (!existingPath) {
          return false;
        }

        try {
          await unlink(existingPath);
          parseCache.delete(existingPath);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ENOENT") {
            parseCache.delete(existingPath);
            return false;
          }
          throw error;
        }
      });
    },

    promote(input: SnippetPromoteInput): Promise<SnippetListItem> {
      return enqueueWrite(async () => {
        const canonicalId = validateSafeSnippetId(input.id);
        const sourcePath = await findMatchingFileById(autoDir, canonicalId);
        if (!sourcePath) {
          throw new Error(`Auto snippet "${canonicalId}" not found.`);
        }

        let raw: string;
        try {
          raw = await readFile(sourcePath, "utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ENOENT") {
            throw new Error(`Auto snippet "${canonicalId}" not found.`);
          }
          throw error;
        }

        const parsedSource = parseSnippetMarkdown(raw, path.basename(sourcePath), { warn });
        if (!parsedSource) {
          throw new Error(`Auto snippet "${canonicalId}" is invalid and cannot be promoted.`);
        }

        const serialized = serializeSnippetMarkdown({
          title: parsedSource.title,
          keywords: parsedSource.keywords,
          body: parsedSource.body,
        });
        const byteLength = Buffer.byteLength(serialized, "utf8");
        if (byteLength > MAX_SNIPPET_BYTES) {
          throw new Error(
            `Promoted snippet "${canonicalId}" exceeds maximum size of ${MAX_SNIPPET_BYTES} bytes (${byteLength} bytes).`,
          );
        }

        await mkdir(globalDir, { recursive: true });
        const targetId = await pickUniqueId(globalDir, canonicalId);
        const targetPath = resolveSnippetPathInDir(globalDir, targetId);

        await writeFileAtomic(targetPath, serialized);
        try {
          await unlink(sourcePath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            throw error;
          }
        }

        parseCache.delete(sourcePath);
        parseCache.delete(targetPath);

        const parsedTarget = parseSnippetMarkdown(serialized, path.basename(targetPath), { warn });
        if (!parsedTarget) {
          throw new Error(`Failed to parse promoted snippet "${targetId}".`);
        }

        return toSnippetListItem({
          ...parsedTarget,
          scope: "global",
          mtimeMs: clock(),
        });
      });
    },

    dispose(): void {
      parseCache.clear();
      workspaceDirResolver.clear();
    },
  };
}
