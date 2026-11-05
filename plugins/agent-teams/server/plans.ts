import { validateTaskWorkspaces } from "./task-workspace.ts";
import { withCaptainExecution } from "./work-scopes.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { taskPlanSchema, type Plan, type Team } from "../shared/contracts.ts";
import { TeamStore } from "./store.ts";
import { expandProfile, resolveMembers } from "./profiles.ts";
import type { TeamSettings } from "../shared/settings.ts";
import { validatePlan } from "./plan.ts";
import { findCaptainTeam, findMemberTeam } from "./team-context.ts";
import { archiveCleanupComplete } from "../shared/archive.ts";

type PaseoApi = AgentToolContext["paseo"];
type Source = NonNullable<Team["revision"]>["source"];
type PlanAction = { viaPanel?: boolean; execution?: AgentToolContext["execution"] };

function requireExecutionControls(handle: ReturnType<PaseoApi["agents"]["ref"]>) {
  if (typeof handle.captureExecution !== "function" || typeof handle.stopExecution !== "function")
    throw new Error(
      "Update the Paseo host to confirm that the captain's planning execution has stopped."
    );
}

async function captainContext(agentId: string, paseo: PaseoApi) {
  const handle = paseo.agents.ref(agentId);
  const native = (await handle.refresh())?.agent;
  if (!native || native.archivedAt || !native.workspaceId || !native.model)
    throw new Error("The captain needs an available workspace and resolved model.");
  const page = await handle.timeline.refetch({ direction: "tail", limit: 100 });
  if (page.error) throw new Error(page.error);
  const latest = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
  const text = latest?.item.type === "user_message" ? latest.item.text.trim() : "";
  const source: Source = {
    kind: "user",
    at: new Date().toISOString(),
    epoch: page.epoch,
    userSeq: latest?.seqEnd ?? -1,
    messageId:
      latest?.item.type === "user_message"
        ? latest.item.clientMessageId ?? latest.item.messageId
        : undefined,
    text,
  };
  const human = latest?.item.type === "user_message" && latest.item.origin?.kind === "human";
  const messageId =
    latest?.item.type === "user_message" && latest.item.origin ? source.messageId : undefined;
  return { handle, native, page, latest, text, source, human, messageId };
}

export class Plans {
  private readonly store: TeamStore;
  private readonly stopTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly stopping = new Map<string, Promise<Team>>();
  private readonly readSettings: () => Promise<TeamSettings>;
  constructor(store: TeamStore, readSettings: () => Promise<TeamSettings>) {
    this.store = store;
    this.readSettings = readSettings;
  }

