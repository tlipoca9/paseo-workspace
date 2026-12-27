import {
  computeLineDiff,
  countLineDiffChanges,
  countUnifiedDiffChanges,
  parseUnifiedDiffToStructured,
  type StructuredDiffLine,
} from "./diff.ts";
import { isGeminiActor } from "./mascot-assets.ts";
import { normalizeToolActionKind, pickPersonaActionLine } from "./persona-copy.ts";
import { parseShellOutputEnvelope } from "./shell-output.ts";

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
  searchFiles?: string[];
  webResults?: { title: string; url: string }[];
  searchCountLabel?: string;
  url?: string;
  httpStatusLabel?: string;
  subagentActions?: { toolName: string; summary?: string }[];
  worktreeCommands?: { command: string; status: string; exitCode?: number; log?: string; durationMs?: number }[];
  paramRows?: { key: string; value: string }[];
  rawInputJson?: string;
  agentNotification?: {
    title: string;
    eventLabel?: string;
    body: string;
    failed: boolean;
  };
  hasExpandableBody: boolean;
  canDiagnose: boolean;
}
export interface StepTrailEntrySummary {
  id: string;
  sourceId: string;
  kind: "lumen-tool-call" | "lumen-reasoning";
  toolKind: string;
  status: string;
}

type Fields = Record<string, unknown>;
type Summary = Omit<NormalizedToolCall, "status" | "hasExpandableBody" | "canDiagnose">;
type ToolCategory = "shell" | "git" | "read" | "edit" | "write" | "search" | "fetch"
  | "task" | "worktree" | "plan" | "status" | "mcp" | "other";

const record = (v: unknown): Fields | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Fields : undefined;
const records = (v: unknown): Fields[] => Array.isArray(v) ? v.filter((x): x is Fields => !!record(x)) : [];
const str = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && !!v);
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s;
const count = (n: number | undefined, unit: string) =>
  n ? `${n} ${unit}${n === 1 ? "" : unit === "match" ? "es" : "s"}` : "";

function outputText(value: unknown) {
  const obj = record(value);
  return str(value, obj?.stdout, obj?.text, obj?.output,
    records(obj?.content).map(block => str(block.text)).filter(Boolean).join("\n"));
}

function statusOf(value: string): NormalizedToolCall["status"] {
  const status = value.trim().toLowerCase();
  if (/^(running|executing|pending|queued|started|in[-_]progress)$/.test(status)) return "running";
  if (/^(failed|error)$/.test(status)) return "failed";
  return /^cancell?ed$/.test(status) ? "canceled" : "completed";
}

export function isGroupableToolCall({ name, status, agentMessage }: {
  name: string; status: string; agentMessage?: unknown;
}) {
  return !agentMessage && !/^agent_message$/i.test(name.trim()) &&
    !(statusOf(status) === "running" && /^(codex_retry|antigravity_quota_wait)$/i.test(name.trim()));
}

export function splitPathForDisplay(path: string) {
  const parts = path.split(/[/\\]/).filter(Boolean);
  const basename = parts.pop() || path;
  const parent = parts.slice(-2).join("/");
  return { basename, ...(parent && { subpath: parts.length > 2 ? "…/" + parent : parent }) };
}

const languages = new Map(Object.entries({
  ts: "typescript", tsx: "typescript", cts: "typescript", mts: "typescript", js: "javascript",
  mjs: "javascript", cjs: "javascript", jsx: "javascript", py: "python", rs: "rust", go: "go",
  sh: "bash", bash: "bash", zsh: "bash", json: "json", jsonc: "json", yml: "yaml", yaml: "yaml",
  md: "markdown", css: "css", html: "html", sql: "sql", toml: "toml",
}));

