import { computeLineDiff, parseUnifiedDiffToStructured, type StructuredDiffLine } from "./diff.ts";
import { isGeminiActor } from "./mascot-assets.ts";
import { normalizeToolActionKind, pickPersonaActionLine } from "./persona-copy.ts";
import { parseShellOutputEnvelope } from "../shared/shell-output.ts";

export interface LiveToolCallPayload {
  name: string;
  status: string;
  detail?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  agentMessage?: Record<string, unknown>;
  callId?: string;
  error?: string | null;
  phase?: string;
}

export interface LiveReasoningPayload {
  text: string;
  phase?: string;
}

export interface StepTrailEntry {
  id: string;
  sourceId: string;
  kind: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface StepTrailPayload {
  groupKey: string;
  isTail?: boolean;
  endedAt?: number;
  entries: StepTrailEntry[];
}

export type ToolCategory =
  | "read"
  | "edit"
  | "write"
  | "shell"
  | "git"
  | "search"
  | "fetch"
  | "mcp"
  | "task"
  | "worktree"
  | "plan"
  | "status"
  | "other";

export interface ToolParamRow {
  key: string;
  value: string;
}

export interface SubagentActionItem {
  toolName: string;
  summary?: string;
}

export interface WebResultItem {
  title: string;
  url: string;
}

export interface WorktreeCommandItem {
  command: string;
  status: string;
  exitCode: number | null;
  log?: string;
  durationMs?: number;
}

export interface NormalizedToolCall {
  category: ToolCategory;
  verb: string;
  target: string;
  subpath?: string;
  status: "running" | "completed" | "failed" | "canceled";
  durationMs?: number;
  positiveOutcome?: string;
  filePath?: string;
  lineRangeLabel?: string;
  startLine?: number;
  command?: string;
  commandExtraLines?: number;
  cwd?: string;
  exitCode?: number | null;
  truncatedFilePath?: string;
  code?: string;
  language?: string;
  /** Semantic badge for file creation/full write (distinguished from incremental diff +/-). */
  fileBadge?: string;
  isNewFile?: boolean;
  diff?: string;
  diffLines?: StructuredDiffLine[];
  diffAdded?: number;
  diffRemoved?: number;
  output?: string;
  error?: string;
  // Search
  searchFiles?: string[];
  webResults?: WebResultItem[];
  searchCountLabel?: string;
  // Fetch
  url?: string;
  httpStatusLabel?: string;
  // Subagent
  subagentDescription?: string;
  subagentActions?: SubagentActionItem[];
  // Worktree
  worktreeBranch?: string;
  worktreeCommands?: WorktreeCommandItem[];
  // Structured input / MCP
  paramRows?: ToolParamRow[];
  rawInputJson?: string;
  // Subagent notification card (ungrouped)
  agentNotification?: {
    title: string;
    eventLabel: string;
    body: string;
    failed: boolean;
  };
  hasExpandableBody: boolean;
}

export interface StepTrailEntrySummary {
  id: string;
  sourceId: string;
  kind: "lumen-tool-call" | "lumen-reasoning";
  toolKind: string;
  status: string;
}

export interface StepTrailStatusBadge {
  kind: "running" | "thinking" | "canceled";
  count: number;
}

export interface StepTrailPresentation {
  count: number;
  unit: "step" | "steps" | "tool call" | "tool calls";
  headline: string;
  statuses: StepTrailStatusBadge[];
  isActive: boolean;
  mascotMode: "gemini-active" | "gemini-idle" | "default";
}

export interface TrailFileChange {
  filePath: string;
  basename: string;
  subpath?: string;
  kind: "create" | "edit" | "delete" | "write";
  editCount: number;
  language?: string;
  isNewFile?: boolean;
  fileBadge?: string;
  code?: string;
  diff?: string;
  diffLines?: StructuredDiffLine[];
  diffAdded?: number;
  diffRemoved?: number;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  py: "python",
  rs: "rust",
  go: "go",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  json: "json",
  jsonc: "json",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  css: "css",
  html: "html",
  sql: "sql",
  toml: "toml",
};

export function isActiveStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "running" ||
    normalized === "executing" ||
    normalized === "pending" ||
    normalized === "queued" ||
    normalized === "started" ||
    normalized === "in_progress" ||
    normalized === "in-progress"
  );
}

/**
 * Keeps subagent notification cards (`agent_message`) and active retry/quota
 * wait banners outside collapsed activity groups so they stay visible.
 */
