import { defineSettings } from "@getpaseo/plugin";
import type {
  PluginTurnFinishDecision,
  PluginTurnFinishEvent,
} from "@getpaseo/plugin/server";
import { z } from "zod";

export const DEFAULT_CONTINUATION_PROMPT =
  "The previous response was interrupted by a transient transport error. Resume immediately from where you left off without repeating completed work.";

export const DEFAULT_ANTIGRAVITY_RESUME_PROMPT =
  "Antigravity 5 小时配额已恢复，请从刚才中断的地方继续完成未完成的任务。";

export const DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT =
  "Antigravity 会话进程因模型目录状态异常已自动重启，请从刚才中断的地方继续完成未完成的任务，不要重复已完成的工作。";

export const DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT =
  "Antigravity 上游请求偶发返回 404 (NOT_FOUND) 导致中断，请从刚才中断的地方继续完成未完成的任务，不要重复已完成的工作。";

export type TurnRetryContinueDecision = Extract<PluginTurnFinishDecision, { action: "continue" }> & {
  reloadSession?: boolean;
};

export type TurnRetryDecision =
  | Exclude<PluginTurnFinishDecision, { action: "continue" }>
  | TurnRetryContinueDecision;

export const MAX_BACKOFF_MS = 60_000;
export const MAX_ANTIGRAVITY_WAIT_MINUTES = 360;

function prompt(key: string, fallback: string) {
  return z.string().refine(value => value.trim().length > 0, `${key} must be non-empty`).default(fallback);
}

export const turnRetrySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  maxRetries: z.number().int().min(0).max(10).default(3),
  baseDelayMs: z.number().int().min(0).max(30_000).default(1_000),
  includeBackgroundAgents: z.boolean().default(true),
  continuationPrompt: prompt("continuationPrompt", DEFAULT_CONTINUATION_PROMPT),
  antigravityQuotaResumeEnabled: z.boolean().default(true),
  antigravityMaxResumes: z.number().int().min(0).max(10).default(6),
  antigravityBufferSeconds: z.number().int().min(0).max(600).default(30),
  antigravityMaxWaitMinutes: z.number().int().min(1).max(MAX_ANTIGRAVITY_WAIT_MINUTES).default(360),
  antigravityResumePrompt: prompt("antigravityResumePrompt", DEFAULT_ANTIGRAVITY_RESUME_PROMPT),
  antigravityModelReloadEnabled: z.boolean().default(true),
  antigravityMaxModelReloads: z.number().int().min(0).max(5).default(2),
  antigravityModelReloadBaseDelayMs: z.number().int().min(0).max(30_000).default(2_000),
  antigravityModelReloadPrompt: prompt("antigravityModelReloadPrompt", DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT),
  antigravityTransientRetryEnabled: z.boolean().default(true),
  antigravityMaxTransientRetries: z.number().int().min(0).max(10).default(3),
  antigravityTransientRetryBaseDelayMs: z.number().int().min(0).max(30_000).default(2_000),
  antigravityTransientRetryPrompt: prompt("antigravityTransientRetryPrompt", DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT),
});

export type TurnRetryConfig = z.infer<typeof turnRetrySettingsSchema>;

export const TURN_RETRY_DEFAULTS = turnRetrySettingsSchema.parse({});

export const turnRetrySettingsDefinition = defineSettings({
  id: "turn-retry",
  scope: "host",
  version: 1,
  schema: turnRetrySettingsSchema,
});

const RETRIABLE_ERROR_LINE_PATTERN = /^Error:\s+RetriableError:\s*(.+)$/;
const RETRIABLE_ERROR_MESSAGE_PATTERN = /\bRetriableError:\s*\S/;

// Cursor may strip the RetriableError prefix on failed ACP turns.
const CURSOR_FAILED_TRANSPORT_ERROR_PATTERNS = [
  /\bhttp\/2 stream closed without a response\b/i,
  /\bhttp\/2 stream closed with error code (?!INADEQUATE_SECURITY\b|HTTP_1_1_REQUIRED\b)\S/i,
  /\b(?:ERR_HTTP2_SESSION_ERROR|NGHTTP2\w*|HTTP\/2 session not established|HTTP\/2 peer not answering|Session closed with error code)\b/i,
  /\bConnection stalled(?:\s+repeatedly)?\b/i,
  /\b(?:ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|ERR_STREAM(?:_\w+)?|socket hang up|Premature close|PING timed out|connection aborted)\b/i,
];

