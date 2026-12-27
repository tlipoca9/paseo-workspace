import type { BgTaskSnapshot, BgTaskStatus } from "../shared/contracts.ts";

// Matches OSC, CSI, and 2-byte ANSI escape sequences common in CLI tool output.
const ANSI_ESCAPE_RE =
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

export function formatCommandPreview(command: string): {
  firstLine: string;
  extraLines: number;
  totalLines: number;
} {
  const lines = command
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { firstLine: command.trim(), extraLines: 0, totalLines: 1 };
  }
  // Prefer the first non-comment line when a script starts with #!/bin/sh or comments.
  const meaningful = lines.find((line) => !line.startsWith("#")) ?? lines[0]!;
  return {
    firstLine: meaningful,
    extraLines: Math.max(0, lines.length - 1),
    totalLines: lines.length,
  };
}

export function shortPath(cwd: string): string {
  const trimmed = cwd.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

// Capture delimiters so odd segments are literal matches, with their original casing.
export function logPattern(query: string) {
  const value = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return value ? new RegExp(`(${value})`, "iu") : null;
}

export function filterLogLines(rawText: string, query: string) {
  const clean = stripAnsi(rawText);
  const all = clean ? clean.replace(/\n$/, "").split("\n") : [];
  const pattern = logPattern(query);
  const lines = all.flatMap((text, i) =>
    pattern && !pattern.test(text) ? [] : [{ lineNo: i + 1, text }]);
  return { lines, pattern, totalLines: all.length, matchedCount: lines.length, filtering: !!pattern };
}

export function isIssueStatus(status: BgTaskStatus): boolean {
  return status === "failed" || status === "timed_out" || status === "interrupted";
}

export const SPLIT_LAYOUT_MIN_WIDTH = 620;

export function isSplitLayoutWidth(width: number): boolean {
  return Number.isFinite(width) && width >= SPLIT_LAYOUT_MIN_WIDTH;
}

export const RECENT_ATTENTION_WINDOW_MS = 30 * 60 * 1000;

export type WorkspaceActivityIndicatorState = {
  readonly tone: "attention";
  readonly count: number;
};

type ActivityTaskInput = Pick<BgTaskSnapshot, "status" | "exitCode" | "startedAt" | "endedAt">;

function isFailedOrNonZero(task: ActivityTaskInput): boolean {
  if (task.status === "running") return false;
  return isIssueStatus(task.status) || (task.exitCode !== null && task.exitCode !== 0);
}

function isRecentTask(task: ActivityTaskInput, nowMs: number): boolean {
  const ts = Date.parse(task.endedAt ?? task.startedAt);
  if (Number.isNaN(ts)) return true;
  return nowMs - ts <= RECENT_ATTENTION_WINDOW_MS;
}

/**
 * Client-only workspace drawer hint derivation:
 * - Live `"running"` tasks are published server-side via `server.activities`.
 * - Client indicators surface only recency-decayed (30m) failed/non-zero tasks.
 */
export function resolveWorkspaceActivityIndicator(
  tasks: readonly ActivityTaskInput[],
  nowMs: number = Date.now(),
): WorkspaceActivityIndicatorState | null {
  if (tasks.length === 0) return null;
  const recentIssueCount = tasks.filter(
    (task) => isFailedOrNonZero(task) && isRecentTask(task, nowMs),
  ).length;
  if (recentIssueCount > 0) {
    return { tone: "attention", count: recentIssueCount };
  }
  return null;
}

export function collectWorkspaceActivityIndicators(
  tasks: readonly Pick<BgTaskSnapshot, "workspaceId" | "status" | "exitCode" | "startedAt" | "endedAt">[],
  nowMs: number = Date.now(),
): Map<string, WorkspaceActivityIndicatorState> {
  const groups = new Map<string, ActivityTaskInput[]>();
  for (const task of tasks) {
    if (!task.workspaceId) continue;
    const group = groups.get(task.workspaceId) ?? [];
    group.push(task);
    groups.set(task.workspaceId, group);
  }
  const desired = new Map<string, WorkspaceActivityIndicatorState>();
  for (const [id, group] of groups) {
    const state = resolveWorkspaceActivityIndicator(group, nowMs);
    if (state) desired.set(id, state);
  }
  return desired;
}
