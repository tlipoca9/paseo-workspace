import {
  extractDevelRevShortHash,
  extractGoPseudoVersionShortHash,
  type DashboardHostEntry,
  type HostDisplayStatus,
  type JobStatus,
  type RemoteDashboardSnapshot,
  type RemoteJobSnapshot,
  type ToolchainInfo,
} from "../shared/contracts.ts";

export type HostFilter = "all" | "busy" | "issues";
export type JobFilter = "all" | "active" | "failed";

export interface FleetSummary {
  totalHosts: number;
  onlineHosts: number;
  probingHosts: number;
  offlineHosts: number;
  occupiedHosts: number;
  runningJobs: number;
  queuedJobs: number;
  quarantinedCount: number;
  totalCpus: number;
  totalMemBytes: number;
  totalSlots: number;
  usedSlots: number;
}

export interface SidebarBadgeState {
  count: number;
  tone: "accent" | "warning";
}

export interface ToolchainChip {
  name: string;
  shortVersion: string;
  title: string;
}

const TOOLCHAIN_PRIORITY = [
  "go",
  "golangci-lint",
  "kroos",
  "rossi",
  "task",
  "cargo",
  "rustc",
  "git",
  "node",
  "python3",
  "docker",
  "make",
  "gcc",
  "clang",
  "cmake",
  "protoc",
  "buf",
  "npm",
];

export function extractShortVersion(name: string, rawVersion: string): string {
  const trimmed = rawVersion.trim();
  if (!trimmed) return "";
  if (name === "go") {
    const m = trimmed.match(/\bgo(\d+\.\d+(?:\.\d+)?)/);
    if (m) return m[1]!;
  }
  const pseudoHash = extractGoPseudoVersionShortHash(trimmed);
  if (pseudoHash) return pseudoHash;
  const develRev = extractDevelRevShortHash(trimmed);
  if (develRev) return develRev;
  const semver = trimmed.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/);
  if (semver) return semver[1]!;
  return trimmed.length > 18 ? `${trimmed.slice(0, 17)}…` : trimmed;
}

export const DEFAULT_JOBS_PANE_RATIO = 0.34;
export const MIN_SPLIT_RATIO = 0.18;
export const MAX_SPLIT_RATIO = 0.78;
export const MIN_HOSTS_PANE_PX = 180;
export const MIN_JOBS_PANE_PX = 160;
export const SPLITTER_HEIGHT_PX = 12;

export function sortToolchains(toolchains: readonly ToolchainInfo[]): ToolchainInfo[] {
  const rank = (name: string): number => {
    const idx = TOOLCHAIN_PRIORITY.indexOf(name);
    return idx === -1 ? TOOLCHAIN_PRIORITY.length : idx;
  };
  return [...toolchains].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

export function formatToolchainChips(
  toolchains: readonly ToolchainInfo[],
  maxCount = 5,
): { visible: ToolchainChip[]; hiddenCount: number } {
  const sorted = sortToolchains(toolchains);
  const chips: ToolchainChip[] = sorted.map((tc) => ({
    name: tc.name,
    shortVersion: extractShortVersion(tc.name, tc.version),
    title: tc.version ? `${tc.name} (${tc.path})\n${tc.version}` : `${tc.name} (${tc.path})`,
  }));
  return {
    visible: chips.slice(0, maxCount),
    hiddenCount: Math.max(0, chips.length - maxCount),
  };
}

const SHELL_PREAMBLE_LINE_RE =
  /^set(?:\s+(?:-[a-zA-Z]*o\s+[a-zA-Z0-9_-]+|-[a-zA-Z]+|\+[a-zA-Z]+))+$/;

export function formatCommandPreview(command: string): { firstLine: string; extraLines: number } {
  const lines = command
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const fallback = command.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const meaningful = lines.find((l) => !SHELL_PREAMBLE_LINE_RE.test(l));
  const firstLine = meaningful ?? lines[0] ?? fallback;
  const extraLines = Math.max(0, lines.length - 1);
  return { firstLine, extraLines };
}

export function formatJobNameTag(name: string, command: string): string | null {
  const trimmedName = name.trim();
  if (!trimmedName) return null;
  const trimmedCmd = command.trim();
  if (trimmedCmd.startsWith(trimmedName) || trimmedName === formatCommandPreview(command).firstLine) {
    return null;
  }
  return trimmedName;
}

export function computeCpuUsedPct(
  machine: { cpus: number; cpuUsedCores?: number | null } | null,
): number | null {
  if (
    !machine ||
    !Number.isFinite(machine.cpus) ||
    machine.cpus <= 0 ||
    machine.cpuUsedCores === null ||
    machine.cpuUsedCores === undefined ||
    !Number.isFinite(machine.cpuUsedCores)
  ) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((machine.cpuUsedCores / machine.cpus) * 100)));
}

