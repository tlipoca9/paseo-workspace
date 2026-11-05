import { taskWorkspaceId } from "./task-workspace.ts";
import { sameExecution, stopEvidence, confirmMemberStopped } from "./stop-executions.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team, TaskReassignment } from "../shared/contracts.ts";
import { qualityStateShape } from "../shared/quality.ts";
import type { TeamStore } from "./store.ts";
import { findCaptainTeam, agentWorkspaceId, teamAgentSessions } from "./team-context.ts";
import { requireDeliveryScopes } from "./work-scopes.ts";
import { configurationChanged } from "./profiles.ts";

type PaseoApi = AgentToolContext["paseo"];
type Task = Team["tasks"][number];
type Handoff = NonNullable<Team["handoffs"]>[number];
type Execution = NonNullable<Task["attempt"]>["execution"];
const findHandoff = (team: Team, id: string) =>
  team.recovery?.control.id === id
    ? team.recovery.control
    : team.handoffs!.find((handoff) => handoff.id === id)!;
const open = (task: Task) => ["claimed", "in_progress"].includes(task.status);
export const memberUnavailable = (team: Team, memberId: string) =>
  team.members.some(
    (member) => member.id === memberId && Boolean(member.removalHandoffId || member.removedAt),
  ) ||
  (team.handoffs ?? []).some(
    (handoff) =>
      handoff.status !== "completed" &&
      (handoff.fromMemberId === memberId || handoff.toMemberId === memberId),
  );

export function assertAdmittedExecution(
  team: Team,
  context?: Pick<AgentToolContext, "execution" | "signal">,
) {
  if (context?.signal.aborted) throw new Error("The tool execution was cancelled.");
  if (!context?.execution) return;
  const revoked =
    team.tasks.some(
      (task) =>
        (task.attempt?.revokedAt && sameExecution(task.attempt.execution, context.execution!)) ||
        task.attemptHistory?.some((attempt) =>
          sameExecution(attempt.execution, context.execution!),
        ),
    ) ||
    team.stop?.members.some((member) =>
      member.executions.some((execution) => sameExecution(execution, context.execution!)),
    );
  if (revoked) throw new Error("This tool execution belongs to revoked team work.");
}

