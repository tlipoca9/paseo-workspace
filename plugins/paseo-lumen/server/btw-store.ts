import type { BtwMode, BtwSnapshot, BtwTurn } from "../shared/btw-contracts";

export type BtwThreadModePolicy = "chat-only" | "read-only" | "execute";

export interface BtwThreadRuntime {
  slotKey: string;
  tempAgentId: string;
  mainAgentId: string;
  provider: string;
  model: string;
  mode: BtwMode;
  modePolicy: BtwThreadModePolicy;
  modeLabel: string | null;
  thinkingOptionId: string | null;
  thinkingLabel: string | null;
  busy: boolean;
  lastSyncedSeq: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeTimeline: (() => void) | null;
}

export interface AgentBtwState {
  agentId: string;
  turns: BtwTurn[];
  /** Bounded LRU pool of warm background threads (max MAX_WARM_THREADS_PER_AGENT). */
  threads: BtwThreadRuntime[];
  activeMode: BtwMode;
  activeModeLabel: string | null;
  activeProvider: string | null;
  activeModel: string | null;
  activeThinkingOptionId: string | null;
  activeThinkingLabel: string | null;
}

type Listener = (snapshot: BtwSnapshot) => void;

export const MAX_WARM_THREADS_PER_AGENT = 2;
const MAX_TURNS_PER_AGENT = 30;

const states = new Map<string, AgentBtwState>();
const listeners = new Map<string, Set<Listener>>();

let turnCounter = 0;

export function buildBtwThreadSlotKey(input: {
  provider: string;
  model: string;
  thinkingOptionId: string | null;
  modePolicy: BtwThreadModePolicy;
}): string {
  return [
    input.provider.trim().toLowerCase(),
    input.model.trim().toLowerCase(),
    (input.thinkingOptionId ?? "").trim().toLowerCase(),
    input.modePolicy,
  ].join("\0");
}

export function nextTurnId(): string {
  turnCounter += 1;
  return `btw-${Date.now()}-${turnCounter}`;
}

export function getOrCreateAgentState(agentId: string, defaultMode: BtwMode = ""): AgentBtwState {
  let state = states.get(agentId);
  if (!state) {
    state = {
      agentId,
      turns: [],
      threads: [],
      activeMode: defaultMode,
      activeModeLabel: null,
      activeProvider: null,
      activeModel: null,
      activeThinkingOptionId: null,
      activeThinkingLabel: null,
    };
    states.set(agentId, state);
  }
  return state;
}

export function getAgentState(agentId: string): AgentBtwState | undefined {
  return states.get(agentId);
}

/** Finds the most recently used idle warm thread matching an exact slotKey. */
export function findReusableThreadBySlot(
  agentId: string,
  slotKey: string,
): BtwThreadRuntime | null {
  const state = states.get(agentId);
  if (!state) return null;
  let best: BtwThreadRuntime | null = null;
  for (const thread of state.threads) {
    if (thread.busy || thread.slotKey !== slotKey) continue;
    if (!best || thread.lastUsedAt > best.lastUsedAt) {
      best = thread;
    }
  }
  return best;
}

/**
 * Finds the most recently used idle warm thread matching provider, model, and
 * thinking effort regardless of tool mode policy. Used by tool-free side tasks
 * (such as Prompt Assist) so they hit an already-warm /btw prompt cache instead
 * of forcing a cold prefill.
 */
export function findReusableWarmThread(
  agentId: string,
  match: {
    provider: string;
    model: string;
    thinkingOptionId: string | null;
  },
): BtwThreadRuntime | null {
  const state = states.get(agentId);
  if (!state) return null;
  const prov = match.provider.trim().toLowerCase();
  const mod = match.model.trim().toLowerCase();
  const think = (match.thinkingOptionId ?? "").trim().toLowerCase();
  let best: BtwThreadRuntime | null = null;
  for (const thread of state.threads) {
    if (thread.busy) continue;
    if (thread.provider.trim().toLowerCase() !== prov) continue;
    if (thread.model.trim().toLowerCase() !== mod) continue;
    if ((thread.thinkingOptionId ?? "").trim().toLowerCase() !== think) continue;
    if (!best || thread.lastUsedAt > best.lastUsedAt) {
      best = thread;
    }
  }
  return best;
}

/**
 * Registers a warm thread in the agent's bounded LRU pool, replacing any idle
 * duplicate for the same slotKey and evicting the oldest idle thread if the
 * pool exceeds MAX_WARM_THREADS_PER_AGENT. Returns any evicted threads so the
 * caller can archive their background agents.
 */
