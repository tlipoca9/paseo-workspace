import { randomBytes } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type {
  AgentToolDefinition,
  PluginAgentHandoffRequest,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  isProviderEnabled,
  OM_SETTINGS_DEFAULTS,
  resolveWorkerRoute,
  type ObservationalMemorySettings,
  type OmActionKind,
  type OmActionResult,
  type OmAgentStatusSnapshot,
  type OmMemoryView,
  type OmModelOption,
  type OmPinNoteInput,
  type OmPinNoteOutput,
  type OmProviderOption,
  type OmRelevance,
  type OmWorkerActivity,
} from "../shared/om-contracts.ts";
import { createAgyTranscriptTracker } from "./agy-transcript.ts";
import { createOmIpcBridge, type OmIpcBridge } from "./ipc-bridge.ts";
import { ObservationalMemoryLedgerStore } from "./ledger-store.ts";
import {
  runObserverPass,
  runReflectorAndDropperPass,
  runScheduledPipelineStep,
} from "./pipeline.ts";
import {
  computeCompactionProjection,
  computeFullProjection,
  computeObservationCoverage,
  computeObservationPoolMetrics,
  computeProjectionDiff,
  computeVisibleProjection,
  renderSummaryWithBudget,
} from "./projection.ts";
import { createOmRecallTool } from "./recall-tool.ts";
import { renderRecentUnobservedTail, serializeTimelineEntry } from "./serialize.ts";
import {
  formatLocalTimestamp,
  hashRecordId,
  observationLineTokens,
  resolveCompactAfterTokens,
  resolveSummaryMaxTokens,
} from "./tokens.ts";
import type { AgentRuntimeEphemeral, SourceCacheRecord } from "./types.ts";
import { createPaseoWorkerRunner, isOmWorkerLabels, type OmWorkerRunner } from "./worker-runner.ts";

export interface OmRuntimeDeps {
  paseo?: PaseoApi | null;
  getSettings: () => ObservationalMemorySettings;
  store?: ObservationalMemoryLedgerStore;
  runner?: OmWorkerRunner;
  enableBridge?: boolean;
  log?: (message: string) => void;
}

export interface OmTriggerActionResult {
  ok: boolean;
  pending?: boolean;
  message: string;
  actionCode?: string;
  actionParams?: Record<string, string | number>;
  status: OmAgentStatusSnapshot;
}

export interface OmRuntime {
  readonly store: ObservationalMemoryLedgerStore;
  readonly bridge: OmIpcBridge;
  readonly recallTool: AgentToolDefinition;
  bindPaseo(paseo: PaseoApi): void;
  start(): Promise<void>;
  dispose(): Promise<void>;
  handleSessionOpenBefore(
    request: PluginSessionOpenRequest,
    paseo?: PaseoApi,
  ): Promise<Partial<PluginSessionOpenRequest> | undefined>;
  handleTurnAfter(
    input: {
      agentId: string;
      workspaceId: string | null;
      provider: string;
      cwd: string;
      background: boolean;
      outcomeKind: "completed" | "failed" | "canceled";
    },
    paseo?: PaseoApi,
  ): Promise<void>;
  handleHandoffBefore(
    request: PluginAgentHandoffRequest,
    paseo?: PaseoApi,
  ): Promise<
    Pick<PluginAgentHandoffRequest, "handoffText" | "handoffTitle" | "summary"> | undefined
  >;
  handleArchiveAfter(agentId: string): void;
  getStatus(agentId: string, paseo?: PaseoApi): Promise<OmAgentStatusSnapshot>;
  getView(agentId: string, mode: "visible" | "full"): Promise<OmMemoryView>;
  listModels(paseo?: PaseoApi): Promise<{ providers: OmProviderOption[]; models: OmModelOption[] }>;
  triggerAction(
    agentId: string,
    action: OmActionKind,
    paseo?: PaseoApi,
  ): Promise<OmTriggerActionResult>;
  pinNote(input: OmPinNoteInput): Promise<OmPinNoteOutput>;
  subscribe(agentId: string, listener: (snapshot: OmAgentStatusSnapshot) => void): () => void;
  waitForIdle(agentId: string): Promise<void>;
}

const MODEL_FETCH_TIMEOUT_MS = 5_000;

interface RolloverDeferral {
  reason: string;
  actionCode: string;
  actionParams?: Record<string, string | number>;
}

function hasActiveBackgroundWork(snapshot: PaseoAgent): boolean {
  const bg = snapshot.backgroundWork;
  if (!bg) return false;
  const running = bg.runningCount ?? bg.count;
  return running > 0;
}

function classifyRolloverDeferral(snapshot: PaseoAgent): RolloverDeferral | null {
  if (snapshot.status !== "idle") {
    return {
      reason: `Agent is currently ${snapshot.status}; deferred rollover.`,
      actionCode: "rollover_deferred_busy",
      actionParams: { status: snapshot.status },
    };
  }
  if ((snapshot.pendingPermissions?.length ?? 0) > 0) {
    return {
      reason: "Pending permission requests must be resolved first; deferred rollover.",
      actionCode: "rollover_deferred_permissions",
    };
  }
  if (hasActiveBackgroundWork(snapshot)) {
    return {
      reason: "Background work is still running; deferred rollover.",
      actionCode: "rollover_deferred_background_work",
    };
  }
  return null;
}

