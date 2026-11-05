import type { Team } from "./contracts.ts";

export function archiveBlocker(team: Team) {
  if (team.tasks.some((task) => !["completed", "failed", "cancelled"].includes(task.status)))
    return "tasks";
  if (team.handoffs?.some((handoff) => handoff.status !== "completed")) return "handoffs";
  if (team.status !== "stopped" && team.status !== "archived" && (
    team.tasks.some((task) => task.attempt?.execution && !task.attempt.turnEnded) ||
    team.messages.some((message) => message.recipientAgentId !== team.captainAgentId &&
      ["persisted", "pending", "queued", "unknown"].includes(message.status))
  )) return "members";
}

export function archiveCleanupComplete(team: Team) {
  return team.stop?.revocation === "revoked" &&
    team.stop.members.every((member) => member.status === "stopped");
}
