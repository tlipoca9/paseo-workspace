import type { OmRelevance } from "../shared/om-contracts.ts";
import {
  estimateTokens,
  observationLineTokens,
  observationToSummaryLine,
  reflectionLineTokens,
  reflectionToSummaryLine,
} from "./tokens.ts";
import type {
  DropRecord,
  FoldRecord,
  ObservationCoverage,
  ObservationRecord,
  ReflectionRecord,
} from "./types.ts";

export const SUMMARY_OBSERVATIONS_MIN_SHARE = 0.5;

const CONTEXT_USAGE_INSTRUCTIONS = `These are condensed memories from earlier in this session.

- Reflections: stable, long-lived facts about the user, project, decisions, and constraints. Reflection lines include 12-character ids in brackets.
- Observations: timestamped events from the conversation history, in chronological order. Observation lines include 12-character ids in brackets.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.

When exact source context is needed for precision or traceability, use the \`om_recall\` tool with the relevant observation or reflection id. This is especially useful when a reflection materially affects a decision or is too compressed to continue confidently. Do not use \`om_recall\` as broad search or inject raw source unless it is needed.`;

export interface ProjectionInput {
  observations: ObservationRecord[];
  reflections: ReflectionRecord[];
  drops: DropRecord[];
  latestFold: FoldRecord | null;
}

export interface FullProjectionResult {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  droppedObservationIds: Set<string>;
}

export function computeFullProjection(input: {
  observations: ObservationRecord[];
  reflections: ReflectionRecord[];
  drops: DropRecord[];
  upToSeq?: number;
}): FullProjectionResult {
  const maxSeq = input.upToSeq ?? Number.POSITIVE_INFINITY;
  const droppedObservationIds = new Set<string>();
  for (const drop of input.drops) {
    if (drop.seq <= maxSeq) droppedObservationIds.add(drop.observationId);
  }
  const observations = input.observations.filter(
    (obs) => obs.seq <= maxSeq && !droppedObservationIds.has(obs.id),
  );
  const reflections = input.reflections.filter((ref) => ref.seq <= maxSeq);
  return { reflections, observations, droppedObservationIds };
}

export function computeVisibleProjection(input: ProjectionInput): {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  folded: boolean;
} {
  if (!input.latestFold) {
    return { reflections: [], observations: [], folded: false };
  }
  const obsById = new Map(input.observations.map((o) => [o.id, o]));
  const refById = new Map(input.reflections.map((r) => [r.id, r]));
  const observations: ObservationRecord[] = [];
  for (const id of input.latestFold.observationIds) {
    const obs = obsById.get(id);
    if (obs) observations.push(obs);
  }
  const reflections: ReflectionRecord[] = [];
  for (const id of input.latestFold.reflectionIds) {
    const ref = refById.get(id);
    if (ref) reflections.push(ref);
  }
  return { reflections, observations, folded: true };
}

export interface CompactionProjectionResult {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  fullFold: boolean;
  poolTokens: number;
}

/**
 * V3 Compaction Projection:
 * - Holds the reflection/drop boundary at `lastFullFoldSeq` unless the active
 *   observation pool has reached `observationsPoolMaxTokens` (or no fold has happened yet
 *   and reflections/drops exist — wait: in V3, `lastFullFoldSeq === 0` holds reflections/drops
 *   until pool >= max OR allows first fold when reflections exist? Actually in V3
 *   `compactionProjection` folds ONLY observations on cheap compactions so the prefix
 *   stays cache-stable, and folds reflections + drops whenever active observations
 *   at the held boundary >= `observationsPoolMaxTokens` or when `forceFullFold` is set).
 * - In Paseo, same-provider rollover opens a fresh session (new KV cache anyway!), so
 *   when `alwaysIncludeReflectionsOnFreshSession` is true (default), we still track
 *   `fullFold` faithfully while letting freshly crystallized reflections be visible immediately
 *   on rollover if desired, OR strictly following V3 prefix-stability when `preservePrefixStability`
 *   is true.
 */
