import { validateTaskWorkspaces } from "./task-workspace.ts";
import { Recovery } from "./recovery.ts";
import { TeamArchive } from "./team-archive.ts";
import { Handoffs, assertAdmittedExecution } from "./handoff.ts";
import { TeamStop } from "./team-stop.ts";
import { requireDeliveryScopes, withCaptainExecution } from "./work-scopes.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type {
  Plan,
  Team,
  TaskUpdate,
  TeamExtension,
  TaskGuidance,
  TeamMessageInput,
} from "../shared/contracts.ts";
import { Mailbox } from "./mailbox.ts";
import { TeamStore } from "./store.ts";
import { validatePlan } from "./plan.ts";
import { Scheduler } from "./scheduler.ts";
import {
  applyQualityUpdate,
  isSameQualityEvidence,
  recordQualityFailure,
  reviseQualityContract,
  validateQualityPlanEdit,
} from "./quality.ts";
import type { TaskRevision } from "../shared/quality.ts";
import { configurationChanged, resolveMembers } from "./profiles.ts";
import type { TeamSettings } from "../shared/settings.ts";
import { Plans } from "./plans.ts";
import { findAgentTeam, findCaptainTeam, findMemberTeam, teamAgentSessions, agentWorkspaceId } from "./team-context.ts";
import { advanceQualityLoop, qualityWorkCompleted } from "./review-loop.ts";
import { auditDelivery } from "./artifacts.ts";

type PaseoApi = AgentToolContext["paseo"];
interface TeamQuery {
  agentId: string;
  paseo: PaseoApi;
  context?: AgentToolContext;
  teamId?: string;
}

export class Teams {
  private readonly store = new TeamStore();
  private readonly mailbox: Mailbox = new Mailbox(this.store, (teamId, paseo) =>
    this.scheduler.schedule(teamId, paseo),
  );
  readonly stopping = new TeamStop(this.store);
  readonly archiving = new TeamArchive(this.store, this.stopping);
  readonly handoffs = new Handoffs(this.store, (teamId, paseo) =>
    this.scheduler.schedule(teamId, paseo),
  );
  private readonly recovery = new Recovery(this.store, this.handoffs);
  close() {
    this.recovery.close();
    this.scheduler.close();
    this.stopping.close();
    this.handoffs.close();
    this.mailbox.close();
  }
  retryMessage(agentId: string, messageId: string, paseo: PaseoApi, context?: AgentToolContext) {
    return this.mailbox.retry(agentId, messageId, paseo, context);
  }
  send(agentId: string, input: TeamMessageInput, paseo: PaseoApi, context?: AgentToolContext) {
    return this.mailbox.send(agentId, input, paseo, context);
  }
  private readonly scheduler: Scheduler = new Scheduler(this.store, (teamId, paseo) =>
    this.mailbox.reportResults(teamId, paseo),
  );
  private readonly guidanceTails = new Map<string, Promise<unknown>>();

  private readonly readSettings: () => Promise<TeamSettings>;
  readonly plans: Plans;

  constructor(readSettings: () => Promise<TeamSettings>) {
    this.readSettings = readSettings;
    this.plans = new Plans(this.store, readSettings);
  }

  async reconcileAgent(agentId: string, paseo: PaseoApi, context?: AgentToolContext) {
    const serverId = paseo.agents.ref(agentId).address.serverId;
    const team = await this.store.transaction(
      (teams) => findAgentTeam(teams, serverId, agentId),
      false,
    );
    return team ? this.recovery.reconcile(team.id, paseo, context) : null;
  }

