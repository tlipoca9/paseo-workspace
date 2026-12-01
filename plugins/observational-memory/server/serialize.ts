import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { PaseoAgentHandle } from "@getpaseo/client";
import { estimateTokens, formatLocalTimestamp } from "./tokens.ts";
import type { SourceCacheRecord } from "./types.ts";

const MAX_TOOL_OUTPUT_CHARS = 3_200;
const MAX_MESSAGE_CHARS = 12_000;
const MAX_RAW_CHARS = 32_000;

export type TimelineEntryLike = Awaited<
  ReturnType<PaseoAgentHandle["timeline"]["refetch"]>
>["entries"][number];

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = Math.max(0, maxChars - headChars - 40);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n[... ${omitted} chars omitted ...]\n${text.slice(text.length - tailChars)}`;
}

function safeJson(value: unknown, maxChars = 1_500): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return truncateHeadTail(value, maxChars);
  try {
    return truncateHeadTail(JSON.stringify(value), maxChars);
  } catch {
    return truncateHeadTail(String(value), maxChars);
  }
}

function summarizeToolDetail(detail: ToolCallDetail): { serialized: string; raw: string } {
  switch (detail.type) {
    case "shell": {
      const cmd = `command=${detail.command}${detail.cwd ? ` (cwd=${detail.cwd})` : ""}${
        detail.exitCode !== undefined && detail.exitCode !== null
          ? ` exit=${detail.exitCode}`
          : ""
      }`;
      const output = detail.output?.trim() ?? "";
      const serialized = output
        ? `${cmd}\n${truncateHeadTail(output, MAX_TOOL_OUTPUT_CHARS)}`
        : cmd;
      const raw = output ? `${cmd}\n${truncateHeadTail(output, MAX_RAW_CHARS)}` : cmd;
      return { serialized, raw };
    }
    case "read": {
      const range =
        detail.offset !== undefined || detail.limit !== undefined
          ? ` (offset=${detail.offset ?? 1}, limit=${detail.limit ?? "all"})`
          : "";
      const header = `read ${detail.filePath}${range}`;
      const content = detail.content?.trim() ?? "";
      const serialized = content
        ? `${header}\n${truncateHeadTail(content, MAX_TOOL_OUTPUT_CHARS)}`
        : header;
      const raw = content ? `${header}\n${truncateHeadTail(content, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "edit": {
      const header = `edit ${detail.filePath}`;
      const body =
        detail.unifiedDiff?.trim() ||
        [
          detail.oldString ? `- ${truncateHeadTail(detail.oldString, 1_000)}` : "",
          detail.newString ? `+ ${truncateHeadTail(detail.newString, 1_000)}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      const serialized = body ? `${header}\n${truncateHeadTail(body, MAX_TOOL_OUTPUT_CHARS)}` : header;
      const raw = body ? `${header}\n${truncateHeadTail(body, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "write": {
      const header = `write ${detail.filePath}`;
      const content = detail.content?.trim() ?? "";
      const serialized = content
        ? `${header}\n${truncateHeadTail(content, MAX_TOOL_OUTPUT_CHARS)}`
        : header;
      const raw = content ? `${header}\n${truncateHeadTail(content, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "search": {
      const header = `${detail.toolName ?? "search"} query=${detail.query}${
        detail.numMatches !== undefined ? ` matches=${detail.numMatches}` : ""
      }${detail.numFiles !== undefined ? ` files=${detail.numFiles}` : ""}`;
      const body =
        detail.content?.trim() ||
        (detail.filePaths?.length ? detail.filePaths.slice(0, 40).join("\n") : "") ||
        (detail.webResults?.length
          ? detail.webResults.map((r) => `${r.title} (${r.url})`).join("\n")
          : "");
      const serialized = body ? `${header}\n${truncateHeadTail(body, MAX_TOOL_OUTPUT_CHARS)}` : header;
      const raw = body ? `${header}\n${truncateHeadTail(body, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "fetch": {
      const header = `fetch ${detail.url}${detail.code ? ` status=${detail.code}` : ""}`;
      const body = detail.result?.trim() ?? "";
      const serialized = body ? `${header}\n${truncateHeadTail(body, MAX_TOOL_OUTPUT_CHARS)}` : header;
      const raw = body ? `${header}\n${truncateHeadTail(body, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "sub_agent": {
      const header = `sub_agent${detail.subAgentType ? ` (${detail.subAgentType})` : ""}: ${
        detail.description ?? ""
      }`.trim();
      const body = detail.log?.trim() ?? "";
      const serialized = body ? `${header}\n${truncateHeadTail(body, MAX_TOOL_OUTPUT_CHARS)}` : header;
      const raw = body ? `${header}\n${truncateHeadTail(body, MAX_RAW_CHARS)}` : header;
      return { serialized, raw };
    }
    case "plain_text": {
      const text = detail.text?.trim() ?? detail.label ?? "";
      return {
        serialized: truncateHeadTail(text, MAX_TOOL_OUTPUT_CHARS),
        raw: truncateHeadTail(text, MAX_RAW_CHARS),
      };
    }
    case "plan": {
      return {
        serialized: truncateHeadTail(detail.text, MAX_TOOL_OUTPUT_CHARS),
        raw: truncateHeadTail(detail.text, MAX_RAW_CHARS),
      };
    }
    case "worktree_setup": {
      const header = `worktree_setup ${detail.branchName} (${detail.worktreePath})`;
      const log = detail.log?.trim() ?? "";
      return {
        serialized: log ? `${header}\n${truncateHeadTail(log, MAX_TOOL_OUTPUT_CHARS)}` : header,
        raw: log ? `${header}\n${truncateHeadTail(log, MAX_RAW_CHARS)}` : header,
      };
    }
    case "unknown": {
      const inputStr = safeJson(detail.input, 1_200);
      const outputStr = safeJson(detail.output, 2_000);
      const combined = [inputStr ? `input: ${inputStr}` : "", outputStr ? `output: ${outputStr}` : ""]
        .filter(Boolean)
        .join("\n");
      return {
        serialized: truncateHeadTail(combined, MAX_TOOL_OUTPUT_CHARS),
        raw: truncateHeadTail(combined, MAX_RAW_CHARS),
      };
    }
  }
}

export function serializeTimelineEntry(
  agentId: string,
  entry: TimelineEntryLike,
): SourceCacheRecord | null {
  const item: AgentTimelineItem = entry.item;
  const entryId = `seq:${entry.seqEnd}`;
  const ts = formatLocalTimestamp(entry.timestamp);

  switch (item.type) {
    case "user_message": {
      const text = item.text.trim();
      if (!text) return null;
      const imageNote =
        item.images && item.images.length > 0
          ? `\n[Attached images: ${item.images.map((img) => img.fileName).join(", ")}]`
          : "";
      const serialized = `[User @ ${ts}]: ${truncateHeadTail(text, MAX_MESSAGE_CHARS)}${imageNote}`;
      const raw = `[User @ ${ts}]: ${truncateHeadTail(text, MAX_RAW_CHARS)}${imageNote}`;
      return {
        agentId,
        entryId,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timestamp: ts,
        kind: item.type,
        turnId: entry.turnId ?? null,
        serializedText: serialized,
        rawText: raw,
        tokenCount: estimateTokens(serialized),
      };
    }

    case "assistant_message": {
      const text = item.text.trim();
      if (!text) return null;
      const serialized = `[Assistant @ ${ts}]: ${truncateHeadTail(text, MAX_MESSAGE_CHARS)}`;
      const raw = `[Assistant @ ${ts}]: ${truncateHeadTail(text, MAX_RAW_CHARS)}`;
      return {
        agentId,
        entryId,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timestamp: ts,
        kind: item.type,
        turnId: entry.turnId ?? null,
        serializedText: serialized,
        rawText: raw,
        tokenCount: estimateTokens(serialized),
      };
    }

    case "tool_call": {
      // Skip in-progress tool calls; wait until completed/failed/canceled.
      if (item.status === "running") return null;
      // Skip om_recall itself so observing recall output does not duplicate stored memory.
      if (item.name === "om_recall" || item.name.endsWith("__om_recall")) return null;
      const { serialized: detailSer, raw: detailRaw } = summarizeToolDetail(item.detail);
      const errNote =
        item.status === "failed" && item.error !== null && item.error !== undefined
          ? `\nerror: ${safeJson(item.error, 1_000)}`
          : "";
      const header = `[Tool result for ${item.name} (${item.status}) @ ${ts}]:`;
      const serialized = `${header}\n${detailSer}${errNote}`.trim();
      const raw = `${header}\n${detailRaw}${errNote}`.trim();
      return {
        agentId,
        entryId,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timestamp: ts,
        kind: item.type,
        turnId: entry.turnId ?? null,
        serializedText: serialized,
        rawText: raw,
        tokenCount: estimateTokens(serialized),
      };
    }

    case "error": {
      const msg = item.message.trim();
      if (!msg) return null;
      const serialized = `[Error @ ${ts}]: ${truncateHeadTail(msg, 2_000)}`;
      return {
        agentId,
        entryId,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timestamp: ts,
        kind: item.type,
        turnId: entry.turnId ?? null,
        serializedText: serialized,
        rawText: serialized,
        tokenCount: estimateTokens(serialized),
      };
    }

    case "provider_switch": {
      const label =
        item.fromProvider === item.toProvider
          ? `Session context refreshed on ${item.toProvider}`
          : `Switched provider from ${item.fromProvider} to ${item.toProvider}`;
      const serialized = `[System @ ${ts}]: ${label}`;
      return {
        agentId,
        entryId,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timestamp: ts,
        kind: item.type,
        turnId: entry.turnId ?? null,
        serializedText: serialized,
        rawText: serialized,
        tokenCount: estimateTokens(serialized),
      };
    }

    // Reasoning traces, todos, notifications, compactions, and plugin UI blocks
    // are intentionally excluded from source memory to avoid noisy duplication.
    default:
      return null;
  }
}

export function formatSourceBlock(record: SourceCacheRecord): string {
  return `[Source entry id: ${record.entryId}]\n${record.serializedText}`;
}

/**
 * Selects the oldest contiguous prefix of unobserved source records whose combined
 * tokens fit within `maxTokens` (always taking at least one record so oversized
 * single entries never deadlock observation).
 */
export function selectOldestChunk(
  records: SourceCacheRecord[],
  maxTokens: number,
): { chunk: SourceCacheRecord[]; totalTokens: number; remaining: number } {
  if (records.length === 0) {
    return { chunk: [], totalTokens: 0, remaining: 0 };
  }
  const chunk: SourceCacheRecord[] = [];
  let totalTokens = 0;
  for (const record of records) {
    const cost = Math.max(1, record.tokenCount);
    if (chunk.length > 0 && maxTokens > 0 && totalTokens + cost > maxTokens) {
      break;
    }
    chunk.push(record);
    totalTokens += cost;
  }
  return {
    chunk,
    totalTokens,
    remaining: records.length - chunk.length,
  };
}

/**
 * Formats recent unobserved turns (after `observedUpToSeq`) within `budgetChars`
 * for inclusion at the tail of an Observational Memory rollover handoff so zero
 * recent context is dropped while background observation catches up.
 */
export function renderRecentUnobservedTail(
  unobservedRecords: SourceCacheRecord[],
  budgetChars: number,
): { text: string; includedCount: number; truncated: boolean } {
  if (budgetChars <= 0 || unobservedRecords.length === 0) {
    return { text: "", includedCount: 0, truncated: false };
  }
  const kept: string[] = [];
  let usedChars = 0;
  let truncated = false;
  for (let i = unobservedRecords.length - 1; i >= 0; i--) {
    const record = unobservedRecords[i]!;
    if (record.kind === "provider_switch") continue;
    const block = record.serializedText;
    if (usedChars + block.length + 2 > budgetChars) {
      if (kept.length === 0) {
        kept.push(truncateHeadTail(block, Math.max(400, budgetChars)));
      }
      truncated = true;
      break;
    }
    kept.push(block);
    usedChars += block.length + 2;
  }
  kept.reverse();
  return {
    text: kept.join("\n\n"),
    includedCount: kept.length,
    truncated,
  };
}
