import type { BtwMode } from "../shared/btw-contracts";

export interface ParsedBtwSlashArgs {
  modeOverride?: BtwMode;
  question: string;
}

/**
 * Parses `/btw` slash command arguments:
 * - `/btw` -> open overlay without sending
 * - `/btw -r <q>` / `/btw --read <q>` / `/btw --plan <q>` / `/btw ! <q>` -> Plan (read-only) mode
 * - `/btw -f <q>` / `/btw --fast <q>` / `/btw --chat <q>` -> Chat-only (no tools) mode
 * - `/btw -x <q>` / `/btw --auto <q>` / `/btw --run <q>` -> Auto (command execution) mode
 * - `/btw <q>` -> follow current/default mode
 */
export function parseBtwSlashArgs(raw: string): ParsedBtwSlashArgs {
  const trimmed = raw.trim();
  if (!trimmed) return { question: "" };

  const readMatch = trimmed.match(/^(?:-r|--read|--inspect|--plan|!)(?:\s+([\s\S]*))?$/i);
  if (readMatch) {
    return {
      modeOverride: "plan",
      question: (readMatch[1] ?? "").trim(),
    };
  }

  const fastMatch = trimmed.match(/^(?:-f|--fast|--chat)(?:\s+([\s\S]*))?$/i);
  if (fastMatch) {
    return {
      modeOverride: "chat-only",
      question: (fastMatch[1] ?? "").trim(),
    };
  }

  const autoMatch = trimmed.match(/^(?:-x|--auto|--run)(?:\s+([\s\S]*))?$/i);
  if (autoMatch) {
    return {
      modeOverride: "auto",
      question: (autoMatch[1] ?? "").trim(),
    };
  }

  return { question: trimmed };
}
