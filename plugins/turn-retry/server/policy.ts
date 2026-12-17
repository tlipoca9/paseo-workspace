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

export const turnRetrySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  maxRetries: z.number().int().min(0).max(10).default(3),
  baseDelayMs: z.number().int().min(0).max(30_000).default(1_000),
  includeBackgroundAgents: z.boolean().default(true),
  continuationPrompt: z
    .string()
    .refine((value) => value.trim().length > 0, "continuationPrompt must be non-empty")
    .default(DEFAULT_CONTINUATION_PROMPT),
  antigravityQuotaResumeEnabled: z.boolean().default(true),
  antigravityMaxResumes: z.number().int().min(0).max(10).default(6),
  antigravityBufferSeconds: z.number().int().min(0).max(600).default(30),
  antigravityMaxWaitMinutes: z.number().int().min(1).max(MAX_ANTIGRAVITY_WAIT_MINUTES).default(360),
  antigravityResumePrompt: z
    .string()
    .refine((value) => value.trim().length > 0, "antigravityResumePrompt must be non-empty")
    .default(DEFAULT_ANTIGRAVITY_RESUME_PROMPT),
  antigravityModelReloadEnabled: z.boolean().default(true),
  antigravityMaxModelReloads: z.number().int().min(0).max(5).default(2),
  antigravityModelReloadBaseDelayMs: z.number().int().min(0).max(30_000).default(2_000),
  antigravityModelReloadPrompt: z
    .string()
    .refine((value) => value.trim().length > 0, "antigravityModelReloadPrompt must be non-empty")
    .default(DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT),
  antigravityTransientRetryEnabled: z.boolean().default(true),
  antigravityMaxTransientRetries: z.number().int().min(0).max(10).default(3),
  antigravityTransientRetryBaseDelayMs: z.number().int().min(0).max(30_000).default(2_000),
  antigravityTransientRetryPrompt: z
    .string()
    .refine(
      (value) => value.trim().length > 0,
      "antigravityTransientRetryPrompt must be non-empty",
    )
    .default(DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT),
});

export type TurnRetryConfig = z.infer<typeof turnRetrySettingsSchema>;

export const TURN_RETRY_DEFAULTS: TurnRetryConfig = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 1_000,
  includeBackgroundAgents: true,
  continuationPrompt: DEFAULT_CONTINUATION_PROMPT,
  antigravityQuotaResumeEnabled: true,
  antigravityMaxResumes: 6,
  antigravityBufferSeconds: 30,
  antigravityMaxWaitMinutes: 360,
  antigravityResumePrompt: DEFAULT_ANTIGRAVITY_RESUME_PROMPT,
  antigravityModelReloadEnabled: true,
  antigravityMaxModelReloads: 2,
  antigravityModelReloadBaseDelayMs: 2_000,
  antigravityModelReloadPrompt: DEFAULT_ANTIGRAVITY_MODEL_RELOAD_PROMPT,
  antigravityTransientRetryEnabled: true,
  antigravityMaxTransientRetries: 3,
  antigravityTransientRetryBaseDelayMs: 2_000,
  antigravityTransientRetryPrompt: DEFAULT_ANTIGRAVITY_TRANSIENT_RETRY_PROMPT,
};

export const turnRetrySettingsDefinition = defineSettings({
  id: "turn-retry",
  scope: "host",
  version: 1,
  schema: turnRetrySettingsSchema,
});

// ---------------------------------------------------------------------------
// Cursor transient RetriableError policy
// ---------------------------------------------------------------------------

const RETRIABLE_ERROR_LINE_PATTERN = /^Error:\s+RetriableError:\s*(.+)$/;
const RETRIABLE_ERROR_MESSAGE_PATTERN = /\bRetriableError:\s*\S/;

/**
 * Transient transport errors that `cursor-agent` classifies as `RetriableError`,
 * but whose `RetriableError:` prefix is stripped when they escape `processPrompt`'s
 * `finally` block (e.g. `background-completion-drain.ts` `runFollowup`) and get
 * wrapped by `@agentclientprotocol/sdk` into JSON-RPC `-32603` (`Internal error: <message>`).
 *
 * Only evaluated for `event.outcome.kind === "failed"` (never `lastAssistantText`).
 */