function classifySwitchBusyError(message: string): RolloverDeferral | null {
  if (/has running subagents/i.test(message)) {
    return {
      reason: "Background subagents are still running; deferred rollover.",
      actionCode: "rollover_deferred_subagents",
    };
  }
  if (/has (?:active|pending) background work/i.test(message)) {
    return {
      reason: "Background work is still running; deferred rollover.",
      actionCode: "rollover_deferred_background_work",
    };
  }
  if (/has pending permission requests/i.test(message)) {
    return {
      reason: "Pending permission requests must be resolved first; deferred rollover.",
      actionCode: "rollover_deferred_permissions",
    };
  }
  if (/cannot switch provider while agent .* is running/i.test(message)) {
    return {
      reason: "Agent is currently running; deferred rollover.",
      actionCode: "rollover_deferred_busy",
      actionParams: { status: "running" },
    };
  }
  return null;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createObservationalMemoryRuntime(deps: OmRuntimeDeps): OmRuntime {
  let boundPaseo: PaseoApi | null = deps.paseo ?? null;
  const store = deps.store ?? new ObservationalMemoryLedgerStore();
  const runner = deps.runner ?? createPaseoWorkerRunner(() => boundPaseo);
  const recallTool = createOmRecallTool(store);
  const agyTranscriptTracker = createAgyTranscriptTracker();
  const log = deps.log ?? (() => {});

  const ephemeralByAgent = new Map<string, AgentRuntimeEphemeral>();
  const activeTasksByAgent = new Map<string, Set<Promise<void>>>();
  const subscribers = new Map<string, Set<(snapshot: OmAgentStatusSnapshot) => void>>();
  const modelWindowCache = new Map<string, number>();
  let nextActionResultSeq = 0;

  function trackAgentTask(agentId: string, promise: Promise<void>): void {
    let set = activeTasksByAgent.get(agentId);
    if (!set) {
      set = new Set();
      activeTasksByAgent.set(agentId, set);
    }
    set.add(promise);
    void promise.finally(() => {
      const current = activeTasksByAgent.get(agentId);
      if (!current) return;
      current.delete(promise);
      if (current.size === 0) activeTasksByAgent.delete(agentId);
    });
  }

  function resolvePaseo(override?: PaseoApi): PaseoApi | null {
    if (override) {
      boundPaseo = override;
      return override;
    }
    return boundPaseo;
  }

  async function fetchAgentSnapshot(agentId: string, paseo: PaseoApi): Promise<PaseoAgent | null> {
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      return refreshed?.agent ?? null;
    } catch {
      return null;
    }
  }

  function getEphemeral(agentId: string): AgentRuntimeEphemeral {
    let state = ephemeralByAgent.get(agentId);
    if (!state) {
      state = {
        pipelineActivity: "idle",
        inFlight: false,
        rolloverInFlight: false,
        injectedDuringCurrentTurn: false,
        lastActionResult: null,
      };
      ephemeralByAgent.set(agentId, state);
    }
    return state;
  }

  function resolveActivity(state: AgentRuntimeEphemeral): OmWorkerActivity {
    return state.rolloverInFlight ? "rolling_over" : state.pipelineActivity;
  }

  function setPipelineActivity(agentId: string, activity: OmWorkerActivity): void {
    if (activity === "rolling_over") return;
    const state = getEphemeral(agentId);
    const prev = resolveActivity(state);
    if (state.pipelineActivity === activity) return;
    state.pipelineActivity = activity;
    if (resolveActivity(state) !== prev) {
      notifySubscribers(agentId);
    }
  }

  function recordActionResult(
    agentId: string,
    result: Omit<OmActionResult, "seq" | "completedAt">,
  ): void {
    const state = getEphemeral(agentId);
    state.lastActionResult = {
      ...result,
      seq: ++nextActionResultSeq,
      completedAt: new Date().toISOString(),
    };
  }

  function getCachedWindow(provider: string | null, model: string | null): number | null {
    if (!provider) return null;
    if (model) {
      const exact = modelWindowCache.get(`${provider}/${model}`);
      if (exact) return exact;
    }
    return modelWindowCache.get(provider) ?? null;
  }

  function buildStatusSync(agentId: string): OmAgentStatusSnapshot {
    const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
    const meta = store.getAgentMeta(agentId);
    const ephemeral = getEphemeral(agentId);

    const observations = store.listObservations(agentId);
    const reflections = store.listReflections(agentId);
    const drops = store.listDrops(agentId);
    const latestFold = store.getLatestFold(agentId);

    const full = computeFullProjection({ observations, reflections, drops });
    const visible = computeVisibleProjection({ observations, reflections, drops, latestFold });
    const diff = computeProjectionDiff(full, visible);
    const poolMetrics = computeObservationPoolMetrics(
      full.observations,
      settings.observationsPoolTargetTokens,
    );

    const observedUpToSeq = meta?.observedUpToSeq ?? 0;
    const reflectedUpToSeq = meta?.reflectedUpToSeq ?? 0;
    const lastCompactionSeq = meta?.lastCompactionSeq ?? 0;

    const unobservedTokens = store.sumSourceTokensAfter(agentId, observedUpToSeq);
    const unreflectedTokens = store.sumSourceTokensAfter(agentId, reflectedUpToSeq);
    const estimatedSinceCompact = store.sumSourceTokensAfter(agentId, lastCompactionSeq);

    const provider = meta?.provider ?? null;
    const model = meta?.model ?? null;

    let contextTokens = estimatedSinceCompact;
    let contextSource: "provider" | "bridge" | "estimated" = "estimated";
    if (meta?.providerContextTokens !== null && meta?.providerContextTokens !== undefined) {
      contextTokens = meta.providerContextTokens;
      contextSource = "provider";
    } else if (meta?.bridgeContextTokens !== null && meta?.bridgeContextTokens !== undefined) {
      contextTokens = meta.bridgeContextTokens;
      contextSource = "bridge";
    }

    const contextWindowMaxTokens =
      meta?.providerContextWindow ??
      meta?.bridgeContextWindow ??
      getCachedWindow(provider, model);

    const compactAfterTokens = resolveCompactAfterTokens(
      settings,
      contextWindowMaxTokens,
      provider,
    );
    const observerRoute = provider
      ? resolveWorkerRoute(settings, provider, model, "observer")
      : null;
    const reflectorRoute = provider
      ? resolveWorkerRoute(settings, provider, model, "reflector")
      : null;

    return {
      agentId,
      enabled: isProviderEnabled(settings, provider),
      passive: settings.passive,
      provider,
      model,
      activity: resolveActivity(ephemeral),
      activeObservations: full.observations.length,
      droppedObservations: full.droppedObservationIds.size,
      visibleObservations: visible.observations.length,
      recordedReflections: full.reflections.length,
      visibleReflections: visible.reflections.length,
      unfoldedObservations: diff.unfoldedObservations,
      unfoldedReflections: diff.unfoldedReflections,
      unfoldedDrops: diff.unfoldedDrops,
      poolTokens: poolMetrics.poolTokens,
      poolTargetTokens: settings.observationsPoolTargetTokens,
      poolMaxTokens: settings.observationsPoolMaxTokens,
      unobservedTokens,
      observeAfterTokens: settings.observeAfterTokens,
      unreflectedTokens,
      reflectAfterTokens: settings.reflectAfterTokens,
      contextTokens,
      contextSource,
      contextWindowMaxTokens,
      compactAfterTokens,
      foldCount: meta?.foldCount ?? 0,
      lastCompactionSeq,
      lastFullFoldSeq: meta?.lastFullFoldSeq ?? 0,
      observedUpToSeq,
      reflectedUpToSeq,
      observerRoute,
      reflectorRoute,
      lastError: meta?.lastError ?? null,
      lastRunAt: meta?.lastRunAt ?? null,
      lastActionResult: ephemeral.lastActionResult,
      bridgeActive: bridge.active,
    };
  }

  function notifySubscribers(agentId: string): void {
    const set = subscribers.get(agentId);
    if (!set || set.size === 0) return;
    const snapshot = buildStatusSync(agentId);
    for (const listener of set) {
      try {
        listener(snapshot);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  async function syncAgentTimeline(
    agentId: string,
    paseoOverride?: PaseoApi,
  ): Promise<{
    provider: string | null;
    model: string | null;
    status: string | null;
    contextUsedTokens: number | null;
    contextWindowMaxTokens: number | null;
    syncedUpToSeq: number;
  }> {
    const paseo = resolvePaseo(paseoOverride);
    const meta = store.ensureAgentMeta(agentId);
    if (!paseo) {
      return {
        provider: meta.provider,
        model: meta.model,
        status: null,
        contextUsedTokens: meta.providerContextTokens,
        contextWindowMaxTokens: meta.providerContextWindow,
        syncedUpToSeq: meta.syncedUpToSeq,
      };
    }

    const handle = paseo.agents.ref(agentId);

    const fetchPage = async (useIncremental: boolean) => {
      if (useIncremental && meta.timelineEpoch && meta.syncedUpToSeq > 0) {
        return handle.timeline.refetch({
          direction: "after",
          cursor: { epoch: meta.timelineEpoch, seq: meta.syncedUpToSeq },
          limit: 0,
          projection: "projected",
        });
      }
      return handle.timeline.refetch({
        direction: "tail",
        limit: 0,
        projection: "projected",
      });
    };

    let page = await fetchPage(true);
    if (
      page.staleCursor ||
      page.reset ||
      (meta.timelineEpoch && page.epoch !== meta.timelineEpoch)
    ) {
      store.clearSourceCache(agentId);
      store.updateAgentMeta(agentId, {
        timelineEpoch: page.epoch,
        syncedUpToSeq: 0,
      });
      page = await fetchPage(false);
    }

    const agentSnap = page.agent ?? (await fetchAgentSnapshot(agentId, paseo));
    const provider = agentSnap?.provider ?? meta.provider;
    const model = agentSnap?.model ?? meta.model;
    const contextUsedTokens = agentSnap?.lastUsage?.contextWindowUsedTokens ?? null;
    const contextWindowMaxTokens = agentSnap?.lastUsage?.contextWindowMaxTokens ?? null;

    if (provider && model && contextWindowMaxTokens) {
      modelWindowCache.set(`${provider}/${model}`, contextWindowMaxTokens);
    }

    const serialized: SourceCacheRecord[] = [];
    let maxSeq = meta.syncedUpToSeq;
    for (const entry of page.entries) {
      if (entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
      const rec = serializeTimelineEntry(agentId, entry);
      if (rec) serialized.push(rec);
    }
    if (serialized.length > 0) {
      store.upsertSourceEntries(serialized);
    }

    const segmentStartSeq = page.activeSegmentStartSeq ?? meta.lastCompactionSeq;
    store.updateAgentMeta(agentId, {
      workspaceId: agentSnap?.workspaceId ?? meta.workspaceId,
      cwd: agentSnap?.cwd ?? meta.cwd,
      provider,
      model,
      timelineEpoch: page.epoch || meta.timelineEpoch,
      syncedUpToSeq: Math.max(maxSeq, page.window?.maxSeq ?? 0),
      lastCompactionSeq: Math.max(meta.lastCompactionSeq, segmentStartSeq),
      providerContextTokens: contextUsedTokens,
      providerContextWindow: contextWindowMaxTokens ?? meta.providerContextWindow,
    });

    return {
      provider,
      model,
      status: agentSnap?.status ?? null,
      contextUsedTokens,
      contextWindowMaxTokens,
      syncedUpToSeq: Math.max(maxSeq, page.window?.maxSeq ?? 0),
    };
  }

  function renderBridgeBrief(agentId: string): string | null {
    const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
    const meta = store.getAgentMeta(agentId);
    const observations = store.listObservations(agentId);
    const reflections = store.listReflections(agentId);
    const drops = store.listDrops(agentId);
    const full = computeFullProjection({ observations, reflections, drops });
    if (full.observations.length === 0 && full.reflections.length === 0) return null;

    const maxTokens = Math.min(
      6_000,
      resolveSummaryMaxTokens(
        settings,
        meta?.providerContextWindow ?? meta?.bridgeContextWindow ?? null,
      ),
    );
    const rendered = renderSummaryWithBudget(full.reflections, full.observations, { maxTokens });
    if (!rendered.text) return null;
    return `<observational-memory>\n${rendered.text}\n</observational-memory>`;
  }

  function scheduleBackgroundPipeline(agentId: string): void {
    const ephemeral = getEphemeral(agentId);
    if (ephemeral.inFlight || ephemeral.rolloverInFlight) return;
    ephemeral.inFlight = true;

    const promise = (async () => {
      try {
        const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
        const meta = store.getAgentMeta(agentId);
        if (!meta || !isProviderEnabled(settings, meta.provider)) return;

        await runScheduledPipelineStep({
          store,
          runner,
          settings,
          agentId,
          hooks: {
            onActivityChange: setPipelineActivity,
            getWorkerContextWindow: (p, m) => getCachedWindow(p, m),
            shouldStop: () => ephemeral.rolloverInFlight,
          },
        });
      } catch (err) {
        log(
          `[observational-memory] background pipeline error for ${agentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        ephemeral.inFlight = false;
        ephemeral.pipelineActivity = "idle";
        notifySubscribers(agentId);
      }
    })();

    trackAgentTask(agentId, promise);
  }

  async function executeRollover(
    agentId: string,
    snapshot: PaseoAgent,
    paseo: PaseoApi,
    options?: { recordResult?: boolean },
  ): Promise<{
    triggered: boolean;
    reason: string;
    actionCode?: string;
    actionParams?: Record<string, string | number>;
  }> {
    const ephemeral = getEphemeral(agentId);
    try {
      await paseo.agents.ref(agentId).switchProvider({
        provider: snapshot.provider,
        allowSameProvider: true,
      });
      store.updateAgentMeta(agentId, {
        pendingRollover: false,
        providerContextTokens: 0,
        bridgeContextTokens: null,
        lastError: null,
        lastRunAt: new Date().toISOString(),
      });
      const result = {
        triggered: true,
        reason: `Session rolled over on ${snapshot.provider}.`,
        actionCode: "rollover_success",
        actionParams: { provider: snapshot.provider },
      };
      if (options?.recordResult) {
        recordActionResult(agentId, {
          action: "rollover",
          ok: true,
          message: result.reason,
          actionCode: result.actionCode,
          actionParams: result.actionParams,
        });
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const deferred = classifySwitchBusyError(message);
      if (deferred) {
        store.updateAgentMeta(agentId, {
          pendingRollover: true,
        });
        const result = {
          triggered: false,
          reason: deferred.reason,
          actionCode: deferred.actionCode,
          ...(deferred.actionParams ? { actionParams: deferred.actionParams } : {}),
        };
        if (options?.recordResult) {
          recordActionResult(agentId, {
            action: "rollover",
            ok: false,
            message: result.reason,
            actionCode: result.actionCode,
            actionParams: result.actionParams,
          });
        }
        return result;
      }
      store.updateAgentMeta(agentId, {
        lastError: `Session rollover failed: ${message}`,
        lastRunAt: new Date().toISOString(),
      });
      const result = {
        triggered: false,
        reason: `Rollover failed: ${message}`,
        actionCode: "rollover_failed",
        actionParams: { error: message },
      };
      if (options?.recordResult) {
        recordActionResult(agentId, {
          action: "rollover",
          ok: false,
          message: result.reason,
          actionCode: result.actionCode,
          actionParams: result.actionParams,
        });
      }
      return result;
    } finally {
      ephemeral.rolloverInFlight = false;
      notifySubscribers(agentId);
    }
  }

  async function maybeTriggerIdleRollover(
    agentId: string,
    force = false,
    paseoOverride?: PaseoApi,
  ): Promise<{
    triggered: boolean;
    reason: string;
    actionCode?: string;
    actionParams?: Record<string, string | number>;
  }> {
    const paseo = resolvePaseo(paseoOverride);
    if (!paseo) {
      return {
        triggered: false,
        reason: "Paseo SDK not bound yet.",
        actionCode: "rollover_api_unavailable",
      };
    }
    const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
    const meta = store.getAgentMeta(agentId);
    if (!meta || !meta.provider) {
      return {
        triggered: false,
        reason: "Agent metadata unavailable.",
        actionCode: "rollover_no_meta",
      };
    }
    if (!force && (!settings.autoRolloverEnabled || settings.passive)) {
      return {
        triggered: false,
        reason: "Auto-rollover is disabled or passive mode is active.",
        actionCode: "rollover_disabled",
      };
    }

    const ephemeral = getEphemeral(agentId);
    if (ephemeral.rolloverInFlight) {
      return {
        triggered: false,
        reason: "Rollover is already in progress.",
        actionCode: "rollover_in_flight",
      };
    }

    const status = buildStatusSync(agentId);
    if (!force) {
      const hasMemories =
        status.activeObservations > 0 || status.recordedReflections > 0;
      const overThreshold =
        meta.pendingRollover || status.contextTokens >= status.compactAfterTokens;
      if (!overThreshold) {
        return {
          triggered: false,
          reason: "Context below compaction threshold.",
          actionCode: "rollover_below_threshold",
        };
      }
      if (!hasMemories && !meta.pendingRollover) {
        return {
          triggered: false,
          reason: "No observations or reflections recorded yet.",
          actionCode: "rollover_no_memories",
        };
      }
    }

    // Verify agent is idle before rolling over.
    const snapshot = await fetchAgentSnapshot(agentId, paseo);
    if (!snapshot) {
      return {
        triggered: false,
        reason: "Agent not found.",
        actionCode: "rollover_agent_not_found",
      };
    }
    const deferral = classifyRolloverDeferral(snapshot);
    if (deferral) {
      store.updateAgentMeta(agentId, { pendingRollover: true });
      return {
        triggered: false,
        reason: deferral.reason,
        actionCode: deferral.actionCode,
        ...(deferral.actionParams ? { actionParams: deferral.actionParams } : {}),
      };
    }

    if (ephemeral.rolloverInFlight) {
      return {
        triggered: false,
        reason: "Rollover is already in progress.",
        actionCode: "rollover_in_flight",
      };
    }

    ephemeral.rolloverInFlight = true;
    notifySubscribers(agentId);
    return executeRollover(agentId, snapshot, paseo);
  }

  function syncAgyBridgeState(agentId: string, transcriptPath: string | null) {
    let meta = store.ensureAgentMeta(agentId, { provider: "antigravity" });
    if (!transcriptPath) return meta;

    const scan = agyTranscriptTracker.inspect(transcriptPath);
    const detectedCompactions =
      scan.newCheckpoints > 0
        ? scan.newCheckpoints
        : scan.initialScan && scan.hasUninjectedCheckpoint
          ? 1
          : 0;

    const patch: Partial<Parameters<ObservationalMemoryLedgerStore["updateAgentMeta"]>[1]> = {};
    if (scan.lastContextTokens !== null && scan.lastContextTokens !== meta.bridgeContextTokens) {
      patch.bridgeContextTokens = scan.lastContextTokens;
    }
    if (detectedCompactions > 0) {
      patch.bridgeCompactEpoch =
        Math.max(meta.bridgeCompactEpoch, meta.bridgeInjectedEpoch) + detectedCompactions;
    }

    if (Object.keys(patch).length > 0) {
      meta = store.updateAgentMeta(agentId, patch);
    }

    if (detectedCompactions > 0) {
      notifySubscribers(agentId);
      // Sync newly closed entries and drain background observer so post-compaction
      // follow-ups have up-to-date observations available.
      void syncAgentTimeline(agentId)
        .then(() => scheduleBackgroundPipeline(agentId))
        .catch(() => {});
    }

    return meta;
  }

  const bridge = createOmIpcBridge({
    async onAgyPreInvocation({ agentId, transcriptPath }) {
      const meta = syncAgyBridgeState(agentId, transcriptPath);
      if (meta.bridgeCompactEpoch > meta.bridgeInjectedEpoch) {
        const brief = renderBridgeBrief(agentId);
        if (brief) {
          store.updateAgentMeta(agentId, { bridgeInjectedEpoch: meta.bridgeCompactEpoch });
          getEphemeral(agentId).injectedDuringCurrentTurn = true;
          notifySubscribers(agentId);
          return { injectSystemMessage: brief };
        }
      }
      return {};
    },

    async onAgyPostInvocation({ agentId, transcriptPath }) {
      syncAgyBridgeState(agentId, transcriptPath);
    },

    async onCursorPreCompact({ agentId, contextTokens, contextWindowSize }) {
      const meta = store.ensureAgentMeta(agentId, { provider: "cursor" });
      store.updateAgentMeta(agentId, {
        bridgeContextTokens: contextTokens ?? meta.bridgeContextTokens,
        bridgeContextWindow: contextWindowSize ?? meta.bridgeContextWindow,
        bridgeCompactEpoch: meta.bridgeCompactEpoch + 1,
        pendingRollover: true,
      });
      notifySubscribers(agentId);
      // Kick off background sync + observe so postToolUse/next rollover has fresh observations.
      void syncAgentTimeline(agentId)
        .then(() => scheduleBackgroundPipeline(agentId))
        .catch(() => {});
    },

    async onCursorPostToolUse({ agentId }) {
      const meta = store.getAgentMeta(agentId);
      if (!meta) return {};
      // Inject fresh Observational Memory ONCE after Cursor performs a server-side preCompact.
      if (meta.bridgeCompactEpoch > meta.bridgeInjectedEpoch) {
        const brief = renderBridgeBrief(agentId);
        if (brief) {
          store.updateAgentMeta(agentId, { bridgeInjectedEpoch: meta.bridgeCompactEpoch });
          return { additionalContext: brief };
        }
      }
      return {};
    },

    async onCodexSessionStart({ agentId, source }) {
      if (source !== "compact") return {};
      const brief = renderBridgeBrief(agentId);
      return brief ? { additionalContext: brief } : {};
    },
  });

  return {
    store,
    bridge,
    recallTool,

    bindPaseo(paseo: PaseoApi): void {
      boundPaseo = paseo;
    },

    async start(): Promise<void> {
      if (deps.enableBridge !== false) {
        await bridge.start();
      }
    },

    async dispose(): Promise<void> {
      runner.dispose();
      agyTranscriptTracker.clear();
      await bridge.stop();
      subscribers.clear();
      store.close();
    },

    async handleSessionOpenBefore(
      request: PluginSessionOpenRequest,
      paseoOverride?: PaseoApi,
    ): Promise<Partial<PluginSessionOpenRequest> | undefined> {
      resolvePaseo(paseoOverride);
      if (request.background) return undefined;
      if (request.purpose !== "interactive") return undefined;
      if (isOmWorkerLabels(request.labels)) return undefined;

      const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
      if (!isProviderEnabled(settings, request.provider)) return undefined;

      store.ensureAgentMeta(request.agentId, {
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        provider: request.provider,
      });

      const patch: Partial<PluginSessionOpenRequest> = {};
      let mutated = false;

      if (settings.enableRecallTool) {
        const alreadyAttached = request.tools.some((tool) => tool.name === recallTool.name);
        if (!alreadyAttached) {
          patch.tools = [...request.tools, recallTool];
          mutated = true;
        }
      }

      if (settings.enableExternalHookBridge && bridge.active) {
        patch.env = {
          ...request.env,
          PASEO_OM_IPC: bridge.baseUrl,
          PASEO_OM_TOKEN: bridge.token,
          PASEO_OM_AGENT_ID: request.agentId,
          PASEO_OM_PROVIDER: request.provider,
        };
        mutated = true;
      }

      return mutated ? patch : undefined;
    },

    async handleTurnAfter(input, paseoOverride?: PaseoApi): Promise<void> {
      const paseo = resolvePaseo(paseoOverride);
      if (input.background) return;
      const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
      if (!isProviderEnabled(settings, input.provider)) return;

      // Double-check agent isn't one of our own OM workers.
      const agentSnap = paseo ? await fetchAgentSnapshot(input.agentId, paseo) : null;
      if (agentSnap && isOmWorkerLabels(agentSnap.labels)) return;

      const metaBeforeSync = store.ensureAgentMeta(input.agentId, {
        workspaceId: input.workspaceId,
        cwd: input.cwd,
        provider: input.provider,
        model: agentSnap?.model ?? null,
      });
      const prevProviderContextTokens = metaBeforeSync.providerContextTokens;
      const prevCompactionSeq = metaBeforeSync.lastCompactionSeq;
      const prevBridgeCompactEpoch = metaBeforeSync.bridgeCompactEpoch;

      try {
        await syncAgentTimeline(input.agentId, paseo ?? undefined);
      } catch (err) {
        log(
          `[observational-memory] timeline sync failed for ${input.agentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      const ephemeral = getEphemeral(input.agentId);
      const hadBridgeInjectionThisTurn = ephemeral.injectedDuringCurrentTurn;
      ephemeral.injectedDuringCurrentTurn = false;

      // Fallback: if Antigravity performed a built-in CHECKPOINT compaction mid-turn without
      // an active hook bridge injection, detect the sharp context drop and arm the next
      // PreInvocation to inject <observational-memory>.
      const metaAfterSync = store.getAgentMeta(input.agentId);
      if (
        metaAfterSync &&
        metaAfterSync.provider === "antigravity" &&
        !hadBridgeInjectionThisTurn &&
        metaAfterSync.bridgeCompactEpoch === prevBridgeCompactEpoch &&
        metaAfterSync.lastCompactionSeq === prevCompactionSeq &&
        prevProviderContextTokens !== null &&
        prevProviderContextTokens >= 150_000 &&
        metaAfterSync.providerContextTokens !== null &&
        metaAfterSync.providerContextTokens < Math.floor(prevProviderContextTokens * 0.5)
      ) {
        store.updateAgentMeta(input.agentId, {
          bridgeCompactEpoch:
            Math.max(metaAfterSync.bridgeCompactEpoch, metaAfterSync.bridgeInjectedEpoch) + 1,
        });
      }

      notifySubscribers(input.agentId);

      // Start background Observer / Reflector / Dropper without blocking turn completion.
      scheduleBackgroundPipeline(input.agentId);

      // Check deterministic rollover threshold on completed idle turns (never waits for workers!).
      if (input.outcomeKind === "completed") {
        await maybeTriggerIdleRollover(input.agentId, false, paseo ?? undefined);
      }
    },

    async handleHandoffBefore(request: PluginAgentHandoffRequest, paseoOverride?: PaseoApi) {
      const paseo = resolvePaseo(paseoOverride);
      if (request.background) return undefined;
      if (isOmWorkerLabels(request.labels)) return undefined;

      const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
      if (!settings.enabled) return undefined;

      const meta = store.ensureAgentMeta(request.agentId, {
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        provider: request.toProvider,
        model: request.toModel ?? request.fromModel,
      });

      // Best-effort quick timeline sync (timeline.refetch is read-only & deadlock-safe).
      try {
        await syncAgentTimeline(request.agentId, paseo ?? undefined);
      } catch {
        // Proceed with cached ledger entries.
      }

      const freshMeta = store.getAgentMeta(request.agentId) ?? meta;
      const observations = store.listObservations(request.agentId);
      const reflections = store.listReflections(request.agentId);
      const drops = store.listDrops(request.agentId);

      if (observations.length === 0 && reflections.length === 0) {
        // Fail-open to Paseo's default `<chat-history-summary>` when no OM memories exist yet.
        return undefined;
      }

      const compaction = computeCompactionProjection({
        observations,
        reflections,
        drops,
        lastFullFoldSeq: freshMeta.lastFullFoldSeq,
        observationsPoolMaxTokens: settings.observationsPoolMaxTokens,
      });

      const targetWindow =
        getCachedWindow(request.toProvider, request.toModel) ??
        freshMeta.providerContextWindow ??
        freshMeta.bridgeContextWindow ??
        null;
      const summaryMaxTokens = resolveSummaryMaxTokens(settings, targetWindow);
      const rendered = renderSummaryWithBudget(
        compaction.reflections,
        compaction.observations,
        { maxTokens: summaryMaxTokens },
      );

      if (!rendered.text) return undefined;

      const unobservedTailRecords = store.listSourceEntriesAfter(
        request.agentId,
        freshMeta.observedUpToSeq,
      );
      const tail = renderRecentUnobservedTail(
        unobservedTailRecords,
        settings.recentTailBudgetChars,
      );

      const sections: string[] = [rendered.text];
      if (tail.text) {
        sections.push(`## Recent Unobserved Turns\n${tail.text}`);
      }
      const handoffText = `<observational-memory>\n${sections.join("\n\n")}\n</observational-memory>`;
      const includedItems =
        rendered.reflections.length + rendered.observations.length + tail.includedCount;
      const truncated =
        rendered.omittedReflections > 0 || rendered.omittedObservations > 0 || tail.truncated;
      const budgetChars = summaryMaxTokens * 4 + settings.recentTailBudgetChars;

      // Record fold state when Paseo attaches the handoff on the new session's first turn.
      if (request.phase === "first_turn") {
        const foldSeq = Math.max(
          freshMeta.syncedUpToSeq,
          freshMeta.observedUpToSeq,
          request.segmentStartSeq ?? 0,
        );
        store.recordFold({
          agentId: request.agentId,
          seq: foldSeq,
          fullFold: compaction.fullFold,
          reflectionIds: rendered.reflections.map((r) => r.id),
          observationIds: rendered.observations.map((o) => o.id),
          summaryText: rendered.text,
          createdAt: new Date().toISOString(),
        });
        store.updateAgentMeta(request.agentId, {
          provider: request.toProvider,
          model: request.toModel ?? freshMeta.model,
          lastCompactionSeq: Math.max(freshMeta.lastCompactionSeq, foldSeq),
          lastFullFoldSeq: compaction.fullFold
            ? Math.max(freshMeta.lastFullFoldSeq, foldSeq)
            : freshMeta.lastFullFoldSeq,
          foldCount: freshMeta.foldCount + 1,
          pendingRollover: false,
          bridgeInjectedEpoch: freshMeta.bridgeCompactEpoch,
        });
        getEphemeral(request.agentId).injectedDuringCurrentTurn = false;
        notifySubscribers(request.agentId);
      }

      return {
        handoffText,
        handoffTitle: "Observational Memory",
        summary: {
          includedItems,
          truncated,
          charCount: handoffText.length,
          budgetChars,
          ...(truncated ? { omittedReasons: ["summary_budget"] } : {}),
        },
      };
    },

    handleArchiveAfter(agentId: string): void {
      ephemeralByAgent.delete(agentId);
      subscribers.delete(agentId);
    },

    async getStatus(agentId: string, paseoOverride?: PaseoApi): Promise<OmAgentStatusSnapshot> {
      const paseo = resolvePaseo(paseoOverride);
      const existing = store.getAgentMeta(agentId);
      if (!existing && paseo) {
        const snap = await fetchAgentSnapshot(agentId, paseo);
        if (snap) {
          store.ensureAgentMeta(agentId, {
            workspaceId: snap.workspaceId ?? null,
            cwd: snap.cwd,
            provider: snap.provider,
            model: snap.model ?? null,
          });
        }
      }
      return buildStatusSync(agentId);
    },

    async getView(agentId: string, mode: "visible" | "full"): Promise<OmMemoryView> {
      const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
      const meta = store.getAgentMeta(agentId);
      const observations = store.listObservations(agentId);
      const reflections = store.listReflections(agentId);
      const drops = store.listDrops(agentId);
      const latestFold = store.getLatestFold(agentId);

      const full = computeFullProjection({ observations, reflections, drops });
      const visible = computeVisibleProjection({ observations, reflections, drops, latestFold });

      const chosenObs =
        mode === "visible" && visible.folded ? visible.observations : full.observations;
      const chosenRef =
        mode === "visible" && visible.folded ? visible.reflections : full.reflections;
      const coverage = computeObservationCoverage(chosenObs, chosenRef);

      const maxTokens =
        mode === "visible"
          ? resolveSummaryMaxTokens(
              settings,
              meta?.providerContextWindow ?? meta?.bridgeContextWindow ?? null,
            )
          : undefined;
      const rendered = renderSummaryWithBudget(chosenRef, chosenObs, { maxTokens });

      return {
        agentId,
        mode,
        renderedText: rendered.text,
        observations: chosenObs.map((obs) => ({
          id: obs.id,
          content: obs.content,
          timestamp: obs.timestamp,
          relevance: obs.relevance,
          tokenCount: obs.tokenCount,
          coverage: coverage.get(obs.id) ?? "none",
          sourceEntryIds: obs.sourceEntryIds,
          dropped: full.droppedObservationIds.has(obs.id),
        })),
        reflections: chosenRef.map((ref) => ({
          id: ref.id,
          content: ref.content,
          tokenCount: ref.tokenCount,
          supportingObservationIds: ref.supportingObservationIds,
        })),
        omittedObservations: rendered.omittedObservations,
        omittedReflections: rendered.omittedReflections,
      };
    },

    async listModels(
      paseoOverride?: PaseoApi,
    ): Promise<{ providers: OmProviderOption[]; models: OmModelOption[] }> {
      const paseo = resolvePaseo(paseoOverride);
      if (!paseo) return { providers: [], models: [] };

      const snapshot = await paseo.providers.snapshot().catch(() => null);
      const entries = (snapshot?.entries ?? []).filter((entry) => entry.enabled !== false);
      const providers: OmProviderOption[] = entries.map((entry) => ({
        id: entry.provider,
        label: entry.label || entry.provider,
      }));

      // Only probe listModels for ready providers whose snapshot omitted models, in parallel with a
      // per-provider timeout so om.list-models never exceeds Paseo's 30s plugin RPC timeout.
      const resolvedEntries = await Promise.all(
        entries.map(async (entry) => {
          let rawModels = entry.models ?? [];
          const status = (entry as unknown as { status?: string }).status;
          if (rawModels.length === 0 && (status == null || status === "ready")) {
            const fetched = await withTimeout(
              paseo.providers.listModels(entry.provider).catch(() => null),
              MODEL_FETCH_TIMEOUT_MS,
            );
            rawModels = fetched?.models ?? [];
          }
          return {
            providerId: entry.provider,
            providerLabel: entry.label || entry.provider,
            rawModels,
          };
        }),
      );

      const models: OmModelOption[] = [];
      for (const { providerId, providerLabel, rawModels } of resolvedEntries) {
        for (const m of rawModels) {
          const extra = m as unknown as Record<string, unknown>;
          const contextWindowMaxTokens =
            typeof extra.contextWindowMaxTokens === "number"
              ? extra.contextWindowMaxTokens
              : null;
          if (contextWindowMaxTokens) {
            modelWindowCache.set(`${providerId}/${m.id}`, contextWindowMaxTokens);
          }
          models.push({
            provider: providerId,
            providerLabel,
            modelId: m.id,
            modelLabel: m.label || m.id,
            contextWindowMaxTokens,
            thinkingOptions: m.thinkingOptions?.map((opt) => ({
              id: opt.id,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
          });
        }
      }

      return { providers, models };
    },

    async triggerAction(
      agentId: string,
      action: OmActionKind,
      paseoOverride?: PaseoApi,
    ): Promise<OmTriggerActionResult> {
      const paseo = resolvePaseo(paseoOverride);
      const settings = deps.getSettings() ?? OM_SETTINGS_DEFAULTS;
      const ephemeral = getEphemeral(agentId);

      if (ephemeral.inFlight || ephemeral.rolloverInFlight) {
        return {
          ok: false,
          message: "A background Observational Memory task is already running for this agent.",
          actionCode: "worker_in_flight",
          status: buildStatusSync(agentId),
        };
      }

      if (action === "reset") {
        store.resetAgent(agentId);
        ephemeral.lastActionResult = null;
        notifySubscribers(agentId);
        return {
          ok: true,
          message: "Cleared Observational Memory ledger for this agent.",
          actionCode: "reset_done",
          status: buildStatusSync(agentId),
        };
      }

      try {
        await syncAgentTimeline(agentId, paseo ?? undefined);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          message: `Failed to sync timeline: ${error}`,
          actionCode: "sync_failed",
          actionParams: { error },
          status: buildStatusSync(agentId),
        };
      }

      if (ephemeral.inFlight || ephemeral.rolloverInFlight) {
        return {
          ok: false,
          message: "A background Observational Memory task is already running for this agent.",
          actionCode: "worker_in_flight",
          status: buildStatusSync(agentId),
        };
      }

      const meta = store.getAgentMeta(agentId);

      if (action === "observe") {
        if (!meta || !meta.provider) {
          return {
            ok: false,
            message: "Agent metadata unavailable.",
            actionCode: "rollover_no_meta",
            status: buildStatusSync(agentId),
          };
        }
        const unobserved = store.listSourceEntriesAfter(agentId, meta.observedUpToSeq);
        if (unobserved.length === 0) {
          return {
            ok: true,
            message: "No unobserved timeline entries available.",
            actionCode: "observe_empty",
            status: buildStatusSync(agentId),
          };
        }

        const route = resolveWorkerRoute(settings, meta.provider, meta.model, "observer");
        ephemeral.inFlight = true;
        ephemeral.pipelineActivity = "observing";
        notifySubscribers(agentId);

        const promise = (async () => {
          try {
            const result = await runObserverPass({
              store,
              runner,
              settings,
              agentId,
              force: true,
              hooks: {
                // Keep activity non-idle until recordActionResult + finally flush atomically.
                onActivityChange: (id, act) => {
                  if (act !== "idle") setPipelineActivity(id, act);
                },
                getWorkerContextWindow: (p, m) => getCachedWindow(p, m),
              },
            });
            recordActionResult(agentId, {
              action: "observe",
              ok: true,
              message: result.ran
                ? `Observed ${result.recorded} new observation(s)${
                    result.usedTarget ? ` via ${result.usedTarget}` : ""
                  }.`
                : "No unobserved timeline entries available.",
              actionCode: result.ran
                ? result.usedTarget
                  ? "observe_done_via"
                  : "observe_done"
                : "observe_empty",
              actionParams: result.ran
                ? {
                    count: result.recorded,
                    ...(result.usedTarget ? { target: result.usedTarget } : {}),
                  }
                : undefined,
            });
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            log(`[observational-memory] manual observe failed for ${agentId}: ${error}`);
            recordActionResult(agentId, {
              action: "observe",
              ok: false,
              message: error,
              actionCode: "observe_failed",
              actionParams: { error },
            });
          } finally {
            ephemeral.inFlight = false;
            ephemeral.pipelineActivity = "idle";
            notifySubscribers(agentId);
          }
        })();
        trackAgentTask(agentId, promise);

        return {
          ok: true,
          pending: true,
          message: `Started background Observer (${route.target}).`,
          actionCode: "observe_started",
          actionParams: { target: route.target },
          status: buildStatusSync(agentId),
        };
      }

      if (action === "reflect") {
        if (!meta || !meta.provider) {
          return {
            ok: false,
            message: "Agent metadata unavailable.",
            actionCode: "rollover_no_meta",
            status: buildStatusSync(agentId),
          };
        }
        const full = computeFullProjection({
          observations: store.listObservations(agentId),
          reflections: store.listReflections(agentId),
          drops: store.listDrops(agentId),
        });
        if (full.observations.length === 0) {
          return {
            ok: true,
            message: "No observations available to reflect on.",
            actionCode: "reflect_empty",
            status: buildStatusSync(agentId),
          };
        }

        const route = resolveWorkerRoute(settings, meta.provider, meta.model, "reflector");
        ephemeral.inFlight = true;
        ephemeral.pipelineActivity = "reflecting";
        notifySubscribers(agentId);

        const promise = (async () => {
          try {
            const result = await runReflectorAndDropperPass({
              store,
              runner,
              settings,
              agentId,
              force: true,
              hooks: {
                // Keep activity non-idle until recordActionResult + finally flush atomically.
                onActivityChange: (id, act) => {
                  if (act !== "idle") setPipelineActivity(id, act);
                },
                getWorkerContextWindow: (p, m) => getCachedWindow(p, m),
              },
            });
            recordActionResult(agentId, {
              action: "reflect",
              ok: true,
              message: result.ran
                ? `Recorded ${result.recordedReflections} reflection(s), dropped ${result.droppedObservations} observation(s)${
                    result.usedTarget ? ` via ${result.usedTarget}` : ""
                  }.`
                : "No observations available to reflect on.",
              actionCode: result.ran
                ? result.usedTarget
                  ? "reflect_done_via"
                  : "reflect_done"
                : "reflect_empty",
              actionParams: result.ran
                ? {
                    reflections: result.recordedReflections,
                    dropped: result.droppedObservations,
                    ...(result.usedTarget ? { target: result.usedTarget } : {}),
                  }
                : undefined,
            });
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            log(`[observational-memory] manual reflect failed for ${agentId}: ${error}`);
            recordActionResult(agentId, {
              action: "reflect",
              ok: false,
              message: error,
              actionCode: "reflect_failed",
              actionParams: { error },
            });
          } finally {
            ephemeral.inFlight = false;
            ephemeral.pipelineActivity = "idle";
            notifySubscribers(agentId);
          }
        })();
        trackAgentTask(agentId, promise);

        return {
          ok: true,
          pending: true,
          message: `Started background Reflector (${route.target}).`,
          actionCode: "reflect_started",
          actionParams: { target: route.target },
          status: buildStatusSync(agentId),
        };
      }

      // action === "rollover"
      if (!paseo) {
        return {
          ok: false,
          message: "Paseo SDK not bound yet.",
          actionCode: "rollover_api_unavailable",
          status: buildStatusSync(agentId),
        };
      }
      if (!meta || !meta.provider) {
        return {
          ok: false,
          message: "Agent metadata unavailable.",
          actionCode: "rollover_no_meta",
          status: buildStatusSync(agentId),
        };
      }
      const snapshot = await fetchAgentSnapshot(agentId, paseo);
      if (!snapshot) {
        return {
          ok: false,
          message: "Agent not found.",
          actionCode: "rollover_agent_not_found",
          status: buildStatusSync(agentId),
        };
      }
      const deferral = classifyRolloverDeferral(snapshot);
      if (deferral) {
        store.updateAgentMeta(agentId, { pendingRollover: true });
        notifySubscribers(agentId);
        return {
          ok: false,
          message: deferral.reason,
          actionCode: deferral.actionCode,
          ...(deferral.actionParams ? { actionParams: deferral.actionParams } : {}),
          status: buildStatusSync(agentId),
        };
      }
      if (ephemeral.inFlight || ephemeral.rolloverInFlight) {
        return {
          ok: false,
          message: "A background Observational Memory task is already running for this agent.",
          actionCode: "worker_in_flight",
          status: buildStatusSync(agentId),
        };
      }

      ephemeral.rolloverInFlight = true;
      notifySubscribers(agentId);
      const promise = executeRollover(agentId, snapshot, paseo, { recordResult: true }).then(
        () => undefined,
      );
      trackAgentTask(agentId, promise);

      return {
        ok: true,
        pending: true,
        message: `Started background session rollover on ${snapshot.provider}.`,
        actionCode: "rollover_started",
        actionParams: { provider: snapshot.provider },
        status: buildStatusSync(agentId),
      };
    },

    async pinNote(input: OmPinNoteInput): Promise<OmPinNoteOutput> {
      const agentId = input.agentId.trim();
      const content = input.content.trim();
      if (!agentId) {
        throw new Error("agentId is required to pin a memory note.");
      }
      if (!content) {
        throw new Error("Note content cannot be empty.");
      }
      if (content.length > 4_000) {
        throw new Error("Note content exceeds maximum length of 4000 characters.");
      }
      const relevance: OmRelevance = input.relevance ?? "high";
      const workspaceId = input.workspaceId?.trim() || undefined;

      const meta = store.ensureAgentMeta(agentId, workspaceId ? { workspaceId } : {});
      const existing = store.listObservations(agentId);
      const maxObsSeq = existing.reduce((max, obs) => Math.max(max, obs.seq), 0);
      const nextSeq = Math.max(maxObsSeq, meta.observedUpToSeq) + 1;

      const now = new Date();
      const createdAt = now.toISOString();
      const timestamp = formatLocalTimestamp(now);

      let id = hashRecordId(content);
      let attempt = 0;
      while (store.getObservationById(agentId, id) !== null) {
        attempt += 1;
        id =
          attempt <= 8
            ? hashRecordId(`${content}\0${createdAt}\0${attempt}`)
            : randomBytes(6).toString("hex");
      }

      const tokenCount = observationLineTokens({ id, timestamp, relevance, content });
      const inserted = store.appendObservations([
        {
          id,
          agentId,
          seq: nextSeq,
          content,
          timestamp,
          relevance,
          sourceEntryIds: [],
          tokenCount,
          createdAt,
        },
      ]);
      if (inserted.length === 0) {
        throw new Error("Failed to persist pinned memory note.");
      }

      notifySubscribers(agentId);

      return {
        ok: true,
        observation: {
          id,
          content,
          timestamp,
          relevance,
          tokenCount,
          coverage: "none",
          sourceEntryIds: [],
          dropped: false,
        },
        status: buildStatusSync(agentId),
      };
    },

    subscribe(agentId: string, listener: (snapshot: OmAgentStatusSnapshot) => void): () => void {
      let set = subscribers.get(agentId);
      if (!set) {
        set = new Set();
        subscribers.set(agentId, set);
      }
      set.add(listener);
      queueMicrotask(() => {
        if (subscribers.get(agentId)?.has(listener)) {
          listener(buildStatusSync(agentId));
        }
      });
      return () => {
        const existing = subscribers.get(agentId);
        if (!existing) return;
        existing.delete(listener);
        if (existing.size === 0) subscribers.delete(agentId);
      };
    },

    async waitForIdle(agentId: string): Promise<void> {
      while (true) {
        const set = activeTasksByAgent.get(agentId);
        if (!set || set.size === 0) return;
        await Promise.all([...set]);
      }
    },
  };
}
