import { createHash } from "node:crypto";
import type { ObservationalMemorySettings } from "../shared/om-contracts.ts";
import type { ObservationRecord, ReflectionRecord } from "./types.ts";

/** Default chars-per-token heuristic used by the observational memory pipeline. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/** Deterministic 12-character lowercase hex ID from normalized content. */
export function hashRecordId(content: string): string {
  return createHash("sha256").update(content.trim()).digest("hex").slice(0, 12);
}

export function isValidRecordId(id: string): boolean {
  return /^[0-9a-f]{12}$/.test(id);
}

export function formatLocalTimestamp(dateInput: Date | string | number = new Date()): string {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) {
    return formatLocalTimestamp(new Date());
  }
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function observationToSummaryLine(
  observation: Pick<ObservationRecord, "id" | "timestamp" | "relevance" | "content">,
): string {
  return `[${observation.id}] ${observation.timestamp} [${observation.relevance}] ${observation.content}`;
}

export function reflectionToSummaryLine(
  reflection: Pick<ReflectionRecord, "id" | "content">,
): string {
  return `[${reflection.id}] ${reflection.content}`;
}

export function observationLineTokens(
  observation: Pick<ObservationRecord, "id" | "timestamp" | "relevance" | "content">,
): number {
  return estimateTokens(observationToSummaryLine(observation)) + 1;
}

export function reflectionLineTokens(
  reflection: Pick<ReflectionRecord, "id" | "content">,
): number {
  return estimateTokens(reflectionToSummaryLine(reflection)) + 1;
}

/**
 * Antigravity's built-in CHECKPOINT compaction fires around ~512k tokens even on
 * 1M-window models. Cap the effective window used for rollover thresholds below
 * that ceiling so ratio-mode rollover can fire before provider-internal compaction.
 */
export const ANTIGRAVITY_PRE_CHECKPOINT_WINDOW_CAP = 500_000;

export function resolveEffectiveCompactionWindow(
  contextWindowMaxTokens: number | null | undefined,
  provider?: string | null,
): number | null {
  if (
    !contextWindowMaxTokens ||
    !Number.isFinite(contextWindowMaxTokens) ||
    contextWindowMaxTokens <= 0
  ) {
    return null;
  }
  if (provider?.trim().toLowerCase() === "antigravity") {
    return Math.min(contextWindowMaxTokens, ANTIGRAVITY_PRE_CHECKPOINT_WINDOW_CAP);
  }
  return contextWindowMaxTokens;
}

export function resolveCompactAfterTokens(
  settings: Pick<
    ObservationalMemorySettings,
    "compactAfterTokensMode" | "compactAfterTokens" | "compactAfterTokensRatio"
  >,
  contextWindowMaxTokens: number | null | undefined,
  provider?: string | null,
): number {
  const effectiveWindow = resolveEffectiveCompactionWindow(contextWindowMaxTokens, provider);
  if (settings.compactAfterTokensMode === "ratio" && effectiveWindow) {
    return Math.max(10_000, Math.floor(effectiveWindow * settings.compactAfterTokensRatio));
  }
  if (effectiveWindow) {
    // Never let a static calibrated threshold exceed 85% of a smaller window.
    return Math.min(settings.compactAfterTokens, Math.floor(effectiveWindow * 0.85));
  }
  return settings.compactAfterTokens;
}

export function resolveSummaryMaxTokens(
  settings: Pick<ObservationalMemorySettings, "compactionSummaryMaxTokens">,
  contextWindowMaxTokens: number | null | undefined,
): number {
  if (settings.compactionSummaryMaxTokens > 0) return settings.compactionSummaryMaxTokens;
  if (contextWindowMaxTokens && contextWindowMaxTokens > 0) {
    return Math.max(4_000, Math.floor(contextWindowMaxTokens * 0.125));
  }
  return 8_000;
}

export function resolveWorkerMemoryMaxTokens(
  settings: Pick<ObservationalMemorySettings, "workerMemoryMaxTokens">,
  workerContextWindow: number | null | undefined,
): number {
  if (settings.workerMemoryMaxTokens > 0) return settings.workerMemoryMaxTokens;
  if (workerContextWindow && workerContextWindow > 0) {
    return Math.max(8_000, Math.floor(workerContextWindow * 0.25));
  }
  return 16_000;
}

export function resolveObserverChunkMaxTokens(
  settings: Pick<ObservationalMemorySettings, "observerChunkMaxTokens">,
  workerContextWindow: number | null | undefined,
): number {
  if (settings.observerChunkMaxTokens > 0) return settings.observerChunkMaxTokens;
  if (workerContextWindow && workerContextWindow > 0) {
    return Math.max(16_000, Math.floor(workerContextWindow * 0.2));
  }
  return 60_000;
}