  async save(input: Plan, context: AgentToolContext): Promise<Team> {
    const { execution, signal } = context;
    if (signal.aborted) throw new Error("The tool execution was cancelled.");
    if (execution === undefined)
      throw new Error("Update the Paseo host to provide the admitted tool execution identity.");
    if (execution && execution.agentId !== context.agent.id)
      throw new Error("The tool execution belongs to another agent.");
    const { handle, native, page, latest, text, source, human } = await captainContext(
      context.agent.id,
      context.paseo
    );
    return withCaptainExecution({ store: this.store, paseo: context.paseo, change: async (teams, bind) => {
        if (signal.aborted) throw new Error("The tool execution was cancelled.");
        if (findMemberTeam(teams, handle.address.serverId, context.agent.id))
          throw new Error("A team member cannot create a subteam or manage the captain's plan.");
        let existing = findCaptainTeam(teams, handle.address.serverId, native.id);
        const previousVersion = existing?.version ?? 0;
        if (existing?.planningStop && existing.planningStop.status !== "stopped") {
          if (existing.status === "discarded" && input.expectedVersion === undefined)
            return existing;
          throw new Error(
            "The planning execution has not stopped. Retry its stop before revising this plan.",
          );
        }
        if (existing && ["discarded", "archived"].includes(existing.status) && input.expectedVersion === undefined) {
          const closedSource = existing.status === "discarded" ? existing.discarded?.source : existing.stop?.source;
          const laterRequest = closedSource?.epoch
            ? source.epoch === closedSource.epoch && (source.userSeq ?? -1) > (closedSource.userSeq ?? -1)
            : existing.status === "archived" && existing.archive && latest &&
              Date.parse(latest.timestamp) > Date.parse(existing.archive.at);
          if (
            !human ||
            !laterRequest ||
            !/^(?:重新创建团队|新建团队|create a new team|start a new team)\s*[:：]\s*\S/iu.test(
              text,
            )
          )
            return existing;
          if (existing.status === "archived" && !archiveCleanupComplete(existing))
            throw new Error("Finish the archived team's cleanup before creating a new team.");
          existing = undefined;
        }
        if (existing && input.expectedVersion === undefined) return existing;
        if (
          existing &&
          (existing.version !== input.expectedVersion ||
            !["staged", "revision_requested"].includes(existing.status))
        )
          throw new Error(
            "The plan is stale or already approved. Only the current draft can be edited.",
          );
        let requirements = existing?.revision?.requirements;
        let requirementsSource = existing?.revision?.requirementsSource;
        if (existing?.status === "revision_requested" && !requirements) {
          if (
            human &&
            page.epoch === existing.revision?.source.epoch &&
            latest &&
            latest.seqEnd > (existing.revision.source.userSeq ?? -1)
          ) {
            requirements =
              /^(?:修改要求|修改计划|修改为|revision requirements|revise(?: the)? plan)\s*[:：]\s*(.+)$/isu
                .exec(text)?.[1]
                ?.trim() ?? text;
            requirementsSource = source;
          }
          if (!requirements)
            throw new Error("Ask the user for revision requirements before changing this draft.");
        }
        const expanded = expandProfile(
          input,
          existing,
          existing ? { profiles: [], toolPolicies: [] } : await this.readSettings(),
        );
        if (
          !expanded.tasks.length &&
          !("profile" in expanded && expanded.profile?.mode === "captain")
        )
          throw new Error(
            "tasks: A plan needs tasks. Only a captain template can stage roles before task planning.",
          );
        validatePlan(expanded, "profile" in expanded ? expanded.profile?.maxMembers : undefined);
        const revisions = existing?.revisions ?? [];
        if (existing?.revision && requirements)
          revisions.push({
            version: existing.version,
            goal: existing.goal,
            members: existing.members.map(({ agentId: _agentId, ...member }) => member),
            tasks: existing.tasks.map((task) => taskPlanSchema.strip().parse(task)),
            ...(existing.reviewPolicy ? { reviewPolicy: existing.reviewPolicy } : {}),
            requirements,
            source: requirementsSource ?? existing.revision.source,
          });
        const continuedAuthorization =
          existing?.status === "staged" &&
          existing.profile?.mode === "captain" &&
          !existing.tasks.length &&
          human &&
          source.epoch === existing.executionAuthorization?.epoch &&
          source.userSeq === existing.executionAuthorization?.userSeq &&
          source.text === existing.executionAuthorization?.text
            ? existing.executionAuthorization
            : undefined;
        const captainExecutions = existing?.captainExecutions ?? [];
        const team: Team = {
          ...(existing?.deliveryScopeId ? { deliveryScopeId: existing.deliveryScopeId } : {}),
          resumes: existing?.resumes ?? [],
          ...(captainExecutions.length ? { captainExecutions } : {}),
          id: existing?.id ?? randomUUID(),
          serverId: handle.address.serverId,
          workspaceId: native.workspaceId!,
          cwd: native.cwd,
          captainAgentId: native.id,
          goal: input.goal,
          version: previousVersion + 1,
          status: "staged",
          model: {
            provider: `${native.provider}/${native.model}`,
            modeId: native.currentModeId ?? undefined,
            thinkingOptionId:
              native.effectiveThinkingOptionId ?? native.thinkingOptionId ?? undefined,
          },
          proposal: {
            ...(execution ? { execution } : {}),
            messageId: source.messageId,
            epoch: page.epoch,
            userSeq: latest?.seqEnd ?? -1,
            turnId: native.activeTurn?.turnId ?? latest?.turnId ?? null,
          },
          ...(revisions.length ? { revisions } : {}),
          ...(!existing &&
          human &&
          /^(?:立即执行(?:团队任务)?|(?:plan and )?execute (?:the team )?now|start (?:the )?team immediately)\s*[:：]\s*\S/iu.test(
            text,
          )
            ? { executionAuthorization: source }
            : continuedAuthorization
              ? { executionAuthorization: continuedAuthorization }
              : {}),
          ...("profile" in expanded && expanded.profile ? { profile: expanded.profile } : {}),
          ...("reviewPolicy" in expanded && expanded.reviewPolicy
            ? { reviewPolicy: expanded.reviewPolicy }
            : {}),
          messages: existing?.messages ?? [],
          members: expanded.members.map(({ id, name, role, config, toolPolicyId }) => ({
            id,
            name,
            role,
            ...(config ? { config } : {}),
            ...(toolPolicyId ? { toolPolicyId } : {}),
            agentId: null,
          })),
          tasks: expanded.tasks.map((task) => ({ ...task, status: "pending", contractVersion: 1 })),
        };
        if (execution) await bind(team, execution);
        if (signal.aborted) throw new Error("The tool execution was cancelled.");
        if (existing) teams[teams.indexOf(existing)] = team;
        else teams.push(team);
        return team;
      } });
  }

