import { randomUUID } from "node:crypto";
import type { SidePrompt, Snapshot, Turn } from "../shared/contracts.ts";

type Listener = (snapshot: Snapshot) => void;

export class BtwStore {
  private sessions = new Map<string, Snapshot>();
  private listeners = new Map<string, Set<Listener>>();

  snapshot(agentId: string): Snapshot {
    return this.sessions.get(agentId) ?? { agentId, turns: [] };
  }

  subscribe(agentId: string, notify: Listener) {
    const group = this.listeners.get(agentId) ?? new Set();
    this.listeners.set(agentId, group);
    group.add(notify);
    notify(this.snapshot(agentId));
    return () => {
      group.delete(notify);
      if (!group.size) this.listeners.delete(agentId);
    };
  }

  begin(input: SidePrompt): Turn {
    const { agentId, kind } = input;
    const snapshot = this.snapshot(agentId);
    const turn: Turn = {
      id: randomUUID(), kind, status: "running", activity: "Reading context…", answer: "", candidates: [],
      question: kind === "ask" ? input.question : kind === "optimize" ? input.draft : "",
    };
    this.publish(kind === "ask"
      ? { ...snapshot, turns: [...snapshot.turns.slice(-19), turn] }
      : { ...snapshot, assist: turn });
    return turn;
  }

  update(agentId: string, turn: Turn) {
    const snapshot = this.snapshot(agentId);
    if (turn.kind === "ask") {
      const last = snapshot.turns.at(-1);
      if (last?.id !== turn.id || last.status !== "running") return;
      this.publish({ ...snapshot, turns: [...snapshot.turns.slice(0, -1), turn] });
    } else if (snapshot.assist?.id === turn.id && snapshot.assist.status === "running") {
      this.publish({ ...snapshot, assist: turn });
    }
  }

  clear(agentId: string, channel: "ask" | "assist") {
    const snapshot = this.snapshot(agentId);
    this.publish(channel === "ask" ? { ...snapshot, turns: [] } : { agentId, turns: snapshot.turns });
  }

  private publish(snapshot: Snapshot) {
    const { agentId } = snapshot;
    this.sessions.delete(agentId);
    if (snapshot.assist || snapshot.turns.length) this.sessions.set(agentId, snapshot);
    if (this.sessions.size > 64) {
      for (const [id, state] of this.sessions) {
        if (this.listeners.has(id) || state.turns.at(-1)?.status === "running" || state.assist?.status === "running") continue;
        this.sessions.delete(id);
        if (this.sessions.size <= 64) break;
      }
    }
    this.listeners.get(agentId)?.forEach(notify => notify(snapshot));
  }
}