export function extractTrailingRetriableError(text: string | null): string | null {
  const line = text?.trimEnd().split(/\r\n?|\n/).at(-1);
  return line && RETRIABLE_ERROR_LINE_PATTERN.test(line) ? line : null;
}

export function extractRetriableError(event: PluginTurnFinishEvent): string | null {
  if (event.outcome.kind === "completed") {
    return extractTrailingRetriableError(event.lastAssistantText);
  }
  const message = event.outcome.error.message.trim();
  if (
    RETRIABLE_ERROR_MESSAGE_PATTERN.test(message) ||
    CURSOR_FAILED_TRANSPORT_ERROR_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return message;
  }
  return null;
}

export function computeExponentialBackoffMs(attempt: number, baseDelayMs: number): number {
  if (baseDelayMs <= 0) return 0;
  const exponent = Math.max(0, Math.min(attempt, 10));
  return Math.min(MAX_BACKOFF_MS, baseDelayMs * 2 ** exponent);
}

function evaluateCursorTurnFinish(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
): PluginTurnFinishDecision {
  const matchedError = extractRetriableError(event);
  if (!matchedError) return { action: "finish" };

  if (event.attempt < config.maxRetries) {
    const nextAttempt = event.attempt + 1;
    const delayMs = computeExponentialBackoffMs(event.attempt, config.baseDelayMs);
    return {
      action: "continue",
      prompt: config.continuationPrompt,
      delayMs,
      statusLabel: `Retrying Cursor turn (${nextAttempt}/${config.maxRetries})`,
    };
  }

  const retryWord = config.maxRetries === 1 ? "retry" : "retries";
  return {
    action: "fail",
    error: `Cursor turn interrupted after ${config.maxRetries} ${retryWord}: ${matchedError}`,
    code: "cursor_retriable_error_exhausted",
  };
}

const STRICT_QUOTA_PATTERNS = [
  /individual quota reached/i,
  /⚠\s*.*quota reached.*resets?\s+in/i,
  /five[- ]hour\s+limit\s+(?:reached|exceeded|exhausted)/i,
];

const STANDALONE_NOTICE_PREFIX =
  /^(?:⚠\s*)?(?:individual quota reached\b|five[- ]hour\s+limit\s+(?:reached|exceeded|exhausted)\b)/i;

const TRAILING_WARNING_LINE = /^⚠\s*.*quota reached.*resets?\s+in/i;

const LOOSE_FAILED_QUOTA_PATTERNS = [
  /quota\s+(?:reached|exceeded|exhausted|limit)/i,
  /rate\s*limit/i,
  /resource_exhausted/i,
  /\b429\b/,
];

const WEEKLY_QUOTA_HINT = /\b(?:weekly|7[- ]day)\b/i;

/**
 * Parse a relative reset duration such as "6m52s", "1h 23m 45s", "59h20m33s", "45s", or "1d 2h".
 */