const CURSOR_FAILED_TRANSPORT_ERROR_PATTERNS = [
  /\bhttp\/2 stream closed without a response\b/i,
  /\bhttp\/2 stream closed with error code (?!INADEQUATE_SECURITY\b|HTTP_1_1_REQUIRED\b)\S/i,
  /\b(?:ERR_HTTP2_SESSION_ERROR|NGHTTP2\w*|HTTP\/2 session not established|HTTP\/2 peer not answering|Session closed with error code)\b/i,
  /\bConnection stalled(?:\s+repeatedly)?\b/i,
  /\b(?:ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|ERR_STREAM(?:_\w+)?|socket hang up|Premature close|PING timed out|connection aborted)\b/i,
];

/**
 * Extracts a Cursor ACP swallowed `Error: RetriableError: ...` from the trailing
 * non-empty line of the attempt's last assistant message. Matching only the final
 * non-empty line avoids false positives when prose or fenced code blocks quote the
 * error text mid-message.
 */
export function extractTrailingRetriableError(lastAssistantText: string | null): string | null {
  if (!lastAssistantText) return null;
  const lines = lastAssistantText.replace(/\r\n?/g, "\n").split("\n");
  let lastNonEmptyLine: string | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]?.trimEnd() ?? "";
    if (trimmed.length > 0) {
      lastNonEmptyLine = trimmed;
      break;
    }
  }
  if (!lastNonEmptyLine) return null;
  const match = RETRIABLE_ERROR_LINE_PATTERN.exec(lastNonEmptyLine);
  return match ? lastNonEmptyLine : null;
}

export function extractRetriableError(event: PluginTurnFinishEvent): string | null {
  if (event.outcome.kind === "completed") {
    return extractTrailingRetriableError(event.lastAssistantText);
  }
  const message = event.outcome.error.message.trim();
  if (!message) return null;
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
  if (!matchedError) {
    return { action: "finish" };
  }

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

// ---------------------------------------------------------------------------
// Antigravity 5h quota auto-wait & resume policy (pure ACP, zero `agy -p`)
// ---------------------------------------------------------------------------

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
  let matchedAny = false;

  for (const match of expr.matchAll(tokenRegex)) {
    const value = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (!Number.isFinite(value) || value < 0) continue;
    matchedAny = true;
    if (unit.startsWith("d")) totalMs += value * 86_400_000;
    else if (unit.startsWith("h")) totalMs += value * 3_600_000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else if (unit.startsWith("s")) totalMs += value * 1_000;
  }

  return matchedAny && totalMs > 0 ? totalMs : null;
}