export function computeCompactionProjection(input: {
  observations: ObservationRecord[];
  reflections: ReflectionRecord[];
  drops: DropRecord[];
  lastFullFoldSeq: number;
  observationsPoolMaxTokens: number;
  forceFullFold?: boolean;
}): CompactionProjectionResult {
  const heldDrops = new Set<string>();
  for (const drop of input.drops) {
    if (drop.seq <= input.lastFullFoldSeq) heldDrops.add(drop.observationId);
  }
  const heldObservations = input.observations.filter((obs) => !heldDrops.has(obs.id));
  const heldPoolTokens = heldObservations.reduce(
    (sum, obs) => sum + observationLineTokens(obs),
    0,
  );

  const shouldFullFold =
    Boolean(input.forceFullFold) ||
    heldPoolTokens >= input.observationsPoolMaxTokens ||
    (input.lastFullFoldSeq === 0 && input.reflections.length > 0 && input.drops.length === 0);

  if (shouldFullFold) {
    const full = computeFullProjection({
      observations: input.observations,
      reflections: input.reflections,
      drops: input.drops,
    });
    const fullPoolTokens = full.observations.reduce(
      (sum, obs) => sum + observationLineTokens(obs),
      0,
    );
    return {
      reflections: full.reflections,
      observations: full.observations,
      fullFold: true,
      poolTokens: fullPoolTokens,
    };
  }

  const heldReflections = input.reflections.filter((ref) => ref.seq <= input.lastFullFoldSeq);
  return {
    reflections: heldReflections,
    observations: heldObservations,
    fullFold: false,
    poolTokens: heldPoolTokens,
  };
}

export interface ProjectionDiff {
  unfoldedObservations: number;
  unfoldedReflections: number;
  unfoldedDrops: number;
}

export function computeProjectionDiff(
  full: { observations: ObservationRecord[]; reflections: ReflectionRecord[] },
  visible: { observations: ObservationRecord[]; reflections: ReflectionRecord[] },
): ProjectionDiff {
  const visibleObsIds = new Set(visible.observations.map((o) => o.id));
  const fullObsIds = new Set(full.observations.map((o) => o.id));
  const visibleRefIds = new Set(visible.reflections.map((r) => r.id));

  let unfoldedObservations = 0;
  for (const obs of full.observations) {
    if (!visibleObsIds.has(obs.id)) unfoldedObservations++;
  }
  let unfoldedDrops = 0;
  for (const obs of visible.observations) {
    if (!fullObsIds.has(obs.id)) unfoldedDrops++;
  }
  let unfoldedReflections = 0;
  for (const ref of full.reflections) {
    if (!visibleRefIds.has(ref.id)) unfoldedReflections++;
  }
  return { unfoldedObservations, unfoldedReflections, unfoldedDrops };
}

export interface RenderedSummary {
  text: string;
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  omittedReflections: number;
  omittedObservations: number;
}

function selectWithinBudget<T>(
  records: T[],
  line: (record: T) => string,
  budget: number,
  from: "newest" | "oldest" = "newest",
): { kept: T[]; tokens: number } {
  const keptIndexes: number[] = [];
  let tokens = 0;
  const order =
    from === "newest"
      ? records.map((_, i) => records.length - 1 - i)
      : records.map((_, i) => i);
  for (const idx of order) {
    const record = records[idx];
    if (!record) continue;
    const cost = estimateTokens(line(record)) + 1;
    if (tokens + cost > budget) continue;
    tokens += cost;
    keptIndexes.push(idx);
  }
  keptIndexes.sort((a, b) => a - b);
  return {
    kept: keptIndexes.map((idx) => records[idx]!).filter(Boolean),
    tokens,
  };
}