export function parseResetDurationMs(text: string): number | null {
  const resetsMatch = /resets?\s+in\s+([^\n.!?,;]+)/i.exec(text);
  if (!resetsMatch) return null;
  const expr = resetsMatch[1]!.trim();

  const tokenRegex =
    /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi;
  let totalMs = 0;

  for (const match of expr.matchAll(tokenRegex)) {
    const value = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (!Number.isFinite(value) || value < 0) continue;
    if (unit.startsWith("d")) totalMs += value * 86_400_000;
    else if (unit.startsWith("h")) totalMs += value * 3_600_000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else if (unit.startsWith("s")) totalMs += value * 1_000;
  }

  return totalMs > 0 ? totalMs : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Format an exact local resume timestamp (`HH:MM:SS`, or `MM-DD HH:MM:SS` if it crosses midnight)
 * so long quota waits display a deterministic target time without periodic timeline refreshes.
 */
export function formatResumeClock(resumeAtMs: number, nowMs: number): string {
  const nowDate = new Date(nowMs);
  const target = new Date(resumeAtMs);
  const clock = `${pad2(target.getHours())}:${pad2(target.getMinutes())}:${pad2(target.getSeconds())}`;
  if (target.toDateString() === nowDate.toDateString()) return clock;
  return `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())} ${clock}`;
}

const ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN =
  /\b(?:failed to construct executor|generating and executing)\b[\s\S]{0,160}\bunknown model key\s+MODEL_PLACEHOLDER_[A-Z0-9_]+\s*:\s*model not found\b/i;

const ANTIGRAVITY_STANDALONE_MODEL_WARNING_PREFIX =
  /^(?:⚠\s*)?(?:failed to construct executor\b|generating and executing\b)/i;

const ANTIGRAVITY_TRAILING_WARNING_LINE_PREFIX = /^⚠\s*/;

const ANTIGRAVITY_TRANSIENT_NOT_FOUND_ERROR_PATTERN =
  /\b(?:NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found|transport error\s*\(\s*NotFound,\s*HTTP\s+404\s*\)\s*:\s*Requested entity was not found)\b/i;

const ANTIGRAVITY_TRANSIENT_NOT_FOUND_LINE_PATTERN =
  /^⚠\s*(?:(?:agent executor error\s*:\s*)?(?:generating and executing\s*:\s*)?transport error\s*\(\s*NotFound,\s*HTTP\s+404\s*\)\s*:\s*Requested entity was not found\.?(?:\s*:\s*NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found\.?)?|NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found\.?)$/i;

// Failed ACP turns carry diagnostics. Completed turns require a short standalone
// notice or a final warning line to avoid retrying quoted errors in prose.
const noticeRules = {
  model: {
    failed: [ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN],
    standalone: ANTIGRAVITY_STANDALONE_MODEL_WARNING_PREFIX,
    trailing: ANTIGRAVITY_TRAILING_WARNING_LINE_PREFIX,
    required: ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN,
  },
  transient: {
    failed: [ANTIGRAVITY_TRANSIENT_NOT_FOUND_ERROR_PATTERN],
    standalone: null,
    trailing: ANTIGRAVITY_TRANSIENT_NOT_FOUND_LINE_PATTERN,
    required: null,
  },
  quota: {
    failed: [...STRICT_QUOTA_PATTERNS, ...LOOSE_FAILED_QUOTA_PATTERNS],
    standalone: STANDALONE_NOTICE_PREFIX,
    trailing: TRAILING_WARNING_LINE,
    required: null,
  },
};

type Kind = keyof typeof noticeRules;

function readNotices({ outcome, lastAssistantText }: PluginTurnFinishEvent) {
  const notices: Record<Kind, string | null> = { model: null, transient: null, quota: null };
  const failed = outcome.kind === "failed";
  const text = failed
    ? [outcome.error.code ?? "", outcome.error.message].join(" ").trim()
    : lastAssistantText?.trim() ?? "";
  if (!text) return notices;
  const lastLine = text.slice(text.lastIndexOf("\n") + 1).trim();
  for (const kind of Object.keys(noticeRules) as Kind[]) {
    const { failed: patterns, standalone, trailing, required } = noticeRules[kind];
    if (failed) {
      if (patterns.some(pattern => pattern.test(text))) notices[kind] = text;
      continue;
    }
    // Only the upstream 404 transport treats a bare CR as a line break.
    const line = kind === "transient" ? lastLine.slice(lastLine.lastIndexOf("\r") + 1).trim() : lastLine;
    if (text.length <= 400 && standalone?.test(text) && (!required || required.test(text))) {
      notices[kind] = text;
    } else if (line.length <= 400 && trailing.test(line) && (!required || required.test(line))) {
      notices[kind] = line;
    }
  }
  return notices;
}

export interface AntigravityQuotaNotice {
  summary: string;
  resetsInMs: number | null;
}

function quotaNotice(text: string | null): AntigravityQuotaNotice | null {
  return text ? { summary: text.slice(0, 240), resetsInMs: parseResetDurationMs(text) } : null;
}

export function extractAntigravityQuotaNotice(event: PluginTurnFinishEvent) {
  return quotaNotice(readNotices(event).quota);
}

export function extractAntigravityModelNotFoundNotice(event: PluginTurnFinishEvent) {
  return readNotices(event).model?.slice(0, 240) ?? null;
}

export function extractAntigravityTransientNotFoundNotice(event: PluginTurnFinishEvent) {
  return readNotices(event).transient?.slice(0, 240) ?? null;
}

export interface TurnRetryEvaluation {
  decision: TurnRetryDecision;
  reason?:
    | "cursor_retriable_error"
    | "antigravity_model_reload"
    | "antigravity_transient_not_found"
    | "antigravity_quota_resume";
  maxAttempts?: number;
}

function evaluateAntigravityTurnFinishDetailed(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
  nowMs: number,
): TurnRetryEvaluation {
  const { model, transient, quota } = readNotices(event);
  const { attempt } = event;
  const reloads = config.antigravityMaxModelReloads;
  const retries = config.antigravityMaxTransientRetries;
  if (model && config.antigravityModelReloadEnabled && reloads > 0) {
    return {
      reason: "antigravity_model_reload",
      maxAttempts: reloads,
      decision: attempt < reloads ? {
        action: "continue",
        prompt: config.antigravityModelReloadPrompt,
        delayMs: computeExponentialBackoffMs(attempt, config.antigravityModelReloadBaseDelayMs),
        reloadSession: true,
        statusLabel: `Antigravity 模型状态异常，正在重启会话进程并自动继续（第 ${attempt + 1}/${reloads} 次）`,
      } : {
        action: "fail",
        error: `Antigravity model catalog recovery exhausted after ${reloads} session reloads: ${model.slice(0, 240)}`,
        code: "antigravity_model_reload_exhausted",
      },
    };
  }

  if (transient && config.antigravityTransientRetryEnabled && retries > 0) {
    const retryWord = retries === 1 ? "retry" : "retries";
    return {
      reason: "antigravity_transient_not_found",
      maxAttempts: retries,
      decision: attempt < retries ? {
        action: "continue",
        prompt: config.antigravityTransientRetryPrompt,
        delayMs: computeExponentialBackoffMs(attempt, config.antigravityTransientRetryBaseDelayMs),
        statusLabel: `Antigravity 上游偶发 404，正在自动重试（第 ${attempt + 1}/${retries} 次）`,
      } : {
        action: "fail",
        error: `Antigravity transient 404 recovery exhausted after ${retries} ${retryWord}: ${transient.slice(0, 240)}`,
        code: "antigravity_transient_not_found_exhausted",
      },
    };
  }

  if (!config.antigravityQuotaResumeEnabled || config.antigravityMaxResumes <= 0) {
    return { decision: { action: "finish" } };
  }

  const notice = quotaNotice(quota);
  if (!notice || WEEKLY_QUOTA_HINT.test(notice.summary)) {
    return { decision: { action: "finish" } };
  }

  const maxWaitMs = config.antigravityMaxWaitMinutes * 60_000;
  if (notice.resetsInMs === null || notice.resetsInMs > maxWaitMs) {
    return { decision: { action: "finish" } };
  }

  if (event.attempt < config.antigravityMaxResumes) {
    const nextAttempt = event.attempt + 1;
    const bufferMs = Math.max(0, config.antigravityBufferSeconds) * 1_000;
    const delayMs = notice.resetsInMs + bufferMs;
    const clock = formatResumeClock(nowMs + delayMs, nowMs);
    return {
      decision: {
        action: "continue",
        prompt: config.antigravityResumePrompt,
        delayMs,
        statusLabel: `等待 Antigravity 5h 配额恢复，预计 ${clock} 自动继续（第 ${nextAttempt}/${config.antigravityMaxResumes} 次）`,
      },
      reason: "antigravity_quota_resume",
      maxAttempts: config.antigravityMaxResumes,
    };
  }

  return {
    decision: {
      action: "fail",
      error: `Antigravity 5h quota auto-resume reached cap (${config.antigravityMaxResumes}): ${notice.summary}`,
      code: "antigravity_quota_resume_exhausted",
    },
    reason: "antigravity_quota_resume",
    maxAttempts: config.antigravityMaxResumes,
  };
}

export function evaluateTurnFinishDetailed(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
  options?: { nowMs?: number },
): TurnRetryEvaluation {
  if (!config.enabled || (event.agent.background && !config.includeBackgroundAgents)) {
    return { decision: { action: "finish" } };
  }

  switch (event.agent.provider) {
    case "cursor": {
      const decision = evaluateCursorTurnFinish(event, config);
      return decision.action === "finish"
        ? { decision }
        : { decision, reason: "cursor_retriable_error", maxAttempts: config.maxRetries };
    }
    case "antigravity":
      return evaluateAntigravityTurnFinishDetailed(event, config, options?.nowMs ?? Date.now());
    default:
      return { decision: { action: "finish" } };
  }
}

export function evaluateTurnFinish(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
  options?: { nowMs?: number },
): TurnRetryDecision {
  return evaluateTurnFinishDetailed(event, config, options).decision;
}