export function isGroupableToolCall(input: {
  name: string;
  status: string;
  agentMessage?: unknown;
}): boolean {
  const normalizedName = input.name.trim().toLowerCase();
  if (normalizedName === "agent_message" || Boolean(input.agentMessage)) {
    return false;
  }
  if (
    isActiveStatus(input.status) &&
    (normalizedName === "codex_retry" || normalizedName === "antigravity_quota_wait")
  ) {
    return false;
  }
  return true;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractTextFromOutput(output: unknown): string | undefined {
  if (typeof output === "string") return output.length > 0 ? output : undefined;
  const rec = asRecord(output);
  if (!rec) return undefined;
  const direct = asString(rec.stdout) ?? asString(rec.text) ?? asString(rec.output);
  if (direct) return direct;
  if (Array.isArray(rec.content)) {
    const parts: string[] = [];
    for (const block of rec.content) {
      const text = asString(asRecord(block)?.text);
      if (text) parts.push(text);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
}

export function splitPathForDisplay(filePath: string): { basename: string; subpath?: string } {
  const clean = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = clean.split("/").filter(Boolean);
  if (segments.length === 0) return { basename: filePath };
  const basename = segments[segments.length - 1]!;
  if (segments.length === 1) return { basename };
  const parent = segments.slice(-3, -1).join("/");
  return {
    basename,
    subpath: segments.length > 3 ? `…/${parent}` : parent,
  };
}

export function languageFromPath(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const base = (filePath.toLowerCase().split(/[/\\]/).pop() ?? "").split(/[\s:?#]/)[0] ?? "";
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "bash";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return LANGUAGE_BY_EXT[base.slice(dot + 1)];
}

export function buildUnifiedDiffFromStrings(oldStr?: string, newStr?: string): string | undefined {
  if (oldStr === undefined && newStr === undefined) return undefined;
  const computed = computeLineDiff(oldStr ?? "", newStr ?? "");
  return computed.unifiedText || undefined;
}

export function countDiffChanges(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

function countNonEmptyLines(text: string): number {
  if (!text) return 0;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

const LEADING_CD_RE = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;)\s*([\s\S]+)$/;

/**
 * Strips a leading `cd <dir> &&` prefix from shell commands so the actual command
 * stays readable in single-line headers, surfacing the target folder name separately.
 */
export function formatShellDisplayCommand(command: string): {
  display: string;
  cdHint?: string;
} {
  const match = LEADING_CD_RE.exec(command);
  if (!match) return { display: command };
  const dir = match[1] ?? match[2] ?? match[3] ?? "";
  const rest = (match[4] ?? "").trim();
  if (!rest) return { display: command };
  const dirInfo = dir ? splitPathForDisplay(dir) : undefined;
  return {
    display: rest,
    cdHint: dirInfo?.basename,
  };
}

/**
 * Extracts a calm positive-feedback label from successful test, typecheck, build,
 * or plugin-reload shell commands. Returns undefined for routine or failed commands.
 */
export function detectPositiveShellOutcome(
  command: string,
  output?: string,
  exitCode?: number | null,
): string | undefined {
  if (typeof exitCode === "number" && exitCode !== 0) return undefined;
  const text = output ?? "";
  const cmd = command.toLowerCase();

  // Node native test runner: `ℹ pass 19` + `ℹ fail 0`
  const nodePass = text.match(/(?:^|\n)\s*[ℹ#]\s*pass\s+(\d+)/);
  const nodeFail = text.match(/(?:^|\n)\s*[ℹ#]\s*fail\s+(\d+)/);
  if (nodePass && (!nodeFail || Number(nodeFail[1]) === 0) && Number(nodePass[1]) > 0) {
    return `${nodePass[1]} passed`;
  }

  // Vitest / Jest: `Tests  11 passed (11)`
  const vitestPass = text.match(/\bTests\s+(\d+)\s+passed\b/);
  if (vitestPass && !/\bfailed\b/i.test(text.slice(Math.max(0, text.length - 400)))) {
    return `${vitestPass[1]} passed`;
  }

  // Cargo test: `test result: ok. 12 passed; 0 failed`
  const cargoPass = text.match(/test result:\s*ok\.\s*(\d+)\s+passed;\s*0\s+failed/i);
  if (cargoPass && Number(cargoPass[1]) > 0) {
    return `${cargoPass[1]} passed`;
  }

  // Pytest: `14 passed in 0.42s`
  const pytestPass = text.match(/\b(\d+)\s+passed\b/);
  if (
    pytestPass &&
    /\bpytest\b/.test(cmd) &&
    !/\b\d+\s+failed\b/i.test(text) &&
    Number(pytestPass[1]) > 0
  ) {
    return `${pytestPass[1]} passed`;
  }

  // Go test
  if (/\bgo\s+test\b/.test(cmd) && /(?:^|\n)(?:ok\s+\S+|PASS\b)/.test(text) && !/(?:^|\n)FAIL\b/.test(text)) {
    return "passed";
  }

  // Paseo plugin reload
  if (/\bpaseo\s+plugin\s+reload\b/.test(cmd) && /\bPlugin ready\b|running\s+yes/i.test(text)) {
    return "reloaded";
  }

  // Typecheck (tsc --noEmit / npm run typecheck)
  if (
    (/\btsc\b.*--noemit|\btypecheck\b/.test(cmd) || /\bnpm\s+run\s+check\b/.test(cmd)) &&
    exitCode === 0 &&
    !/error TS\d+:/i.test(text)
  ) {
    return "typecheck ok";
  }

  return undefined;
}

function summarizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const combined = `${parsed.hostname}${path}`;
    return combined.length > 64 ? `${combined.slice(0, 63)}…` : combined;
  } catch {
    return rawUrl.length > 64 ? `${rawUrl.slice(0, 63)}…` : rawUrl;
  }
}

function extractParamRows(input: Record<string, unknown>): {
  rows: ToolParamRow[];
  rawJson?: string;
} {
  const entries = Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return { rows: [] };
  const rows: ToolParamRow[] = [];
  let hasComplex = false;
  for (const [key, val] of entries) {
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      const str = String(val);
      if (str.includes("\n") || str.length > 140) {
        hasComplex = true;
      } else {
        rows.push({ key, value: str });
      }
    } else if (Array.isArray(val) && val.every((x) => typeof x === "string" || typeof x === "number")) {
      const joined = val.join(", ");
      if (joined.length <= 120) rows.push({ key, value: joined });
      else hasComplex = true;
    } else {
      hasComplex = true;
    }
  }
  if (hasComplex || rows.length > 8) {
    try {
      return { rows: rows.slice(0, 6), rawJson: JSON.stringify(input, null, 2) };
    } catch {
      return { rows };
    }
  }
  return { rows };
}

function normalizeStatus(status: string): NormalizedToolCall["status"] {
  if (isActiveStatus(status)) return "running";
  const lower = status.trim().toLowerCase();
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "canceled" || lower === "cancelled") return "canceled";
  return "completed";
}

function formatMcpName(rawName: string): { server: string; tool: string } {
  if (rawName.startsWith("mcp__")) {
    const parts = rawName.slice(5).split("__").filter(Boolean);
    return {
      server: parts[0] ?? "mcp",
      tool: parts.slice(1).join(" / ") || parts[0] || rawName,
    };
  }
  if (rawName.startsWith("mcp_")) {
    const rest = rawName.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0) {
      return { server: rest.slice(0, sep), tool: rest.slice(sep + 1) };
    }
  }
  return { server: "mcp", tool: rawName };
}

const DOT_MCP_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+$/;
const FILE_EXTENSION_PATTERN =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|sh|yml|yaml|toml|sql|css|html|txt)$/i;
const COLON_MCP_TITLE_PATTERN = /^([a-zA-Z0-9._-]+):\s+([a-zA-Z0-9._:/-]+)$/;
const NON_MCP_TITLE_PREFIXES = new Set(["watching", "task", "fetch", "search", "reflect"]);

interface ResolvedMcpTool {
  server: string;
  tool: string;
  params?: Record<string, unknown>;
}

function resolveMcpToolIdentity(input: {
  rawName: string;
  lowerName: string;
  detailType: string;
  inputRec?: Record<string, unknown>;
  metaTitle?: string;
}): ResolvedMcpTool | null {
  const { rawName, lowerName, detailType, inputRec, metaTitle } = input;
  if (lowerName.startsWith("mcp__") || lowerName.startsWith("mcp_")) {
    const { server, tool } = formatMcpName(rawName);
    return { server, tool, params: inputRec };
  }

  // Cursor ACP wraps MCP tool calls as kind="other" with { providerIdentifier, toolName, args }.
  const providerId = asString(inputRec?.providerIdentifier);
  const mcpToolName = asString(inputRec?.toolName);
  if (providerId && mcpToolName) {
    const wrappedArgs = asRecord(inputRec?.args);
    let params = wrappedArgs;
    if (!params && inputRec) {
      const rest = Object.fromEntries(
        Object.entries(inputRec).filter(
          ([key]) => key !== "providerIdentifier" && key !== "toolName" && key !== "args",
        ),
      );
      if (Object.keys(rest).length > 0) params = rest;
    }
    return { server: providerId, tool: mcpToolName, params };
  }

  // Dot-namespaced MCP tools (e.g. Antigravity's `paseo.create_agent`).
  if (
    (detailType === "unknown" || detailType === "") &&
    DOT_MCP_NAME_PATTERN.test(rawName) &&
    !FILE_EXTENSION_PATTERN.test(rawName)
  ) {
    const dot = rawName.indexOf(".");
    return {
      server: rawName.slice(0, dot),
      tool: rawName.slice(dot + 1),
      params: inputRec,
    };
  }

  // Pending/permission Cursor ACP MCP calls before rawInput arrives carry `metadata.title: "<server>: <tool>"`.
  if (lowerName === "other" && metaTitle) {
    const match = COLON_MCP_TITLE_PATTERN.exec(metaTitle);
    if (match && !NON_MCP_TITLE_PREFIXES.has(match[1]!.toLowerCase())) {
      return { server: match[1]!, tool: match[2]!, params: inputRec };
    }
  }

  return null;
}

const COMPACT_ARG_HINT_KEYS = [
  "file_path",
  "filePath",
  "path",
  "query",
  "search",
  "pattern",
  "url",
  "title",
  "name",
  "id",
  "agentId",
  "agent_id",
  "provider",
  "model",
  "merge_request_iid",
  "merge_request_id",
  "iid",
  "project_id",
  "projectId",
  "ref",
  "ref_name",
  "sha",
  "command",
  "initialPrompt",
  "prompt",
] as const;

function formatCompactHintValue(key: string, value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = value.replace(/\s+/g, " ").trim();
    if (!cleaned) return undefined;
    if ((key === "file_path" || key === "filePath" || key === "path") && cleaned.includes("/")) {
      const segments = cleaned.split("/").filter(Boolean);
      if (cleaned.length > 44 && segments.length > 2) {
        return `…/${segments.slice(-2).join("/")}`;
      }
    }
    return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return key.toLowerCase().endsWith("iid") ? `#${value}` : String(value);
  }
  return undefined;
}

const IGNORED_FALLBACK_HINT_KEYS = new Set([
  "limit",
  "per_page",
  "perPage",
  "page",
  "offset",
  "sinceHours",
  "since_hours",
  "timeout",
  "timeoutMs",
]);

function extractCompactArgHint(params?: Record<string, unknown>): string | undefined {
  if (!params) return undefined;
  for (const key of COMPACT_ARG_HINT_KEYS) {
    const formatted = formatCompactHintValue(key, params[key]);
    if (formatted) return formatted;
  }
  for (const [key, value] of Object.entries(params)) {
    if (key.startsWith("_") || IGNORED_FALLBACK_HINT_KEYS.has(key)) continue;
    const formatted = formatCompactHintValue(key, value);
    if (formatted) return formatted;
  }
  return undefined;
}

function splitTitledOther(metaTitle: string): { verb: string; target: string } {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{1,18}):\s+(.+)$/.exec(metaTitle);
  if (match) {
    return { verb: match[1]!.trim(), target: match[2]!.trim() };
  }
  return { verb: "Tool", target: metaTitle };
}

function summarizeChecklistEntries(
  items: unknown[],
): { activeTitle?: string; summary: string } | undefined {
  const normalized = items
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  if (normalized.length === 0) return undefined;
  let completed = 0;
  let activeTitle: string | undefined;
  let firstTitle: string | undefined;
  for (const item of normalized) {
    const status = asString(item.status)?.toLowerCase();
    const title = asString(item.title) ?? asString(item.content);
    if (!firstTitle && title) firstTitle = title;
    if (status === "completed" || status === "done") completed += 1;
    else if (!activeTitle && (status === "in_progress" || status === "running") && title) {
      activeTitle = title;
    }
  }
  const lead = activeTitle ?? firstTitle;
  const countTag = completed > 0 ? `${completed}/${normalized.length}` : `${normalized.length} items`;
  return {
    activeTitle: lead,
    summary: lead ? `${lead} (${countTag})` : countTag,
  };
}

function isCursorTaskTool(lowerName: string, inputToolName?: string, metaTitle?: string): boolean {
  return (
    inputToolName === "task" ||
    (lowerName === "other" && Boolean(metaTitle && /^task:\s*/i.test(metaTitle)))
  );
}

function isCursorPlanTool(lowerName: string, inputToolName?: string, metaTitle?: string): boolean {
  return (
    inputToolName === "createplan" ||
    (lowerName === "other" && Boolean(metaTitle && /^create plan(?::|\s|$)/i.test(metaTitle)))
  );
}

export function normalizeToolCall(data: LiveToolCallPayload): NormalizedToolCall {
  const rawName = (data.name || "").trim();
  const lowerName = rawName.toLowerCase();
  const detail = asRecord(data.detail) ?? {};
  const detailType = typeof detail.type === "string" ? detail.type.toLowerCase() : "";
  const status = normalizeStatus(data.status);
  const error = asString(data.error) ?? undefined;
  const durationMs = typeof detail.durationMs === "number" ? detail.durationMs : undefined;
  const metaTitle = asString(asRecord(data.metadata)?.title)?.trim();
  const rawInputRec =
    asRecord(detail.input) ?? asRecord(detail.arguments) ?? asRecord(detail.args);
  const inputToolName = asString(rawInputRec?._toolName)?.toLowerCase();

  // Subagent notification card (rendered ungrouped outside Activity Group)
  if (lowerName === "agent_message" || Boolean(data.agentMessage)) {
    const msg = asRecord(data.agentMessage);
    const event = asString(msg?.event) ?? "finished";
    const sender = asRecord(msg?.sender);
    const senderTitle = asString(sender?.title) ?? asString(sender?.id);
    const rawText = asString(detail.text) ?? "";
    const match = /<agent-response>\s*([\s\S]*?)\s*<\/agent-response>/i.exec(rawText);
    const body = (match?.[1] ?? rawText).trim();
    const firstLine = body
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    const title = senderTitle || firstLine || "Subagent notification";
    const eventLabel =
      event === "finished"
        ? "Finished"
        : event === "errored"
          ? "Errored"
          : event === "permission-required"
            ? "Needs permission"
            : event;
    return {
      category: "task",
      verb: "Agent",
      target: title,
      status,
      error,
      agentNotification: {
        title,
        eventLabel,
        body,
        failed: event === "errored" || status === "failed",
      },
      hasExpandableBody: body.length > 0,
    };
  }

  // Shell / Git
  if (
    detailType === "shell" ||
    lowerName === "bash" ||
    lowerName === "shell" ||
    lowerName === "run_command"
  ) {
    const inputRec = asRecord(detail.input) ?? asRecord(detail.arguments) ?? {};
    const command =
      asString(detail.command) ??
      asString(inputRec.command) ??
      asString(inputRec.CommandLine) ??
      "";
    const { display, cdHint } = formatShellDisplayCommand(command);
    const isGit = /^\s*git(?:\.exe)?(?:\s|$)/i.test(display) || lowerName === "git";
    const cmdLines = display
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const firstLine = cmdLines[0] ?? (isGit ? "git" : "command");
    const rawOutput = asString(detail.output) ?? extractTextFromOutput(detail.output);
    const parsedOutput = parseShellOutputEnvelope(rawOutput);
    const output = parsedOutput.output;
    const exitCode =
      typeof detail.exitCode === "number"
        ? detail.exitCode
        : parsedOutput.exitCode !== undefined
          ? parsedOutput.exitCode
          : detail.exitCode === null
            ? null
            : undefined;
    const shellDurationMs = durationMs ?? parsedOutput.durationMs;
    const commandExtraLines = cmdLines.length > 1 ? cmdLines.length - 1 : 0;
    const hasExpandableBody = Boolean(
      output?.trim() ||
        parsedOutput.truncatedFilePath ||
        error ||
        commandExtraLines > 0 ||
        firstLine.length > 64 ||
        Boolean(cdHint) ||
        status === "failed" ||
        status === "running",
    );
    const positiveOutcome =
      status === "completed" ? detectPositiveShellOutcome(command, output, exitCode) : undefined;
    return {
      category: isGit ? "git" : "shell",
      verb: isGit ? "Git" : "Shell",
      target: `$ ${firstLine}`,
      subpath: cdHint,
      status,
      durationMs: shellDurationMs,
      positiveOutcome,
      command,
      commandExtraLines,
      cwd: asString(detail.cwd),
      exitCode,
      truncatedFilePath: parsedOutput.truncatedFilePath,
      output,
      error,
      language: "bash",
      hasExpandableBody,
    };
  }

  // Read
  if (detailType === "read" || lowerName === "read" || lowerName === "read_file") {
    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path) ?? "";
    const { basename, subpath } = filePath ? splitPathForDisplay(filePath) : { basename: "file" };
    const offset = typeof detail.offset === "number" ? detail.offset : undefined;
    const limit = typeof detail.limit === "number" ? detail.limit : undefined;
    const lineRangeLabel =
      offset !== undefined && limit !== undefined
        ? `L${offset}–${offset + Math.max(limit - 1, 0)}`
        : offset !== undefined
          ? `L${offset}+`
          : undefined;
    const code = asString(detail.content) ?? extractTextFromOutput(detail.output);
    return {
      category: "read",
      verb: "Read",
      target: basename,
      subpath,
      status,
      durationMs,
      filePath: filePath || undefined,
      lineRangeLabel,
      startLine: offset ?? 1,
      code,
      language: languageFromPath(filePath),
      error,
      hasExpandableBody: Boolean(code || error),
    };
  }

  // Edit (handles Edit, Create when oldString is absent, and Delete when newString is empty)
  if (detailType === "edit" || lowerName === "edit" || lowerName === "edit_file") {
    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path) ?? "";
    const { basename, subpath } = filePath ? splitPathForDisplay(filePath) : { basename: "file" };
    const rawUnified = asString(detail.unifiedDiff) ?? asString(detail.diff);
    const oldStr = asString(detail.oldString);
    const newStr = asString(detail.newString);

    // Antigravity ACP emits newly created files as `type: "edit"` with no `oldString`.
    if (!rawUnified && !oldStr && newStr) {
      const lineCount = countNonEmptyLines(newStr);
      return {
        category: "write",
        verb: "Create",
        target: basename,
        subpath,
        status,
        durationMs,
        filePath: filePath || undefined,
        code: newStr,
        startLine: 1,
        isNewFile: true,
        fileBadge: lineCount > 0 ? `new · ${lineCount} ${lineCount === 1 ? "line" : "lines"}` : "new",
        language: languageFromPath(filePath),
        error,
        hasExpandableBody: Boolean(newStr || error),
      };
    }

    const isDelete = !rawUnified && Boolean(oldStr) && !newStr && detail.newString === "";
    const computed = rawUnified
      ? parseUnifiedDiffToStructured(rawUnified)
      : oldStr !== undefined || newStr !== undefined
        ? computeLineDiff(oldStr ?? "", newStr ?? "")
        : undefined;
    return {
      category: "edit",
      verb: isDelete ? "Delete" : "Edit",
      target: basename,
      subpath,
      status,
      durationMs,
      filePath: filePath || undefined,
      diff: computed?.unifiedText || undefined,
      diffLines: computed && computed.lines.length > 0 ? computed.lines : undefined,
      diffAdded: computed?.added,
      diffRemoved: computed?.removed,
      language: languageFromPath(filePath),
      error,
      hasExpandableBody: Boolean(computed?.unifiedText || error),
    };
  }

  // Write
  if (detailType === "write" || lowerName === "write" || lowerName === "write_file") {
    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path) ?? "";
    const { basename, subpath } = filePath ? splitPathForDisplay(filePath) : { basename: "file" };
    const code = asString(detail.content) ?? asString(inputRec.content);
    const lineCount = code ? countNonEmptyLines(code) : 0;
    const isOverwrite = inputRec.Overwrite === true;
    const isNewFile = !isOverwrite;
    return {
      category: "write",
      verb: isOverwrite ? "Write" : "Create",
      target: basename,
      subpath,
      status,
      durationMs,
      filePath: filePath || undefined,
      code,
      startLine: 1,
      isNewFile,
      fileBadge:
        lineCount > 0
          ? isNewFile
            ? `new · ${lineCount} ${lineCount === 1 ? "line" : "lines"}`
            : `${lineCount} ${lineCount === 1 ? "line" : "lines"}`
          : isNewFile
            ? "new"
            : undefined,
      language: languageFromPath(filePath),
      error,
      hasExpandableBody: Boolean(code || error),
    };
  }

  // Search (grep / glob / web_search / search)
  if (
    detailType === "search" ||
    lowerName === "grep" ||
    lowerName === "glob" ||
    lowerName === "search" ||
    lowerName === "search_web"
  ) {
    const toolName = asString(detail.toolName)?.toLowerCase() ?? lowerName;
    const verb =
      toolName === "grep"
        ? "Grep"
        : toolName === "glob"
          ? "Glob"
          : toolName === "web_search" || toolName === "search_web"
            ? "Web"
            : "Search";
    const query = asString(detail.query) ?? asString(asRecord(detail.input)?.query) ?? "";
    const filePaths = Array.isArray(detail.filePaths)
      ? detail.filePaths.filter((p): p is string => typeof p === "string")
      : undefined;
    const webResults = Array.isArray(detail.webResults)
      ? detail.webResults.flatMap((entry): WebResultItem[] => {
          const rec = asRecord(entry);
          const title = asString(rec?.title);
          const url = asString(rec?.url);
          return title && url ? [{ title, url }] : [];
        })
      : undefined;
    const numFiles = typeof detail.numFiles === "number" ? detail.numFiles : filePaths?.length;
    const numMatches = typeof detail.numMatches === "number" ? detail.numMatches : undefined;
    const countParts: string[] = [];
    if (typeof numFiles === "number" && numFiles > 0) {
      countParts.push(`${numFiles} ${numFiles === 1 ? "file" : "files"}`);
    }
    if (typeof numMatches === "number" && numMatches > 0) {
      countParts.push(`${numMatches} ${numMatches === 1 ? "match" : "matches"}`);
    }
    if (countParts.length === 0 && webResults && webResults.length > 0) {
      countParts.push(`${webResults.length} results`);
    }
    const output = asString(detail.content) ?? extractTextFromOutput(detail.output);
    return {
      category: "search",
      verb,
      target: query || rawName || "Search",
      status,
      durationMs:
        durationMs ??
        (typeof detail.durationSeconds === "number" ? detail.durationSeconds * 1000 : undefined),
      searchFiles: filePaths,
      webResults,
      searchCountLabel: countParts.length > 0 ? countParts.join(" · ") : undefined,
      output,
      error,
      hasExpandableBody: Boolean(
        output?.trim() || (filePaths && filePaths.length > 0) || (webResults && webResults.length > 0) || error,
      ),
    };
  }

  // Fetch
  if (detailType === "fetch" || lowerName === "fetch" || lowerName === "web_fetch") {
    const url = asString(detail.url) ?? asString(asRecord(detail.input)?.url) ?? "";
    const code = typeof detail.code === "number" ? detail.code : undefined;
    const codeText = asString(detail.codeText);
    const httpStatusLabel = code ? (codeText ? `${code} ${codeText}` : String(code)) : undefined;
    const output = asString(detail.result) ?? extractTextFromOutput(detail.output);
    return {
      category: "fetch",
      verb: "Fetch",
      target: url ? summarizeUrl(url) : "URL",
      status,
      durationMs,
      url: url || undefined,
      httpStatusLabel,
      output,
      error,
      hasExpandableBody: Boolean(output?.trim() || url || error),
    };
  }

  // Subagent
  if (
    detailType === "sub_agent" ||
    lowerName === "task" ||
    lowerName === "invoke_subagent" ||
    isCursorTaskTool(lowerName, inputToolName, metaTitle)
  ) {
    const inputRec = rawInputRec ?? {};
    const outputRec = asRecord(detail.output);
    const subAgentType =
      asString(detail.subAgentType) ??
      asString(inputRec.subagentType) ??
      asString(inputRec.subAgentType) ??
      asString(inputRec.TypeName);
    const metaTaskDescription =
      metaTitle && /^task:\s*/i.test(metaTitle)
        ? metaTitle.replace(/^task:\s*/i, "").trim() || undefined
        : undefined;
    const description =
      asString(detail.description) ??
      asString(inputRec.description) ??
      metaTaskDescription ??
      asString(inputRec.Role) ??
      asString(inputRec.Prompt) ??
      asString(inputRec.prompt);
    const actions = Array.isArray(detail.actions)
      ? detail.actions.flatMap((entry): SubagentActionItem[] => {
          const rec = asRecord(entry);
          const toolName = asString(rec?.toolName);
          if (!toolName) return [];
          return [{ toolName, summary: asString(rec?.summary) }];
        })
      : undefined;
    const promptBody = asString(inputRec.prompt) ?? asString(inputRec.Prompt);
    const output =
      asString(detail.log) ??
      extractTextFromOutput(detail.output) ??
      (promptBody && promptBody !== description ? promptBody : undefined);
    const subagentDurationMs =
      durationMs ??
      (typeof outputRec?.durationMs === "number" ? outputRec.durationMs : undefined);
    const target = description || subAgentType || "Subagent";
    return {
      category: "task",
      verb: subAgentType && subAgentType !== target ? `Agent · ${subAgentType}` : "Agent",
      target,
      status,
      durationMs: subagentDurationMs,
      subagentDescription: description,
      subagentActions: actions,
      output,
      error,
      hasExpandableBody: Boolean(output?.trim() || (actions && actions.length > 0) || error),
    };
  }

  // Worktree setup
  if (detailType === "worktree_setup") {
    const branch = asString(detail.branchName) ?? "worktree";
    const commands = Array.isArray(detail.commands)
      ? detail.commands.flatMap((entry): WorktreeCommandItem[] => {
          const rec = asRecord(entry);
          const cmd = asString(rec?.command);
          if (!cmd) return [];
          return [
            {
              command: cmd,
              status: asString(rec?.status) ?? "completed",
              exitCode: typeof rec?.exitCode === "number" ? rec.exitCode : null,
              log: asString(rec?.log),
              durationMs: typeof rec?.durationMs === "number" ? rec.durationMs : undefined,
            },
          ];
        })
      : undefined;
    const output = asString(detail.log);
    return {
      category: "worktree",
      verb: "Setup",
      target: branch,
      status,
      worktreeBranch: branch,
      worktreeCommands: commands,
      output,
      error,
      hasExpandableBody: Boolean(output?.trim() || (commands && commands.length > 0) || error),
    };
  }

  // Plan
  if (detailType === "plan" || isCursorPlanTool(lowerName, inputToolName, metaTitle)) {
    const text = asString(detail.text) ?? asString(rawInputRec?.plan) ?? "";
    const metaPlanName =
      metaTitle && /^create plan:\s*/i.test(metaTitle)
        ? metaTitle.replace(/^create plan:\s*/i, "").trim() || undefined
        : undefined;
    const firstLine =
      asString(rawInputRec?.name) ??
      metaPlanName ??
      (text
        .split("\n")
        .map((l) => l.replace(/^#+\s*/, "").trim())
        .find(Boolean) ??
        "Execution plan");
    return {
      category: "plan",
      verb: "Plan",
      target: firstLine,
      status,
      output: text,
      error,
      hasExpandableBody: Boolean(text.trim() || error),
    };
  }

  // Plain text status (codex_retry, antigravity_quota_wait, mobile_steps, etc.)
  if (detailType === "plain_text") {
    const label = asString(detail.label);
    const text = asString(detail.text) ?? "";
    const firstLine = text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    return {
      category: "status",
      verb: label || "Status",
      target: firstLine || rawName || "Status update",
      status,
      output: text && text !== firstLine ? text : undefined,
      error,
      hasExpandableBody: Boolean((text && text !== firstLine) || error),
    };
  }

  // MCP or generic unknown tool
  const rawOutput = detail.output ?? detail.result;
  let output = extractTextFromOutput(rawOutput);
  if (!output && rawOutput !== undefined && rawOutput !== null && rawOutput !== "") {
    try {
      output = JSON.stringify(rawOutput, null, 2);
    } catch {
      output = String(rawOutput);
    }
  }

  const resolvedMcp = resolveMcpToolIdentity({
    rawName,
    lowerName,
    detailType,
    inputRec: rawInputRec,
    metaTitle,
  });
  if (resolvedMcp) {
    const { rows: paramRows, rawJson: rawInputJson } = resolvedMcp.params
      ? extractParamRows(resolvedMcp.params)
      : { rows: [] };
    const hint = extractCompactArgHint(resolvedMcp.params);
    return {
      category: "mcp",
      verb: `MCP · ${resolvedMcp.server}`,
      target: resolvedMcp.tool,
      subpath: hint,
      status,
      durationMs,
      paramRows: paramRows.length > 0 ? paramRows : undefined,
      rawInputJson,
      output,
      error,
      hasExpandableBody: Boolean(
        paramRows.length > 0 || rawInputJson || output?.trim() || error,
      ),
    };
  }

  const displayInputRec =
    rawInputRec && "_toolName" in rawInputRec
      ? Object.fromEntries(Object.entries(rawInputRec).filter(([key]) => key !== "_toolName"))
      : rawInputRec;
  const { rows: paramRows, rawJson: rawInputJson } =
    displayInputRec && Object.keys(displayInputRec).length > 0
      ? extractParamRows(displayInputRec)
      : { rows: [] };

  // Checklist / progress tools (Cursor `updateTodos`, Antigravity `update_steps`)
  if (inputToolName === "updatetodos" || lowerName === "update_steps") {
    const checklist = Array.isArray(displayInputRec?.todos)
      ? summarizeChecklistEntries(displayInputRec.todos)
      : Array.isArray(displayInputRec?.steps)
        ? summarizeChecklistEntries(displayInputRec.steps)
        : undefined;
    const strippedMeta = metaTitle?.replace(/^update todos:\s*/i, "").trim();
    return {
      category: "other",
      verb: lowerName === "update_steps" ? "Steps" : "Todos",
      target: checklist?.summary || strippedMeta || rawName || "Todos",
      status,
      durationMs,
      paramRows: paramRows.length > 0 ? paramRows : undefined,
      rawInputJson,
      output,
      error,
      hasExpandableBody: Boolean(paramRows.length > 0 || rawInputJson || output?.trim() || error),
    };
  }

  let verb = "Tool";
  let target = rawName || "tool";
  if ((lowerName === "other" || !rawName) && metaTitle) {
    const split = splitTitledOther(metaTitle);
    verb = split.verb;
    target = split.target;
  } else if ((lowerName === "other" || !rawName) && inputToolName) {
    target = asString(rawInputRec?._toolName) ?? inputToolName;
  }
  const otherHint =
    verb === "Tool" && target === rawName ? extractCompactArgHint(displayInputRec) : undefined;

  return {
    category: "other",
    verb,
    target,
    subpath: otherHint,
    status,
    durationMs,
    paramRows: paramRows.length > 0 ? paramRows : undefined,
    rawInputJson,
    output,
    error,
    hasExpandableBody: Boolean(paramRows.length > 0 || rawInputJson || output?.trim() || error),
  };
}

export function classifyEntryToolKind(entry: StepTrailEntry): string {
  if (entry.kind === "lumen-reasoning") return "reasoning";
  const rawName = typeof entry.data.name === "string" ? entry.data.name.trim() : "";
  const name = rawName.toLowerCase();
  const detail = asRecord(entry.data.detail);
  const detailType = typeof detail?.type === "string" ? detail.type.toLowerCase() : "";
  const input = asRecord(detail?.input) ?? asRecord(detail?.arguments) ?? asRecord(detail?.args);
  const inputToolName = asString(input?._toolName)?.toLowerCase();
  const metaTitle = asString(asRecord(entry.data.metadata)?.title)?.trim();
  const command = asString(detail?.command) ?? asString(input?.command) ?? "";
  if (detailType === "shell" || name === "bash" || name === "shell" || name === "run_command") {
    const { display } = formatShellDisplayCommand(command);
    return /^\s*git(?:\.exe)?(?:\s|$)/i.test(display) ? "git" : "shell";
  }
  if (detailType === "read" || name === "read" || name === "read_file") return "read";
  if (detailType === "edit" || name === "edit" || name === "edit_file") return "edit";
  if (detailType === "write" || name === "write" || name === "write_file") return "write";
  if (detailType === "search" || name === "grep" || name === "glob" || name === "search_web") {
    return "search";
  }
  if (detailType === "fetch" || name === "fetch" || name === "web_fetch") return "fetch";
  if (
    detailType === "sub_agent" ||
    name === "task" ||
    name === "invoke_subagent" ||
    isCursorTaskTool(name, inputToolName, metaTitle)
  ) {
    return "task";
  }
  if (detailType === "worktree_setup") return "worktree";
  if (detailType === "plan" || isCursorPlanTool(name, inputToolName, metaTitle)) return "plan";
  if (
    resolveMcpToolIdentity({
      rawName,
      lowerName: name,
      detailType,
      inputRec: input,
      metaTitle,
    })
  ) {
    return "mcp";
  }
  return detailType || name || "tool";
}

export function summarizeTrailEntry(entry: StepTrailEntry): StepTrailEntrySummary {
  if (entry.kind === "lumen-reasoning") {
    const phase = typeof entry.data.phase === "string" ? entry.data.phase : undefined;
    return {
      id: entry.id,
      sourceId: entry.sourceId,
      kind: "lumen-reasoning",
      toolKind: "reasoning",
      status: phase === "streaming" ? "running" : "completed",
    };
  }
  const status = typeof entry.data.status === "string" ? entry.data.status : "completed";
  return {
    id: entry.id,
    sourceId: entry.sourceId,
    kind: "lumen-tool-call",
    toolKind: classifyEntryToolKind(entry),
    status,
  };
}

export function buildStepTrailPresentation(input: {
  entries: readonly StepTrailEntrySummary[];
  actor: string;
  isTail: boolean;
  agentRunning: boolean;
  seed: string;
}): StepTrailPresentation {
  const { entries, actor, isTail, agentRunning, seed } = input;
  const count = entries.length;
  const hasReasoning = entries.some((entry) => entry.kind === "lumen-reasoning");
  const unit: StepTrailPresentation["unit"] = hasReasoning
    ? count === 1
      ? "step"
      : "steps"
    : count === 1
      ? "tool call"
      : "tool calls";

  let runningCount = 0;
  let canceledCount = 0;

  for (const entry of entries) {
    if (agentRunning && isActiveStatus(entry.status)) runningCount += 1;
    else if (entry.status === "canceled") canceledCount += 1;
  }

  const tailActive = isTail && agentRunning;
  const statuses: StepTrailStatusBadge[] = [];
  if (runningCount > 0) statuses.push({ kind: "running", count: runningCount });
  else if (tailActive) statuses.push({ kind: "thinking", count: 1 });
  // Intermediate tool failures are intentionally quiet (self-healed inside the trail).
  if (canceledCount > 0) statuses.push({ kind: "canceled", count: canceledCount });

  let headline = `${actor} 的行动记录`;
  let foundRunning = false;
  if (agentRunning) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (!isActiveStatus(entry.status)) continue;
      const action = normalizeToolActionKind(entry.toolKind);
      headline = pickPersonaActionLine(actor, action, `${seed}:${i}`);
      foundRunning = true;
      break;
    }
  }
  if (!foundRunning && tailActive) {
    headline = pickPersonaActionLine(actor, "thinking", `${seed}:${count}`);
  }

  const isActive = runningCount > 0 || tailActive;
  const mascotMode = isGeminiActor(actor)
    ? isActive
      ? "gemini-active"
      : "gemini-idle"
    : "default";

  return {
    count,
    unit,
    headline,
    statuses,
    isActive,
    mascotMode,
  };
}