export function renderSummaryWithBudget(
  reflections: ReflectionRecord[],
  observations: ObservationRecord[],
  options: { maxTokens?: number } = {},
): RenderedSummary {
  if (reflections.length === 0 && observations.length === 0) {
    return {
      text: "",
      reflections: [],
      observations: [],
      omittedReflections: 0,
      omittedObservations: 0,
    };
  }

  let keptReflections = reflections;
  let keptObservations = observations;
  const maxTokens = options.maxTokens;
  if (maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0) {
    const fixed =
      estimateTokens(CONTEXT_USAGE_INSTRUCTIONS) +
      estimateTokens("## Reflections\n## Observations\n\n\n\n") +
      40;
    const budget = Math.max(0, maxTokens - fixed);
    const reserved = selectWithinBudget(
      observations,
      observationToSummaryLine,
      Math.floor(budget * SUMMARY_OBSERVATIONS_MIN_SHARE),
      "newest",
    );
    const pickedReflections = selectWithinBudget(
      reflections,
      reflectionToSummaryLine,
      budget - reserved.tokens,
      "newest",
    );
    keptReflections = pickedReflections.kept;
    keptObservations = selectWithinBudget(
      observations,
      observationToSummaryLine,
      budget - pickedReflections.tokens,
      "newest",
    ).kept;
  }

  const omittedReflections = reflections.length - keptReflections.length;
  const omittedObservations = observations.length - keptObservations.length;
  const parts: string[] = [CONTEXT_USAGE_INSTRUCTIONS];
  if (keptReflections.length > 0) {
    parts.push(`## Reflections\n${keptReflections.map(reflectionToSummaryLine).join("\n")}`);
  }
  if (keptObservations.length > 0) {
    parts.push(`## Observations\n${keptObservations.map(observationToSummaryLine).join("\n")}`);
  }
  if (omittedReflections > 0 || omittedObservations > 0) {
    const omitted: string[] = [];
    if (omittedReflections > 0) {
      omitted.push(
        `${omittedReflections} older reflection${omittedReflections === 1 ? "" : "s"}`,
      );
    }
    if (omittedObservations > 0) {
      omitted.push(
        `${omittedObservations} older observation${omittedObservations === 1 ? "" : "s"}`,
      );
    }
    parts.push(
      `(${omitted.join(" and ")} omitted to fit the summary budget; they remain in the session memory ledger and can be viewed in the Observational Memory panel.)`,
    );
  }
  return {
    text: parts.join("\n\n"),
    reflections: keptReflections,
    observations: keptObservations,
    omittedReflections,
    omittedObservations,
  };
}

export interface WorkerMemorySlice {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  omittedReflections: number;
  omittedObservations: number;
}

export function boundWorkerMemory(
  reflections: ReflectionRecord[],
  observations: ObservationRecord[],
  maxTokens: number,
  options: { observationsFrom?: "newest" | "oldest" } = {},
): WorkerMemorySlice {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return {
      reflections,
      observations,
      omittedReflections: 0,
      omittedObservations: 0,
    };
  }
  const from = options.observationsFrom ?? "newest";
  const reserved = selectWithinBudget(
    observations,
    observationToSummaryLine,
    Math.floor(maxTokens / 2),
    from,
  );
  const pickedReflections = selectWithinBudget(
    reflections,
    reflectionToSummaryLine,
    maxTokens - reserved.tokens,
    "newest",
  );
  const pickedObservations = selectWithinBudget(
    observations,
    observationToSummaryLine,
    maxTokens - pickedReflections.tokens,
    from,
  );
  return {
    reflections: pickedReflections.kept,
    observations: pickedObservations.kept,
    omittedReflections: reflections.length - pickedReflections.kept.length,
    omittedObservations: observations.length - pickedObservations.kept.length,
  };
}