function fileInfo(filePath: string) {
  const { basename, subpath } = splitPathForDisplay(filePath);
  const ext = basename.toLowerCase().split(/[?#:]/)[0]!.split(".").pop()!;
  const language = /^dockerfile(\.|$)/i.test(basename) ? "bash" : languages.get(ext);
  return { filePath, target: basename || "file", subpath, language };
}

export function formatShellDisplayCommand(command: string) {
  const cd = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;)\s*([\s\S]+)$/.exec(command);
  if (!cd) return { display: command };
  return { display: cd[4]!.trim(), cdHint: splitPathForDisplay(cd[1] ?? cd[2] ?? cd[3]!).basename };
}

export function detectPositiveShellOutcome(command: string, output = "", exitCode?: number | null) {
  if (exitCode || /(?:^|\n)\s*[ℹ#]\s*fail\s+[1-9]|\b[1-9]\d* failed\b|^FAIL\b/m.test(output)) return;
  const passed = output.match(/(?:^|\n)\s*[ℹ#]\s*pass\s+(\d+)/)?.[1]
    ?? output.match(/\bTests\s+(\d+)\s+passed\b/)?.[1]
    ?? output.match(/test result:\s*ok\.\s*(\d+) passed; 0 failed/i)?.[1]
    ?? (/\bpytest\b/.test(command) ? output.match(/(\d+) passed\b/)?.[1] : undefined);
  if (Number(passed) > 0) return `${passed} passed`;
  if (/\bgo\s+test\b/.test(command) && /^(ok\s+\S+|PASS\b)/m.test(output)) return "passed";
  if (/\bpaseo plugin reload\b/.test(command) && /Plugin ready|running\s+yes/i.test(output)) return "reloaded";
  if (exitCode === 0 && /\btsc\b.*--noemit|\btypecheck\b|\bnpm run check\b/i.test(command)
      && !/error TS\d+:/i.test(output)) return "typecheck ok";
}

function mcpIdentity(name: string, type: string, input: Fields, title: string) {
  const { providerIdentifier, toolName, args, ...rest } = input;
  if (typeof providerIdentifier === "string" && typeof toolName === "string") {
    return { server: providerIdentifier, tool: toolName, params: record(args) ?? rest };
  }
  const prefixed = /^mcp__(.+?)__(.+)$|^mcp_([^_]+)_(.+)$/i.exec(name);
  if (prefixed) return { server: prefixed[1] ?? prefixed[3]!,
    tool: (prefixed[2] ?? prefixed[4]!).replaceAll("__", " / "), params: input };
  const dot = /^(?:unknown|other|)$/.test(type) && !/\.(tsx?|jsx?|[mc]js|json|md|py|go|rs|sh|ya?ml|toml|sql|css|html|txt)$/i.test(name)
    && /^([a-z][\w-]*)\.([\w.-]+)$/i.exec(name);
  const pending = /^other$/i.test(name) && !/^(watching|task|fetch|search|reflect):/i.test(title)
    && /^([\w.-]+):\s+([\w.:/-]+)$/.exec(title);
  const match = dot || pending;
  if (match) return { server: match[1]!, tool: match[2]!, params: input };
}

function context(data: LiveToolCallPayload) {
  const detail = record(data.detail) ?? {};
  const input = record(detail.input) ?? record(detail.arguments) ?? record(detail.args) ?? {};
  const type = str(detail.type)?.toLowerCase() ?? "";
  const title = str(data.metadata?.title)?.trim() ?? "";
  const name = data.name.trim();
  const key = name.toLowerCase();
  const alias = str(input._toolName)?.toLowerCase();
  const filePath = str(detail.filePath, detail.path, input.filePath, input.file_path, input.path, input.TargetFile) ?? "";
  const mcp = mcpIdentity(name, type, input, title);
  return { data, detail, input, type, title, name, key, alias, filePath, mcp, status: statusOf(data.status) };
}
type Context = ReturnType<typeof context>;

function shellCommand({ detail, input }: Context) {
  return str(detail.command, input.command, input.CommandLine, input.cmd) ?? "";
}

function isGit(c: Context, display: string) {
  return c.key === "git" || /^\s*git(?:\.exe)?(?:\s|$)/i.test(display);
}

function shell(c: Context): Summary {
  const command = shellCommand(c);
  const { display, cdHint } = formatShellDisplayCommand(command);
  const git = isGit(c, display);
  const [first, ...rest] = display.split("\n").map(s => s.trim()).filter(Boolean);
  const parsed = parseShellOutputEnvelope(outputText(c.detail.output));
  const exitCode = number(c.detail.exitCode) ?? parsed.exitCode;
  return {
    ...parsed, command, exitCode, category: git ? "git" : "shell", verb: git ? "Git" : "Shell",
    target: "$ " + (first ?? (git ? "git" : "command")), subpath: cdHint,
    commandExtraLines: rest.length, cwd: str(c.detail.cwd, c.input.cwd), language: "bash",
    positiveOutcome: c.status === "completed" ? detectPositiveShellOutcome(command, parsed.output, exitCode) : undefined,
  };
}

function read({ detail, input, filePath }: Context): Summary {
  const offset = number(detail.offset ?? input.offset);
  const limit = number(detail.limit ?? input.limit);
  const range = limit == null ? "+" : "–" + ((offset ?? 1) + Math.max(limit - 1, 0));
  return {
    ...fileInfo(filePath), category: "read", verb: "Read", startLine: offset ?? 1,
    lineRangeLabel: offset == null ? undefined : "L" + offset + range,
    code: str(detail.content, outputText(detail.output)),
  };
}

function fileEdit({ detail, input, filePath }: Context, write: boolean) {
  const old = detail.oldString ?? input.oldString ?? input.old_string;
  const next = write ? detail.content ?? input.content ?? input.CodeContent
    : detail.newString ?? input.newString ?? input.new_string;
  const before = typeof old === "string" ? old : undefined;
  const after = typeof next === "string" ? next : undefined;
  const patch = str(detail.unifiedDiff, detail.diff, input.diff);
  // Raw string replacement arguments describe snippets, even when one side is empty.
  const snapshot = !patch && (write || detail.oldString != null || detail.newString != null);
  const created = write ? input.Overwrite !== true && input.overwrite !== true : snapshot && !before && !!after;
  const deleted = !write && snapshot && !!before && after === "";
  return { filePath, before, after, patch, created, deleted, write, snapshot };
}
type FileEdit = ReturnType<typeof fileEdit>;

function describeEdit(edit: FileEdit, headerOnly = false): Summary {
  const { filePath, before, after, patch, created, deleted, write } = edit;
  const file = fileInfo(filePath);
  if (created || write) {
    const lines = after ? after.replace(/\n$/, "").split("\n").length : 0;
    return { ...file, category: "write", verb: created ? "Create" : "Write", code: after,
      isNewFile: created, fileBadge: [created && "new", count(lines, "line")].filter(Boolean).join(" · ") };
  }
  if (headerOnly) {
    const counts = patch
      ? countUnifiedDiffChanges(patch)
      : before !== undefined && after !== undefined
        ? countLineDiffChanges(before, after)
        : undefined;
    const hasDiff = Boolean(patch || (counts && (counts.added > 0 || counts.removed > 0)));
    return {
      ...file,
      category: "edit",
      verb: deleted ? "Delete" : "Edit",
      diff: hasDiff ? "\u0000" : undefined,
      diffAdded: counts?.added,
      diffRemoved: counts?.removed,
    };
  }
  const diff = patch ? parseUnifiedDiffToStructured(patch)
    : before !== undefined && after !== undefined ? computeLineDiff(before, after) : undefined;
  return { ...file, category: "edit", verb: deleted ? "Delete" : "Edit",
    diff: diff?.unifiedText || undefined, diffLines: diff?.lines, diffAdded: diff?.added, diffRemoved: diff?.removed };
}

function search({ detail, input, name }: Context): Summary {
  const tool = (str(detail.toolName) ?? name).toLowerCase();
  const verb = tool === "grep" ? "Grep" : tool === "glob" ? "Glob" : /web/.test(tool) ? "Web" : "Search";
  const searchFiles = Array.isArray(detail.filePaths)
    ? detail.filePaths.filter((p): p is string => typeof p === "string") : [];
  const webResults = records(detail.webResults).flatMap(({ title, url }) =>
    typeof title === "string" && typeof url === "string" ? [{ title, url }] : []);
  const files = count(number(detail.numFiles) ?? searchFiles.length, "file");
  const matches = count(number(detail.numMatches), "match");
  return { category: "search", verb, target: str(detail.query, input.query, input.pattern, name) ?? verb,
    searchFiles, webResults, output: str(detail.content, outputText(detail.output)),
    searchCountLabel: [files, matches].filter(Boolean).join(" · ") || count(webResults.length, "result") };
}

function fetchSummary({ detail, input }: Context): Summary {
  const url = str(detail.url, input.url);
  let target = url ?? "URL";
  try {
    const parsed = new URL(target);
    target = parsed.hostname + (parsed.pathname === "/" ? "" : parsed.pathname);
  } catch { /* Keep incomplete URLs visible while streaming. */ }
  return { category: "fetch", verb: "Fetch", target: clip(target, 64), url,
    httpStatusLabel: [number(detail.code), str(detail.codeText)].filter(Boolean).join(" "),
    output: str(detail.result, outputText(detail.output)) };
}


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notification({ data, detail, status }: Context): Summary {
  const sender = record(data.agentMessage?.sender);
  const event = str(data.agentMessage?.event) ?? "finished";
  const isMessage = event === "message";
  const eventLabel = isMessage
    ? undefined
    : event === "finished"
      ? "Finished"
      : event === "errored"
        ? "Errored"
        : event === "permission-required"
          ? "Needs permission"
          : event === "closed"
            ? "Closed"
            : event;
  const text = str(detail.text, data.agentMessage?.text) ?? "";
  const body = (/<agent-response>([\s\S]*?)<\/agent-response>/i.exec(text)?.[1] ?? text).trim();
  const firstLine = body.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  const senderTitle = str(sender?.title);
  const senderId = str(sender?.id);
  const isBareUuid = Boolean(!senderTitle && senderId && UUID_RE.test(senderId));

  let target: string;
  let subpath: string | undefined;
  if (senderTitle) {
    target = senderTitle;
    if (isMessage && firstLine && firstLine !== senderTitle) {
      subpath = clip(firstLine, 80);
    }
  } else if (isBareUuid && firstLine) {
    target = clip(firstLine, 96);
    subpath = senderId!.slice(0, 8);
  } else {
    target = str(senderId, firstLine) ?? (isMessage ? "Agent message" : "Subagent notification");
  }

  return {
    category: "task",
    verb: isMessage ? "Agent · Message" : "Agent",
    target,
    ...(subpath ? { subpath } : {}),
    agentNotification: {
      title: target,
      ...(eventLabel ? { eventLabel } : {}),
      body,
      failed: event === "errored" || status === "failed",
    },
  };
}

function task({ detail, input, title }: Context): Summary {
  const role = str(detail.subAgentType, input.subagentType, input.subAgentType, input.TypeName);
  const prompt = str(input.prompt, input.Prompt);
  const target = str(detail.description, input.description, /^task:\s*(.*)/i.exec(title)?.[1],
    input.Role, prompt, role) ?? "Subagent";
  return { category: "task", verb: role && role !== target ? `Agent · ${role}` : "Agent", target,
    durationMs: number(record(detail.output)?.durationMs),
    output: str(detail.log, outputText(detail.output), prompt !== target && prompt),
    subagentActions: records(detail.actions).flatMap(({ toolName, summary }) =>
      typeof toolName === "string" ? [{ toolName, summary: str(summary) }] : []) };
}

function worktree({ detail }: Context): Summary {
  return { category: "worktree", verb: "Setup", target: str(detail.branchName) ?? "worktree",
    output: str(detail.log), worktreeCommands: records(detail.commands).flatMap(row =>
      typeof row.command === "string" ? [{ command: row.command, status: str(row.status) ?? "completed",
        exitCode: number(row.exitCode), log: str(row.log), durationMs: number(row.durationMs) }] : []) };
}

function plan({ detail, input, title }: Context): Summary {
  const output = str(detail.text, input.plan);
  const target = str(input.name, /^create plan:\s*(.*)/i.exec(title)?.[1],
    output?.trim().split("\n")[0]?.replace(/^#+\s*/, "")) ?? "Execution plan";
  return { category: "plan", verb: "Plan", target, output };
}

const SHORT_STATUS_VERB_MAX = 24;

function plainText({ detail, name }: Context): Summary {
  const label = str(detail.label)?.trim();
  const text = str(detail.text)?.trim();
  const shortLabel =
    label && !label.includes("\n") && label.length <= SHORT_STATUS_VERB_MAX ? label : undefined;
  if (shortLabel) {
    const firstLine = str(text?.split(/\r?\n/).find(line => line.trim()));
    const target = firstLine ?? str(name) ?? "Status update";
    return {
      category: "status",
      verb: shortLabel,
      target,
      output: text && text !== target ? text : undefined,
    };
  }
  const source = label ?? text;
  const firstLine = str(source?.split(/\r?\n/).find(line => line.trim()));
  const target = firstLine ?? str(name) ?? "Status update";
  const outputParts = [
    label && (label !== target || label.length > 100) ? label : undefined,
    text && text !== label && text !== target ? text : undefined,
  ].filter(Boolean);
  return {
    category: "status",
    verb: "Status",
    target,
    output: outputParts.length ? outputParts.join("\n\n") : undefined,
  };
}

const hintKeys = [
  "file_path", "filePath", "path", "query", "search", "pattern", "url", "title", "name", "id",
  "agentId", "agent_id", "provider", "model", "merge_request_iid", "merge_request_id", "iid",
  "project_id", "projectId", "ref", "ref_name", "sha", "command", "initialPrompt", "prompt",
];

function hint(input: Fields) {
  for (const key of [...hintKeys, ...Object.keys(input)]) {
    if (key.startsWith("_") || /^(limit|per_?page|page|offset|since_?hours|timeoutMs|timeout)$/i.test(key)) continue;
    const value = input[key];
    if (typeof value === "number") return (/iid$/i.test(key) ? "#" : "") + value;
    if (typeof value !== "string" || !value.trim()) continue;
    const clean = value.trim().replace(/\s+/g, " ");
    const parts = clean.split(/[/\\]/).filter(Boolean);
    if (/^(file_?)?path$/i.test(key) && clean.length > 44 && parts.length > 2) return "…/" + parts.slice(-2).join("/");
    return clip(clean, 48);
  }
}

function parameters({ input, mcp, detail }: Context) {
  const { _toolName, ...args } = input;
  const params = mcp?.params ?? args;
  const entries = Object.entries(params).filter(([, v]) => v != null && v !== "");
  const rows = entries.flatMap(([key, v]) => {
    const value = Array.isArray(v) && v.every(x => ["number", "string"].includes(typeof x))
      ? v.join(", ") : typeof v !== "object" ? String(v) : "";
    return value && value.length <= 140 && !value.includes("\n") ? [{ key, value }] : [];
  });
  const complex = entries.length > rows.length || rows.length > 8;
  const result = detail.output ?? detail.result;
  return { paramRows: complex ? rows.slice(0, 6) : rows,
    rawInputJson: complex ? JSON.stringify(params, null, 2) : undefined,
    output: outputText(result) ?? (result != null && result !== "" ? JSON.stringify(result, null, 2) : undefined) };
}

function other(c: Context): Summary {
  const { name, key, title, input, alias, mcp } = c;
  const base = parameters(c);
  if (mcp) return { ...base, category: "mcp", verb: "MCP · " + mcp.server, target: mcp.tool, subpath: hint(mcp.params) };
  if (key === "update_steps" || alias === "updatetodos" || key === "updatetodos") {
    const items = records(input.todos ?? input.steps);
    const done = items.filter(x => /^(done|completed)$/i.test(str(x.status) ?? "")).length;
    const active = items.find(x => /^(in_progress|running)$/i.test(str(x.status) ?? "")) ?? items[0];
    const lead = str(active?.title, active?.content);
    const tag = done ? `${done}/${items.length}` : count(items.length, "item");
    return { ...base, category: "other", verb: key === "update_steps" ? "Steps" : "Todos",
      target: lead ? `${lead} (${tag})` : tag || title.replace(/^update todos:\s*/i, "") || name };
  }
  const label = (!key || key === "other") ? str(title, input._toolName) : undefined;
  const match = label?.match(/^([a-z][\w -]{1,18}):\s+(.+)$/i);
  return { ...base, category: "other", verb: match?.[1] ?? "Tool",
    target: str(match?.[2], label, name) ?? "tool", subpath: label ? undefined : hint(input) };
}

// Use the same rules for collapsed trail summaries and expanded cards.
type Rule = { kind: ToolCategory; describe: (c: Context, headerOnly?: boolean) => Summary };
const rules: Record<string, Rule> = {
  shell: { kind: "shell", describe: shell },
  read: { kind: "read", describe: read },
  edit: { kind: "edit", describe: (c, headerOnly) => describeEdit(fileEdit(c, false), headerOnly) },
  write: { kind: "write", describe: (c, headerOnly) => describeEdit(fileEdit(c, true), headerOnly) },
  search: { kind: "search", describe: search },
  fetch: { kind: "fetch", describe: fetchSummary },
  sub_agent: { kind: "task", describe: task },
  worktree_setup: { kind: "worktree", describe: worktree },
  plan: { kind: "plan", describe: plan },
  plain_text: { kind: "status", describe: plainText },
};
const aliases = new Map(Object.entries({
  bash: "shell", run_command: "shell", exec: "shell", exec_command: "shell", git: "shell",
  read_file: "read", edit_file: "edit", write_file: "write", grep: "search", glob: "search",
  search_web: "search", web_search: "search", web_fetch: "fetch", task: "sub_agent",
  subagent: "sub_agent", invoke_subagent: "sub_agent", createplan: "plan",
}));

function resolveRule({ data, type, key, alias, title, mcp }: Context): Rule {
  if (key === "agent_message" || data.agentMessage) return { kind: "task", describe: notification };
  if (Object.hasOwn(rules, type)) return rules[type]!;
  if (mcp) return { kind: "mcp", describe: other };
  const titled = key === "other" && (/^task:/i.test(title) ? "task" : /^create plan\b/i.test(title) && "plan");
  const name = titled || (key === "other" && alias) || key;
  const family = aliases.get(name) ?? name;
  return Object.hasOwn(rules, family) ? rules[family]! : { kind: "other", describe: other };
}

function duration(detail: Fields) {
  return number(detail.durationMs) || (number(detail.durationSeconds) ?? 0) * 1000 || undefined;
}

const normalizedFullCache = new WeakMap<LiveToolCallPayload, NormalizedToolCall>();
const normalizedHeaderCache = new WeakMap<LiveToolCallPayload, NormalizedToolCall>();
const toolPayloadCache = new WeakMap<Fields, LiveToolCallPayload>();
const reasoningPayloadCache = new WeakMap<Fields, LiveReasoningPayload>();
const trailSummaryCache = new WeakMap<StepTrailEntry, StepTrailEntrySummary & { edit?: FileEdit }>();

export function normalizeToolCall(
  data: LiveToolCallPayload,
  options?: { headerOnly?: boolean },
): NormalizedToolCall {
  const headerOnly = options?.headerOnly === true;
  if (headerOnly) {
    const fullCached = normalizedFullCache.get(data);
    if (fullCached) return fullCached;
  }
  const cache = headerOnly ? normalizedHeaderCache : normalizedFullCache;
  const cached = cache.get(data);
  if (cached) return cached;
  const c = context(data);
  const tool = resolveRule(c).describe(c, headerOnly);
  const error = str(data.error);
  const canDiagnose = c.status === "failed" || !!tool.exitCode || !!tool.agentNotification?.failed;
  const hasExpandableBody = Boolean(error || canDiagnose || tool.output || tool.code || tool.diff ||
    tool.agentNotification?.body || tool.searchFiles?.length || tool.webResults?.length || tool.url ||
    tool.subagentActions?.length || tool.worktreeCommands?.length || tool.paramRows?.length || tool.rawInputJson ||
    tool.truncatedFilePath || tool.commandExtraLines || (tool.command &&
      (tool.subpath || tool.command.length > 64 || c.status === "running")));
  const normalized: NormalizedToolCall = {
    ...tool,
    ...(headerOnly && tool.diff === "\u0000" ? { diff: undefined } : {}),
    error,
    status: c.status,
    durationMs: duration(c.detail) ?? tool.durationMs,
    canDiagnose,
    hasExpandableBody,
  };
  cache.set(data, normalized);
  return normalized;
}

export function toolPayload(data: Fields): LiveToolCallPayload {
  const cached = toolPayloadCache.get(data);
  if (cached) return cached;
  const payload: LiveToolCallPayload = {
    name: str(data.name) ?? "",
    status: str(data.status) ?? "completed",
    detail: record(data.detail),
    metadata: record(data.metadata),
    agentMessage: record(data.agentMessage),
    error: str(data.error),
  };
  toolPayloadCache.set(data, payload);
  return payload;
}

export function reasoningPayload(data: Fields): LiveReasoningPayload {
  const cached = reasoningPayloadCache.get(data);
  if (cached) return cached;
  const payload: LiveReasoningPayload = {
    text: typeof data.text === "string" ? data.text : "",
    phase: typeof data.phase === "string" ? data.phase : undefined,
  };
  reasoningPayloadCache.set(data, payload);
  return payload;
}

export function summarizeTrailEntry(entry: StepTrailEntry): StepTrailEntrySummary & { edit?: FileEdit } {
  const cached = trailSummaryCache.get(entry);
  if (cached) return cached;
  const { id, sourceId, data } = entry;
  let result: StepTrailEntrySummary & { edit?: FileEdit };
  if (entry.kind === "lumen-reasoning") {
    result = { id, sourceId, kind: entry.kind, toolKind: "reasoning",
      status: data.phase === "streaming" ? "running" : "completed" };
  } else {
    const c = context(toolPayload(data));
    const { kind } = resolveRule(c);
    const git = kind === "shell" && isGit(c, formatShellDisplayCommand(shellCommand(c)).display);
    const changed = (kind === "edit" || kind === "write") && c.filePath && c.status !== "failed" && c.status !== "canceled";
    result = { id, sourceId, kind: "lumen-tool-call", toolKind: git ? "git" : kind, status: c.status,
      edit: changed ? fileEdit(c, kind === "write") : undefined };
  }
  trailSummaryCache.set(entry, result);
  return result;
}

export function groupFileEdits(entries: readonly ReturnType<typeof summarizeTrailEntry>[]) {
  const files = new Map<string, FileEdit[]>();
  for (const { edit } of entries) {
    if (!edit) continue;
    const changes = files.get(edit.filePath) ?? [];
    changes.push(edit);
    files.set(edit.filePath, changes);
  }
  return files;
}

function netEdit(edits: FileEdit[]): FileEdit {
  const first = edits[0]!, last = edits.at(-1)!;
  if (edits.length === 1) return first;
  // Collapse only proven snapshot chains. Independent replacement snippets
  // belong to different parts of the file and must retain their own hunks.
  const continuous = edits.every((edit, i) => {
    if (!edit.snapshot) return false;
    if (!i) return true;
    const previous = edits[i - 1]!;
    return edit.write || (edit.created && previous.deleted) ||
      (edit.before !== undefined && previous.after === edit.before);
  });
  if (continuous && last.after !== undefined && (first.created || first.before !== undefined || first.write)) {
    const before = first.created ? "" : first.before;
    return { ...last, before, patch: undefined, created: first.created && !last.deleted,
      write: before === undefined && !last.deleted };
  }
  // A full replacement supersedes any earlier hunks without a known baseline.
  const replacement = edits.findLastIndex(edit => edit.write && edit.after !== undefined);
  if (replacement > 0) return netEdit(edits.slice(replacement));
  const chunks = edits.map(edit => {
    if (edit.patch) return edit.patch;
    const before = edit.created ? "" : edit.before;
    if (before === undefined || edit.after === undefined) return;
    return computeLineDiff(before, edit.after).unifiedText;
  });
  return { ...last, created: false, write: false, patch: chunks.filter(Boolean).join("\n") || undefined };
}

export function buildTrailFileChanges(files: ReturnType<typeof groupFileEdits>) {
  return Array.from(files, ([filePath, edits]) => {
    const summary = describeEdit(netEdit(edits));
    return { ...summary, filePath, basename: summary.target, kind: summary.verb.toLowerCase(), editCount: edits.length };
  });
}

export function buildStepTrailPresentation({ entries, actor, isTail, agentRunning, seed }: {
  entries: readonly StepTrailEntrySummary[]; actor: string; isTail: boolean; agentRunning: boolean; seed: string;
}) {
  const count = entries.length;
  const unit = (entries.some(e => e.kind === "lumen-reasoning") ? "step" : "tool call") + (count === 1 ? "" : "s");
  const running = agentRunning ? entries.filter(e => e.status === "running").length : 0;
  const canceled = entries.filter(e => e.status === "canceled").length;
  const isActive = running > 0 || (agentRunning && isTail);
  const statuses = [];
  if (running) statuses.push({ kind: "running", count: running });
  else if (isActive) statuses.push({ kind: "thinking", count: 1 });
  if (canceled) statuses.push({ kind: "canceled", count: canceled });
  const index = running ? entries.findLastIndex(e => e.status === "running") : count;
  const action = running ? normalizeToolActionKind(entries[index]!.toolKind) : "thinking";
  const headline = isActive ? pickPersonaActionLine(actor, action, `${seed}:${index}`) : `${actor} 的行动记录`;
  const mascotMode = isGeminiActor(actor) ? isActive ? "gemini-active" : "gemini-idle" : "default";
  return { count, unit, headline, statuses, isActive, mascotMode } as const;
}

export function extractReasoningPreview(text: string) {
  const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const clean = (paragraphs[0] ?? "").replace(/^#+\s*/, "").replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
  return { excerpt: clip(clean, 240), paragraphs };
}

export function computeStepTrailTiming(entries: readonly StepTrailEntry[], endedAt?: number) {
  let start = Infinity, end = number(endedAt) ?? 0, sum = 0;
  for (const { data, timestamp } of entries) {
    const detail = record(data.detail) ?? {};
    const shell = str(detail.type)?.toLowerCase() === "shell";
    const ms = duration(detail) ?? (shell ? parseShellOutputEnvelope(str(detail.output)).durationMs : 0) ?? 0;
    sum += ms;
    if (timestamp > 0 && Number.isFinite(timestamp)) {
      start = Math.min(timestamp, start);
      end = Math.max(end, timestamp + ms);
    }
  }
  const total = Math.max(sum, end - start);
  return { startedAtMs: Number.isFinite(start) ? start : undefined, durationMs: total >= 1000 ? total : undefined };
}

export function formatDuration(ms?: number, trail = false) {
  if (ms == null || !Number.isFinite(ms) || ms < (trail ? 1000 : 3000)) return;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return (trail && ms >= 10000 ? seconds : (ms / 1000).toFixed(1)) + "s";
  return Math.floor(seconds / 60) + "m" + (seconds % 60 ? ` ${seconds % 60}s` : "");
}

export const formatStepTrailDuration = (ms?: number) => formatDuration(ms, true);

const RAIL_HALF_CYCLE_STEPS = 6;

function pingPongWave(u: number): number {
  const m = ((u % 2) + 2) % 2;
  return m <= 1 ? m : 2 - m;
}

export function railSpectrumColor(t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  if (clamped <= 0.5) {
    const pct = Math.round((clamped / 0.5) * 100);
    return `color-mix(in srgb, var(--lumen-glow) ${pct}%, var(--paseo-status-info))`;
  }
  const pct = Math.round(((clamped - 0.5) / 0.5) * 100);
  return `color-mix(in srgb, var(--lumen-lilac) ${pct}%, var(--lumen-glow))`;
}

/**
 * Returns seamless spectrum positions for the connector leaving step `index`.
 * Short trails (<= 7 steps) span blue->lavender->lilac once; longer trails
 * ping-pong symmetrically every 6 steps so folding always lands on a node.
 */
export function computeRailSegmentStops(index: number, total: number) {
  if (total < 2 || index < 0 || index >= total - 1) return undefined;
  const halfSpan = Math.min(total - 1, RAIL_HALF_CYCLE_STEPS);
  const u0 = index / halfSpan;
  const u1 = (index + 1) / halfSpan;
  const from = pingPongWave(u0);
  const mid = pingPongWave((u0 + u1) / 2);
  const to = pingPongWave(u1);
  return {
    from,
    mid,
    to,
    fromColor: railSpectrumColor(from),
    midColor: railSpectrumColor(mid),
    toColor: railSpectrumColor(to),
  };
}