export function computeMemoryUsedPct(
  machine: { memoryTotalBytes: number; memoryFreeBytes: number } | null,
): number | null {
  if (!machine || !Number.isFinite(machine.memoryTotalBytes) || machine.memoryTotalBytes <= 0) {
    return null;
  }
  const used = Math.max(0, machine.memoryTotalBytes - Math.max(0, machine.memoryFreeBytes));
  return Math.min(100, Math.max(0, Math.round((used / machine.memoryTotalBytes) * 100)));
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_JOBS_PANE_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

export function clampJobsPaneHeight(desiredPx: number, containerHeightPx: number): number {
  if (!Number.isFinite(containerHeightPx) || containerHeightPx <= 0) {
    return MIN_JOBS_PANE_PX;
  }
  const maxJobsPx = Math.max(
    MIN_JOBS_PANE_PX,
    containerHeightPx - MIN_HOSTS_PANE_PX - SPLITTER_HEIGHT_PX,
  );
  const safeDesired = Number.isFinite(desiredPx) ? desiredPx : containerHeightPx * DEFAULT_JOBS_PANE_RATIO;
  return Math.min(maxJobsPx, Math.max(MIN_JOBS_PANE_PX, Math.round(safeDesired)));
}

export function computeSplitRatioFromDelta(
  startHeightPx: number,
  deltaYUpPx: number,
  containerHeightPx: number,
): number {
  if (!Number.isFinite(containerHeightPx) || containerHeightPx <= 0) {
    return DEFAULT_JOBS_PANE_RATIO;
  }
  const nextHeight = clampJobsPaneHeight(startHeightPx + deltaYUpPx, containerHeightPx);
  return clampSplitRatio(nextHeight / containerHeightPx);
}

export function summarizeFleet(snapshot: RemoteDashboardSnapshot | null): FleetSummary {
  if (!snapshot) {
    return {
      totalHosts: 0,
      onlineHosts: 0,
      probingHosts: 0,
      offlineHosts: 0,
      occupiedHosts: 0,
      runningJobs: 0,
      queuedJobs: 0,
      quarantinedCount: 0,
      totalCpus: 0,
      totalMemBytes: 0,
      totalSlots: 0,
      usedSlots: 0,
    };
  }
  let onlineHosts = 0;
  let probingHosts = 0;
  let offlineHosts = 0;
  let occupiedHosts = 0;
  let totalCpus = 0;
  let totalMemBytes = 0;
  let totalSlots = 0;
  let usedSlots = 0;
  for (const host of snapshot.hosts) {
    if (host.status === "online") onlineHosts += 1;
    else if (host.status === "probing") probingHosts += 1;
    else offlineHosts += 1;

    if (host.capacity.runningCount > 0 || host.capacity.queuedCount > 0) {
      occupiedHosts += 1;
    }
    if (host.machine) {
      totalCpus += host.machine.cpus;
      totalMemBytes += host.machine.memoryTotalBytes;
    }
    totalSlots += host.capacity.maxConcurrency;
    usedSlots += host.capacity.runningCount;
  }
  const runningJobs = snapshot.activeJobs.filter(
    (j) => j.status === "syncing" || j.status === "running",
  ).length;
  const queuedJobs = snapshot.activeJobs.filter((j) => j.status === "queued").length;

  return {
    totalHosts: snapshot.hosts.length,
    onlineHosts,
    probingHosts,
    offlineHosts,
    occupiedHosts,
    runningJobs,
    queuedJobs,
    quarantinedCount: snapshot.quarantined.length,
    totalCpus,
    totalMemBytes,
    totalSlots,
    usedSlots,
  };
}

export function getSidebarBadge(snapshot: RemoteDashboardSnapshot | null): SidebarBadgeState | null {
  if (!snapshot) return null;
  const activeCount = snapshot.activeJobs.length;
  const quarantinedCount = snapshot.quarantined.length;
  if (quarantinedCount > 0) {
    return { count: activeCount > 0 ? activeCount : quarantinedCount, tone: "warning" };
  }
  if (activeCount > 0) {
    return { count: activeCount, tone: "accent" };
  }
  return null;
}

export function isHostIssue(host: DashboardHostEntry): boolean {
  return (
    host.quarantinedResources.length > 0 ||
    host.status === "offline" ||
    host.status === "auth_failed" ||
    host.status === "timeout"
  );
}

export function filterHosts(
  hosts: readonly DashboardHostEntry[],
  filter: HostFilter,
): DashboardHostEntry[] {
  const matched = hosts.filter((host) => {
    if (filter === "busy") return host.capacity.runningCount > 0 || host.capacity.queuedCount > 0;
    if (filter === "issues") return isHostIssue(host);
    return true;
  });
  // Sort occupied hosts first, then issues, then online idle, preserving stable host name order
  return [...matched].sort((a, b) => {
    const score = (h: DashboardHostEntry) => {
      if (h.capacity.runningCount > 0 || h.capacity.queuedCount > 0) return 0;
      if (isHostIssue(h)) return 1;
      if (h.status === "online") return 2;
      return 3;
    };
    const diff = score(a) - score(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
}

export function isActiveJobStatus(status: JobStatus): boolean {
  return status === "queued" || status === "syncing" || status === "running";
}

export function isFailedJobStatus(status: JobStatus): boolean {
  return status === "failed" || status === "timed_out";
}

export function filterJobs(
  activeJobs: readonly RemoteJobSnapshot[],
  historyJobs: readonly RemoteJobSnapshot[],
  filter: JobFilter,
  query: string,
  agentTitleById?: ReadonlyMap<string, string>,
): RemoteJobSnapshot[] {
  const combined = [...activeJobs, ...historyJobs];
  const needle = query.trim().toLowerCase();
  return combined.filter((job) => {
    if (filter === "active" && !isActiveJobStatus(job.status)) return false;
    if (filter === "failed" && !isFailedJobStatus(job.status)) return false;
    if (!needle) return true;
    const liveTitle = job.owner.agentId ? agentTitleById?.get(job.owner.agentId) ?? "" : "";
    const haystack = [
      job.hostName,
      job.name,
      job.command,
      job.repoName ?? "",
      job.cwd ?? "",
      job.owner.agentTitle ?? "",
      job.owner.agentId ?? "",
      liveTitle,
      job.error ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function computeJobDurationMs(
  job: Pick<RemoteJobSnapshot, "status" | "enqueuedAt" | "startedAt" | "finishedAt">,
  nowMs: number,
): number {
  const startIso = job.startedAt ?? job.enqueuedAt;
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return 0;
  const endMs = job.finishedAt ? Date.parse(job.finishedAt) : nowMs;
  if (!Number.isFinite(endMs)) return 0;
  return Math.max(0, endMs - startMs);
}

export function hostStatusLabel(status: HostDisplayStatus): string {
  switch (status) {
    case "online":
      return "在线";
    case "probing":
      return "探测中";
    case "auth_failed":
      return "鉴权失败";
    case "timeout":
      return "连接超时";
    case "offline":
      return "离线";
  }
}

export function jobStatusLabel(status: JobStatus, queuePosition?: number | null): string {
  switch (status) {
    case "queued":
      return queuePosition ? `排队 #${queuePosition}` : "排队中";
    case "syncing":
      return "同步中";
    case "running":
      return "执行中";
    case "succeeded":
      return "成功";
    case "failed":
      return "失败";
    case "timed_out":
      return "超时";
    case "canceled":
      return "已终止";
  }
}

export function shortAgentFallback(agentId: string | null, agentTitle: string | null): string {
  if (agentTitle && agentTitle.trim()) return agentTitle.trim();
  if (!agentId) return "未知 Agent";
  return agentId.length > 10 ? `Agent ${agentId.slice(0, 8)}` : agentId;
}

// Matches OSC, CSI, and 2-byte ANSI escape sequences common in CLI tool output.
const ANSI_ESCAPE_RE =
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

/**
 * Resolve standalone `\r` terminal progress overwrites line-by-line by keeping the latest
 * non-empty frame on each line (so `10%\r50%\r100%` displays as `100%`, and `done\r` stays `done`).
 */
export function resolveCarriageReturns(text: string): string {
  if (!text || !text.includes("\r")) return text;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes("\r")) continue;
    const frames = line.split("\r");
    let resolved = "";
    for (let j = frames.length - 1; j >= 0; j--) {
      if (frames[j]!.length > 0) {
        resolved = frames[j]!;
        break;
      }
    }
    lines[i] = resolved;
  }
  return lines.join("\n");
}

export function normalizeLogText(raw: string): string {
  return resolveCarriageReturns(stripAnsi(raw));
}

export function shouldAllowCommandExpand(command: string): boolean {
  const trimmed = command.trim();
  return trimmed.includes("\n") || trimmed.length > 80;
}

export type PrettyJsonPref = "auto" | "pretty" | "raw";
export type LogLineTone = "error" | "warn" | null;

export interface PreparedLogLine {
  num: number;
  text: string;
  tone: LogLineTone;
}

export interface PreparedLogView {
  isEmpty: boolean;
  canPrettyJson: boolean;
  isPrettyJson: boolean;
  copyText: string;
  lines: PreparedLogLine[];
  totalLines: number;
  matchedLines: number;
  pattern: RegExp | null;
  hasFilter: boolean;
}

const MAX_PRETTY_JSON_INPUT_CHARS = 131_072;
const MAX_PRETTY_JSON_OUTPUT_CHARS = 327_680;
const MAX_PRETTY_JSON_LINES = 64;
const MAX_SEARCH_QUERY_CHARS = 256;

const ERROR_LINE_RE =
  /^\s*(?:---\s*FAIL:|FAIL(?:\s|$)|panic:|fatal error:|ERROR(?:\s|:|$)|make:\s*\*\*\*|error\[E\d+\]:|Error:)/;
const JSON_ERROR_LINE_RE = /^\s*"(?:ok":\s*false|kind":\s*"test_failure"|level":\s*"error")/;
const WARN_LINE_RE = /^\s*(?:WARN(?:ING)?(?:\s|:|$)|level=warning\b)/;

export function classifyLogLineTone(text: string): LogLineTone {
  if (!text) return null;
  if (ERROR_LINE_RE.test(text) || JSON_ERROR_LINE_RE.test(text)) return "error";
  if (WARN_LINE_RE.test(text)) return "warn";
  return null;
}

export function createLogSearchPattern(query: string): RegExp | null {
  const trimmed = query.trim().slice(0, MAX_SEARCH_QUERY_CHARS);
  if (!trimmed) return null;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(${escaped})`, "iu");
}

export function splitLogHighlightSegments(
  text: string,
  pattern: RegExp | null,
  maxMarks = 40,
): Array<{ text: string; match: boolean }> {
  if (!pattern || !text) return [{ text, match: false }];
  const re = new RegExp(pattern.source, "giu");
  const segments: Array<{ text: string; match: boolean }> = [];
  let lastIndex = 0;
  let marks = 0;
  let match: RegExpExecArray | null;
  while (marks < maxMarks && (match = re.exec(text)) !== null) {
    if (match[0].length === 0) break;
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), match: false });
    }
    segments.push({ text: match[0], match: true });
    lastIndex = match.index + match[0].length;
    marks += 1;
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false });
  }
  return segments.length > 0 ? segments : [{ text, match: false }];
}

/**
 * Lossless RFC 8259 JSON pretty-printer: validates via `JSON.parse` then reformats tokens directly
 * from source text so 64-bit integers (`9007199254740993`), huge exponents (`1e400`), and duplicate
 * object keys are never silently altered or dropped.
 */
function prettyPrintJsonLossless(src: string, maxOutChars: number): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(src);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;

  const out: string[] = [];
  let outLen = 0;
  let depth = 0;
  let i = 0;
  const n = src.length;

  const push = (piece: string): boolean => {
    outLen += piece.length;
    if (outLen > maxOutChars) return false;
    out.push(piece);
    return true;
  };

  const skipWs = () => {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
      else break;
    }
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const ch = src[i]!;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        const c = src[i]!;
        if (c === "\\") {
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      if (!push(src.slice(start, i))) return null;
    } else if (ch === "{" || ch === "[") {
      const closeCh = ch === "{" ? "}" : "]";
      i += 1;
      skipWs();
      if (i < n && src[i] === closeCh) {
        i += 1;
        if (!push(ch + closeCh)) return null;
      } else {
        depth += 1;
        if (!push(`${ch}\n${"  ".repeat(depth)}`)) return null;
      }
    } else if (ch === "}" || ch === "]") {
      i += 1;
      depth = Math.max(0, depth - 1);
      if (!push(`\n${"  ".repeat(depth)}${ch}`)) return null;
    } else if (ch === ":") {
      i += 1;
      if (!push(": ")) return null;
    } else if (ch === ",") {
      i += 1;
      if (!push(`,\n${"  ".repeat(depth)}`)) return null;
    } else {
      const start = i;
      while (i < n) {
        const c = src[i]!;
        if (
          c === "," ||
          c === "}" ||
          c === "]" ||
          c === ":" ||
          c === " " ||
          c === "\t" ||
          c === "\n" ||
          c === "\r"
        ) {
          break;
        }
        i += 1;
      }
      if (!push(src.slice(start, i))) return null;
    }
  }
  return out.join("");
}

export function formatPrettyJsonLines(normalized: string): {
  canPrettyJson: boolean;
  formatted: string;
} {
  if (!normalized || normalized.length > MAX_PRETTY_JSON_INPUT_CHARS) {
    return { canPrettyJson: false, formatted: normalized };
  }
  const split = normalized.split("\n");
  if (split.length > 1 && split[split.length - 1] === "") split.pop();

  const outLines: string[] = [];
  let formattedCount = 0;
  let outChars = 0;

  for (const line of split) {
    const trimmed = line.trim();
    const looksJson =
      trimmed.length >= 2 &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")));
    if (looksJson && formattedCount < MAX_PRETTY_JSON_LINES) {
      const remainingBudget = MAX_PRETTY_JSON_OUTPUT_CHARS - outChars - 1;
      if (remainingBudget > 0) {
        const pretty = prettyPrintJsonLossless(trimmed, remainingBudget);
        if (pretty !== null && pretty !== trimmed) {
          outChars += pretty.length + 1;
          formattedCount += 1;
          for (const pl of pretty.split("\n")) outLines.push(pl);
          continue;
        }
      }
    }
    outChars += line.length + 1;
    if (outChars > MAX_PRETTY_JSON_OUTPUT_CHARS) {
      return { canPrettyJson: false, formatted: normalized };
    }
    outLines.push(line);
  }

  if (formattedCount === 0) {
    return { canPrettyJson: false, formatted: normalized };
  }

  // Trim blank padding lines around formatted JSON documents (including legacy pre-marker newlines).
  let start = 0;
  while (start < outLines.length && outLines[start]!.trim() === "") start += 1;
  let end = outLines.length;
  while (end > start && outLines[end - 1]!.trim() === "") end -= 1;

  return {
    canPrettyJson: true,
    formatted: outLines.slice(start, end).join("\n"),
  };
}

export function prepareLogView(input: {
  raw: string;
  offset: number;
  truncated?: boolean;
  query: string;
  prettyJsonPref: PrettyJsonPref;
}): PreparedLogView {
  const normalized = normalizeLogText(input.raw);
  const pattern = createLogSearchPattern(input.query);
  const hasFilter = pattern !== null;

  if (
    normalized.length === 0 ||
    (input.offset === 0 && !input.truncated && normalized.trim().length === 0)
  ) {
    return {
      isEmpty: true,
      canPrettyJson: false,
      isPrettyJson: false,
      copyText: "",
      lines: [],
      totalLines: 0,
      matchedLines: 0,
      pattern,
      hasFilter,
    };
  }

  const pretty = formatPrettyJsonLines(normalized);
  const isPrettyJson = pretty.canPrettyJson && input.prettyJsonPref !== "raw";
  const displayText = isPrettyJson ? pretty.formatted : normalized;

  const split = displayText.split("\n");
  if (split.length > 1 && split[split.length - 1] === "") split.pop();

  const lines: PreparedLogLine[] = [];
  for (let i = 0; i < split.length; i++) {
    const text = split[i]!;
    if (pattern && !pattern.test(text)) continue;
    lines.push({
      num: i + 1,
      text,
      tone: classifyLogLineTone(text),
    });
  }

  return {
    isEmpty: false,
    canPrettyJson: pretty.canPrettyJson,
    isPrettyJson,
    copyText: displayText,
    lines,
    totalLines: split.length,
    matchedLines: lines.length,
    pattern,
    hasFilter,
  };
}

export interface AgentComposerPillJobItem {
  jobId: string;
  hostName: string;
  name: string;
  status: JobStatus;
  waitingNotify: boolean;
}

export interface AgentComposerPillSpec {
  key: string;
  workspaceId: string;
  agentId: string;
  label: string;
  title: string;
  waitingNotifyCount: number;
  jobs: AgentComposerPillJobItem[];
  signature: string;
}

function formatHostListSummary(hostNames: readonly string[]): string {
  const unique: string[] = [];
  for (const name of hostNames) {
    if (!unique.includes(name)) unique.push(name);
  }
  if (unique.length <= 2) return unique.join(", ");
  return `${unique[0]}, ${unique[1]} +${unique.length - 2}`;
}

export function collectAgentComposerPills(
  activeJobs: readonly RemoteJobSnapshot[],
): Map<string, AgentComposerPillSpec> {
  const grouped = new Map<
    string,
    { workspaceId: string; agentId: string; jobs: AgentComposerPillJobItem[] }
  >();

  for (const job of activeJobs) {
    if (!isActiveJobStatus(job.status)) continue;
    const agentId = job.owner.agentId?.trim();
    const workspaceId = job.owner.workspaceId?.trim();
    if (!agentId || !workspaceId) continue;

    const key = `${workspaceId}:${agentId}`;
    let group = grouped.get(key);
    if (!group) {
      group = { workspaceId, agentId, jobs: [] };
      grouped.set(key, group);
    }
    const shortName = job.name.trim() || formatCommandPreview(job.command).firstLine || job.jobId;
    group.jobs.push({
      jobId: job.jobId,
      hostName: job.hostName,
      name: shortName.length > 36 ? `${shortName.slice(0, 35)}…` : shortName,
      status: job.status,
      waitingNotify: job.notifyOnCompletion && job.waitMode === "background",
    });
  }

  const result = new Map<string, AgentComposerPillSpec>();
  for (const [key, group] of grouped) {
    const waitingNotifyCount = group.jobs.filter((j) => j.waitingNotify).length;
    const hostSummary = formatHostListSummary(group.jobs.map((j) => j.hostName));
    const count = group.jobs.length;
    const label =
      waitingNotifyCount > 0
        ? count === 1
          ? `等待远端完成 · ${hostSummary}`
          : `等待 ${count} 个远端任务 · ${hostSummary}`
        : count === 1
          ? `远端任务运行中 · ${hostSummary}`
          : `${count} 个远端任务运行中 · ${hostSummary}`;
    const title = group.jobs
      .map((j) => `${j.hostName} · ${j.name} (${jobStatusLabel(j.status)})`)
      .join("\n");
    const signature = JSON.stringify({
      label,
      jobs: group.jobs.map((j) => [j.jobId, j.hostName, j.name, j.status, j.waitingNotify]),
    });
    result.set(key, {
      key,
      workspaceId: group.workspaceId,
      agentId: group.agentId,
      label,
      title,
      waitingNotifyCount,
      jobs: group.jobs,
      signature,
    });
  }
  return result;
}

export function filterLogLines(raw: string, query: string): {
  lines: Array<{ num: number; text: string }>;
  totalLines: number;
  hasFilter: boolean;
} {
  const clean = normalizeLogText(raw);
  if (!clean) return { lines: [], totalLines: 0, hasFilter: Boolean(query.trim()) };
  const split = clean.split("\n");
  if (split.length > 1 && split[split.length - 1] === "") split.pop();
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return {
      lines: split.map((text, idx) => ({ num: idx + 1, text })),
      totalLines: split.length,
      hasFilter: false,
    };
  }
  const matched: Array<{ num: number; text: string }> = [];
  for (let i = 0; i < split.length; i++) {
    const text = split[i]!;
    if (text.toLowerCase().includes(needle)) {
      matched.push({ num: i + 1, text });
    }
  }
  return { lines: matched, totalLines: split.length, hasFilter: true };
}
