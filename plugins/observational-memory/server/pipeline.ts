import type { ObservationalMemorySettings, OmWorkerActivity } from "../shared/om-contracts.ts";
import { resolveWorkerRoute } from "../shared/om-contracts.ts";
import type { ObservationalMemoryLedgerStore } from "./ledger-store.ts";
import {
  boundWorkerMemory,
  computeFullProjection,
  computeObservationCoverage,
  computeObservationPoolMetrics,
  selectDropCandidates,
} from "./projection.ts";
import {
  buildDropperUserPrompt,
  buildObserverUserPrompt,
  buildReflectorUserPrompt,
  DROPPER_SYSTEM,
  OBSERVER_SYSTEM,
  parseDropperOutput,
  parseObserverOutput,
  parseReflectorOutput,
  REFLECTOR_SYSTEM,
} from "./prompts.ts";
import { selectOldestChunk } from "./serialize.ts";
import {
  formatLocalTimestamp,
  hashRecordId,
  observationLineTokens,
  reflectionLineTokens,
  resolveObserverChunkMaxTokens,
  resolveWorkerMemoryMaxTokens,
} from "./tokens.ts";
import type { DropRecord, ObservationRecord, ReflectionRecord } from "./types.ts";
import type {
  OmWorkerRunner,
  WorkerExecutionRequest,
  WorkerExecutionResult,
} from "./worker-runner.ts";

const MAX_WORKER_PARSE_RETRIES = 1;

async function runAndParseWorkerOutput<T>(input: {
  runner: OmWorkerRunner;
  request: WorkerExecutionRequest;
  parse: (rawText: string) => T;
}): Promise<{ execution: WorkerExecutionResult; parsed: T }> {
  let attempt = 0;
  let lastParseError: unknown = null;

  while (true) {
    const userPrompt =
      attempt === 0
        ? input.request.userPrompt
        : [
            input.request.userPrompt,
            [
              "## Retry Notice (Strict JSON Required)",
              `Your previous response could not be parsed (${lastParseError instanceof Error ? lastParseError.message : String(lastParseError)}).`,
              'Return ONLY a single strictly valid JSON object wrapped inside <om-json>...</om-json>. Escape every internal double quote as \\" and separate all array items and object properties with commas.',
            ].join("\n"),
          ].join("\n\n");

    const execution = await input.runner.run({
      ...input.request,
      userPrompt,
    });

    try {
      const parsed = input.parse(execution.text);
      return { execution, parsed };
    } catch (parseErr) {
      if (attempt >= MAX_WORKER_PARSE_RETRIES) {
        throw parseErr;
      }
      lastParseError = parseErr;
      attempt += 1;
    }
  }
}

export interface PipelineHooks {
  onActivityChange?: (agentId: string, activity: OmWorkerActivity) => void;
  getWorkerContextWindow?: (provider: string, model: string | null) => number | null;
  shouldStop?: () => boolean;
}

export interface ObserverPassResult {
  ran: boolean;
  recorded: number;
  rejected: number;
  advancedToSeq: number;
  deliberateEmpty: boolean;
  usedTarget?: string;
}

export interface ReflectorPassResult {
  ran: boolean;
  recordedReflections: number;
  rejectedReflections: number;
  droppedObservations: number;
  advancedToSeq: number;
  usedTarget?: string;
}

