import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  reassignTask, reassignTaskSchema, retryHandoff, removeMemberSchema, removeTeamMember,
  getTeam,
  archiveTeam,
  retryTeamArchive,
  stopTeam,
  resumeTeam,
  retryTeamStop,
  stopTeamInputSchema,
  returnTeam,
  discardTeam,
  retryPlanStop,
  planSchema,
  approveTeam,
  approvalSchema,
  updateTaskSchema,
  extendTeamSchema,
  guideTaskSchema,
  guideTeam,
  sendTeamMessage,
  sendTeamMessageSchema,
  retryTeamMessage,
  teamSendToolSchema,
} from "./shared/contracts.ts";
import { Teams } from "./server/teams.ts";
import { reviseTaskSchema } from "./shared/quality.ts";
import { getConfiguration, teamSettings } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(teamSettings);
  const readSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(state.error);
    return state.values;
  };
  const teams = new Teams(readSettings);
  const profiles = defineAgentTool({
    name: "team_profiles",
    description:
      "Read team templates before planning a new team. Follow the selected template's captainInstructions, including prerequisite stages and user confirmations, before creating its execution plan. Seed templates contain members and tasks. Captain templates supply roles; stage those roles once when ready, then add planned tasks by editing the returned version. A member can select only an existing native tool policy ID.",
    input: z.object({}).strict(),
    async execute() {
      const configuration = await readSettings();
      return {
        text: JSON.stringify(configuration),
        structuredContent: configuration,
      };
    },
  });
  const plan = defineAgentTool({
    name: "team_plan",
    description:
      "As captain, propose a team plan for the user's goal. Read team_profiles and complete the selected template's captainInstructions prerequisites first; select profileId without members (and without tasks for seed templates). Captain templates supply roles; edit the returned expectedVersion to add tasks before approval. Member config can choose a native provider, model, modeId and thinkingOptionId; omitted values inherit applicable captain settings. Present the returned members, tasks and version for user approval. Staging does not start members. An explicit human request beginning “立即执行团队任务:” or “Plan and execute now:” authorizes immediate execution; the handler verifies its native source. Reuse the active team for follow-up requests. Ordinary tasks use kind=work. Quality kinds require objective and acceptance; implementation/repair also need inScope and verify. Review names reviewedTaskId and depends on it; repair names sourceTaskId and sourceFindingIds. Paths and commands must come from the project. For isolated execution, create a native Paseo worktree workspace first and set task.workspaceId to its ID (same Git repository). Each explicitly bound task attempt gets a fresh member session. Review, repair and verification tasks inherit their referenced source workspace unless explicitly overridden. Complete Git merges in a work task before the integration quality gate; integration checks actual merged content. Stop/archive retain worktrees and branches for explicit native cleanup.",
    input: planSchema,
    async execute(input, context) {
      const team = await teams.plan(input, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const approve = defineAgentTool({
    name: "team_approve",
    description:
      "Approve the reviewed plan version only after a later explicit user confirmation. You cannot approve in the turn that proposes the plan. A team panel approval can also start it.",
    input: approvalSchema,
    async execute({ version }, { agent, paseo }) {
      const team = await teams.approve(agent.id, version, paseo);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const extend = defineAgentTool({
    name: "team_extend",
    description:
      "As captain, add members and follow-up tasks to the current approved team, or replace never-started pending task plans. Supply the current expectedVersion. Existing task IDs and completed results are preserved. Dependencies must form a valid graph. Active task ownership requires reassignment instead of editing. Set task.workspaceId to an existing native worktree workspace for a fresh session there; review/repair/verification inherit their source workspace.",
    input: extendTeamSchema,
    async execute(input, context) {
      const team = await teams.extend(input, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const returnPlan = defineAgentTool({
    name: "team_return",
    description:
      "Return the current draft only after an explicit user request. Ask for revision requirements, then use team_plan with expectedVersion to submit the same draft again.",
    input: approvalSchema,
    async execute({ version }, { agent, paseo, execution }) {
      const team = await teams.plans.return(agent.id, version, paseo, { execution });
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const discard = defineAgentTool({
    name: "team_discard",
    description:
      "Discard a draft only after an explicit user request. The discarded draft remains ended; do not create a replacement unless the user explicitly asks for a new team.",
    input: approvalSchema,
    async execute({ version }, { agent, paseo, execution }) {
      const team = await teams.plans.discard(agent.id, version, paseo, { execution });
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const claim = defineAgentTool({
    name: "team_claim",
    description:
      "Retrieve your assigned task and its current attempt ID. Use team_update with in_progress before doing the work. Only your real session identity can claim your task.",
    input: z.object({}).strict(),
    async execute(_input, context) {
      const task = await teams.claim(context);
      return { text: JSON.stringify(task), structuredContent: task };
    },
  });
  const revise = defineAgentTool({
    name: "team_revise",
    description:
      "As captain, replace a nonterminal quality task's contract with a reason and expectedContractVersion. Passed reviews freeze covered contracts. Members must reread the revised contract before submitting evidence.",
    input: reviseTaskSchema,
    async execute(input, context) {
      const task = await teams.revise(input, context);
      return { text: JSON.stringify(task), structuredContent: task };
    },
  });
  const update = defineAgentTool({
    name: "team_update",
    description:
      "Update your current task attempt. Begin with in_progress. Complete with an explicit result. Quality results require the current contractVersion, acceptanceResults, commandsRun (exit codes and evidence), findings, changedPaths and scopeEvidence. Requirements/review complete only with verdict=pass; needs_revision/reject require failed and findings. Reviews bind reviewedAttemptId and cannot approve the author's own implementation. Beginning captures current content; verification and review completion reject changes during evaluation. Integration checks current snapshots and every required gate. Replacement verification uses coverageOf to name the old verification and must cover its original criteria and commands. Report verification or scope failures as failed. Finishing a response does not complete a task.",
    input: updateTaskSchema,
    async execute(input, context) {
      const task = await teams.update(input, context);
      return { text: JSON.stringify(task), structuredContent: task };
    },
  });
  const send = defineAgentTool({
    name: "team_send",
    description:
      "Send a direct message to captain or a member ID. Only the captain may use recipient=broadcast. Include your sourceAttemptId when working on a task. Task-specific messages require targetTaskId and targetAttemptId; coordination messages omit both. Keep messageId for retries. Use retryMessageId alone to reconcile and retry a saved message; captains may retry member messages. A queued message is awaiting delivery, not read.",
    input: teamSendToolSchema,
    async execute(input, context) {
      const team = input.retryMessageId
        ? await teams.retryMessage(context.agent.id, input.retryMessageId, context.paseo, context)
        : await teams.send(context.agent.id, sendTeamMessageSchema.parse(input), context.paseo, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const guide = defineAgentTool({
    name: "team_guide",
    description:
      "Guide a teammate's current task attempt. Keep the returned messageId when retrying a pending guidance. Steering or continuation keeps the same task attempt; a failed stop leaves it pending.",
    input: guideTaskSchema,
    async execute(input, context) {
      const team = await teams.guide(context.agent.id, input, context.paseo, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const reassign = defineAgentTool({
    name: "team_reassign",
    description: "As captain, reassign or explicitly retry an unfinished task. Keep requestId for retries. A completed task cannot be reassigned. Captain takeover uses memberId=captain only after the user asks 'Captain take over: taskId' or '负责人接管：任务 ID'; finish this one ready task in the current turn.",
    input: reassignTaskSchema,
    async execute(input, context) {
      const team = await teams.handoffs.reassign(context.agent.id, input, context.paseo, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const removeMember = defineAgentTool({
    name: "team_remove_member", description: "As captain, remove a member while retaining session history and completed results. Unfinished tasks return to the shared queue after the member's team execution stops. Keep requestId for retries.",
    input: removeMemberSchema,
    async execute(input, context) {
      const team = await teams.handoffs.remove(context.agent.id, input, context.paseo, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  server.handle(removeTeamMember, async ({ agentId, ...input }, { paseo }) => ({ team: await teams.handoffs.remove(agentId, input, paseo) }));
  const retryOwnership = defineAgentTool({
    name: "team_retry_handoff", description: "As captain, retry an existing ownership handoff using the same handoffId. Replacement work waits for confirmed revocation and stopping.",
    input: z.object({ handoffId: z.string().min(1) }).strict(),
    async execute({ handoffId }, context) {
      const team = await teams.handoffs.retry(context.agent.id, handoffId, context.paseo, context);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  server.handle(reassignTask, async ({ agentId, ...input }, { paseo }) => ({
    team: await teams.handoffs.reassign(agentId, input, paseo),
  }));
  server.handle(retryHandoff, async ({ agentId, handoffId }, { paseo }) => {
    await teams.handoffs.retry(agentId, handoffId, paseo);
    return { team: (await teams.get({ agentId, paseo })).team! };
  });
  const stop = defineAgentTool({
    name: "team_stop", description: "Stop this team after an explicit user request. Cancels unfinished tasks and revokes automatic deliveries, then confirms each owned execution stopped. Pending confirmations remain visible; retry with team_retry_stop.",
    input: stopTeamInputSchema,
    async execute({ reason }, { agent, paseo }) {
      const team = await teams.stopping.stop(agent.id, reason, paseo);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const resume = defineAgentTool({
    name: "team_resume", description: "Resume only after a later human request 'Resume team: reason' or '恢复团队：原因'. Use that reason exactly. Cancelled tasks stay cancelled; members awaiting stop confirmation remain unavailable.",
    input: stopTeamInputSchema,
    async execute({ reason }, context) {
      const team = await teams.stopping.resume(
        context.agent.id,
        reason,
        context.paseo,
        false,
        context,
      );
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const retryStop = defineAgentTool({
    name: "team_retry_stop", description: "Retry outstanding confirmations for the existing team stop. This does not resume the team.",
    input: z.object({}).strict(),
    async execute(_input, { agent, paseo }) {
      const team = await teams.stopping.retry(agent.id, paseo);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  server.handle(stopTeam, async ({ agentId, reason }, { paseo }) => ({ team: await teams.stopping.stop(agentId, reason, paseo, true) }));
  server.handle(resumeTeam, async ({ agentId, reason }, { paseo }) => ({ team: await teams.stopping.resume(agentId, reason, paseo, true) }));
  server.handle(retryTeamStop, async ({ agentId }, { paseo }) => ({ team: await teams.stopping.retry(agentId, paseo, true) }));
  const archive = defineAgentTool({
    name: "team_archive",
    description: "As captain, present the saved results and archive the team once all tasks are terminal and members have no pending team work. History and native session links remain available. Archiving prevents automatic work; outstanding stop confirmations remain visible. Use team_retry_archive to retry cleanup.",
    input: z.object({}).strict(),
    async execute(_input, { agent, paseo }) {
      const team = await teams.archiving.archive(agent.id, paseo);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  const retryArchive = defineAgentTool({
    name: "team_retry_archive",
    description: "Retry outstanding cleanup for an archived team without resuming work or changing its saved results.",
    input: z.object({}).strict(),
    async execute(_input, { agent, paseo }) {
      const team = await teams.archiving.retry(agent.id, paseo);
      return { text: JSON.stringify(team), structuredContent: team };
    },
  });
  server.handle(archiveTeam, async ({ agentId }, { paseo }) => ({ team: await teams.archiving.archive(agentId, paseo, true) }));
  server.handle(retryTeamArchive, async ({ agentId }, { paseo }) => ({ team: await teams.archiving.retry(agentId, paseo, true) }));
  const status = defineAgentTool({
    name: "team_status",
    description:
      "Inspect your team's plan, members, tasks, results and native session status. Your session determines your role. A member may claim and update its own task, send peer messages and read status; only the captain plans and approves. The current team remains the context for follow-up instructions. History lists earlier team IDs; supply teamId to read one.",
    input: z.object({ teamId: z.string().optional() }).strict(),
    async execute({ teamId }, context) {
      const snapshot = await teams.get({ agentId: context.agent.id, paseo: context.paseo, context, teamId });
      return { text: JSON.stringify(snapshot), structuredContent: snapshot };
    },
  });
  server.handle(retryTeamMessage, async ({ agentId, messageId }, { paseo }) => ({
    team: await teams.retryMessage(agentId, messageId, paseo),
  }));
  server.handle(sendTeamMessage, async ({ agentId, ...input }, { paseo }) => ({
    team: await teams.send(agentId, input, paseo),
  }));
  server.handle(guideTeam, async ({ agentId, ...input }, { paseo }) => ({
    team: await teams.guide(agentId, input, paseo),
  }));
  server.handle(retryPlanStop, async ({ agentId, version }, { paseo }) => ({
    team: await teams.plans.retryStop(agentId, version, paseo),
  }));
  server.handle(discardTeam, async ({ agentId, version }, { paseo }) => ({
    team: await teams.plans.discard(agentId, version, paseo, { viaPanel: true }),
  }));
  server.handle(returnTeam, async ({ agentId, version, requirements }, { paseo }) => ({
    team: await teams.plans.return(agentId, version, paseo, { viaPanel: true, requirements }),
  }));
  server.handle(getTeam, ({ agentId, teamId }, { paseo }) => teams.get({ agentId, paseo, teamId }));
  server.handle(getConfiguration, readSettings);
  server.handle(approveTeam, async ({ agentId, version }, { paseo }) => ({
    team: await teams.approve(agentId, version, paseo, "panel"),
  }));
  for (const tool of [plan, approve, extend, revise, send, guide, archive, reassign, retryOwnership, removeMember, claim, update, resume, stop, retryStop]) {
    const execute = tool.execute;
    tool.execute = async (input, context) => {
      await teams.reconcileAgent(context.agent.id, context.paseo, context);
      await teams.rememberCaptainExecution(
        context,
        [
          "team_stop",
          "team_resume",
          "team_retry_stop",
          "team_retry_handoff",
          "team_archive",
        ].includes(tool.name),
      );
      return execute(input, context);
    };
  }
  const remove = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose !== "interactive") return request;
    const tools = (await teams.isMember(request.agentId, paseo))
      ? [claim, update, send, status]
      : [
          profiles,
          plan,
          approve,
          returnPlan,
          discard,
          extend,
          revise,
          claim,
          update,
          send,
          guide,
          stop,
          resume,
          retryStop,
          archive,
          retryArchive,
          reassign,
          retryOwnership,
          removeMember,
          status,
        ];
    return { ...request, tools: [...request.tools, ...tools] };
  });
  const before = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) =>
    teams.turn(agent, turnId, paseo)
  );
  const after = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) =>
    teams.turn(agent, turnId, paseo, outcome)
  );
  return () => {
    teams.plans.dispose();
    teams.close();
    remove();
    before();
    after();
  };
}