export function computeObservationCoverage(
  observations: ObservationRecord[],
  reflections: ReflectionRecord[],
): Map<string, ObservationCoverage> {
  const counts = new Map<string, number>();
  for (const ref of reflections) {
    const seen = new Set<string>();
    for (const obsId of ref.supportingObservationIds) {
      if (seen.has(obsId)) continue;
      seen.add(obsId);
      counts.set(obsId, (counts.get(obsId) ?? 0) + 1);
    }
  }
  const result = new Map<string, ObservationCoverage>();
  for (const obs of observations) {
    const count = counts.get(obs.id) ?? 0;
    result.set(obs.id, count >= 2 ? "strong" : count === 1 ? "partial" : "none");
  }
  return result;
}

export interface ObservationPoolMetrics {
  activeCount: number;
  poolTokens: number;
  targetTokens: number;
  tokensOverTarget: number;
  avgTokensPerObservation: number;
  maxDropsAllowed: number;
}

export function computeObservationPoolMetrics(
  activeObservations: ObservationRecord[],
  targetTokens: number,
): ObservationPoolMetrics {
  const activeCount = activeObservations.length;
  const poolTokens = activeObservations.reduce(
    (sum, obs) => sum + observationLineTokens(obs),
    0,
  );
  const tokensOverTarget = Math.max(0, poolTokens - targetTokens);
  const avgTokensPerObservation = activeCount > 0 ? poolTokens / activeCount : 0;
  const maxDropsAllowed =
    tokensOverTarget > 0 && avgTokensPerObservation > 0
      ? Math.min(activeCount, Math.ceil(tokensOverTarget / avgTokensPerObservation))
      : 0;
  return {
    activeCount,
    poolTokens,
    targetTokens,
    tokensOverTarget,
    avgTokensPerObservation,
    maxDropsAllowed,
  };
}

const COVERAGE_RANK: Record<ObservationCoverage, number> = {
  strong: 0,
  partial: 1,
  none: 2,
};

const RELEVANCE_RANK: Record<OmRelevance, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/**
 * V3 deterministic dropper candidate selector:
 * deduplicates, filters to active observation IDs, ranks by
 * (coverage desc [strong < partial < none], relevance asc [low < medium < high < critical],
 * age asc [older first], proposal order), and caps at `maxDropsAllowed`.
 */
export function selectDropCandidates(input: {
  proposedIds: string[];
  activeObservations: ObservationRecord[];
  coverageById: Map<string, ObservationCoverage>;
  maxDropsAllowed: number;
}): string[] {
  if (input.maxDropsAllowed <= 0) return [];
  const activeIndex = new Map<string, { obs: ObservationRecord; index: number }>();
  input.activeObservations.forEach((obs, index) => {
    activeIndex.set(obs.id, { obs, index });
  });

  const unique: { id: string; obs: ObservationRecord; ageIndex: number; proposalIndex: number }[] =
    [];
  const seen = new Set<string>();
  input.proposedIds.forEach((rawId, proposalIndex) => {
    const id = rawId.trim().toLowerCase();
    if (!id || seen.has(id)) return;
    const entry = activeIndex.get(id);
    if (!entry) return;
    seen.add(id);
    unique.push({ id, obs: entry.obs, ageIndex: entry.index, proposalIndex });
  });

  unique.sort((a, b) => {
    const covA = COVERAGE_RANK[input.coverageById.get(a.id) ?? "none"];
    const covB = COVERAGE_RANK[input.coverageById.get(b.id) ?? "none"];
    if (covA !== covB) return covA - covB;
    const relA = RELEVANCE_RANK[a.obs.relevance];
    const relB = RELEVANCE_RANK[b.obs.relevance];
    if (relA !== relB) return relA - relB;
    if (a.ageIndex !== b.ageIndex) return a.ageIndex - b.ageIndex;
    return a.proposalIndex - b.proposalIndex;
  });

  return unique.slice(0, input.maxDropsAllowed).map((item) => item.id);
}

export function totalReflectionTokens(reflections: ReflectionRecord[]): number {
  return reflections.reduce((sum, ref) => sum + reflectionLineTokens(ref), 0);
}