function extractStandaloneAssistantQuotaNotice(lastAssistantText: string | null): string | null {
  if (!lastAssistantText) return null;
  const trimmed = lastAssistantText.trim();
  if (!trimmed) return null;

  if (
    trimmed.length <= 400 &&
    STANDALONE_NOTICE_PREFIX.test(trimmed) &&
    STRICT_QUOTA_PATTERNS.some((pattern) => pattern.test(trimmed))
  ) {
    return trimmed;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastLine = lines[lines.length - 1];
  if (lastLine && lastLine.length <= 400 && TRAILING_WARNING_LINE.test(lastLine)) {
    return lastLine;
  }

  return null;
}

export interface AntigravityQuotaNotice {
  summary: string;
  resetsInMs: number | null;
}

export function extractAntigravityQuotaNotice(
  event: PluginTurnFinishEvent,
): AntigravityQuotaNotice | null {
  if (event.outcome.kind === "failed") {
    const errorBlob = [event.outcome.error.code ?? "", event.outcome.error.message]
      .join(" ")
      .trim();
    if (
      STRICT_QUOTA_PATTERNS.some((pattern) => pattern.test(errorBlob)) ||
      LOOSE_FAILED_QUOTA_PATTERNS.some((pattern) => pattern.test(errorBlob))
    ) {
      return {
        summary: errorBlob.slice(0, 240),
        resetsInMs: parseResetDurationMs(errorBlob),
      };
    }
    return null;
  }

  const notice = extractStandaloneAssistantQuotaNotice(event.lastAssistantText);
  if (!notice) return null;
  return {
    summary: notice.slice(0, 240),
    resetsInMs: parseResetDurationMs(notice),
  };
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
  const sameDay =
    nowDate.getFullYear() === target.getFullYear() &&
    nowDate.getMonth() === target.getMonth() &&
    nowDate.getDate() === target.getDate();
  if (sameDay) return clock;
  return `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())} ${clock}`;
}

// ---------------------------------------------------------------------------
// Antigravity stale-process model catalog recovery (`MODEL_PLACEHOLDER_...`)
// ---------------------------------------------------------------------------

const ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN =
  /\b(?:failed to construct executor|generating and executing)\b[\s\S]{0,160}\bunknown model key\s+MODEL_PLACEHOLDER_[A-Z0-9_]+\s*:\s*model not found\b/i;

const ANTIGRAVITY_STANDALONE_MODEL_WARNING_PREFIX =
  /^(?:⚠\s*)?(?:failed to construct executor\b|generating and executing\b)/i;

const ANTIGRAVITY_TRAILING_WARNING_LINE_PREFIX = /^⚠\s*/;

function extractStandaloneAssistantModelNotFoundNotice(
  lastAssistantText: string | null,
): string | null {
  if (!lastAssistantText) return null;
  const trimmed = lastAssistantText.trim();
  if (!trimmed) return null;

  if (
    trimmed.length <= 400 &&
    ANTIGRAVITY_STANDALONE_MODEL_WARNING_PREFIX.test(trimmed) &&
    ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN.test(trimmed)
  ) {
    return trimmed.slice(0, 240);
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastLine = lines[lines.length - 1];
  if (
    lastLine &&
    lastLine.length <= 400 &&
    ANTIGRAVITY_TRAILING_WARNING_LINE_PREFIX.test(lastLine) &&
    ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN.test(lastLine)
  ) {
    return lastLine.slice(0, 240);
  }

  return null;
}

export function extractAntigravityModelNotFoundNotice(
  event: PluginTurnFinishEvent,
): string | null {
  if (event.outcome.kind === "failed") {
    const errorBlob = [event.outcome.error.code ?? "", event.outcome.error.message]
      .join(" ")
      .trim();
    return ANTIGRAVITY_MODEL_NOT_FOUND_PATTERN.test(errorBlob) ? errorBlob.slice(0, 240) : null;
  }
  return extractStandaloneAssistantModelNotFoundNotice(event.lastAssistantText);
}

function evaluateAntigravityModelReload(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
): TurnRetryDecision | null {
  if (!config.antigravityModelReloadEnabled || config.antigravityMaxModelReloads <= 0) {
    return null;
  }
  const modelNotice = extractAntigravityModelNotFoundNotice(event);
  if (!modelNotice) {
    return null;
  }
  if (event.attempt < config.antigravityMaxModelReloads) {
    const nextAttempt = event.attempt + 1;
    const delayMs = computeExponentialBackoffMs(
      event.attempt,
      config.antigravityModelReloadBaseDelayMs,
    );
    return {
      action: "continue",
      prompt: config.antigravityModelReloadPrompt,
      delayMs,
      reloadSession: true,
      statusLabel: `Antigravity 模型状态异常，正在重启会话进程并自动继续（第 ${nextAttempt}/${config.antigravityMaxModelReloads} 次）`,
    };
  }
  return {
    action: "fail",
    error: `Antigravity model catalog recovery exhausted after ${config.antigravityMaxModelReloads} session reloads: ${modelNotice}`,
    code: "antigravity_model_reload_exhausted",
  };
}

// ---------------------------------------------------------------------------
// Antigravity transient upstream 404 recovery (`NOT_FOUND (code 404)`)
// ---------------------------------------------------------------------------

const ANTIGRAVITY_TRANSIENT_NOT_FOUND_ERROR_PATTERN =
  /\b(?:NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found|transport error\s*\(\s*NotFound,\s*HTTP\s+404\s*\)\s*:\s*Requested entity was not found)\b/i;

const ANTIGRAVITY_TRANSIENT_NOT_FOUND_LINE_PATTERN =
  /^⚠\s*(?:(?:agent executor error\s*:\s*)?(?:generating and executing\s*:\s*)?transport error\s*\(\s*NotFound,\s*HTTP\s+404\s*\)\s*:\s*Requested entity was not found\.?(?:\s*:\s*NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found\.?)?|NOT_FOUND\s*\(\s*code\s+404\s*\)\s*:\s*Requested entity was not found\.?)$/i;

function extractTrailingAssistantTransientNotFoundNotice(
  lastAssistantText: string | null,
): string | null {
  if (!lastAssistantText) return null;
  const lines = lastAssistantText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastLine = lines[lines.length - 1];
  if (
    lastLine &&
    lastLine.length <= 400 &&
    ANTIGRAVITY_TRANSIENT_NOT_FOUND_LINE_PATTERN.test(lastLine)
  ) {
    return lastLine.slice(0, 240);
  }
  return null;
}

export function extractAntigravityTransientNotFoundNotice(
  event: PluginTurnFinishEvent,
): string | null {
  if (event.outcome.kind === "failed") {
    const errorBlob = [event.outcome.error.code ?? "", event.outcome.error.message]
      .join(" ")
      .trim();
    return ANTIGRAVITY_TRANSIENT_NOT_FOUND_ERROR_PATTERN.test(errorBlob)
      ? errorBlob.slice(0, 240)
      : null;
  }
  return extractTrailingAssistantTransientNotFoundNotice(event.lastAssistantText);
}

function evaluateAntigravityTransientNotFound(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
): TurnRetryDecision | null {
  if (!config.antigravityTransientRetryEnabled || config.antigravityMaxTransientRetries <= 0) {
    return null;
  }
  const notice = extractAntigravityTransientNotFoundNotice(event);
  if (!notice) {
    return null;
  }
  if (event.attempt < config.antigravityMaxTransientRetries) {
    const nextAttempt = event.attempt + 1;
    const delayMs = computeExponentialBackoffMs(
      event.attempt,
      config.antigravityTransientRetryBaseDelayMs,
    );
    return {
      action: "continue",
      prompt: config.antigravityTransientRetryPrompt,
      delayMs,
      statusLabel: `Antigravity 上游偶发 404，正在自动重试（第 ${nextAttempt}/${config.antigravityMaxTransientRetries} 次）`,
    };
  }
  const retryWord = config.antigravityMaxTransientRetries === 1 ? "retry" : "retries";
  return {
    action: "fail",
    error: `Antigravity transient 404 recovery exhausted after ${config.antigravityMaxTransientRetries} ${retryWord}: ${notice}`,
    code: "antigravity_transient_not_found_exhausted",
  };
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
  const modelReloadDecision = evaluateAntigravityModelReload(event, config);
  if (modelReloadDecision) {
    return {
      decision: modelReloadDecision,
      reason: "antigravity_model_reload",
      maxAttempts: config.antigravityMaxModelReloads,
    };
  }

  const transientNotFoundDecision = evaluateAntigravityTransientNotFound(event, config);
  if (transientNotFoundDecision) {
    return {
      decision: transientNotFoundDecision,
      reason: "antigravity_transient_not_found",
      maxAttempts: config.antigravityMaxTransientRetries,
    };
  }

  if (!config.antigravityQuotaResumeEnabled || config.antigravityMaxResumes <= 0) {
    return { decision: { action: "finish" } };
  }

  const notice = extractAntigravityQuotaNotice(event);
  if (!notice) {
    return { decision: { action: "finish" } };
  }

  if (WEEKLY_QUOTA_HINT.test(notice.summary)) {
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
  if (!config.enabled) {
    return { decision: { action: "finish" } };
  }
  if (event.agent.background && !config.includeBackgroundAgents) {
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