  async rememberCaptainExecution(context: AgentToolContext, control = false) {
    const { agent, paseo, signal, execution } = context;
    if (signal.aborted) throw new Error("The tool execution was cancelled.");
    const handle = paseo.agents.ref(agent.id);
    await withCaptainExecution({ store: this.store, paseo, change: async (teams, bind) => {
      if (signal.aborted) throw new Error("The tool execution was cancelled.");
      for (const prior of teams)
        if (prior.serverId === handle.address.serverId &&
          (prior.captainAgentId === agent.id || teamAgentSessions(prior).some((member) => member.agentId === agent.id)))
          assertAdmittedExecution(prior, context);
      const team = findCaptainTeam(teams, handle.address.serverId, agent.id);
      if (!team || !["running", "completed"].includes(team.status)) return;
      if (execution === undefined)
        throw new Error("Update the Paseo host to provide the admitted tool execution identity.");
      if (!execution) return;
      if (execution.agentId !== agent.id)
        throw new Error("The tool execution belongs to another agent.");
      if (team.recovery?.status === "pending") {
        if (control) return;
        throw new Error("The team is reconciling its previous work.");
      }
      await bind(team, execution);
    } });
  }

  isMember(agentId: string, paseo: PaseoApi) {
    const serverId = paseo.agents.ref(agentId).address.serverId;
    return this.store.transaction(
      (teams) => Boolean(findMemberTeam(teams, serverId, agentId)),
      false
    );
  }

  async get({ agentId, paseo, context, teamId }: TeamQuery) {
    const nativeToolsEnabled = await this.nativeToolsEnabled(paseo);
    const address = paseo.agents.ref(agentId).address;
    const visibleTeams = await this.store.transaction(
      (teams) => teams.filter((team) => team.serverId === address.serverId &&
        (team.captainAgentId === agentId || teamAgentSessions(team).some((member) => member.agentId === agentId))),
      false
    );
    let team = (teamId ? visibleTeams.find((team) => team.id === teamId) : findAgentTeam(visibleTeams, address.serverId, agentId)) ?? null;
    if (teamId && !team) throw new Error("This team is not available to the current session.");
    const history = visibleTeams.filter((entry) => entry.id !== team?.id)
      .map(({ id, goal, status }) => ({ id, goal, status }));
    if (team) team = await this.recovery.reconcile(team.id, paseo, context);
    if (team?.status === "running") team = await this.scheduler.schedule(team.id, paseo);
    if (team && team.status !== "archived" && team.recovery?.status !== "pending") {
      await this.mailbox.reportResults(team.id, paseo);
      team = await this.mailbox.reconcile(team.id, paseo);
    }
    const configurationIssues: string[] = [];
    let configurationPreview: { memberId: string; config: Team["model"] }[] = [];
    if (team?.status === "staged") {
      try {
        if (!team.tasks.length)
          configurationIssues.push("tasks: The captain must add tasks before approval.");
        await validateTaskWorkspaces(team, paseo);
        configurationPreview = (await resolveMembers(team, paseo, await this.readSettings())).map(
          (member) => ({
            memberId: member.id,
            config: member.resolvedConfig!,
          })
        );
      } catch (error) {
        configurationIssues.push(error instanceof Error ? error.message : String(error));
      }
    }
    const nativeMembers = await Promise.all(
      (team?.members ?? [])
        .filter((member) => member.agentId)
        .map(async (member) => {
          try {
            const native = (await paseo.agents.ref(member.agentId!).refresh())?.agent;
            return {
              memberId: member.id,
              agentId: member.agentId!,
              status: native?.status ?? "unavailable",
              provider: native?.provider ?? null,
              model: native?.model ?? null,
              pendingPermissions: native?.pendingPermissions.length ?? 0,
              error:
                native && configurationChanged(member, native)
                  ? "Native configuration changed from the approved snapshot. Restore the approved model, mode and reasoning setting before continuing."
                  : native?.lastError ?? (native ? null : "Session unavailable"),
            };
          } catch (error) {
            return {
              memberId: member.id,
              agentId: member.agentId!,
              status: "unavailable",
              pendingPermissions: 0,
              error: String(error),
            };
          }
        })
    );
    if (team && team.status !== "archived" && team.tasks.some((task) => task.kind !== "work")) team.delivery = await auditDelivery(team);
    return { team, history, nativeMembers, nativeToolsEnabled, configurationIssues, configurationPreview };
  }

  private async nativeToolsEnabled(paseo: PaseoApi) {
    const { config } = await paseo.config.get();
    return config.mcp.enabled !== false && config.mcp.injectIntoAgents === true;
  }

