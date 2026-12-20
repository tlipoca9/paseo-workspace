import { closeSync, openSync, readSync } from "node:fs";
import { glob, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseAllDocuments } from "yaml";

export type SourceFormat =
  | "sqlite"
  | "duckdb"
  | "parquet"
  | "csv"
  | "tsv"
  | "jsonl"
  | "json"
  | "yaml"
  | "text";

export interface ResolvedSource {
  alias: string;
  originalSpec: string;
  format: SourceFormat;
  /** Paths read by DuckDB (may point to converted temp JSON for YAML / unwrapped text). */
  duckdbPaths: string[];
  /** Original matched files on disk. */
  sourceFiles: string[];
  /** True when the source is ATTACHed as a database catalog rather than a single TEMP VIEW. */
  isDatabase: boolean;
  /** Maximum file size in bytes among duckdbPaths (used to tune JSON buffer options safely). */
  maxFileBytes?: number;
  /** Optional informational note shown to the caller (e.g. wrapper stripped or raw fallback). */
  notes: string[];
}

export interface PreparedSources {
  sources: ResolvedSource[];
  allowedPaths: string[];
  needsSqliteExtension: boolean;
  cleanup: () => Promise<void>;
}

const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ALIASES = new Set(["memory", "system", "temp", "main"]);
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const DUCKDB_MAGIC = Buffer.from("DUCK", "ascii");
const MAX_GLOB_FILES = 2000;
const MAX_YAML_BYTES = 32 * 1024 * 1024;
const WRAPPER_SCAN_BYTES = 64 * 1024;
const DUCKDB_DEFAULT_JSON_MAX_OBJ = 16 * 1024 * 1024; // 16 MiB
const DUCKDB_UPPER_JSON_MAX_OBJ = 64 * 1024 * 1024; // 64 MiB

export function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function quoteSqlIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function validateAlias(alias: string): void {
  if (!ALIAS_PATTERN.test(alias)) {
    throw new Error(
      `Invalid source alias "${alias}". Use ASCII letters, digits, and underscores starting with a letter or underscore.`,
    );
  }
  if (RESERVED_ALIASES.has(alias.toLowerCase())) {
    throw new Error(`Source alias "${alias}" is reserved by DuckDB. Choose a different alias.`);
  }
}

function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function hasGlobMeta(spec: string): boolean {
  return /[*?[\]{}]/.test(spec);
}

async function resolveSpecFiles(spec: string, cwd: string): Promise<string[]> {
  const expanded = expandHome(spec.trim());
  if (!expanded) {
    throw new Error("Source path must be non-empty.");
  }

  if (!hasGlobMeta(expanded)) {
    const absPath = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
    let info;
    try {
      info = await stat(absPath);
    } catch {
      throw new Error(`Source file not found: ${absPath}`);
    }
    if (!info.isFile()) {
      throw new Error(`Source path is not a regular file: ${absPath}`);
    }
    return [absPath];
  }

  const isAbs = path.isAbsolute(expanded);
  const pattern = expanded;
  const matched: string[] = [];
  const entries = isAbs ? glob(pattern) : glob(pattern, { cwd });

  for await (const entry of entries) {
    const absEntry = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
    const info = await stat(absEntry).catch(() => null);
    if (info?.isFile()) {
      matched.push(absEntry);
      if (matched.length > MAX_GLOB_FILES) {
        throw new Error(`Glob pattern "${spec}" matched more than ${MAX_GLOB_FILES} files. Narrow the pattern.`);
      }
    }
  }

  if (matched.length === 0) {
    throw new Error(`Glob pattern "${spec}" matched 0 files (cwd: ${cwd}).`);
  }

  matched.sort();
  return matched;
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function isSqliteMagic(buf: Buffer): boolean {
  return buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
}

function isDuckdbMagic(buf: Buffer): boolean {
  return buf.length >= 12 && buf.subarray(8, 12).equals(DUCKDB_MAGIC);
}

function stripAntigravityWrapper(text: string): { stripped: boolean; body: string } {
  const hasHeader =
    /^Created At:[ \t]*/.test(text) ||
    /^(?:Duration:[ \t]*.*\r?\n)?Command exited with code -?\d+\.[ \t]*\r?\n/.test(text);
  if (!hasHeader) return { stripped: false, body: text };

  const scan = text.slice(0, WRAPPER_SCAN_BYTES);
  const match = /^Command output:[ \t]*\r?(?:\n|$)/m.exec(scan);
  if (!match || match.index === undefined) return { stripped: false, body: text };

  const lineCount = scan.slice(0, match.index).split(/\r?\n/).length;
  if (lineCount > 200) return { stripped: false, body: text };

  return { stripped: true, body: text.slice(match.index + match[0].length) };
}

function sniffTextAsJsonKind(sample: string): "jsonl" | "json" | null {
  const trimmed = sample.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (nonEmptyLines.length >= 2) {
    let parsedLines = 0;
    for (const line of nonEmptyLines.slice(0, 5)) {
      if (!line.startsWith("{") && !line.startsWith("[")) break;
      try {
        JSON.parse(line);
        parsedLines++;
      } catch {
        break;
      }
    }
    if (parsedLines >= 2) return "jsonl";
  }

  try {
    JSON.parse(trimmed);
    return "json";
  } catch {
    // Could be a large JSON object/array truncated at sample boundary.
    if (trimmed.startsWith("[") || (trimmed.startsWith("{") && nonEmptyLines.length > 1)) {
      const firstLine = nonEmptyLines[0]!;
      try {
        JSON.parse(firstLine);
        return "jsonl";
      } catch {
        return "json";
      }
    }
    return null;
  }
}

function detectFormat(filePath: string): SourceFormat {
  const head = readHeadBytes(filePath, 4096);
  if (isSqliteMagic(head)) return "sqlite";
  if (isDuckdbMagic(head)) return "duckdb";

  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".parquet":
    case ".pq":
      return "parquet";
    case ".csv":
      return "csv";
    case ".tsv":
      return "tsv";
    case ".jsonl":
    case ".ndjson":
      return "jsonl";
    case ".json":
      return "json";
    case ".yaml":
    case ".yml":
      return "yaml";
    case ".sqlite":
    case ".sqlite3":
    case ".db":
      // Extension suggests DB, magic didn't match SQLite or DuckDB — still treat as sqlite if empty or fallback text
      return head.length === 0 ? "sqlite" : "text";
    case ".duckdb":
    case ".ddb":
      return "duckdb";
    default: {
      const sample = head.toString("utf8");
      const maybeJson = sniffTextAsJsonKind(sample);
      return maybeJson ?? "text";
    }
  }
}