export function extractReasoningPreview(text: string): {
  excerpt: string;
  paragraphs: string[];
} {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const firstRaw = paragraphs[0] ?? "";
  const cleaned = firstRaw
    .replace(/^#+\s*/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
  return { excerpt, paragraphs };
}

/**
 * Aggregates all file edits, creations, writes, and deletions inside a StepTrail
 * into one review-ready entry per touched file. When a file has multiple full-text
 * edits (`v0 -> v1 -> v2`), computes the clean net diff (`v0 -> v2`).
 */
export function buildTrailFileChanges(entries: readonly StepTrailEntry[]): TrailFileChange[] {
  interface Accumulator {
    filePath: string;
    editCount: number;
    wasCreated: boolean;
    wasDeleted: boolean;
    firstOldText?: string;
    hasFirstOld: boolean;
    lastNewText?: string;
    unifiedChunks: string[];
  }

  const byPath = new Map<string, Accumulator>();

  for (const entry of entries) {
    if (entry.kind !== "lumen-tool-call") continue;
    const rawName = typeof entry.data.name === "string" ? entry.data.name.trim().toLowerCase() : "";
    const detail = asRecord(entry.data.detail) ?? {};
    const detailType = typeof detail.type === "string" ? detail.type.toLowerCase() : "";
    const isEdit = detailType === "edit" || rawName === "edit" || rawName === "edit_file";
    const isWrite = detailType === "write" || rawName === "write" || rawName === "write_file";
    if (!isEdit && !isWrite) continue;

    const status = normalizeStatus(typeof entry.data.status === "string" ? entry.data.status : "completed");
    if (status === "failed" || status === "canceled") continue;

    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path);
    if (!filePath) continue;

    let acc = byPath.get(filePath);
    if (!acc) {
      acc = {
        filePath,
        editCount: 0,
        wasCreated: false,
        wasDeleted: false,
        hasFirstOld: false,
        unifiedChunks: [],
      };
      byPath.set(filePath, acc);
    }
    acc.editCount += 1;

    if (isWrite) {
      const content = asString(detail.content) ?? asString(inputRec.content);
      const isOverwrite = inputRec.Overwrite === true;
      if (acc.editCount === 1 && !isOverwrite) {
        acc.wasCreated = true;
      }
      if (content !== undefined) {
        acc.lastNewText = content;
        acc.wasDeleted = false;
      }
      continue;
    }

    const rawUnified = asString(detail.unifiedDiff) ?? asString(detail.diff);
    const oldStr = asString(detail.oldString);
    const newStr = asString(detail.newString);

    if (!rawUnified && !oldStr && newStr) {
      if (acc.editCount === 1) acc.wasCreated = true;
      acc.lastNewText = newStr;
      acc.wasDeleted = false;
      continue;
    }

    if (!rawUnified && oldStr && detail.newString === "") {
      if (!acc.hasFirstOld) {
        acc.firstOldText = oldStr;
        acc.hasFirstOld = true;
      }
      acc.lastNewText = "";
      acc.wasDeleted = true;
      continue;
    }

    if (oldStr !== undefined || newStr !== undefined) {
      if (!acc.hasFirstOld && oldStr !== undefined) {
        acc.firstOldText = oldStr;
        acc.hasFirstOld = true;
      }
      if (newStr !== undefined) {
        acc.lastNewText = newStr;
        acc.wasDeleted = false;
      }
    }
    if (rawUnified) {
      acc.unifiedChunks.push(rawUnified);
    }
  }

  const results: TrailFileChange[] = [];
  for (const acc of byPath.values()) {
    const { basename, subpath } = splitPathForDisplay(acc.filePath);
    const language = languageFromPath(acc.filePath);

    if (acc.wasCreated && !acc.wasDeleted && acc.lastNewText !== undefined) {
      const lineCount = countNonEmptyLines(acc.lastNewText);
      results.push({
        filePath: acc.filePath,
        basename,
        subpath,
        kind: "create",
        editCount: acc.editCount,
        language,
        isNewFile: true,
        fileBadge: lineCount > 0 ? `new · ${lineCount} ${lineCount === 1 ? "line" : "lines"}` : "new",
        code: acc.lastNewText,
      });
      continue;
    }

    if (acc.hasFirstOld && acc.lastNewText !== undefined) {
      const computed = computeLineDiff(acc.firstOldText ?? "", acc.lastNewText);
      results.push({
        filePath: acc.filePath,
        basename,
        subpath,
        kind: acc.wasDeleted ? "delete" : "edit",
        editCount: acc.editCount,
        language,
        diff: computed.unifiedText || undefined,
        diffLines: computed.lines.length > 0 ? computed.lines : undefined,
        diffAdded: computed.added,
        diffRemoved: computed.removed,
      });
      continue;
    }

    if (acc.unifiedChunks.length > 0) {
      const combined = acc.unifiedChunks.join("\n");
      const parsed = parseUnifiedDiffToStructured(combined);
      results.push({
        filePath: acc.filePath,
        basename,
        subpath,
        kind: "edit",
        editCount: acc.editCount,
        language,
        diff: parsed.unifiedText,
        diffLines: parsed.lines.length > 0 ? parsed.lines : undefined,
        diffAdded: parsed.added,
        diffRemoved: parsed.removed,
      });
      continue;
    }

    if (acc.lastNewText !== undefined) {
      const lineCount = countNonEmptyLines(acc.lastNewText);
      results.push({
        filePath: acc.filePath,
        basename,
        subpath,
        kind: "write",
        editCount: acc.editCount,
        language,
        fileBadge: lineCount > 0 ? `${lineCount} ${lineCount === 1 ? "line" : "lines"}` : undefined,
        code: acc.lastNewText,
      });
    }
  }

  return results;
}

