import { stopEvidence, confirmMemberStopped } from "./stop-executions.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";
import type { TeamStore } from "./store.ts";
import { findCaptainTeam, teamAgentSessions } from "./team-context.ts";
import { requireDeliveryScopes, withCaptainExecution } from "./work-scopes.ts";

type PaseoApi = AgentToolContext["paseo"];
type Stop = NonNullable<Team["stop"]>;
type Source = Team["resumes"][number]["source"];

export function prepareTeamStop(team: Team, reason: string, source: Stop["source"]) {
  const previous = team.stop;
  const members = [{ id: "captain", agentId: team.captainAgentId }, ...teamAgentSessions(team)];
  team.stop = {
    id: randomUUID(),
    reason: reason.trim(),
    source,
    revocation: "pending",
    scopeIds: [
      ...new Set(
        [
          ...(previous?.scopeIds ?? []),
          team.deliveryScopeId,
          ...team.tasks.map((task) => task.attempt?.deliveryScopeId),
          ...team.tasks.flatMap((task) =>
            (task.attemptHistory ?? []).map((attempt) => attempt.deliveryScopeId),
          ),
          ...(team.handoffs ?? []).flatMap((handoff) => handoff.scopeIds),
          ...(team.recovery?.control.scopeIds ?? []),
          ...team.messages.map((message) => message.deliveryScopeId),
        ].filter((id): id is string => Boolean(id)),
      ),
    ],
    members: members
      .filter((member) => member.agentId)
      .map((member) => {
        const prior = previous?.members.find((entry) => entry.agentId === member.agentId);
        const tasks = team.tasks.filter((task) => task.attempt?.agentId === member.agentId);
        const history = team.tasks.flatMap((task) =>
          (task.attemptHistory ?? []).filter((attempt) => attempt.agentId === member.agentId),
        );
        const handoffs = [
          ...(team.handoffs ?? []),
          ...(team.recovery ? [team.recovery.control] : []),
        ].flatMap((handoff) => handoff.members.filter((entry) => entry.agentId === member.agentId));
        const messages = team.messages.filter(
          (message) => message.recipientAgentId === member.agentId,
        );
        return {
          agentId: member.agentId!,
          memberId: member.id,
          status: "pending",
          confirmedExecutions: prior?.status === "stopped" ? prior.executions : prior?.confirmedExecutions,
          messageIds: [
            ...new Set(
              [
                ...(prior?.messageIds ?? []),
                ...(member.agentId === team.captainAgentId
                  ? [team.proposal.messageId, team.approval?.source.messageId]
                  : []),
                ...tasks.map((task) => task.attempt?.assignmentMessageId),
                ...history.map((attempt) => attempt.assignmentMessageId),
                ...handoffs.flatMap((entry) => entry.messageIds),
                ...messages.map((message) => message.id),
              ].filter((id): id is string => Boolean(id)),
            ),
          ],
          executions: [
            ...(prior?.executions ?? []),
            ...(member.agentId === team.captainAgentId ? (team.captainExecutions ?? []) : []),
            ...tasks.flatMap((task) =>
              task.attempt?.execution ? [task.attempt.execution] : [],
            ),
            ...history.flatMap((attempt) => attempt.execution ? [attempt.execution] : []),
            ...handoffs.flatMap((entry) => entry.executions),
            ...messages.flatMap((message) => (message.execution ? [message.execution] : [])),
          ],
        };
      }),
  };
  if (team.recovery?.status === "pending") team.recovery.cancelledAt = source.at;
  team.status = "stopped";
  for (const task of team.tasks) {
    if (["pending", "claimed", "in_progress"].includes(task.status)) {
      task.status = "cancelled";
      task.result = `Team stopped: ${reason.trim()}`;
    }
  }
}

export class TeamStop {
  private readonly pending = new Map<string, Promise<Team>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  private readonly store: TeamStore;
  constructor(store: TeamStore) {
    this.store = store;
  }

