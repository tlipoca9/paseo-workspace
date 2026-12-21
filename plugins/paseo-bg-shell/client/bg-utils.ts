import type { BgTaskSnapshot, BgTaskStatus } from "../shared/contracts.ts";

// Matches OSC, CSI, and 2-byte ANSI escape sequences common in CLI tool output.
const ANSI_ESCAPE_RE =
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) {
    return `${min}m ${String(remSec).padStart(2, "0")}s`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${String(remMin).padStart(2, "0")}m`;
}

export function liveDurationMs(task: BgTaskSnapshot, nowMs: number): number {
  if (task.status !== "running") return task.durationMs;
  const started = Date.parse(task.startedAt);
  if (Number.isNaN(started)) return task.durationMs;
  return Math.max(0, nowMs - started);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export interface LogLineEntry {
  lineNo: number;
  text: string;
}

export function filterLogLines(
  rawText: string,
  query: string,
): {
  lines: LogLineEntry[];
  totalLines: number;
  matchedCount: number;
  filtering: boolean;
} {
  const clean = stripAnsi(rawText);
  if (!clean) {
    return { lines: [], totalLines: 0, matchedCount: 0, filtering: false };
  }
  const all = clean.split("\n");
  if (all.length > 1 && all[all.length - 1] === "") {
    all.pop();
  }
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return {
      lines: all.map((text, idx) => ({ lineNo: idx + 1, text })),
      totalLines: all.length,
      matchedCount: all.length,
      filtering: false,
    };
  }
  const matched: LogLineEntry[] = [];
  for (let i = 0; i < all.length; i++) {
    const text = all[i]!;
    if (text.toLowerCase().includes(needle)) {
      matched.push({ lineNo: i + 1, text });
    }
  }
  return {
    lines: matched,
    totalLines: all.length,
    matchedCount: matched.length,
    filtering: true,
  };
}

export function isIssueStatus(status: BgTaskStatus): boolean {
  return status === "failed" || status === "timed_out" || status === "interrupted";
}

export const SPLIT_LAYOUT_MIN_WIDTH = 620;

export function isSplitLayoutWidth(width: number): boolean {
  return Number.isFinite(width) && width >= SPLIT_LAYOUT_MIN_WIDTH;
}

export const RECENT_ATTENTION_WINDOW_MS = 30 * 60 * 1000;

export type WorkspaceActivityIndicatorState =
  | { readonly tone: "running"; readonly count: number }
  | { readonly tone: "attention"; readonly count: number };

type ActivityTaskInput = Pick<BgTaskSnapshot, "status" | "exitCode" | "startedAt" | "endedAt">;

function isFailedOrNonZero(task: ActivityTaskInput): boolean {
  return isIssueStatus(task.status) || (task.exitCode !== null && task.exitCode !== 0);
}

function isRecentTask(task: ActivityTaskInput, nowMs: number): boolean {
  const ts = Date.parse(task.endedAt ?? task.startedAt);
  if (Number.isNaN(ts)) return true;
  return nowMs - ts <= RECENT_ATTENTION_WINDOW_MS;
}

/**
 * Quiet workspace activity indicator derivation:
 * - "running" while any task in the workspace is actively running
 * - "attention" when a recent task failed or exited non-zero
 * - null when clean/idle so the indicator is removed
 */
export function resolveWorkspaceActivityIndicator(
  tasks: readonly ActivityTaskInput[],
  nowMs: number = Date.now(),
): WorkspaceActivityIndicatorState | null {
  if (tasks.length === 0) return null;
  const runningCount = tasks.filter((task) => task.status === "running").length;
  if (runningCount > 0) {
    return { tone: "running", count: runningCount };
  }
  const recentIssueCount = tasks.filter(
    (task) => isFailedOrNonZero(task) && isRecentTask(task, nowMs),
  ).length;
  if (recentIssueCount > 0) {
    return { tone: "attention", count: recentIssueCount };
  }
  return null;
}

export type RelativeTimeParts =
  | { kind: "justNow" }
  | { kind: "minutes"; count: number }
  | { kind: "hours"; count: number }
  | { kind: "days"; count: number }
  | null;

export function getRelativeTimeParts(iso: string, nowMs: number): RelativeTimeParts {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return { kind: "justNow" };
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return { kind: "minutes", count: diffMin };
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return { kind: "hours", count: diffHr };
  const diffDay = Math.floor(diffHr / 24);
  return { kind: "days", count: diffDay };
}