export function registerBtwThread(
  agentId: string,
  thread: BtwThreadRuntime,
  maxSlots: number = MAX_WARM_THREADS_PER_AGENT,
): BtwThreadRuntime[] {
  const state = getOrCreateAgentState(agentId, thread.mode);
  const evicted: BtwThreadRuntime[] = [];

  // Replace any prior idle thread for the exact same slotKey.
  const kept: BtwThreadRuntime[] = [];
  for (const existing of state.threads) {
    if (existing.tempAgentId === thread.tempAgentId) continue;
    if (!existing.busy && existing.slotKey === thread.slotKey) {
      evicted.push(existing);
      continue;
    }
    kept.push(existing);
  }
  kept.push(thread);

  // Evict oldest idle threads while pool size exceeds maxSlots.
  while (kept.length > Math.max(1, maxSlots)) {
    let oldestIdx = -1;
    for (let i = 0; i < kept.length; i += 1) {
      const candidate = kept[i]!;
      if (candidate.tempAgentId === thread.tempAgentId || candidate.busy) continue;
      if (oldestIdx === -1 || candidate.lastUsedAt < kept[oldestIdx]!.lastUsedAt) {
        oldestIdx = i;
      }
    }
    if (oldestIdx === -1) break;
    const [removed] = kept.splice(oldestIdx, 1);
    if (removed) evicted.push(removed);
  }

  state.threads = kept;
  return evicted;
}

export function removeBtwThread(agentId: string, tempAgentId: string): BtwThreadRuntime | null {
  const state = states.get(agentId);
  if (!state) return null;
  const idx = state.threads.findIndex((t) => t.tempAgentId === tempAgentId);
  if (idx === -1) return null;
  const [removed] = state.threads.splice(idx, 1);
  return removed ?? null;
}

export function takeAllBtwThreads(agentId: string): BtwThreadRuntime[] {
  const state = states.get(agentId);
  if (!state || state.threads.length === 0) return [];
  const all = state.threads;
  state.threads = [];
  return all;
}

function latestThreadFor(state: AgentBtwState): BtwThreadRuntime | null {
  let latest: BtwThreadRuntime | null = null;
  for (const thread of state.threads) {
    if (!latest || thread.lastUsedAt > latest.lastUsedAt) {
      latest = thread;
    }
  }
  return latest;
}

export function snapshotForAgent(agentId: string, defaultMode: BtwMode = ""): BtwSnapshot {
  const state = states.get(agentId);
  if (!state) {
    return {
      agentId,
      turns: [],
      activeProvider: null,
      activeModel: null,
      activeMode: defaultMode,
      activeModeLabel: null,
      activeThinkingOptionId: null,
      activeThinkingLabel: null,
      hasThread: false,
    };
  }
  const latest = latestThreadFor(state);
  return {
    agentId,
    turns: state.turns.map((t) => ({ ...t })),
    activeProvider: state.activeProvider ?? latest?.provider ?? null,
    activeModel: state.activeModel ?? latest?.model ?? null,
    activeMode: state.activeMode || latest?.mode || defaultMode,
    activeModeLabel: state.activeModeLabel ?? latest?.modeLabel ?? null,
    activeThinkingOptionId: state.activeThinkingOptionId ?? latest?.thinkingOptionId ?? null,
    activeThinkingLabel: state.activeThinkingLabel ?? latest?.thinkingLabel ?? null,
    hasThread: state.threads.length > 0,
  };
}

export function emitSnapshot(agentId: string): void {
  const subs = listeners.get(agentId);
  if (!subs || subs.size === 0) return;
  const snap = snapshotForAgent(agentId);
  for (const listener of subs) {
    try {
      listener(snap);
    } catch {
      // ignore subscriber callback error
    }
  }
}

export function subscribeAgentSnapshot(agentId: string, listener: Listener): () => void {
  let subs = listeners.get(agentId);
  if (!subs) {
    subs = new Set();
    listeners.set(agentId, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs && subs.size === 0) listeners.delete(agentId);
  };
}

export function appendTurn(agentId: string, turn: BtwTurn): void {
  const state = getOrCreateAgentState(agentId, turn.mode);
  state.turns.push(turn);
  if (state.turns.length > MAX_TURNS_PER_AGENT) {
    state.turns.splice(0, state.turns.length - MAX_TURNS_PER_AGENT);
  }
  state.activeMode = turn.mode;
  if (turn.modeLabel) state.activeModeLabel = turn.modeLabel;
  if (turn.provider) state.activeProvider = turn.provider;
  if (turn.model) state.activeModel = turn.model;
  emitSnapshot(agentId);
}

export function listActiveTempAgentIds(): string[] {
  const ids: string[] = [];
  for (const state of states.values()) {
    for (const thread of state.threads) {
      ids.push(thread.tempAgentId);
    }
  }
  return ids;
}

export function clearAllIdleTimers(): void {
  for (const state of states.values()) {
    for (const thread of state.threads) {
      if (thread.idleTimer) {
        clearTimeout(thread.idleTimer);
        thread.idleTimer = null;
      }
    }
  }
}

export function countRunningTurns(): number {
  let count = 0;
  for (const state of states.values()) {
    for (const turn of state.turns) {
      if (turn.status === "pending" || turn.status === "running") count += 1;
    }
  }
  return count;
}

/** Test-only helper to reset module state cleanly between unit test cases. */
export function resetBtwStoreForTests(): void {
  clearAllIdleTimers();
  states.clear();
  listeners.clear();
  turnCounter = 0;
}