export async function runObserverPass(input: {
  store: ObservationalMemoryLedgerStore;
  runner: OmWorkerRunner;
  settings: ObservationalMemorySettings;
  agentId: string;
  force?: boolean;
  hooks?: PipelineHooks;
}): Promise<ObserverPassResult> {
  const { store, runner, settings, agentId, force = false, hooks } = input;
  const meta = store.getAgentMeta(agentId);
  if (!meta || !meta.provider) {
    return { ran: false, recorded: 0, rejected: 0, advancedToSeq: 0, deliberateEmpty: false };
  }

  const unobserved = store.listSourceEntriesAfter(agentId, meta.observedUpToSeq);
  const unobservedTokens = unobserved.reduce((sum, entry) => sum + entry.tokenCount, 0);

  if (!force) {
    if (unobservedTokens < settings.observeAfterTokens) {
      return {
        ran: false,
        recorded: 0,
        rejected: 0,
        advancedToSeq: meta.observedUpToSeq,
        deliberateEmpty: false,
      };
    }
    // Deliberate-empty backoff: wait until another `observeAfterTokens` of raw tokens arrive.
    if (
      meta.emptyObserveWatermarkTokens > 0 &&
      unobservedTokens < meta.emptyObserveWatermarkTokens + settings.observeAfterTokens
    ) {
      return {
        ran: false,
        recorded: 0,
        rejected: 0,
        advancedToSeq: meta.observedUpToSeq,
        deliberateEmpty: false,
      };
    }
  } else if (unobserved.length === 0) {
    return {
      ran: false,
      recorded: 0,
      rejected: 0,
      advancedToSeq: meta.observedUpToSeq,
      deliberateEmpty: false,
    };
  }

  const route = resolveWorkerRoute(settings, meta.provider, meta.model, "observer");
  const workerWindow = hooks?.getWorkerContextWindow?.(route.provider, route.model) ?? null;
  const chunkMaxTokens = resolveObserverChunkMaxTokens(settings, workerWindow);
  const memoryMaxTokens = resolveWorkerMemoryMaxTokens(settings, workerWindow);

  const { chunk } = selectOldestChunk(unobserved, chunkMaxTokens);
  if (chunk.length === 0) {
    return {
      ran: false,
      recorded: 0,
      rejected: 0,
      advancedToSeq: meta.observedUpToSeq,
      deliberateEmpty: false,
    };
  }

  const allObservations = store.listObservations(agentId);
  const allReflections = store.listReflections(agentId);
  const allDrops = store.listDrops(agentId);
  const full = computeFullProjection({
    observations: allObservations,
    reflections: allReflections,
    drops: allDrops,
  });
  const bounded = boundWorkerMemory(full.reflections, full.observations, memoryMaxTokens, {
    observationsFrom: "newest",
  });

  const userPrompt = buildObserverUserPrompt({
    reflections: bounded.reflections,
    observations: bounded.observations,
    chunk,
  });

  hooks?.onActivityChange?.(agentId, "observing");
  try {
    const validSourceIds = new Set(chunk.map((item) => item.entryId));
    const fallbackTimestamp = chunk[chunk.length - 1]?.timestamp ?? formatLocalTimestamp();
    const {
      execution,
      parsed: { proposals, rejectedCount },
    } = await runAndParseWorkerOutput({
      runner,
      request: {
        role: "observer",
        parentAgentId: agentId,
        workspaceId: meta.workspaceId,
        cwd: meta.cwd || process.cwd(),
        systemPrompt: OBSERVER_SYSTEM,
        userPrompt,
        route,
      },
      parse: (rawText) => parseObserverOutput(rawText, validSourceIds, fallbackTimestamp),
    });

    const chunkEndSeq = chunk[chunk.length - 1]!.seqEnd;
    const nowIso = new Date().toISOString();

    if (proposals.length === 0) {
      // Deliberate empty: do not advance observedUpToSeq if worker rejected invalid items only?
      // V3 invariant: deliberate empty sets backoff watermark so we retry after +observeAfterTokens.
      store.updateAgentMeta(agentId, {
        emptyObserveWatermarkTokens: unobservedTokens,
        lastError:
          rejectedCount > 0
            ? `Observer returned ${rejectedCount} invalid observation(s) with bad source ids`
            : null,
        lastRunAt: nowIso,
      });
      return {
        ran: true,
        recorded: 0,
        rejected: rejectedCount,
        advancedToSeq: meta.observedUpToSeq,
        deliberateEmpty: rejectedCount === 0,
        usedTarget: execution.usedTarget,
      };
    }

    const toInsert: ObservationRecord[] = proposals.map((proposal) => {
      const id = hashRecordId(proposal.content);
      const tokenCount = observationLineTokens({
        id,
        timestamp: proposal.timestamp,
        relevance: proposal.relevance,
        content: proposal.content,
      });
      return {
        id,
        agentId,
        seq: chunkEndSeq,
        content: proposal.content,
        timestamp: proposal.timestamp,
        relevance: proposal.relevance,
        sourceEntryIds: proposal.sourceEntryIds,
        tokenCount,
        createdAt: nowIso,
      };
    });

    const inserted = store.appendObservations(toInsert);
    store.updateAgentMeta(agentId, {
      observedUpToSeq: Math.max(meta.observedUpToSeq, chunkEndSeq),
      emptyObserveWatermarkTokens: 0,
      lastError: null,
      lastRunAt: nowIso,
    });

    return {
      ran: true,
      recorded: inserted.length,
      rejected: rejectedCount,
      advancedToSeq: Math.max(meta.observedUpToSeq, chunkEndSeq),
      deliberateEmpty: false,
      usedTarget: execution.usedTarget,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.updateAgentMeta(agentId, {
      lastError: `Observer failed: ${message}`,
      lastRunAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    hooks?.onActivityChange?.(agentId, "idle");
  }
}

export async function runReflectorAndDropperPass(input: {
  store: ObservationalMemoryLedgerStore;
  runner: OmWorkerRunner;
  settings: ObservationalMemorySettings;
  agentId: string;
  force?: boolean;
  hooks?: PipelineHooks;
}): Promise<ReflectorPassResult> {
  const { store, runner, settings, agentId, force = false, hooks } = input;
  const meta = store.getAgentMeta(agentId);
  if (!meta || !meta.provider) {
    return {
      ran: false,
      recordedReflections: 0,
      rejectedReflections: 0,
      droppedObservations: 0,
      advancedToSeq: 0,
    };
  }

  const allObservations = store.listObservations(agentId);
  const allReflections = store.listReflections(agentId);
  const allDrops = store.listDrops(agentId);
  const full = computeFullProjection({
    observations: allObservations,
    reflections: allReflections,
    drops: allDrops,
  });

  if (full.observations.length === 0) {
    return {
      ran: false,
      recordedReflections: 0,
      rejectedReflections: 0,
      droppedObservations: 0,
      advancedToSeq: meta.reflectedUpToSeq,
    };
  }

  const unreflectedTokens = store.sumSourceTokensAfter(agentId, meta.reflectedUpToSeq);
  if (!force && unreflectedTokens < settings.reflectAfterTokens) {
    return {
      ran: false,
      recordedReflections: 0,
      rejectedReflections: 0,
      droppedObservations: 0,
      advancedToSeq: meta.reflectedUpToSeq,
    };
  }

  const reflectorRoute = resolveWorkerRoute(settings, meta.provider, meta.model, "reflector");
  const workerWindow =
    hooks?.getWorkerContextWindow?.(reflectorRoute.provider, reflectorRoute.model) ?? null;
  const memoryMaxTokens = resolveWorkerMemoryMaxTokens(settings, workerWindow);

  const boundedForReflector = boundWorkerMemory(
    full.reflections,
    full.observations,
    memoryMaxTokens,
    { observationsFrom: "newest" },
  );
  const coverageBefore = computeObservationCoverage(
    boundedForReflector.observations,
    full.reflections,
  );

  const reflectorPrompt = buildReflectorUserPrompt({
    reflections: boundedForReflector.reflections,
    observations: boundedForReflector.observations,
    coverageById: coverageBefore,
  });

  let recordedReflections = 0;
  let rejectedReflections = 0;
  let droppedObservations = 0;
  const targetSeq = Math.max(meta.observedUpToSeq, meta.syncedUpToSeq);
  let usedTarget = reflectorRoute.target;

  hooks?.onActivityChange?.(agentId, "reflecting");
  try {
    const validObsIds = new Set(boundedForReflector.observations.map((obs) => obs.id));
    const { execution, parsed } = await runAndParseWorkerOutput({
      runner,
      request: {
        role: "reflector",
        parentAgentId: agentId,
        workspaceId: meta.workspaceId,
        cwd: meta.cwd || process.cwd(),
        systemPrompt: REFLECTOR_SYSTEM,
        userPrompt: reflectorPrompt,
        route: reflectorRoute,
      },
      parse: (rawText) => parseReflectorOutput(rawText, validObsIds),
    });
    usedTarget = execution.usedTarget;
    rejectedReflections = parsed.rejectedCount;

    const nowIso = new Date().toISOString();
    if (parsed.proposals.length > 0) {
      const toInsert: ReflectionRecord[] = parsed.proposals.map((proposal) => {
        const id = hashRecordId(proposal.content);
        return {
          id,
          agentId,
          seq: targetSeq,
          content: proposal.content,
          supportingObservationIds: proposal.supportingObservationIds,
          tokenCount: reflectionLineTokens({ id, content: proposal.content }),
          createdAt: nowIso,
        };
      });
      const inserted = store.appendReflections(toInsert);
      recordedReflections = inserted.length;
    }

    store.updateAgentMeta(agentId, {
      reflectedUpToSeq: Math.max(meta.reflectedUpToSeq, targetSeq),
      lastError: null,
      lastRunAt: nowIso,
    });

    // V3 invariant: Dropper runs ONLY after a same-run non-empty reflection AND
    // only when the folded active observation pool exceeds `observationsPoolTargetTokens`.
    if (recordedReflections > 0) {
      const updatedObservations = store.listObservations(agentId);
      const updatedReflections = store.listReflections(agentId);
      const updatedDrops = store.listDrops(agentId);
      const updatedFull = computeFullProjection({
        observations: updatedObservations,
        reflections: updatedReflections,
        drops: updatedDrops,
      });
      const metrics = computeObservationPoolMetrics(
        updatedFull.observations,
        settings.observationsPoolTargetTokens,
      );

      if (metrics.maxDropsAllowed > 0) {
        const dropperRoute = resolveWorkerRoute(settings, meta.provider, meta.model, "dropper");
        const dropperWindow =
          hooks?.getWorkerContextWindow?.(dropperRoute.provider, dropperRoute.model) ?? null;
        const dropperMemoryMax = resolveWorkerMemoryMaxTokens(settings, dropperWindow);
        const boundedForDropper = boundWorkerMemory(
          updatedFull.reflections,
          updatedFull.observations,
          dropperMemoryMax,
          { observationsFrom: "oldest" },
        );
        const coverageAfter = computeObservationCoverage(
          boundedForDropper.observations,
          updatedFull.reflections,
        );

        const dropperPrompt = buildDropperUserPrompt({
          reflections: boundedForDropper.reflections,
          observations: boundedForDropper.observations,
          coverageById: coverageAfter,
          poolTokens: metrics.poolTokens,
          targetTokens: metrics.targetTokens,
          maxDropsAllowed: metrics.maxDropsAllowed,
        });

        hooks?.onActivityChange?.(agentId, "dropping");
        const { parsed: proposedDropIds } = await runAndParseWorkerOutput({
          runner,
          request: {
            role: "dropper",
            parentAgentId: agentId,
            workspaceId: meta.workspaceId,
            cwd: meta.cwd || process.cwd(),
            systemPrompt: DROPPER_SYSTEM,
            userPrompt: dropperPrompt,
            route: dropperRoute,
          },
          parse: parseDropperOutput,
        });
        const selectedDropIds = selectDropCandidates({
          proposedIds: proposedDropIds,
          activeObservations: updatedFull.observations,
          coverageById: computeObservationCoverage(
            updatedFull.observations,
            updatedFull.reflections,
          ),
          maxDropsAllowed: metrics.maxDropsAllowed,
        });

        if (selectedDropIds.length > 0) {
          const dropNow = new Date().toISOString();
          const dropRecords: DropRecord[] = selectedDropIds.map((observationId) => ({
            agentId,
            observationId,
            seq: targetSeq,
            reason: "pool-pruned",
            createdAt: dropNow,
          }));
          const insertedDrops = store.appendDrops(dropRecords);
          droppedObservations = insertedDrops.length;
        }
      }
    }

    return {
      ran: true,
      recordedReflections,
      rejectedReflections,
      droppedObservations,
      advancedToSeq: Math.max(meta.reflectedUpToSeq, targetSeq),
      usedTarget,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.updateAgentMeta(agentId, {
      lastError: `Reflector/Dropper failed: ${message}`,
      lastRunAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    hooks?.onActivityChange?.(agentId, "idle");
  }
}

export const MAX_OBSERVER_CHUNKS_PER_STEP = 6;

/**
 * Scheduled pipeline after a turn:
 * 1. Drain overdue Observer chunks (up to MAX_OBSERVER_CHUNKS_PER_STEP) so single
 *    long turns that exceed `observerChunkMaxTokens` do not leave a permanent backlog.
 * 2. Run Reflector (+ conditional Dropper) when Observer did not run, OR when
 *    unreflected tokens are severely overdue (>= 2x reflectAfterTokens) so consecutive
 *    heavy turns cannot starve Reflector indefinitely.
 */
export async function runScheduledPipelineStep(input: {
  store: ObservationalMemoryLedgerStore;
  runner: OmWorkerRunner;
  settings: ObservationalMemorySettings;
  agentId: string;
  hooks?: PipelineHooks;
}): Promise<{
  stage: "none" | "observer" | "reflector" | "observer_and_reflector";
  observerPasses: number;
  observer?: ObserverPassResult;
  reflector?: ReflectorPassResult;
}> {
  let observerPasses = 0;
  let totalRecorded = 0;
  let totalRejected = 0;
  let lastAdvancedToSeq = input.store.getAgentMeta(input.agentId)?.observedUpToSeq ?? 0;
  let lastDeliberateEmpty = false;
  let lastUsedTarget: string | undefined;

  for (let i = 0; i < MAX_OBSERVER_CHUNKS_PER_STEP; i += 1) {
    if (i > 0 && input.hooks?.shouldStop?.()) break;
    const prevSeq = lastAdvancedToSeq;
    const pass = await runObserverPass({ ...input, force: false });
    if (!pass.ran) break;

    observerPasses += 1;
    totalRecorded += pass.recorded;
    totalRejected += pass.rejected;
    lastAdvancedToSeq = pass.advancedToSeq;
    lastDeliberateEmpty = pass.deliberateEmpty;
    if (pass.usedTarget) lastUsedTarget = pass.usedTarget;

    if (pass.deliberateEmpty || pass.advancedToSeq <= prevSeq) {
      break;
    }
  }

  const observerResult: ObserverPassResult | undefined =
    observerPasses > 0
      ? {
          ran: true,
          recorded: totalRecorded,
          rejected: totalRejected,
          advancedToSeq: lastAdvancedToSeq,
          deliberateEmpty: lastDeliberateEmpty,
          ...(lastUsedTarget ? { usedTarget: lastUsedTarget } : {}),
        }
      : undefined;

  if (input.hooks?.shouldStop?.()) {
    return observerResult
      ? { stage: "observer", observerPasses, observer: observerResult }
      : { stage: "none", observerPasses: 0 };
  }

  let shouldAttemptReflector = observerPasses === 0;
  if (!shouldAttemptReflector) {
    const meta = input.store.getAgentMeta(input.agentId);
    if (meta) {
      const unreflectedTokens = input.store.sumSourceTokensAfter(
        input.agentId,
        meta.reflectedUpToSeq,
      );
      if (unreflectedTokens >= input.settings.reflectAfterTokens * 2) {
        shouldAttemptReflector = true;
      }
    }
  }

  if (shouldAttemptReflector) {
    const reflector = await runReflectorAndDropperPass({ ...input, force: false });
    if (reflector.ran) {
      return observerResult
        ? {
            stage: "observer_and_reflector",
            observerPasses,
            observer: observerResult,
            reflector,
          }
        : { stage: "reflector", observerPasses: 0, reflector };
    }
  }

  if (observerResult) {
    return { stage: "observer", observerPasses, observer: observerResult };
  }
  return { stage: "none", observerPasses: 0 };
}
