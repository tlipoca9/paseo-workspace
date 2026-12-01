import { defineSettings } from "@getpaseo/plugin";
import type {
  PluginTurnFinishDecision,
  PluginTurnFinishEvent,
} from "@getpaseo/plugin/server";
import { z } from "zod";

export const DEFAULT_CONTINUATION_PROMPT =
  "The previous response was interrupted by a transient transport error. Resume immediately from where you left off without repeating completed work.";

export const MAX_BACKOFF_MS = 60_000;

export const turnRetrySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  maxRetries: z.number().int().min(0).max(10).default(3),
  baseDelayMs: z.number().int().min(0).max(30_000).default(1_000),
  includeBackgroundAgents: z.boolean().default(true),
  continuationPrompt: z
    .string()
    .refine((value) => value.trim().length > 0, "continuationPrompt must be non-empty")
    .default(DEFAULT_CONTINUATION_PROMPT),
});

export type TurnRetryConfig = z.infer<typeof turnRetrySettingsSchema>;

export const TURN_RETRY_DEFAULTS: TurnRetryConfig = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 1_000,
  includeBackgroundAgents: true,
  continuationPrompt: DEFAULT_CONTINUATION_PROMPT,
};

export const turnRetrySettingsDefinition = defineSettings({
  id: "turn-retry",
  scope: "host",
  version: 1,
  schema: turnRetrySettingsSchema,
});

const RETRIABLE_ERROR_LINE_PATTERN = /^Error:\s+RetriableError:\s*(.+)$/;
const RETRIABLE_ERROR_MESSAGE_PATTERN = /\bRetriableError:\s*(.+)$/;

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
  const match = RETRIABLE_ERROR_MESSAGE_PATTERN.exec(message);
  return match ? message : null;
}

export function computeExponentialBackoffMs(attempt: number, baseDelayMs: number): number {
  if (baseDelayMs <= 0) return 0;
  const exponent = Math.max(0, Math.min(attempt, 10));
  return Math.min(MAX_BACKOFF_MS, baseDelayMs * 2 ** exponent);
}

export function evaluateTurnFinish(
  event: PluginTurnFinishEvent,
  config: TurnRetryConfig,
): PluginTurnFinishDecision {
  if (!config.enabled) {
    return { action: "finish" };
  }
  if (event.agent.provider !== "cursor") {
    return { action: "finish" };
  }
  if (event.agent.background && !config.includeBackgroundAgents) {
    return { action: "finish" };
  }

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
