import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";
import type { TeamStore } from "./store.ts";
import { Handoffs } from "./handoff.ts";
import { sameExecution } from "./stop-executions.ts";
import { requireDeliveryScopes } from "./work-scopes.ts";
import { prepareTeamStop } from "./team-stop.ts";

type PaseoApi = AgentToolContext["paseo"];

export class Recovery {
  private readonly warm = new Set<string>();
  private readonly pending = new Map<string, Promise<Team>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  private readonly store: TeamStore;
  private readonly handoffs: Handoffs;
  constructor(store: TeamStore, handoffs: Handoffs) {
    this.store = store;
    this.handoffs = handoffs;
  }

  activate(teamId: string) {
    this.warm.add(teamId);
  }

  close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private read(teamId: string) {
    return this.store.transaction((teams) => teams.find((team) => team.id === teamId)!, false);
  }

  async reconcile(teamId: string, paseo: PaseoApi, context?: AgentToolContext): Promise<Team> {
    if (this.closed) return this.read(teamId);
    const prepared = await this.store.transaction(async (teams) => {
      const team = teams.find((team) => team.id === teamId)!;
      if (!["staged", "revision_requested", "running", "completed"].includes(team.status))
        return team;
      const expired =
        team.deliveryScopeId &&
        (await requireDeliveryScopes(paseo).get(team.deliveryScopeId)).status !== "active";
      if ((!this.warm.has(teamId) || expired) && team.recovery?.status !== "pending") {
        const old = structuredClone(team);
        prepareTeamStop(old, "Reconcile work from the previous plugin runtime.", {
          kind: "panel",
          at: new Date().toISOString(),
        });
        const control = this.handoffs.prepare(old, [], {
          id: randomUUID(),
          kind: "recovery",
          reason: "Reconcile work from the previous plugin runtime.",
          source: { kind: "recovery", at: new Date().toISOString() },
        });
        control.scopeIds = old.stop!.scopeIds;
        control.members = old.stop!.members;
        for (const task of team.tasks) {
          if (!["claimed", "in_progress"].includes(task.status)) continue;
          if (
            team.handoffs?.some(
              (handoff) => handoff.status !== "completed" && handoff.taskIds.includes(task.id),
            )
          )
            continue;
          this.handoffs.prepare(team, [task], {
            id: "recovery:" + task.attempt!.id,
            kind: "recovery",
            toMemberId: task.attempt?.memberId === "captain" ? undefined : task.attempt?.memberId,
            reason: "Recover the unfinished task after confirming its previous execution stopped.",
            source: { kind: "recovery", at: new Date().toISOString() },
          });
        }
        for (const message of team.messages) {
          const previous = old.messages.find((item) => item.id === message.id)!;
          if (!["delivered", "failed", "revoked"].includes(previous.status)) {
            message.status = previous.status;
            message.retryable = false;
            message.reason = "The previous plugin runtime ended; delivery is being reconciled.";
          }
        }
        team.recovery = {
          status: "pending",
          control,
          handoffIds: (team.handoffs ?? [])
            .filter((handoff) => handoff.status !== "completed")
            .map((handoff) => handoff.id),
        };
      }
      return team;
    });
    this.warm.add(teamId);
    if (
      prepared.recovery?.status !== "pending" ||
      !["staged", "revision_requested", "running", "completed"].includes(prepared.status)
    )
      return prepared;
    if (
      context?.execution &&
      [prepared.recovery.control, ...(prepared.handoffs ?? [])].some(
        (handoff) =>
          handoff.status !== "completed" &&
          handoff.members.some((member) =>
            member.executions.some((execution) => sameExecution(execution, context.execution)),
          ),
      )
    ) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (!this.closed) void this.reconcile(teamId, paseo).catch(() => undefined);
      }, 0);
      this.timers.add(timer);
      return prepared;
    }
    const existing = this.pending.get(teamId);
    if (existing) return existing;
    const operation = this.finish(teamId, paseo);
    this.pending.set(teamId, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(teamId) === operation) this.pending.delete(teamId);
    }
  }

  private async finish(teamId: string, paseo: PaseoApi) {
    const team = await this.read(teamId);
    const captain = (
      await paseo.agents
        .ref(team.captainAgentId)
        .refresh()
        .catch(() => null)
    )?.agent;
    if (!captain || captain.archivedAt || captain.workspaceId !== team.workspaceId) {
      await this.store.transaction((teams) => {
        teams.find((team) => team.id === teamId)!.recovery!.reason =
          "The captain session is unavailable. Reconnect this host and reopen the captain session.";
      });
      return this.read(teamId);
    }
    for (const id of [team.recovery!.control.id, ...team.recovery!.handoffIds]) {
      if (this.closed) return this.read(teamId);
      await this.handoffs.finish(teamId, id, paseo);
    }
    for (const message of team.messages.filter(
      (message) => !["delivered", "failed", "revoked"].includes(message.status),
    )) {
      const receipt = await paseo.agents
        .ref(message.recipientAgentId)
        .messageReceipt(message.id)
        .catch(() => null);
      await this.store.transaction((teams) => {
        const stored = teams
          .find((team) => team.id === teamId)!
          .messages.find((item) => item.id === message.id)!;
        if (
          receipt?.status === "delivered" ||
          receipt?.status === "revoked" ||
          receipt?.status === "failed"
        ) {
          stored.status = receipt.status;
          stored.execution = receipt.execution;
          delete stored.reason;
        } else {
          stored.status = "unknown";
          stored.reason = "The previous delivery outcome is not confirmed.";
        }
        stored.retryable = false;
      });
    }
    return this.store.transaction((teams) => {
      const current = teams.find((team) => team.id === teamId)!;
      if (
        this.closed ||
        !["staged", "revision_requested", "running", "completed"].includes(current.status)
      )
        return current;
      const incomplete = [
        current.recovery!.control,
        ...(current.handoffs ?? []).filter((handoff) =>
          current.recovery!.handoffIds.includes(handoff.id),
        ),
      ].filter((handoff) => handoff.status !== "completed");
      if (incomplete.length) {
        current.recovery!.reason =
          incomplete
            .flatMap((handoff) => [
              handoff.error,
              ...handoff.members
                .filter((member) => member.status !== "stopped")
                .map((member) => member.memberId + ": " + (member.reason ?? member.status)),
            ])
            .filter(Boolean)
            .join("\n") || "Confirm the previous executions stopped before resuming tasks.";
      } else {
        current.recovery!.status = "ready";
        delete current.recovery!.reason;
        delete current.deliveryScopeId;
        for (const task of current.tasks) if (task.attempt) task.attempt.turnEnded = true;
      }
      return current;
    });
  }
}
