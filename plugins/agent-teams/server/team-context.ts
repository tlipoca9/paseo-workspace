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
      team.members.some((member) => member.agentId === agentId),
  );
}

export function findAgentTeam(teams: readonly Team[], serverId: string, agentId: string) {
  return findMemberTeam(teams, serverId, agentId) ?? findCaptainTeam(teams, serverId, agentId);
}