  async plan(input: Plan, context: AgentToolContext): Promise<Team> {
    const team = await this.plans.save(input, context);
    this.recovery.activate(team.id);
    if (team.status === "staged" && team.tasks.length && team.executionAuthorization)
      return this.approve(context.agent.id, team.version, context.paseo, "immediate");
    return team;
  }

  async approve(
    agentId: string,
    version: number,
    paseo: PaseoApi,
    authorization: "user" | "panel" | "immediate" = "user"
  ): Promise<Team> {
    if (!(await this.nativeToolsEnabled(paseo)))
      throw new Error(
        "Enable native Paseo tools in the host settings and reload the captain session before approval."
      );
    requireDeliveryScopes(paseo);
    const recovered = await this.reconcileAgent(agentId, paseo);
    if (recovered?.recovery?.status === "pending")
      throw new Error("The team is reconciling its previous work.");
    const approved = await this.plans.approve(agentId, version, paseo, authorization);
    this.recovery.activate(approved.id);
    return this.scheduler.schedule(approved.id, paseo);
  }

  async guide(agentId: string, input: TaskGuidance, paseo: PaseoApi, context?: AgentToolContext): Promise<Team> {
    const key = input.attemptId;
    const previous = this.guidanceTails.get(key) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(() => this.guideNow(agentId, input, paseo, context));
    this.guidanceTails.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.guidanceTails.get(key) === operation) this.guidanceTails.delete(key);
    }
  }

  private async guideNow(agentId: string, input: TaskGuidance, paseo: PaseoApi, context?: AgentToolContext): Promise<Team> {
    const serverId = paseo.agents.ref(agentId).address.serverId;
    const prepared = await this.store.transaction(async (teams) => {
      const team = findAgentTeam(teams, serverId, agentId);
      const task = team?.tasks.find((task) => task.id === input.taskId);
      if (
        !team ||
        team.status !== "running" ||
        !task?.attempt ||
        task.attempt.id !== input.attemptId ||
        !["claimed", "in_progress"].includes(task.status)
      )
        throw new Error("Guidance requires a current task attempt in your running team.");
      assertAdmittedExecution(team, context);
      if (!task.attempt.execution)
        throw new Error(
          "This attempt has no captured execution. Reconcile the member session before guiding it."
        );
      const id = input.messageId ?? randomUUID();
      if (task.guidance?.id === id) {
        if (task.guidance.text !== input.text)
          throw new Error("A guidance identity cannot be reused for different text.");
        if (["steered", "continued"].includes(task.guidance.status))
          return { team, task, done: true };
      } else {
        if (task.guidance && !["steered", "continued"].includes(task.guidance.status))
          throw new Error("Retry the pending guidance before sending another message.");
        task.guidance = {
          id,
          text: input.text,
          status: "pending",
          execution: task.attempt.execution,
        };
      }
      const member = team.members.find((member) => member.id === task.attempt!.memberId);
      const native = (await paseo.agents.ref(task.attempt.agentId).refresh())?.agent;
      if ((!member && task.attempt.memberId !== "captain") || !native || native.archivedAt || native.workspaceId !== agentWorkspaceId(team, task.attempt.agentId))
        throw new Error("The member session is unavailable for guidance.");
      if (member && configurationChanged(member, native))
        throw new Error(
          "Native configuration changed from the approved snapshot. Restore the approved model, mode and reasoning setting before continuing."
        );
      task.guidance.status = "pending";
      delete task.guidance.reason;
      return { team, task, done: false };
    });
    if (prepared.done) return prepared.team;
    const guidance = prepared.task.guidance!;
    const member = prepared.team.members.find(
      (member) => member.agentId === prepared.task.attempt!.agentId,
    )!;
    const source = prepared.team.tasks.find(
      (task) =>
        task.attempt?.agentId === agentId && ["claimed", "in_progress"].includes(task.status),
    );
    return this.mailbox.send(
      agentId,
      {
        recipient: member?.id ?? "captain",
        text: guidance.text,
        messageId: guidance.id,
        sourceAttemptId: source?.attempt?.id,
        targetTaskId: input.taskId,
        targetAttemptId: input.attemptId,
      },
      paseo,
      context,
    );
  }

  async claim(context: AgentToolContext) {
    const { team } = await this.get({ agentId: context.agent.id, paseo: context.paseo });
    if (!team || agentWorkspaceId(team, context.agent.id) !== context.agent.workspaceId)
      throw new Error("This agent is not a member of an active team.");
    assertAdmittedExecution(team, context);
    const task = team.tasks.find(
      (task) =>
        task.attempt?.agentId === context.agent.id &&
        ["claimed", "in_progress"].includes(task.status)
    );
    if (!task) throw new Error("No assigned task is available for this member.");
    return task;
  }

  async extend(input: TeamExtension, context: AgentToolContext): Promise<Team> {
    const handle = context.paseo.agents.ref(context.agent.id);
    const native = (await handle.refresh())?.agent;
    const teamId = await this.store.transaction(async (teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, context.agent.id);
      if (!team || team.workspaceId !== native?.workspaceId || native.archivedAt)
        throw new Error("Only the available team's captain can extend its plan.");
      assertAdmittedExecution(team, context);
      if (team.version !== input.expectedVersion)
        throw new Error("This plan version is stale. Read the current team before editing.");
      if (team.status !== "running" && team.status !== "completed" && team.status !== "stopped")
        throw new Error("Only an approved team accepts follow-up tasks.");
      const editIds = new Set(input.edits.map((task) => task.id));
      if (editIds.size !== input.edits.length)
        throw new Error("Each task can be edited only once per change.");
      for (const edit of input.edits) {
        const task = team.tasks.find((task) => task.id === edit.id);
        if (!task || task.status !== "pending" || task.attempt || task.attemptHistory?.length || task.handoffId)
          throw new Error(
            "Only never-started pending tasks can be edited. Active task ownership requires reassignment."
          );
        validateQualityPlanEdit(task, edit);
      }
      for (const task of [...input.tasks, ...input.edits])
        if (team.members.some((member) => member.id === task.memberId && (member.removalHandoffId || member.removedAt)))
          throw new Error("New work cannot be assigned to a removed member.");
      const members = [
        ...team.members,
        ...input.members.map((member) => ({ ...member, agentId: null })),
      ];
      const tasks: Team["tasks"] = [
        ...team.tasks.map((task) => {
          const edit = input.edits.find((edit) => edit.id === task.id);
          return edit ? { ...task, ...edit, status: "pending" as const } : task;
        }),
        ...input.tasks.map((task) => ({ ...task, status: "pending" as const, contractVersion: 1 })),
      ];
      validatePlan({ members, tasks }, team.profile?.maxMembers);
      await validateTaskWorkspaces({ ...team, members, tasks }, context.paseo);
      team.members = await resolveMembers(
        { ...team, members },
        context.paseo,
        await this.readSettings()
      );
      team.tasks = tasks;
      team.version += 1;
      if (input.tasks.length && team.status !== "stopped") team.status = "running";
      return team.id;
    });
    return this.scheduler.schedule(teamId, context.paseo);
  }

  async update(input: TaskUpdate, context: AgentToolContext) {
    const handle = context.paseo.agents.ref(context.agent.id);
    const native = (await handle.refresh())?.agent;
    const updated = await this.store.transaction(async (teams) => {
      const team = findAgentTeam(teams, handle.address.serverId, context.agent.id);
      if (!team || !native || agentWorkspaceId(team, context.agent.id) !== native.workspaceId || native.archivedAt)
        throw new Error("This agent is not an available team member.");
      assertAdmittedExecution(team, context);
      const task = team.tasks.find((task) => task.id === input.taskId);
      if (
        !task?.attempt ||
        task.attempt.id !== input.attemptId || task.attempt.revokedAt ||
        task.attempt.agentId !== context.agent.id
      )
        throw new Error("The task attempt does not belong to this member or is stale.");
      if (["completed", "failed", "cancelled"].includes(task.status)) {
        if (
          task.status === input.status &&
          task.result === input.result &&
          isSameQualityEvidence(task, input)
        )
          return task;
        throw new Error("A terminal task cannot be changed by an ordinary update.");
      }
      if (team.status !== "running") throw new Error("The team is not running.");
      if (input.status === "completed" && task.status !== "in_progress")
        throw new Error("Mark the task in_progress before reporting completion.");
      if (input.status !== "in_progress" && !input.result)
        throw new Error("A completed or failed task needs an explicit result.");
      try {
        await applyQualityUpdate(team, task, input, context.agent.id);
      } catch (error) {
        return { qualityError: recordQualityFailure(task, input, error) };
      }
      task.status = input.status;
      if (input.result) task.result = input.result;
      if (input.status === "failed") task.error = input.result;
      advanceQualityLoop(team, task);
      task.attempt.turnId =
        native.activeTurn?.turnId === task.attempt.execution?.turnId
          ? native.activeTurn!.turnId
          : (task.attempt.turnId ?? null);
      if (
        qualityWorkCompleted(team) ||
        (task.kind === "integration" && input.status === "completed" &&
          team.tasks.filter((item) => item.kind === "work").every((item) => item.status === "completed") &&
          (await auditDelivery(team)).status === "passed")
      ) team.status = "completed";
      return { task, teamId: team.id };
    });
    if ("qualityError" in updated) throw new Error(updated.qualityError);
    if ("teamId" in updated) {
      await this.mailbox.reportResults(updated.teamId, context.paseo);
      await this.scheduler.schedule(updated.teamId, context.paseo);
      return updated.task;
    }
    return updated;
  }

  async revise(input: TaskRevision, context: AgentToolContext) {
    const handle = context.paseo.agents.ref(context.agent.id);
    const native = (await handle.refresh())?.agent;
    return this.store.transaction((teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, context.agent.id);
      if (!team || team.workspaceId !== native?.workspaceId || native.archivedAt)
        throw new Error("Only the available team's captain can revise a contract.");
      assertAdmittedExecution(team, context);
      return reviseQualityContract(team, input, context.agent.id);
    });
  }

  async turn(
    agent: PluginHookAgent,
    turnId: string | null,
    paseo: PaseoApi,
    outcome?: PluginTurnOutcome
  ) {
    if (!turnId) return;
    await this.reconcileAgent(agent.id, paseo);
    if (outcome) await this.handoffs.releaseCaptain(agent.id, turnId, paseo);
    const serverId = paseo.agents.ref(agent.id).address.serverId;
    await this.scheduler.waitForDispatch();
    const attemptId = await this.store.transaction((teams) => {
      const team = findAgentTeam(teams, serverId, agent.id);
      if (!team || agentWorkspaceId(team, agent.id) !== agent.workspaceId) return;
      return team.tasks.find((task) => task.attempt?.agentId === agent.id &&
        ["claimed", "in_progress"].includes(task.status))?.attempt?.id;
    }, false);
    if (attemptId) await this.guidanceTails.get(attemptId)?.catch(() => undefined);
    const native = (await paseo.agents.ref(agent.id).refresh())?.agent;
    if (!outcome && native?.activeTurn?.turnId !== turnId) return;
    const teamId = await this.store.transaction((teams) => {
      const team = findAgentTeam(teams, serverId, agent.id);
      if (!team || agentWorkspaceId(team, agent.id) !== agent.workspaceId) return;
      if (team?.status === "archived") return;
      const task = team?.tasks.find(
        (task) =>
          task.attempt?.agentId === agent.id &&
          task.attempt.execution?.turnId === turnId &&
          (outcome || ["claimed", "in_progress"].includes(task.status))
      );
      if (!task?.attempt) return outcome ? team?.id : undefined;
      if (!outcome) {
        task.attempt.turnId = turnId;
        task.attempt.turnEnded = false;
      } else {
        task.attempt.turnId = turnId;
        task.attempt.turnEnded = true;
        if (outcome.kind === "failed" && ["claimed", "in_progress"].includes(task.status)) {
          task.status = "failed";
          task.error = outcome.error.message;
          task.result = outcome.error.message;
        }
      }
      return team!.id;
    });
    if (teamId && outcome) {
      await this.mailbox.reportResults(teamId, paseo);
      await this.mailbox.reconcile(teamId, paseo);
      await this.scheduler.schedule(teamId, paseo);
    }
  }
}