const NOTABLE_DURATION_MS = 3000;

/**
 * Only surfaces notable durations (>= 3s) on individual tool rows so trivial
 * millisecond timings don't add visual clutter.
 */
export function formatDuration(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < NOTABLE_DURATION_MS) {
    return undefined;
  }
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export interface StepTrailTiming {
  startedAtMs?: number;
  durationMs?: number;
}

/**
 * Computes overall wall-clock / tool elapsed timing for a StepTrail group.
 * Uses earliest entry timestamp to exact sealed `endedAt` (when provided by projection)
 * or latest finish timestamp, falling back to summed `detail.durationMs`.
 */
export function computeStepTrailTiming(
  entries: readonly StepTrailEntry[],
  endedAt?: number,
): StepTrailTiming {
  let minStart = Infinity;
  let maxEnd = 0;
  let sumToolDurationMs = 0;

  for (const entry of entries) {
    const detail = asRecord(entry.data.detail);
    const shellFallbackDur =
      asString(detail?.type)?.toLowerCase() === "shell"
        ? (parseShellOutputEnvelope(asString(detail?.output)).durationMs ?? 0)
        : 0;
    const dur =
      typeof detail?.durationMs === "number" && Number.isFinite(detail.durationMs) && detail.durationMs > 0
        ? detail.durationMs
        : typeof detail?.durationSeconds === "number" &&
            Number.isFinite(detail.durationSeconds) &&
            detail.durationSeconds > 0
          ? detail.durationSeconds * 1000
          : shellFallbackDur;
    sumToolDurationMs += dur;

    const ts = typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp) && entry.timestamp > 0
      ? entry.timestamp
      : 0;
    if (ts > 0) {
      if (ts < minStart) minStart = ts;
      const end = ts + dur;
      if (end > maxEnd) maxEnd = end;
    }
  }

  if (typeof endedAt === "number" && Number.isFinite(endedAt) && endedAt > maxEnd) {
    maxEnd = endedAt;
  }

  const startedAtMs = minStart !== Infinity ? minStart : undefined;
  const wallSpan = startedAtMs !== undefined && maxEnd >= startedAtMs ? maxEnd - startedAtMs : 0;
  const total = Math.max(wallSpan, sumToolDurationMs);
  return {
    startedAtMs,
    durationMs: total >= 1000 ? total : undefined,
  };
}

/** Formats StepTrail overall elapsed duration cleanly (`4.2s`, `28s`, `1m 14s`). */
export function formatStepTrailDuration(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 1000) {
    return undefined;
  }
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