export class Handoffs {
  private readonly store: TeamStore;
  private readonly schedule: (teamId: string, paseo: PaseoApi) => Promise<Team>;
  private readonly pending = new Map<string, Promise<Team>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
  }
  constructor(store: TeamStore, schedule: (teamId: string, paseo: PaseoApi) => Promise<Team>) {
    this.store = store;
    this.schedule = schedule;
  }

  private read(teamId: string) {
    return this.store.transaction((teams) => teams.find((team) => team.id === teamId)!, false);
  }

  private async captain(agentId: string, paseo: PaseoApi) {
    const handle = paseo.agents.ref(agentId);
    const native = (await handle.refresh())?.agent;
    const team = await this.store.transaction(
      (teams) => findCaptainTeam(teams, handle.address.serverId, agentId),
      false,
    );
    if (!team || !native || native.archivedAt || native.workspaceId !== team.workspaceId)
      throw new Error("Only the available team's captain can change task ownership.");
    return team;
  }

  private async available(
    team: Team,
    memberId: string,
    taskIds: string[],
    paseo: PaseoApi,
    handoffId?: string,
  ) {
    const related = (team.handoffs ?? []).filter((handoff) => handoff.id !== handoffId);
    if (
      memberUnavailable({ ...team, handoffs: related }, memberId) ||
      team.stop?.members.some(
        (member) => member.memberId === memberId && member.status !== "stopped",
      )
    )
      throw new Error("The recipient is awaiting a stop or removal confirmation.");
    if (
      team.tasks.some(
        (task) =>
          !taskIds.includes(task.id) &&
          task.attempt?.memberId === memberId &&
          (open(task) || (task.attempt.turnId && !task.attempt.turnEnded)),
      )
    )
      throw new Error("The recipient is busy with another task.");
    if (memberId === "captain") {
      if (taskIds.some((id) => { const task = team.tasks.find((t) => t.id === id); return task && taskWorkspaceId(team, task) !== team.workspaceId; }))
        throw new Error("This task runs in another workspace. Reassign it to a member in that workspace; the captain session cannot move.");
      return;
    }
    const member = team.members.find((member) => member.id === memberId && !member.removedAt);
    if (!member) throw new Error("The recipient is not an active member.");
    if (!member.agentId) return;
    const native = (await paseo.agents.ref(member.agentId).refresh())?.agent;
    const ownsPrevious = taskIds.some(
      (id) => team.tasks.find((task) => task.id === id)?.attempt?.memberId === memberId,
    );
    if (
      !native ||
      native.archivedAt ||
      native.workspaceId !== agentWorkspaceId(team, member.agentId) ||
      configurationChanged(member, native) ||
      native.pendingPermissions.length ||
      ((!ownsPrevious || handoffId) && (native.status !== "idle" || native.activeTurn))
    )
      throw new Error("The recipient session is busy or unavailable.");
  }

  async reassign(
    agentId: string,
    input: TaskReassignment,
    paseo: PaseoApi,
    context?: AgentToolContext,
  ) {
    const team = await this.captain(agentId, paseo);
    let source: Handoff["source"] = {
      kind: context ? "user" : "panel",
      at: new Date().toISOString(),
    };
    if (input.memberId === "captain") {
      if (!context?.execution)
        throw new Error(
          "Captain takeover requires an explicit user request in the captain's current turn.",
        );
      const page = await paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", limit: 100 });
      const latest = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
      const item = latest?.item;
      if (
        page.error ||
        item?.type !== "user_message" ||
        item.origin?.kind !== "human" ||
        !new RegExp(
          "^(?:负责人接管|Captain take over)\\s*[:：]\\s*" +
            input.taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "\\s*$",
          "iu",
        ).test(item.text.trim())
      )
        throw new Error(
          "Captain takeover requires the user's explicit request 'Captain take over: taskId' or '负责人接管：任务 ID'.",
        );
      const messageId = item.clientMessageId ?? item.messageId;
      const requestedExecution = messageId
        ? await paseo.agents.ref(agentId).captureExecution({ messageId })
        : undefined;
      if (!sameExecution(requestedExecution, context.execution))
        throw new Error("Captain takeover must execute in the user's requesting turn.");
      source = {
        ...source,
        epoch: page.epoch,
        userSeq: latest!.seqEnd,
        text: item.text,
        messageId: item.clientMessageId ?? item.messageId,
      };
    }
    const id = await this.store.transaction(async (teams) => {
      const current = teams.find((item) => item.id === team.id)!;
      assertAdmittedExecution(current, context);
      const existing = current.handoffs?.find((handoff) => handoff.id === input.requestId);
      if (existing) {
        if (
          existing.kind !== "reassign" ||
          existing.taskIds[0] !== input.taskId ||
          existing.toMemberId !== input.memberId ||
          existing.reason !== input.reason
        )
          throw new Error("A handoff identity cannot be reused for another change.");
        return existing.id;
      }
      if (
        input.memberId === "captain" &&
        current.handoffs?.some(
          (handoff) =>
            handoff.toMemberId === "captain" &&
            handoff.source.epoch === source.epoch &&
            handoff.source.userSeq === source.userSeq,
        )
      )
        throw new Error("A new captain takeover requires a new explicit user request.");
      if (current.status !== "running")
        throw new Error("Resume the team before reassigning a task.");
      const task = current.tasks.find((task) => task.id === input.taskId);
      if (!task || task.status === "completed")
        throw new Error("A completed or unknown task cannot be reassigned.");
      if (
        current.handoffs?.some(
          (handoff) => handoff.status !== "completed" && handoff.taskIds.includes(task.id),
        )
      )
        throw new Error("Retry the existing handoff before changing this task again.");
      await this.available(current, input.memberId, [task.id], paseo);
      if (
        input.memberId === "captain" &&
        !task.dependencies.every((id) => {
          const dependency = current.tasks.find((task) => task.id === id);
          return dependency?.status === "completed" && !dependency.escalation;
        })
      )
        throw new Error("Complete this task's dependencies before captain takeover.");
      return this.prepare(current, [task], {
        id: input.requestId,
        kind: "reassign",
        toMemberId: input.memberId,
        reason: input.reason,
        source,
        takeoverExecution: context?.execution ?? undefined,
      }).id;
    });
    return this.start(team.id, id, paseo, context);
  }

  prepare(
    team: Team,
    tasks: Task[],
    input: Pick<Handoff, "id" | "kind" | "toMemberId" | "reason" | "source" | "takeoverExecution">,
    removingMemberId?: string,
  ) {
    const fromMemberId = removingMemberId ?? tasks[0]?.attempt?.memberId ?? tasks[0]?.memberId;
    const oldAgentId = removingMemberId
      ? team.members.find((member) => member.id === removingMemberId)?.agentId
      : tasks[0]?.attempt?.agentId;
    const removedSessions = input.kind === "remove"
      ? teamAgentSessions(team).filter((session) => session.id === removingMemberId).map((session) => session.agentId)
      : [];
    const attempts = input.kind === "remove"
      ? team.tasks.map((task) => task.attempt)
          .filter((attempt): attempt is NonNullable<Task["attempt"]> => Boolean(attempt && removedSessions.includes(attempt.agentId)))
      : tasks.flatMap((task) => task.attempt ? [task.attempt] : []);
    const messages = team.messages.filter(
      (message) =>
        attempts.some(
          (attempt) =>
            message.sourceAttemptId === attempt.id ||
            message.targetAttemptId === attempt.id ||
            (message.recipientAgentId === attempt.agentId &&
              sameExecution(message.execution, attempt.execution)),
        ) ||
        (input.kind === "remove" &&
          removedSessions.some((id) => [message.senderAgentId, message.recipientAgentId].includes(id))),
    );
    const recipients = new Set(
      [oldAgentId, ...removedSessions, ...attempts.map((attempt) => attempt.agentId)]
        .filter((id): id is string => Boolean(id)),
    );
    const handoff: Handoff = {
      ...input,
      fromMemberId,
      taskIds: tasks.map((task) => task.id),
      status: "pending",
      revocation: "pending",
      scopeIds: [
        ...new Set(
          [
            ...attempts.map((attempt) => attempt.deliveryScopeId),
            ...messages.map((message) => message.deliveryScopeId),
          ].filter((id): id is string => Boolean(id)),
        ),
      ],
      members: [...recipients].map((agentId) => ({
        agentId,
        memberId:
          agentId === team.captainAgentId
            ? "captain"
            : teamAgentSessions(team).find((member) => member.agentId === agentId)!.id,
        messageIds: [
          ...attempts
            .filter((attempt) => attempt.agentId === agentId)
            .map((attempt) => attempt.assignmentMessageId),
          ...messages
            .filter(
              (message) =>
                message.recipientAgentId === agentId &&
                (!message.execution ||
                  attempts.some((attempt) => sameExecution(message.execution, attempt.execution))),
            )
            .map((message) => message.id),
        ].filter((id): id is string => Boolean(id)),
        executions: attempts
          .filter((attempt) => attempt.agentId === agentId)
          .flatMap((attempt) => (attempt.execution ? [attempt.execution] : [])),
        status: "pending",
      })),
    };
    for (const task of tasks) {
      task.handoffId = handoff.id;
      if (task.attempt && !task.attempt.revokedAt) {
        task.attempt.revokedAt = input.source.at;
        const evidence = Object.fromEntries(
          Object.keys(qualityStateShape).map((key) => [key, task[key as keyof Task]]),
        );
        (task.attemptHistory ??= []).push({
          ...evidence,
          ...task.attempt,
          status: task.status,
          result: task.result,
          error: task.error,
          contractVersion: task.contractVersion,
        });
      }
      if (open(task) || task.status === "pending") task.status = "cancelled";
    }
    for (const message of messages) {
      if (message.status !== "delivered") {
        message.status = "revoked";
        message.retryable = false;
        message.reason = input.reason;
      }
    }
    (team.handoffs ??= []).push(handoff);
    return handoff;
  }

  async releaseCaptain(agentId: string, turnId: string, paseo: PaseoApi) {
    const serverId = paseo.agents.ref(agentId).address.serverId;
    const prepared = await this.store.transaction((teams) => {
      const team = findCaptainTeam(teams, serverId, agentId);
      if (!team || team.status !== "running") return;
      const pending = team.handoffs?.find(
        (handoff) =>
          handoff.status !== "completed" &&
          handoff.toMemberId === "captain" &&
          handoff.takeoverExecution?.turnId === turnId,
      );
      if (pending) {
        pending.takeoverEndedAt = new Date().toISOString();
        return { teamId: team.id, handoffId: pending.id };
      }
      const task = team.tasks.find(
        (task) =>
          task.attempt?.agentId === team.captainAgentId &&
          task.attempt.execution?.turnId === turnId &&
          !task.attempt.revokedAt &&
          open(task),
      );
      if (!task) return;
      const handoff = this.prepare(team, [task], {
        id: "release:" + task.attempt!.id,
        kind: "release",
        reason: "The captain's takeover turn ended before the task was completed.",
        source: { kind: "user", at: new Date().toISOString() },
      });
      return { teamId: team.id, handoffId: handoff.id };
    });
    if (prepared) await this.finish(prepared.teamId, prepared.handoffId, paseo);
  }

  async remove(
    agentId: string,
    input: { memberId: string; reason: string; requestId: string },
    paseo: PaseoApi,
    context?: AgentToolContext,
  ) {
    const team = await this.captain(agentId, paseo);
    const id = team.id;
    const handoffId = await this.store.transaction((teams) => {
      const current = teams.find((item) => item.id === id)!;
      assertAdmittedExecution(current, context);
      const member = current.members.find((member) => member.id === input.memberId);
      if (!member) throw new Error("Only an existing member can be removed.");
      const existing = current.handoffs?.find((handoff) => handoff.id === input.requestId);
      if (existing) {
        if (
          existing.kind !== "remove" ||
          existing.fromMemberId !== input.memberId ||
          existing.reason !== input.reason
        )
          throw new Error("A handoff identity cannot be reused for another change.");
        return existing.id;
      }
      if (member.removalHandoffId) throw new Error("Retry the member's existing removal handoff.");
      if (!["running", "completed"].includes(current.status))
        throw new Error("Resume the team before removing a member.");
      if (memberUnavailable(current, member.id))
        throw new Error("Finish the existing handoff before removing this member.");
      const sessions = new Set(teamAgentSessions(current).filter((session) => session.id === member.id).map((session) => session.agentId));
      const tasks = current.tasks.filter(
        (task) => task.status !== "completed" &&
          (task.attempt ? sessions.has(task.attempt.agentId) : task.memberId === member.id),
      );
      member.removalHandoffId = input.requestId;
      const handoff = this.prepare(
        current,
        tasks,
        {
          id: input.requestId,
          kind: "remove",
          reason: input.reason,
          source: {
            kind: context ? "user" : "panel",
            at: new Date().toISOString(),
          },
        },
        member.id,
      );
      return handoff.id;
    });
    return this.finish(team.id, handoffId, paseo);
  }

  async retry(agentId: string, handoffId: string, paseo: PaseoApi, context?: AgentToolContext) {
    const team = await this.captain(agentId, paseo);
    if (!team.handoffs?.some((handoff) => handoff.id === handoffId))
      throw new Error("This handoff does not belong to the captain's team.");
    return this.start(team.id, handoffId, paseo, context);
  }

  private async start(
    teamId: string,
    handoffId: string,
    paseo: PaseoApi,
    context?: AgentToolContext,
  ) {
    const team = await this.read(teamId);
    const handoff = team.handoffs!.find((handoff) => handoff.id === handoffId)!;
    if (
      context?.execution &&
      handoff.members.some((member) =>
        member.executions.some((execution) => sameExecution(execution, context.execution!)),
      )
    ) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (!this.closed) void this.finish(teamId, handoffId, paseo).catch(() => undefined);
      }, 0);
      this.timers.add(timer);
      return team;
    }
    return this.finish(teamId, handoffId, paseo, context?.execution ?? undefined);
  }

  finish(teamId: string, handoffId: string, paseo: PaseoApi, execution?: Execution): Promise<Team> {
    const key = teamId + ":" + handoffId;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = this.finishNow(teamId, handoffId, paseo, execution);
    this.pending.set(key, operation);
    void operation.finally(() => this.pending.delete(key)).catch(() => undefined);
    return operation;
  }

  private async finishNow(
    teamId: string,
    handoffId: string,
    paseo: PaseoApi,
    execution?: Execution,
  ) {
    let team = await this.read(teamId);
    const handoff = findHandoff(team, handoffId);
    if (handoff.status === "completed") return team;
    const record = (change: (team: Team, handoff: Handoff) => void) =>
      this.store.transaction((teams) => {
        const team = teams.find((team) => team.id === teamId)!;
        change(team, findHandoff(team, handoffId));
      });
    try {
      for (const scopeId of handoff.scopeIds) {
        const scope = await requireDeliveryScopes(paseo).revoke(scopeId);
        if (!["revoked", "not_found"].includes(scope.status))
          throw new Error("Delivery revocation is not yet confirmed.");
      }
      await record((_team, current) => {
        current.revocation = "revoked";
        delete current.error;
      });
    } catch (error) {
      await record((_team, current) => {
        current.revocation = "unknown";
        current.error = String(error);
      });
      return this.read(teamId);
    }
    const evidence = stopEvidence(team);
    for (const member of handoff.members.filter((member) => member.status !== "stopped")) {
      const result = await confirmMemberStopped({
        member, handle: paseo.agents.ref(member.agentId), ...evidence, captureMessageIds: [],
      });
      await record((_team, current) =>
        Object.assign(current.members.find((item) => item.agentId === member.agentId)!, result),
      );
    }
    team = await this.read(teamId);
    const confirmed = findHandoff(team, handoffId);
    if (confirmed.members.some((member) => member.status !== "stopped") || this.closed) return team;
    try {
      await this.store.transaction(async (teams) => {
        const team = teams.find((team) => team.id === teamId)!;
        const current = findHandoff(team, handoffId);
        if (current.status === "completed") return;
        if (
          team.status !== "running" &&
          !(current.kind === "remove" && team.status === "completed") &&
          !(
            current.kind === "recovery" &&
            ["staged", "revision_requested", "completed"].includes(team.status)
          )
        )
          throw new Error(
            "Resume the team and retry this handoff before starting the replacement.",
          );
        if (current.kind === "recovery" && team.recovery?.cancelledAt) {
          current.status = "completed";
          delete current.error;
          return;
        }
        let recipient = current.takeoverEndedAt ? undefined : current.toMemberId;
        if (recipient) {
          try {
            await this.available(team, recipient, current.taskIds, paseo, current.id);
          } catch (error) {
            if (current.kind !== "recovery") throw error;
            recipient = undefined;
          }
        }
        if (recipient === "captain" && !sameExecution(execution, current.takeoverExecution))
          throw new Error(
            "Retry captain takeover in its original turn or reassign it after that turn ends.",
          );
        for (const task of team.tasks.filter((task) => current.taskIds.includes(task.id))) {
          if (task.handoffId !== current.id)
            throw new Error("Task ownership changed during handoff.");
          delete task.attempt;
          delete task.guidance;
          delete task.result;
          delete task.error;
          for (const key of Object.keys(qualityStateShape))
            if (
              ![
                "contractVersion",
                "contractRevisions",
                "authorAgentIds",
                "frozenByReviews",
              ].includes(key)
            )
              delete task[key as keyof Task];
          task.memberId = recipient;
          task.status = "pending";
          if (recipient === "captain") {
            task.attempt = {
              id: randomUUID(),
              memberId: "captain",
              agentId: team.captainAgentId,
              execution,
              turnId: execution?.turnId,
              turnEnded: false,
            };
            task.status = "in_progress";
          }
        }
        if (current.kind === "remove") {
          const member = team.members.find((member) => member.id === current.fromMemberId)!;
          member.removedAt = new Date().toISOString();
        }
        current.status = "completed";
        delete current.error;
      });
    } catch (error) {
      await record((_team, current) => {
        current.error = String(error);
      });
      return this.read(teamId);
    }
    return this.schedule(teamId, paseo);
  }
}