async function convertYamlFilesToJson(
  alias: string,
  files: readonly string[],
  tempDir: string,
): Promise<string> {
  const docs: unknown[] = [];

  for (const file of files) {
    const info = await stat(file);
    if (info.size > MAX_YAML_BYTES) {
      throw new Error(`YAML source "${alias}" exceeds 32 MB conversion limit: ${file}`);
    }
    const raw = await readFile(file, "utf8");
    const parsedDocs = parseAllDocuments(raw);
    for (const doc of parsedDocs) {
      if (doc.errors.length > 0) {
        throw new Error(`Failed to parse YAML in ${file}: ${doc.errors[0]!.message}`);
      }
      const js = doc.toJSON();
      if (js !== null && js !== undefined) {
        docs.push(js);
      }
    }
  }

  let payload: unknown;
  if (docs.length === 0) {
    payload = [];
  } else if (docs.length === 1) {
    payload = docs[0];
  } else {
    payload = docs;
  }

  const outPath = path.join(tempDir, `${alias}.yaml.json`);
  await writeFile(outPath, JSON.stringify(payload), "utf8");
  return outPath;
}

export async function prepareSources(
  sourcesMap: Record<string, string> | undefined,
  cwd: string,
): Promise<PreparedSources> {
  const entries = Object.entries(sourcesMap ?? {});
  const seenLower = new Set<string>();
  const resolved: ResolvedSource[] = [];
  const allowedPaths: string[] = [];
  let tempDir: string | null = null;
  let needsSqliteExtension = false;

  const ensureTempDir = async (): Promise<string> => {
    if (!tempDir) {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "paseo-data-query-"));
    }
    return tempDir;
  };

  try {
    for (const [alias, spec] of entries) {
      validateAlias(alias);
      const lower = alias.toLowerCase();
      if (seenLower.has(lower)) {
        throw new Error(`Duplicate source alias (case-insensitive): "${alias}".`);
      }
      seenLower.add(lower);

      const files = await resolveSpecFiles(spec, cwd);
      const format = detectFormat(files[0]!);
      const notes: string[] = [];

      if (format === "sqlite" || format === "duckdb") {
        if (files.length > 1) {
          throw new Error(
            `Database source "${alias}" matched ${files.length} files. Attach one database file per alias.`,
          );
        }
        if (format === "sqlite") needsSqliteExtension = true;
        allowedPaths.push(files[0]!);
        resolved.push({
          alias,
          originalSpec: spec,
          format,
          duckdbPaths: files,
          sourceFiles: files,
          isDatabase: true,
          notes,
        });
        continue;
      }

      if (format === "yaml") {
        const dir = await ensureTempDir();
        const jsonPath = await convertYamlFilesToJson(alias, files, dir);
        const jsonInfo = await stat(jsonPath);
        allowedPaths.push(jsonPath);
        resolved.push({
          alias,
          originalSpec: spec,
          format: "yaml",
          duckdbPaths: [jsonPath],
          sourceFiles: files,
          isDatabase: false,
          maxFileBytes: jsonInfo.size,
          notes,
        });
        continue;
      }

      // Check for Antigravity output.txt wrapper on single text/extensionless file
      if (format === "text" && files.length === 1) {
        const info = await stat(files[0]!);
        if (info.size <= MAX_YAML_BYTES) {
          const headText = readHeadBytes(files[0]!, WRAPPER_SCAN_BYTES).toString("utf8");
          if (/^(?:Created At:|Duration:|Command exited with code )/.test(headText)) {
            const fullText = await readFile(files[0]!, "utf8");
            const unwrapped = stripAntigravityWrapper(fullText);
            if (unwrapped.stripped) {
              const innerKind = sniffTextAsJsonKind(unwrapped.body);
              const dir = await ensureTempDir();
              const ext = innerKind === "jsonl" ? ".jsonl" : innerKind === "json" ? ".json" : ".txt";
              const outPath = path.join(dir, `${alias}.unwrapped${ext}`);
              await writeFile(outPath, unwrapped.body, "utf8");
              allowedPaths.push(outPath);
              notes.push(`Stripped command-output wrapper from ${path.basename(files[0]!)}.`);
              resolved.push({
                alias,
                originalSpec: spec,
                format: innerKind ?? "text",
                duckdbPaths: [outPath],
                sourceFiles: files,
                isDatabase: false,
                notes,
              });
              continue;
            }
          }
        }
      }

      let maxFileBytes = 0;
      if (format === "json") {
        for (const f of files) {
          const st = await stat(f).catch(() => null);
          if (st && st.size > maxFileBytes) maxFileBytes = st.size;
        }
      }

      for (const f of files) allowedPaths.push(f);
      resolved.push({
        alias,
        originalSpec: spec,
        format,
        duckdbPaths: files,
        sourceFiles: files,
        isDatabase: false,
        maxFileBytes,
        notes,
      });
    }
  } catch (error) {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }

  return {
    sources: resolved,
    allowedPaths,
    needsSqliteExtension,
    cleanup: async () => {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function sqlPathList(paths: readonly string[]): string {
  if (paths.length === 1) return quoteSqlString(paths[0]!);
  return `[${paths.map(quoteSqlString).join(", ")}]`;
}

export function buildSourceBindingSql(
  source: ResolvedSource,
  options: { rawJsonFallback?: boolean } = {},
): string {
  const ident = quoteSqlIdent(source.alias);

  if (source.format === "sqlite") {
    return `ATTACH ${quoteSqlString(source.duckdbPaths[0]!)} AS ${ident} (TYPE sqlite, READ_ONLY);`;
  }
  if (source.format === "duckdb") {
    return `ATTACH ${quoteSqlString(source.duckdbPaths[0]!)} AS ${ident} (READ_ONLY);`;
  }

  const pathsExpr = sqlPathList(source.duckdbPaths);
  const multi = source.duckdbPaths.length > 1;
  const filenameOpt = multi ? ", filename=true" : "";

  if (options.rawJsonFallback) {
    return `CREATE TEMP VIEW ${ident} AS SELECT row_number() OVER () AS line_no, coalesce(raw, '') AS raw FROM read_csv(${pathsExpr}, sep='\\0', header=false, columns={'raw': 'VARCHAR'}, quote='', escape='', auto_detect=false, strict_mode=false${filenameOpt});`;
  }

  switch (source.format) {
    case "parquet":
      return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_parquet(${pathsExpr}, union_by_name=true${filenameOpt});`;
    case "csv":
      return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_csv_auto(${pathsExpr}, union_by_name=true${filenameOpt});`;
    case "tsv":
      return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_csv_auto(${pathsExpr}, delim='\\t', union_by_name=true${filenameOpt});`;
    case "jsonl":
      return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_json_auto(${pathsExpr}, format='newline_delimited', union_by_name=true${filenameOpt});`;
    case "json":
    case "yaml": {
      const maxObjOpt =
        source.maxFileBytes && source.maxFileBytes > DUCKDB_DEFAULT_JSON_MAX_OBJ
          ? `, maximum_object_size=${Math.min(DUCKDB_UPPER_JSON_MAX_OBJ, source.maxFileBytes + 1024 * 1024)}`
          : "";
      return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_json_auto(${pathsExpr}, union_by_name=true${maxObjOpt}${filenameOpt});`;
    }
    case "text":
      return `CREATE TEMP VIEW ${ident} AS SELECT row_number() OVER () AS line_no, coalesce(line, '') AS line FROM read_csv(${pathsExpr}, sep='\\0', header=false, columns={'line': 'VARCHAR'}, quote='', escape='', auto_detect=false, strict_mode=false${filenameOpt});`;
  }
}
