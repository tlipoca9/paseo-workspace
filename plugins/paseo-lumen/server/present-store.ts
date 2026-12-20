import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseTableContent, type ParsedTable, type TableFormat } from "../shared/present-csv.ts";
import type { PresentKind } from "../shared/present-contracts.ts";

const MAX_INLINE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_HTML_PREVIEW_BYTES = 1024 * 1024;

export interface StoredArtifactMeta {
  artifactId: string;
  filePath: string;
  kind: PresentKind;
  format?: TableFormat;
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export function inferKindFromTarget(input: {
  kind?: PresentKind;
  path?: string;
  url?: string;
  format?: TableFormat;
}): PresentKind {
  if (input.kind) return input.kind;
  if (input.format) return "table";
  if (input.url && !input.path) return "link";
  const ext = path.extname(input.path ?? "").toLowerCase();
  if (ext === ".csv" || ext === ".tsv" || ext === ".tab") return "table";
  if (ext in IMAGE_MIME) return "image";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
  return "file";
}

function extensionForInline(kind: PresentKind, format?: TableFormat): string {
  if (kind === "table") {
    if (format === "tsv") return ".tsv";
    if (format === "json") return ".json";
    return ".csv";
  }
  if (kind === "markdown") return ".md";
  if (kind === "html") return ".html";
  return ".txt";
}

export function stripPathSelector(rawPath: string): string {
  let clean = rawPath.trim();
  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
  const queryIdx = clean.indexOf("?");
  if (queryIdx >= 0) clean = clean.slice(0, queryIdx);
  const hasDrive = /^[A-Za-z]:[\\/]/.test(clean);
  const head = hasDrive ? clean.slice(0, 2) : "";
  const tail = hasDrive ? clean.slice(2) : clean;
  const colonMatch = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(tail);
  if (colonMatch) {
    clean = head + tail.slice(0, colonMatch.index);
  }
  return clean;
}

export function expandHomePath(rawPath: string, homeDir = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function normalizeLocalPath(
  rawPath: string,
  cwd?: string,
  homeDir = os.homedir(),
): string | null {
  const stripped = stripPathSelector(rawPath);
  if (!stripped) return null;
  const expanded = expandHomePath(stripped, homeDir);
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  const base = cwd ? expandHomePath(cwd, homeDir) : process.cwd();
  return path.resolve(base, expanded);
}

export function computeWorkspaceRelativePath(
  absolutePath: string,
  workspaceRoot?: string,
  homeDir = os.homedir(),
): string | null {
  if (!workspaceRoot?.trim()) return null;
  const normalizedRoot = path.resolve(expandHomePath(workspaceRoot, homeDir));
  const normalizedTarget = path.resolve(absolutePath);
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, "/");
}

export class ArtifactStore {
  private readonly dataDir: string;
  private readonly records = new Map<string, StoredArtifactMeta>();

  constructor(dataDir = path.join(os.homedir(), ".paseo", "plugin-data", "paseo-present")) {
    this.dataDir = dataDir;
  }

  async saveInline(input: {
    kind: PresentKind;
    content: string;
    format?: TableFormat;
  }): Promise<StoredArtifactMeta> {
    const bytes = Buffer.byteLength(input.content, "utf8");
    if (bytes > MAX_INLINE_BYTES) {
      throw new Error(`Inline content exceeds ${MAX_INLINE_BYTES} byte limit; write it to a file and pass path instead.`);
    }
    const artifactId = randomUUID();
    const ext = extensionForInline(input.kind, input.format);
    await mkdir(this.dataDir, { recursive: true });
    const filePath = path.join(this.dataDir, `${artifactId}${ext}`);
    await writeFile(filePath, input.content, "utf8");
    const meta: StoredArtifactMeta = {
      artifactId,
      filePath,
      kind: input.kind,
      ...(input.format ? { format: input.format } : {}),
    };
    this.records.set(artifactId, meta);
    return meta;
  }

