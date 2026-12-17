import type { OmActionResult, OmRelevance, OmWorkerActivity } from "../shared/om-contracts.ts";

export type ObservationCoverage = "none" | "partial" | "strong";

export interface ObservationRecord {
  id: string;
  agentId: string;
  seq: number;
  content: string;
  timestamp: string;
  relevance: OmRelevance;
  sourceEntryIds: string[];
  tokenCount: number;
  createdAt: string;
}

export interface ReflectionRecord {
  id: string;
  agentId: string;
  seq: number;
  content: string;
  supportingObservationIds: string[];
  tokenCount: number;
  createdAt: string;
}

export interface DropRecord {
  observationId: string;
  agentId: string;
  seq: number;
  reason: string | null;
  createdAt: string;
}

export interface FoldRecord {
  id: number;
  agentId: string;
  seq: number;
  fullFold: boolean;
  reflectionIds: string[];
  observationIds: string[];
  summaryText: string;
  createdAt: string;
}

export interface SourceCacheRecord {
  agentId: string;
  entryId: string;
  seqStart: number;
  seqEnd: number;
  timestamp: string;
  kind: string;
  turnId: string | null;
  serializedText: string;
  rawText: string;
  tokenCount: number;
}

export interface AgentLedgerMeta {
  agentId: string;
  workspaceId: string | null;
  cwd: string;
  provider: string | null;
  model: string | null;
  timelineEpoch: string | null;
  syncedUpToSeq: number;
  observedUpToSeq: number;
  reflectedUpToSeq: number;
  emptyObserveWatermarkTokens: number;
  lastCompactionSeq: number;
  lastFullFoldSeq: number;
  foldCount: number;
  providerContextTokens: number | null;
  providerContextWindow: number | null;
  bridgeContextTokens: number | null;
  bridgeContextWindow: number | null;
  bridgeCompactEpoch: number;
  bridgeInjectedEpoch: number;
  pendingRollover: boolean;
  lastError: string | null;
  lastRunAt: string | null;
  updatedAt: string;
}

export interface AgentRuntimeEphemeral {
  pipelineActivity: Exclude<OmWorkerActivity, "rolling_over">;
  inFlight: boolean;
  rolloverInFlight: boolean;
  injectedDuringCurrentTurn: boolean;
  lastActionResult: OmActionResult | null;
}

export interface MemoryProjection {
  reflections: ReflectionRecord[];
  observations: ObservationRecord[];
  droppedObservationIds: Set<string>;
}
