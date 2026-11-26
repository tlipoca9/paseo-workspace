import type { BtwMode, BtwSnapshot, BtwTurn } from "../shared/btw-contracts";

export interface BtwThreadRuntime {
  tempAgentId: string;
  mainAgentId: string;
  provider: string;
  model: string;
  mode: BtwMode;
  modeLabel: string | null;
  thinkingOptionId: string | null;
  thinkingLabel: string | null;
  busy: boolean;
  lastSyncedSeq: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeTimeline: (() => void) | null;
}

export interface AgentBtwState {
  agentId: string;
  turns: BtwTurn[];
  thread: BtwThreadRuntime | null;
  activeMode: BtwMode;
  activeModeLabel: string | null;
  activeProvider: string | null;
  activeModel: string | null;
  activeThinkingOptionId: string | null;
  activeThinkingLabel: string | null;
}

type Listener = (snapshot: BtwSnapshot) => void;

const MAX_TURNS_PER_AGENT = 30;

const states = new Map<string, AgentBtwState>();
const listeners = new Map<string, Set<Listener>>();

let turnCounter = 0;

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
      thread: null,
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
  return {
    agentId,
    turns: state.turns.map((t) => ({ ...t })),
    activeProvider: state.thread?.provider ?? state.activeProvider,
    activeModel: state.thread?.model ?? state.activeModel,
    activeMode: state.thread?.mode ?? state.activeMode,
    activeModeLabel: state.thread?.modeLabel ?? state.activeModeLabel,
    activeThinkingOptionId: state.thread?.thinkingOptionId ?? state.activeThinkingOptionId,
    activeThinkingLabel: state.thread?.thinkingLabel ?? state.activeThinkingLabel,
    hasThread: state.thread !== null,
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
    if (state.thread) ids.push(state.thread.tempAgentId);
  }
  return ids;
}

export function clearAllIdleTimers(): void {
  for (const state of states.values()) {
    if (state.thread?.idleTimer) {
      clearTimeout(state.thread.idleTimer);
      state.thread.idleTimer = null;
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