  async resolvePath(input: {
    artifactId?: string;
    path?: string;
    cwd?: string;
  }): Promise<string | null> {
    if (input.artifactId) {
      const known = this.records.get(input.artifactId);
      if (known) return known.filePath;
      // Fallback across daemon reloads: check known extensions in dataDir.
      if (/^[a-z0-9-]+$/i.test(input.artifactId)) {
        for (const ext of [".csv", ".tsv", ".json", ".md", ".html", ".txt"]) {
          const candidate = path.join(this.dataDir, `${input.artifactId}${ext}`);
          try {
            const st = await stat(candidate);
            if (st.isFile()) return candidate;
          } catch {
            // Try next extension.
          }
        }
      }
    }
    if (input.path) {
      return normalizeLocalPath(input.path, input.cwd);
    }
    return null;
  }

  async inspectPath(input: {
    path: string;
    cwd?: string;
    workspaceRoot?: string;
  }): Promise<{
    exists: boolean;
    kind: "file" | "directory" | "missing";
    absolutePath: string | null;
    workspaceRelativePath: string | null;
  }> {
    const absolutePath = normalizeLocalPath(input.path, input.cwd ?? input.workspaceRoot);
    if (!absolutePath) {
      return { exists: false, kind: "missing", absolutePath: null, workspaceRelativePath: null };
    }
    const workspaceRelativePath = computeWorkspaceRelativePath(
      absolutePath,
      input.workspaceRoot ?? input.cwd,
    );
    try {
      const info = await stat(absolutePath);
      return {
        exists: true,
        kind: info.isDirectory() ? "directory" : "file",
        absolutePath,
        workspaceRelativePath,
      };
    } catch {
      return {
        exists: false,
        kind: "missing",
        absolutePath,
        workspaceRelativePath,
      };
    }
  }

  async load(input: {
    artifactId?: string;
    path?: string;
    cwd?: string;
    kind: PresentKind;
    format?: TableFormat;
  }): Promise<{
    ok: boolean;
    error?: string | null;
    resolvedPath?: string | null;
    sizeBytes?: number | null;
    mimeType?: string | null;
    table?: ParsedTable | null;
    text?: string | null;
    truncated?: boolean;
    dataUrl?: string | null;
  }> {
    if (input.kind === "link" && !input.path && !input.artifactId) {
      return { ok: true, resolvedPath: null };
    }

    const resolvedPath = await this.resolvePath(input);
    if (!resolvedPath) {
      return { ok: false, error: "Artifact file path could not be resolved." };
    }

    let info;
    try {
      info = await stat(resolvedPath);
    } catch (error) {
      return {
        ok: false,
        resolvedPath,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (!info.isFile()) {
      return { ok: false, resolvedPath, error: "Target path is not a regular file." };
    }

    const ext = path.extname(resolvedPath).toLowerCase();

    if (input.kind === "image") {
      if (info.size > MAX_IMAGE_BYTES) {
        return {
          ok: false,
          resolvedPath,
          sizeBytes: info.size,
          error: `Image is too large for inline preview (${Math.round(info.size / (1024 * 1024))} MiB). Use Open instead.`,
        };
      }
      const mimeType = IMAGE_MIME[ext] ?? "application/octet-stream";
      const buf = await readFile(resolvedPath);
      return {
        ok: true,
        resolvedPath,
        sizeBytes: info.size,
        mimeType,
        dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      };
    }

    if (input.kind === "table") {
      const raw = await readFile(resolvedPath, "utf8");
      try {
        const table = parseTableContent(raw, {
          format: input.format,
          hintPath: resolvedPath,
        });
        return {
          ok: true,
          resolvedPath,
          sizeBytes: info.size,
          mimeType: ext === ".json" ? "application/json" : ext === ".tsv" ? "text/tab-separated-values" : "text/csv",
          table,
          truncated: table.truncated,
        };
      } catch (error) {
        return {
          ok: false,
          resolvedPath,
          sizeBytes: info.size,
          error: `Failed to parse table: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const limit = input.kind === "html" ? MAX_HTML_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES;
    const rawBuf = await readFile(resolvedPath);
    const truncated = rawBuf.byteLength > limit;
    const text = (truncated ? rawBuf.subarray(0, limit) : rawBuf).toString("utf8");

    return {
      ok: true,
      resolvedPath,
      sizeBytes: info.size,
      mimeType:
        input.kind === "html"
          ? "text/html"
          : input.kind === "markdown"
            ? "text/markdown"
            : "text/plain",
      text,
      truncated,
    };
  }
}
