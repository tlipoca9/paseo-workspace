import { isGeminiActor } from "./mascot-assets.ts";
import { normalizeToolActionKind, pickPersonaActionLine } from "./persona-copy.ts";

export interface LiveToolCallPayload {
  name: string;
  status: string;
  detail?: Record<string, unknown>;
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
  filePath?: string;
  lineRangeLabel?: string;
  startLine?: number;
  command?: string;
  commandExtraLines?: number;
  cwd?: string;
  exitCode?: number | null;
  code?: string;
  language?: string;
  diff?: string;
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
  kind: "running" | "thinking" | "failed" | "canceled";
  count: number;
}

export interface StepTrailPresentation {
  count: number;
  unit: "step" | "steps" | "tool call" | "tool calls";
  categories: string;
  headline: string;
  statuses: StepTrailStatusBadge[];
  isActive: boolean;
  mascotMode: "gemini-active" | "gemini-idle" | "default";
}

const TOOL_LABELS: Record<string, [string, string]> = {
  bash: ["command", "commands"],
  shell: ["command", "commands"],
  git: ["Git call", "Git calls"],
  read: ["file read", "files read"],
  write: ["file written", "files written"],
  edit: ["edit", "edits"],
  search: ["search", "searches"],
  fetch: ["fetch", "fetches"],
  mcp: ["MCP call", "MCP calls"],
  task: ["agent task", "agent tasks"],
  worktree: ["setup", "setups"],
  plan: ["plan", "plans"],
  reasoning: ["thought", "thoughts"],
};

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
  const lines: string[] = [];
  if (oldStr) {
    for (const line of oldStr.replace(/\r?\n$/, "").split("\n")) {
      lines.push(`-${line}`);
    }
  }
  if (newStr) {
    for (const line of newStr.replace(/\r?\n$/, "").split("\n")) {
      lines.push(`+${line}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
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

export function normalizeToolCall(data: LiveToolCallPayload): NormalizedToolCall {
  const rawName = (data.name || "").trim();
  const lowerName = rawName.toLowerCase();
  const detail = asRecord(data.detail) ?? {};
  const detailType = typeof detail.type === "string" ? detail.type.toLowerCase() : "";
  const status = normalizeStatus(data.status);
  const error = asString(data.error) ?? undefined;
  const durationMs = typeof detail.durationMs === "number" ? detail.durationMs : undefined;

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
    const isGit = /^\s*git(?:\.exe)?(?:\s|$)/i.test(command) || lowerName === "git";
    const cmdLines = command
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const firstLine = cmdLines[0] ?? (isGit ? "git" : "command");
    const output = asString(detail.output) ?? extractTextFromOutput(detail.output);
    const exitCode =
      typeof detail.exitCode === "number" || detail.exitCode === null
        ? (detail.exitCode as number | null)
        : undefined;
    const commandExtraLines = cmdLines.length > 1 ? cmdLines.length - 1 : 0;
    const hasExpandableBody = Boolean(
      output?.trim() ||
        error ||
        commandExtraLines > 0 ||
        firstLine.length > 64 ||
        status === "failed" ||
        status === "running",
    );
    return {
      category: isGit ? "git" : "shell",
      verb: isGit ? "Git" : "Shell",
      target: `$ ${firstLine}`,
      status,
      durationMs,
      command,
      commandExtraLines,
      cwd: asString(detail.cwd),
      exitCode,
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

  // Edit
  if (detailType === "edit" || lowerName === "edit" || lowerName === "edit_file") {
    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path) ?? "";
    const { basename, subpath } = filePath ? splitPathForDisplay(filePath) : { basename: "file" };
    const diff =
      asString(detail.unifiedDiff) ??
      asString(detail.diff) ??
      buildUnifiedDiffFromStrings(asString(detail.oldString), asString(detail.newString));
    const stats = diff ? countDiffChanges(diff) : undefined;
    return {
      category: "edit",
      verb: "Edit",
      target: basename,
      subpath,
      status,
      durationMs,
      filePath: filePath || undefined,
      diff,
      diffAdded: stats?.added,
      diffRemoved: stats?.removed,
      language: languageFromPath(filePath),
      error,
      hasExpandableBody: Boolean(diff || error),
    };
  }

  // Write
  if (detailType === "write" || lowerName === "write" || lowerName === "write_file") {
    const inputRec = asRecord(detail.input) ?? {};
    const filePath =
      asString(detail.filePath) ?? asString(inputRec.filePath) ?? asString(inputRec.path) ?? "";
    const { basename, subpath } = filePath ? splitPathForDisplay(filePath) : { basename: "file" };
    const code = asString(detail.content) ?? asString(inputRec.content);
    return {
      category: "write",
      verb: "Write",
      target: basename,
      subpath,
      status,
      durationMs,
      filePath: filePath || undefined,
      code,
      startLine: 1,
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
  if (detailType === "sub_agent" || lowerName === "task" || lowerName === "invoke_subagent") {
    const inputRec = asRecord(detail.input) ?? {};
    const subAgentType = asString(detail.subAgentType) ?? asString(inputRec.TypeName);
    const description =
      asString(detail.description) ?? asString(inputRec.Role) ?? asString(inputRec.Prompt);
    const actions = Array.isArray(detail.actions)
      ? detail.actions.flatMap((entry): SubagentActionItem[] => {
          const rec = asRecord(entry);
          const toolName = asString(rec?.toolName);
          if (!toolName) return [];
          return [{ toolName, summary: asString(rec?.summary) }];
        })
      : undefined;
    const output = asString(detail.log) ?? extractTextFromOutput(detail.output);
    const target = description || subAgentType || "Subagent";
    return {
      category: "task",
      verb: subAgentType && subAgentType !== target ? `Agent · ${subAgentType}` : "Agent",
      target,
      status,
      durationMs,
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
  if (detailType === "plan") {
    const text = asString(detail.text) ?? "";
    const firstLine =
      text
        .split("\n")
        .map((l) => l.replace(/^#+\s*/, "").trim())
        .find(Boolean) ?? "Execution plan";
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
  const isMcp = lowerName.startsWith("mcp__") || lowerName.startsWith("mcp_");
  const inputRec = asRecord(detail.input) ?? asRecord(detail.arguments) ?? asRecord(detail.args);
  const { rows: paramRows, rawJson: rawInputJson } = inputRec
    ? extractParamRows(inputRec)
    : { rows: [] };
  const rawOutput = detail.output ?? detail.result;
  let output = extractTextFromOutput(rawOutput);
  if (!output && rawOutput !== undefined && rawOutput !== null && rawOutput !== "") {
    try {
      output = JSON.stringify(rawOutput, null, 2);
    } catch {
      output = String(rawOutput);
    }
  }

  if (isMcp) {
    const { server, tool } = formatMcpName(rawName);
    return {
      category: "mcp",
      verb: `MCP · ${server}`,
      target: tool,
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

  return {
    category: "other",
    verb: "Tool",
    target: rawName || "tool",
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
  const name = typeof entry.data.name === "string" ? entry.data.name.toLowerCase() : "";
  const detail = asRecord(entry.data.detail);
  const detailType = typeof detail?.type === "string" ? detail.type.toLowerCase() : "";
  const input = asRecord(detail?.input);
  const command = asString(detail?.command) ?? asString(input?.command) ?? "";
  if (detailType === "shell" || name === "bash" || name === "shell" || name === "run_command") {
    return /^\s*git(?:\.exe)?(?:\s|$)/i.test(command) ? "git" : "shell";
  }
  if (detailType === "read" || name === "read" || name === "read_file") return "read";
  if (detailType === "edit" || name === "edit" || name === "edit_file") return "edit";
  if (detailType === "write" || name === "write" || name === "write_file") return "write";
  if (detailType === "search" || name === "grep" || name === "glob" || name === "search_web") {
    return "search";
  }
  if (detailType === "fetch" || name === "fetch" || name === "web_fetch") return "fetch";
  if (detailType === "sub_agent" || name === "task" || name === "invoke_subagent") return "task";
  if (detailType === "worktree_setup") return "worktree";
  if (detailType === "plan") return "plan";
  if (name.startsWith("mcp__") || name.startsWith("mcp_")) return "mcp";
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

  const counts = new Map<string, { count: number; plural: string }>();
  let runningCount = 0;
  let failedCount = 0;
  let canceledCount = 0;

  for (const entry of entries) {
    const [singular, plural] = TOOL_LABELS[entry.toolKind] ?? [entry.toolKind, entry.toolKind];
    const bucket = counts.get(singular) ?? { count: 0, plural };
    bucket.count += 1;
    counts.set(singular, bucket);
    if (isActiveStatus(entry.status)) runningCount += 1;
    else if (entry.status === "failed") failedCount += 1;
    else if (entry.status === "canceled") canceledCount += 1;
  }

  const categories = [...counts]
    .map(([singular, { count: c, plural }]) => `${c} ${c === 1 ? singular : plural}`)
    .join(" · ");

  const tailActive = isTail && agentRunning;
  const statuses: StepTrailStatusBadge[] = [];
  if (runningCount > 0) statuses.push({ kind: "running", count: runningCount });
  else if (tailActive) statuses.push({ kind: "thinking", count: 1 });
  if (failedCount > 0) statuses.push({ kind: "failed", count: failedCount });
  if (canceledCount > 0) statuses.push({ kind: "canceled", count: canceledCount });

  let headline = `${actor} 的行动记录`;
  let foundRunning = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (!isActiveStatus(entry.status)) continue;
    const action = normalizeToolActionKind(entry.toolKind);
    headline = pickPersonaActionLine(actor, action, `${seed}:${i}`);
    foundRunning = true;
    break;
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
    categories,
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

export function formatDuration(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
