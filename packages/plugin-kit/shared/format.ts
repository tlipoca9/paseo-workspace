const units = ["B", "KB", "MB", "GB", "TB", "PB", "EB"] as const;

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toFixed(Math.min(unit, 2))} ${units[unit]}`;
}

const pad = (value: number) => String(value).padStart(2, "0");

export function formatDuration(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

interface RelativeTimeOptions {
  justNow?: string;
  dateAfterDays?: number;
  formatDate?: (date: Date) => string;
}

export function formatRelativeTime(
  timestamp: number | null,
  nowMs = Date.now(),
  { justNow = "刚刚", dateAfterDays = 14, formatDate }: RelativeTimeOptions = {},
): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return "";
  const minutes = Math.floor((nowMs - timestamp) / 60_000);
  if (minutes < 1) return justNow;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < dateAfterDays) return `${days}d`;
  const date = new Date(timestamp);
  return formatDate ? formatDate(date) : `${date.getMonth() + 1}/${date.getDate()}`;
}
