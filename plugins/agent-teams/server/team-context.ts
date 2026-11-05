import type { Team } from "../shared/contracts.ts";

export function findCaptainTeam(teams: readonly Team[], serverId: string, agentId: string) {
  return teams.findLast(
    (team) => team.serverId === serverId && team.captainAgentId === agentId,
  );
}

export function findMemberTeam(teams: readonly Team[], serverId: string, agentId: string) {
  return teams.find(
    (team) =>
      team.serverId === serverId &&
      teamAgentSessions(team).some((member) => member.agentId === agentId),
  );
}

export function findAgentTeam(teams: readonly Team[], serverId: string, agentId: string) {
  return findMemberTeam(teams, serverId, agentId) ?? findCaptainTeam(teams, serverId, agentId);
}

export function teamAgentSessions(team: Team) {
  const sessions = team.members.flatMap((member) => member.agentId ? [{ id: member.id, agentId: member.agentId, workspaceId: member.workspaceId ?? team.workspaceId }] : []);
  for (const task of team.tasks) for (const attempt of [task.attempt, ...(task.attemptHistory ?? [])]) {
    if (attempt && attempt.agentId !== team.captainAgentId && !sessions.some((session) => session.agentId === attempt.agentId))
      sessions.push({ id: attempt.memberId, agentId: attempt.agentId, workspaceId: attempt.workspaceId ?? team.workspaceId });
  }
  for (const message of team.messages) {
    if (message.recipient !== "captain" && !sessions.some((session) => session.agentId === message.recipientAgentId))
      sessions.push({ id: message.recipient, agentId: message.recipientAgentId, workspaceId: team.workspaceId });
  }
  return sessions;
}

export function agentWorkspaceId(team: Team, agentId: string) {
  return agentId === team.captainAgentId ? team.workspaceId : teamAgentSessions(team).find((session) => session.agentId === agentId)?.workspaceId;
}