  close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
  }

  private async context(
    agentId: string,
    paseo: PaseoApi,
    action: "stop" | "resume",
    reason: string,
    panel: boolean,
  ) {
    if (!reason.trim()) throw new Error("A reason is required.");
    const handle = paseo.agents.ref(agentId);
    const native = (await handle.refresh())?.agent;
    if (!native || native.archivedAt) throw new Error("The captain session is unavailable.");
    const source: Source = { kind: panel ? "panel" : "user", at: new Date().toISOString() };
    {
      const page = await handle.timeline.refetch({ direction: "tail", limit: 100 });
      if (page.error) throw new Error(page.error);
      const latest = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
      const item = latest?.item;
      const pattern =
        action === "stop"
          ? /^(?:停止团队|stop(?: the)? team)(?:\s*[:：]\s*(.+))?[.!。！]?$/isu
          : /^(?:恢复团队|resume(?: the)? team)\s*[:：]\s*(\S.+|\S)$/isu;
      if (
        !panel &&
        (item?.type !== "user_message" ||
          item.origin?.kind !== "human" ||
          !pattern.test(item.text.trim()))
      )
        throw new Error(
          `${action === "stop" ? "Stopping" : "Resuming"} a team requires an explicit user request or the team panel.`,
        );
      if (
        !panel &&
        action === "resume" &&
        item?.type === "user_message" &&
        pattern.exec(item.text.trim())?.[1]?.trim() !== reason.trim()
      )
        throw new Error("Use the reason in the user's explicit resume request.");
      if (item?.type === "user_message")
        Object.assign(source, {
          epoch: page.epoch,
          userSeq: latest!.seqEnd,
          messageId: item.clientMessageId ?? item.messageId,
          text: item.text,
        });
    }
    return { handle, native, source };
  }

  async stop(agentId: string, reason: string, paseo: PaseoApi, panel = false) {
    const { handle, native, source } = await this.context(agentId, paseo, "stop", reason, panel);
    const team = await this.store.transaction((teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!team || team.workspaceId !== native.workspaceId)
        throw new Error("Only the team's captain can stop it.");
      if (team.status === "stopped") return team;
      if (!["running", "completed"].includes(team.status))
        throw new Error("Only an approved team can be stopped.");
      prepareTeamStop(team, reason, source);
      return team;
    });
    if (panel) return this.finish(team.id, paseo);
    this.defer(team.id, paseo);
    return team;
  }

  defer(teamId: string, paseo: PaseoApi) {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) void this.finish(teamId, paseo).catch(() => undefined);
    }, 0);
    this.timers.add(timer);
  }

  async retry(agentId: string, paseo: PaseoApi, panel = false) {
    const handle = paseo.agents.ref(agentId);
    const team = await this.store.transaction((teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!team?.stop) throw new Error("There is no team stop to retry.");
      return team;
    }, false);
    if (panel) return this.finish(team.id, paseo);
    this.defer(team.id, paseo);
    return team;
  }

  private read(teamId: string) {
    return this.store.transaction((teams) => teams.find((team) => team.id === teamId)!, false);
  }

  async finish(teamId: string, paseo: PaseoApi): Promise<Team> {
    const team = await this.read(teamId);
    const key = teamId + ":" + team.stop!.id;
    const previous = this.pending.get(key);
    if (previous) return previous;
    const result = this.finishNow(team, paseo);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private async finishNow(team: Team, paseo: PaseoApi) {
    const teamId = team.id;
    const stop = team.stop!;
    try {
      const scopes = requireDeliveryScopes(paseo);
      for (const id of stop.scopeIds) await scopes.revoke(id);
      await this.store.transaction((teams) => {
        const current = teams.find((team) => team.id === teamId)!;
        if (current.stop?.id !== stop.id) return;
        current.stop.revocation = "revoked";
        delete current.stop.error;
      });
    } catch (error) {
      await this.store.transaction((teams) => {
        const current = teams.find((team) => team.id === teamId)!;
        if (current.stop?.id !== stop.id) return;
        current.stop.revocation = "unknown";
        current.stop.error = String(error);
      });
      return this.read(teamId);
    }
    await Promise.all(
      stop.members
        .filter((member) => member.status !== "stopped")
        .map(async (member) => {
          const result = await confirmMemberStopped({
            member,
            handle: paseo.agents.ref(member.agentId),
            ...stopEvidence(team),
            captureMessageIds: member.agentId === team.captainAgentId
              ? [team.proposal.messageId, team.approval?.source.messageId].filter((id): id is string => Boolean(id))
              : [],
          });
          await this.store.transaction((teams) => {
            const current = teams.find((team) => team.id === teamId)!;
            if (current.stop?.id !== stop.id) return;
            Object.assign(
              current.stop.members.find((entry) => entry.agentId === member.agentId)!,
              result,
            );
            if (result.status === "stopped")
              for (const task of current.tasks)
                if (task.attempt?.agentId === member.agentId && task.status === "cancelled")
                  task.attempt.turnEnded = true;
          });
        }),
    );
    for (const message of team.messages.filter(
      (message) => !["delivered", "revoked"].includes(message.status),
    )) {
      const receipt = await paseo.agents
        .ref(message.recipientAgentId)
        .messageReceipt(message.id)
        .catch(() => null);
      await this.store.transaction((teams) => {
        const current = teams.find((team) => team.id === teamId)!;
        if (current.stop?.id !== stop.id) return;
        const stored = current.messages.find((entry) => entry.id === message.id)!;
        if (receipt?.status === "delivered") {
          stored.status = "delivered";
          if (receipt.execution) stored.execution = receipt.execution;
        } else if (!receipt || ["queued", "unknown"].includes(receipt.status)) {
          stored.status = "unknown";
          stored.reason = receipt?.reason ?? "The delivery outcome is not yet confirmed.";
        } else {
          stored.status = "revoked";
          stored.retryable = false;
          stored.reason = "Team stopped.";
        }
      });
    }
    return this.read(teamId);
  }

  async resume(
    agentId: string,
    reason: string,
    paseo: PaseoApi,
    panel = false,
    context?: AgentToolContext,
  ) {
    const { handle, native, source } = await this.context(agentId, paseo, "resume", reason, panel);
    return withCaptainExecution({ store: this.store, paseo, change: async (teams, bind) => {
        const team = findCaptainTeam(teams, handle.address.serverId, agentId);
        if (!team || team.workspaceId !== native.workspaceId || !team.stop)
          throw new Error("Only the stopped team's captain can resume it.");
        const previous = team.resumes.find((resume) => resume.stopId === team.stop!.id);
        if (team.status !== "stopped" && previous) return team;
        if (team.status !== "stopped") throw new Error("The team is not stopped.");
        if (team.stop.revocation !== "revoked")
          throw new Error("Confirm delivery revocation before resuming the team.");
        if (
          !panel &&
          source.epoch === team.stop.source.epoch &&
          (source.userSeq ?? -1) <= (team.stop.source.userSeq ?? -1)
        )
          throw new Error("Resume requires a later user request.");
        team.resumes.push({ stopId: team.stop.id, reason: reason.trim(), source });
        team.status = "running";
        delete team.deliveryScopeId;
        if (context?.execution) {
          if (context.signal.aborted) throw new Error("The tool execution was cancelled.");
          await bind(team, context.execution);
        }
        return team;
      } });
  }
}
