import { resolveTaskWorkspace, taskWorkspaceBinding } from "./task-workspace.ts";
import { memberUnavailable } from "./handoff.ts";
import { WorkScopes } from "./work-scopes.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";
import { TeamStore } from "./store.ts";
import { createMemberSession } from "./member-session.ts";
import { qualityAssignment } from "./quality.ts";
import { configurationChanged } from "./profiles.ts";

type PaseoApi = AgentToolContext["paseo"];
const open = (task: Team["tasks"][number]) =>
  task.status === "claimed" || task.status === "in_progress";

export class Scheduler {
  private readonly store: TeamStore;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  close() {
    this.closed = true;
  }

  private readonly onFailure: (teamId: string, paseo: PaseoApi) => Promise<void>;

  constructor(store: TeamStore, onFailure: (teamId: string, paseo: PaseoApi) => Promise<void>) {
    this.store = store;
    this.onFailure = onFailure;
  }

  schedule(teamId: string, paseo: PaseoApi): Promise<Team> {
    const next = this.tail.catch(() => {}).then(() => this.dispatch(teamId, paseo));
    this.tail = next;
    return next;
  }

  async waitForDispatch(): Promise<void> {
    await this.tail.catch(() => undefined);
  }

  private async dispatch(teamId: string, paseo: PaseoApi): Promise<Team> {
    const snapshot = await this.store.transaction(
      (teams) => teams.find((item) => item.id === teamId)!,
      false
    );
    const available = new Set<string>();
    const archived = new Set<string>();
    if (
      this.closed ||
      snapshot.recovery?.status === "pending" ||
      snapshot.status !== "running" ||
      snapshot.approvedVersion === undefined
    )
      return snapshot;
    await new WorkScopes(this.store).ensure(teamId, paseo);
    const captain = (await paseo.agents.ref(snapshot.captainAgentId).refresh().catch(() => null))?.agent;
    if (!captain || captain.archivedAt || captain.workspaceId !== snapshot.workspaceId) return snapshot;
    if (snapshot.status === "running") {
      await Promise.all(
        snapshot.members.map(async (member) => {
          if (!member.agentId) {
            available.add(member.id);
            return;
          }
          const native = (
            await paseo.agents
              .ref(member.agentId)
              .refresh()
              .catch(() => null)
          )?.agent;
          if (
            native &&
            !configurationChanged(member, native) &&
            native.workspaceId === (member.workspaceId ?? snapshot.workspaceId) &&
            (native.status === "idle" || (native.archivedAt && native.status === "closed")) &&
            !native.activeTurn &&
            native.pendingPermissions.length === 0
          ) {
            available.add(member.id);
            if (native.archivedAt) archived.add(member.id);
          }
        })
      );
    }
    const jobs = await this.store.transaction(async (teams) => {
      const team = teams.find((item) => item.id === teamId)!;
      if (
        this.closed ||
        team.recovery?.status === "pending" ||
        team.status !== "running" ||
        team.approvedVersion === undefined
      )
        return [];
      const jobs: {
        team: Team;
        task: Team["tasks"][number];
        member: Team["members"][number];
        create: boolean;
      }[] = [];
      for (const member of team.members) {
        if (!available.has(member.id) || memberUnavailable(team, member.id)) continue;
        if (team.stop?.members.some((entry) => entry.memberId === member.id && entry.status !== "stopped")) continue;
        if (
          team.messages.some(
            (message) =>
              message.recipientAgentId === member.agentId &&
              ["persisted", "pending", "queued", "unknown"].includes(message.status),
          )
        )
          continue;
        if (team.tasks.some((task) => open(task) && task.attempt?.memberId === member.id)) continue;
        if (
          team.tasks.some(
            (task) =>
              task.attempt?.memberId === member.id && task.attempt.turnId && !task.attempt.turnEnded
          )
        )
          continue;
        const ready = team.tasks.filter(
          (task) =>
            (!archived.has(member.id) || Boolean(taskWorkspaceBinding(team, task))) &&
            task.status === "pending" &&
            !task.attempt &&
            !(team.handoffs ?? []).some((handoff) => handoff.status !== "completed" && handoff.taskIds.includes(task.id)) &&
            task.dependencies.every(
              (id) => {
                const dependency = team.tasks.find((item) => item.id === id);
                return dependency?.status === "completed" && !dependency.escalation;
              },
            ),
        );
        const task =
          ready.find((task) => task.memberId === member.id) ?? ready.find((task) => !task.memberId);
        if (!task) continue;
        const workspace = await resolveTaskWorkspace(team, task, paseo);
        const isolated = Boolean(taskWorkspaceBinding(team, task));
        const create = member.agentId === null || isolated || (member.workspaceId !== undefined && member.workspaceId !== workspace.workspaceId);
        if (create) member.agentId = randomUUID();
        member.workspaceId = workspace.workspaceId;

        task.status = "claimed";
        task.attempt = {
          id: randomUUID(),
          memberId: member.id,
          agentId: member.agentId!,
          ...workspace,
          assignmentMessageId: randomUUID(),
        };
        jobs.push({ team, task, member, create });
      }
      return jobs;
    });
    const dispatched = await Promise.allSettled(
      jobs.map(async ({ team, task, member, create }) => {
        try {
          task.attempt!.deliveryScopeId = await new WorkScopes(this.store).ensure(team.id, paseo, { attemptId: task.attempt!.id });
          const session = create
            ? await createMemberSession(team, member, paseo, task)
            : paseo.agents.ref(member.agentId!);
          const actual = (await session.refresh())?.agent;
          if (!actual || actual.workspaceId !== task.attempt!.workspaceId || actual.cwd !== task.attempt!.cwd || configurationChanged(member, actual))
            throw new Error(
              `Member ${member.id} native configuration changed from the approved snapshot. Restore the approved model, mode and reasoning setting before continuing.`
            );
          if (this.closed) return;
          await session.send(
            `Team goal: ${team.goal}\nWorkspace: ${task.attempt!.workspaceId}\nWorking directory: ${task.attempt!.cwd}\nTask: ${task.title}\n${task.description}\nTask ID: ${
              task.id
            }\nAttempt ID: ${
              task.attempt!.id
            }\nCall team_claim, then team_update with in_progress before executing. Report your result through team_update.${qualityAssignment(task, team)}`,
            { messageId: task.attempt!.assignmentMessageId, deliveryScopeId: task.attempt!.deliveryScopeId },
          );
          const execution = await session.captureExecution({
            messageId: task.attempt!.assignmentMessageId,
          });
          if (!execution) throw new Error("The assigned execution could not be captured.");
          await this.store.transaction((teams) => {
            const current = teams
              .find((item) => item.id === team.id)
              ?.tasks.find((item) => item.attempt?.id === task.attempt!.id);
            if (current?.attempt) current.attempt.execution = execution;
          });
        } catch (error) {
          await this.store.transaction((teams) => {
            const current = teams
              .find((item) => item.id === team.id)
              ?.tasks.find((item) => item.attempt?.id === task.attempt!.id);
            if (current && open(current)) {
              current.status = "failed";
              current.error = error instanceof Error ? error.message : String(error);
              current.result = current.error;
            }
          });
          throw error;
        }
      })
    );
    const failure = dispatched.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") {
      await this.onFailure(teamId, paseo);
      throw failure.reason;
    }
    return this.store.transaction((teams) => teams.find((item) => item.id === teamId)!, false);
  }
}
