import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";

type Execution = NonNullable<AgentToolContext["execution"]>;
type MemberStop = NonNullable<Team["stop"]>["members"][number];
type Attempt = NonNullable<Team["tasks"][number]["attempt"]>;
interface MessageExecution {
  agentId: string;
  messageId: string;
  execution: Execution;
}

export function sameExecution(a: Execution | null | undefined, b: Execution | null | undefined) {
  return Boolean(a && b && a.agentId === b.agentId && a.runtimeId === b.runtimeId && a.runId === b.runId);
}

export function stopEvidence(team: Team) {
  const members = [
    ...(team.handoffs ?? []).flatMap((handoff) => handoff.members),
    ...(team.stop?.members ?? []),
    ...(team.recovery?.control.members ?? []),
  ];
  const confirmedExecutions = members.flatMap((member) =>
    member.status === "stopped" ? member.executions : member.confirmedExecutions ?? []);
  const assignments = team.tasks.flatMap((task) =>
    [...(task.attempt ? [task.attempt] : []), ...(task.attemptHistory ?? [])]);
  // Mailbox executions can identify the expected run before a continuation starts.
  const capturedMessages: MessageExecution[] = [];
  if (team.proposal.messageId && team.proposal.execution)
    capturedMessages.push({
      agentId: team.captainAgentId, messageId: team.proposal.messageId, execution: team.proposal.execution,
    });
  return { confirmedExecutions, assignments, capturedMessages };
}

interface StopConfirmation {
  member: MemberStop;
  handle: ReturnType<AgentToolContext["paseo"]["agents"]["ref"]>;
  assignments: Attempt[];
  capturedMessages: MessageExecution[];
  confirmedExecutions: Execution[];
  captureMessageIds: string[];
}

export async function confirmMemberStopped({
  member, handle, assignments, capturedMessages, confirmedExecutions, captureMessageIds,
}: StopConfirmation): Promise<MemberStop> {
  const result: MemberStop = { ...member, executions: [...member.executions], status: "stopped" };
  const confirmed = [...(member.confirmedExecutions ?? [])];
  const unresolved: string[] = [];
  delete result.reason;
  for (const messageId of member.messageIds) {
    const assignment = assignments.find((attempt) =>
      attempt.agentId === member.agentId && attempt.assignmentMessageId === messageId);
    const knownExecution = assignment?.execution ?? capturedMessages.find((message) =>
      message.agentId === member.agentId && message.messageId === messageId)?.execution;
    if (knownExecution) {
      result.executions.push(knownExecution);
      continue;
    }
    try {
      const receipt = await handle.messageReceipt(messageId);
      if (receipt.status === "revoked" || receipt.status === "failed") continue;
      if (receipt.status === "not_found" && !assignment && !captureMessageIds.includes(messageId)) continue;
      const execution = receipt.execution ?? await handle.captureExecution({ messageId });
      if (execution) result.executions.push(execution);
      else if (assignment || receipt.status !== "not_found")
        unresolved.push(`${messageId}: The delivery execution is not yet confirmed.`);
    } catch (error) {
      unresolved.push(`${messageId}: ${String(error)}`);
    }
  }
  result.executions = result.executions.filter((execution, index, all) =>
    all.findIndex((other) => sameExecution(execution, other)) === index);
  for (const execution of result.executions) {
    if (confirmedExecutions.some((previous) => sameExecution(previous, execution))) {
      confirmed.push(execution);
      continue;
    }
    try {
      const stopped = await handle.stopExecution(execution);
      if (stopped.status === "stopped") confirmed.push(execution);
      else {
        result.status = stopped.status;
        result.reason = stopped.reason;
      }
    } catch (error) {
      unresolved.push(String(error));
    }
  }
  if (confirmed.length) result.confirmedExecutions = confirmed.filter((execution, index, all) =>
    all.findIndex((other) => sameExecution(execution, other)) === index);
  if (unresolved.length) {
    result.status = "unknown";
    result.reason = unresolved.join("\n");
  }
  return result;
}