  async approve(
    agentId: string,
    version: number,
    paseo: PaseoApi,
    authorization: "user" | "panel" | "immediate" = "user"
  ): Promise<Team> {
    const handle = paseo.agents.ref(agentId);
    const native = (await handle.refresh())?.agent;
    if (!native || native.archivedAt) throw new Error("The captain session is unavailable.");
    const page =
      authorization === "panel"
        ? null
        : await handle.timeline.refetch({ direction: "tail", limit: 100 });
    if (page?.error) throw new Error(page.error);
    const latest = page?.entries.filter((entry) => entry.item.type === "user_message").at(-1);
    return this.store.transaction(async (teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!team || team.workspaceId !== native.workspaceId)
        throw new Error("Only the team's captain can approve its plan.");
      if (version !== team.version)
        throw new Error("This plan version is stale. Review the current plan before approval.");
      if (team.status === "revision_requested")
        throw new Error("The plan needs revision before review and approval.");
      if (team.status === "discarded") throw new Error("This plan was discarded.");
      if (team.status !== "staged") return team;
      if (team.planningStop && team.planningStop.status !== "stopped")
        throw new Error("The planning execution has not stopped. Retry its stop before approval.");
      validatePlan(team, team.profile?.maxMembers);
      await validateTaskWorkspaces(team, paseo);
      if (!team.tasks.length) throw new Error("tasks: The captain must add tasks before approval.");
      const confirmation = latest?.item.type === "user_message" ? latest.item.text.trim() : "";
      if (authorization === "immediate") {
        if (
          !page ||
          !latest ||
          latest.item.type !== "user_message" ||
          latest.item.origin?.kind !== "human" ||
          page.epoch !== team.executionAuthorization?.epoch ||
          latest.seqEnd !== team.executionAuthorization.userSeq ||
          latest.item.text.trim() !== team.executionAuthorization.text
        )
          throw new Error("Immediate execution needs the original explicit human authorization.");
      } else if (
        authorization !== "panel" &&
        (!page ||
          page.epoch !== team.proposal.epoch ||
          !latest ||
          latest.item.type !== "user_message" ||
          latest.item.origin?.kind !== "human" ||
          latest.seqEnd <= team.proposal.userSeq ||
          (native.activeTurn?.turnId && native.activeTurn.turnId === team.proposal.turnId) ||
          !/^(批准(?:计划)?|同意(?:计划|执行)?|确认(?:执行|计划)?|开始(?:执行)?|请开始(?:执行)?|approve(?: (?:the )?plan)?|approved|yes(?:,? (?:proceed|go ahead))?|go ahead|proceed)[.!。！]?$/iu.test(
            confirmation
          ))
      ) {
        throw new Error(
          "Approval needs a later user confirmation of this plan, or approval from the team panel."
        );
      }
      team.members = await resolveMembers(team, paseo, await this.readSettings());
      team.approval = {
        purpose: authorization === "immediate" ? "immediate" : "review",
        source:
          authorization === "panel"
            ? { kind: "panel", at: new Date().toISOString() }
            : {
                kind: "user",
                at: new Date().toISOString(),
                epoch: page!.epoch,
                userSeq: latest!.seqEnd,
                messageId:
                  latest!.item.type === "user_message"
                    ? latest!.item.clientMessageId ?? latest!.item.messageId
                    : undefined,
                text: confirmation,
              },
      };
      team.status = "running";
      team.approvedVersion = version;
      return team;
    });
  }

  async return(
    agentId: string,
    version: number,
    paseo: PaseoApi,
    { viaPanel = false, execution, requirements }: PlanAction & { requirements?: string } = {}
  ) {
    const { handle, native, source, text, human, messageId } = await captainContext(agentId, paseo);
    if (!viaPanel) {
      const request =
        /^(?:退回(?:计划)?|return(?: the)? plan)(?:\s*[:：]\s*(.+))?[.!。！]?$/isu.exec(text);
      if (!human || !request)
        throw new Error("Returning a plan needs an explicit user request or the team panel.");
      requirements = request[1]?.trim();
    }
    const team = await this.store.transaction(async (teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!team || team.workspaceId !== native.workspaceId)
        throw new Error("Only the team's captain can return its plan.");
      if (team.version !== version)
        throw new Error("This plan version is stale. Review the current plan.");
      if (!["staged", "revision_requested"].includes(team.status))
        throw new Error("Only a draft can be returned for revision.");
      const actionSource: Source = viaPanel
        ? {
            kind: "panel",
            at: source.at,
            epoch: source.epoch,
            userSeq: source.userSeq,
          }
        : source;
      const changedRequirements = requirements && requirements !== team.revision?.requirements;
      if (!team.planningStop || (changedRequirements && team.planningStop.status === "stopped"))
        team.planningStop = await this.captureStop(handle, viaPanel ? team.proposal : { messageId, execution: execution ?? undefined });
      team.status = "revision_requested";
      team.revision ??= { source: actionSource };
      if (requirements) {
        team.revision.requirements = requirements;
        team.revision.requirementsSource = viaPanel
          ? { ...actionSource, text: requirements }
          : actionSource;
      }
      delete team.approvedVersion;
      delete team.executionAuthorization;
      return team;
    });
    return this.finishTransition(team, paseo, viaPanel);
  }
  async discard(
    agentId: string,
    version: number,
    paseo: PaseoApi,
    { viaPanel = false, execution }: PlanAction = {}
  ) {
    const { handle, native, source, text, human, messageId } = await captainContext(agentId, paseo);
    if (
      !viaPanel &&
      (!human || !/^(?:放弃(?:计划|草稿)?|discard(?: the)? (?:plan|draft))[.!。！]?$/iu.test(text))
    )
      throw new Error("Discarding a plan needs an explicit user request or the team panel.");
    const team = await this.store.transaction(async (teams) => {
      const team = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!team || team.workspaceId !== native.workspaceId)
        throw new Error("Only the team's captain can discard its plan.");
      if (team.version !== version)
        throw new Error("This plan version is stale. Review the current plan.");
      if (team.status === "discarded") return team;
      if (!["staged", "revision_requested"].includes(team.status))
        throw new Error("Only a draft can be discarded.");
      if (!team.planningStop || team.planningStop.status === "stopped")
        team.planningStop = await this.captureStop(handle, viaPanel ? team.proposal : { messageId, execution: execution ?? undefined });
      team.status = "discarded";
      team.discarded = {
        source: viaPanel
          ? {
              kind: "panel",
              at: source.at,
              epoch: source.epoch,
              userSeq: source.userSeq,
            }
          : source,
      };
      delete team.approvedVersion;
      delete team.executionAuthorization;
      return team;
    });
    return this.finishTransition(team, paseo, viaPanel);
  }
  private async captureStop(
    handle: ReturnType<PaseoApi["agents"]["ref"]>,
    { messageId, execution }: Pick<Team["proposal"], "messageId" | "execution">
  ): Promise<NonNullable<Team["planningStop"]>> {
    const stop: NonNullable<Team["planningStop"]> = {
      id: randomUUID(),
      status: "pending",
      messageId,
      execution,
    };
    try {
      requireExecutionControls(handle);
      if (stop.execution) return stop;
      if (!stop.messageId)
        throw new Error(
          "The planning input has no host-attributed message identity. Its execution cannot be confirmed."
        );
      const captured = await handle.captureExecution({ messageId: stop.messageId });
      stop.execution = captured;
      if (!captured) stop.status = "stopped";
    } catch (error) {
      stop.status = "failed";
      stop.reason = error instanceof Error ? error.message : String(error);
    }
    return stop;
  }

  private finishTransition(team: Team, paseo: PaseoApi, viaPanel: boolean): Promise<Team> | Team {
    if (viaPanel) return this.finishStop(team, paseo);
    // Returning a tool result releases the invocation that the native stop must drain.
    const timer = setTimeout(() => {
      this.stopTimers.delete(timer);
      void this.finishStop(team, paseo).catch(() => {});
    }, 0);
    this.stopTimers.add(timer);
    return team;
  }

  async retryStop(agentId: string, version: number, paseo: PaseoApi) {
    const { handle, native } = await captainContext(agentId, paseo);
    const team = await this.store.transaction((teams) => {
      const current = findCaptainTeam(teams, handle.address.serverId, agentId);
      if (!current || current.workspaceId !== native.workspaceId)
        throw new Error("Only the team's captain can retry its planning stop.");
      if (current.version !== version) throw new Error("This plan version is stale.");
      if (!current.planningStop) throw new Error("This plan has no pending stop.");
      return current;
    }, false);
    return this.finishStop(team, paseo);
  }

  private finishStop(team: Team, paseo: PaseoApi): Promise<Team> {
    const stop = team.planningStop!;
    if (stop.status === "stopped") return Promise.resolve(team);
    const existing = this.stopping.get(stop.id);
    if (existing) return existing;
    const pending = this.stopCaptured(team, paseo).finally(() => this.stopping.delete(stop.id));
    this.stopping.set(stop.id, pending);
    return pending;
  }

  private async stopCaptured(team: Team, paseo: PaseoApi): Promise<Team> {
    const stop = team.planningStop!;
    const handle = paseo.agents.ref(team.captainAgentId);
    let reason: string | undefined;
    await this.store.transaction((teams) => {
      const current = teams.find((candidate) => candidate.id === team.id);
      if (current?.planningStop?.id === stop.id) {
        current.planningStop.status = "pending";
        delete current.planningStop.reason;
      }
    });
    try {
      requireExecutionControls(handle);
      if (stop.execution === undefined) {
        if (!stop.messageId)
          throw new Error(
            "The original planning input has no host-attributed message identity. Its execution cannot be confirmed."
          );
        const captured = await handle.captureExecution({
          messageId: stop.messageId,
        });
        stop.execution = captured;
        await this.store.transaction((teams) => {
          const current = teams.find((candidate) => candidate.id === team.id);
          if (current?.planningStop?.id === stop.id) current.planningStop.execution = captured;
        });
      }
      if (stop.execution) {
        const result = await handle.stopExecution(stop.execution);
        if (result.status !== "stopped")
          reason =
            result.reason ??
            `Planning stop is ${result.status}. Retry when the execution can be confirmed.`;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    const current = await this.store.transaction((teams) => {
      const current = teams.find((candidate) => candidate.id === team.id);
      if (!current || current.planningStop?.id !== stop.id)
        throw new Error("This planning stop is stale.");
      current.planningStop.status = reason ? "failed" : "stopped";
      current.planningStop.reason = reason;
      return current;
    });
    if (reason) throw new Error(reason);
    return current;
  }

  dispose() {
    for (const timer of this.stopTimers) clearTimeout(timer);
    this.stopTimers.clear();
  }
}
