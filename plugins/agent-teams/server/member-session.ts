import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";

export function createMemberSession(
  team: Team,
  member: Team["members"][number],
  paseo: AgentToolContext["paseo"],
  task?: Team["tasks"][number],
) {
  return paseo.workspaces.ref(member.workspaceId ?? team.workspaceId).agents.create({
    agentId: member.agentId!,
    idempotencyKey: `${team.id}:${task?.attempt?.id ?? member.id}`,
    parent: team.captainAgentId,
    title: member.name,
    config: {
      ...(member.resolvedConfig ?? team.model),
      systemPrompt: `You are a team member. Role: ${member.role}. Use team_claim to retrieve your current task and attempt. Use team_update to mark in_progress before work, then report completed with an explicit result, or failed with the reason. A finished response is not task completion. Use team_send to contact captain or another member; include your sourceAttemptId while working on a task. Use team_status to inspect tasks and messages. Coordination messages do not assign tasks. Only the captain manages the plan; do not create a subteam. Keep the current workspace and native permission controls.`,
    },
  });
}
