import { memberUnavailable, assertAdmittedExecution } from "./handoff.ts";
import { WorkScopes } from "./work-scopes.ts";
import { randomUUID } from "node:crypto";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team, TeamMessage, TeamMessageInput } from "../shared/contracts.ts";
import { createMemberSession } from "./member-session.ts";
import { configurationChanged } from "./profiles.ts";
import { findAgentTeam, agentWorkspaceId, teamAgentSessions } from "./team-context.ts";
import type { TeamStore } from "./store.ts";

type PaseoApi = AgentToolContext["paseo"];
const open = (task: Team["tasks"][number]) => ["claimed", "in_progress"].includes(task.status);

export class Mailbox {
  private readonly store: TeamStore;
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  private readonly onDelivery: (teamId: string, paseo: PaseoApi) => Promise<unknown>;

  constructor(store: TeamStore, onDelivery: (teamId: string, paseo: PaseoApi) => Promise<unknown>) {
    this.store = store;
    this.onDelivery = onDelivery;
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async send(agentId: string, input: TeamMessageInput, paseo: PaseoApi, context?: AgentToolContext): Promise<Team> {
    if (input.messageId?.startsWith("result:"))
      throw new Error("This message identity is reserved for task-result notifications.");
    const handle = paseo.agents.ref(agentId);
    const native = (await handle.refresh())?.agent;
    if (!native || native.archivedAt) throw new Error("The sender session is unavailable.");
    const prepared = await this.store.transaction((teams) => {
      const team = findAgentTeam(teams, handle.address.serverId, agentId);
      if (
        !team ||
        agentWorkspaceId(team, agentId) !== native.workspaceId ||
        !["running", "completed"].includes(team.status)
      )
        throw new Error("Messaging requires an approved team and an available member.");
      assertAdmittedExecution(team, context);
      if (input.recipient === "broadcast" && team.captainAgentId !== agentId)
        throw new Error("Only the captain may broadcast.");
      if (Boolean(input.targetTaskId) !== Boolean(input.targetAttemptId))
        throw new Error("Task messages require both targetTaskId and targetAttemptId.");
      if (input.recipient === "broadcast" && input.targetAttemptId)
        throw new Error("A task-specific message has one recipient.");
      const recipients =
        input.recipient === "broadcast"
          ? team.members.filter((member) => !member.removalHandoffId && !member.removedAt).map((member) => member.id)
          : [input.recipient];
      const id = input.messageId ?? randomUUID();
      const messages = recipients.map((recipient) => {
        const member = team.members.find((member) => member.id === recipient);
        const recipientSessionPending = Boolean(member && !member.agentId);
        if (member) member.agentId ??= randomUUID();
        const recipientAgentId = recipient === "captain" ? team.captainAgentId : member?.agentId;
        if (!recipientAgentId) throw new Error("The recipient has no available session.");
        if (recipientAgentId === agentId) throw new Error("Send messages to another team member.");
        const messageId = input.recipient === "broadcast" ? `${id}:${recipient}` : id;
        const existing = team.messages.find((message) => message.id === messageId);
        const content = {
          senderAgentId: agentId,
          recipientAgentId,
          recipient,
          text: input.text,
          sourceAttemptId: input.sourceAttemptId,
          targetTaskId: input.targetTaskId,
          targetAttemptId: input.targetAttemptId,
        };
        if (existing) {
          if (
            Object.entries(content).some(
              ([key, value]) => existing[key as keyof TeamMessage] !== value,
            )
          )
            throw new Error(
              "A message identity cannot be reused for different content or ownership.",
            );
          return existing;
        }
        const message: TeamMessage = {
          ...content,
          senderKind: "agent",
          id: messageId,
          recipientSessionPending,
          ...(input.recipient === "broadcast" ? { broadcastId: id } : {}),
          status: "persisted",
          createdAt: new Date().toISOString(),
        };
        this.validate(team, message);
        const task = team.tasks.find(
          (task) => task.attempt?.agentId === recipientAgentId && open(task),
        );
        if (task) {
          if (!task.attempt?.execution)
            throw new Error("Reconcile the target task execution before messaging it.");
          message.execution = task.attempt.execution;
        }
        team.messages.push(message);
        return message;
      });
      return { teamId: team.id, messages };
    });
    await Promise.all(
      prepared.messages.map((message) => this.deliver(prepared.teamId, message.id, paseo, true)),
    );
    return this.read(prepared.teamId);
  }

  async retry(agentId: string, messageId: string, paseo: PaseoApi, context?: AgentToolContext) {
    const handle = paseo.agents.ref(agentId);
    const native = (await handle.refresh())?.agent;
    const prepared = await this.store.transaction((teams) => {
      const team = findAgentTeam(teams, handle.address.serverId, agentId);
      const message = team?.messages.find((message) => message.id === messageId);
      if (
        !team ||
        !message ||
        !native ||
        native.archivedAt ||
        native.workspaceId !== agentWorkspaceId(team, agentId) ||
        (agentId !== team.captainAgentId && agentId !== message.senderAgentId)
      )
        throw new Error("Only the sender or captain can retry this team's message.");
      assertAdmittedExecution(team, context);
      this.validate(team, message);
      return team.id;
    }, false);
    await this.deliver(prepared, messageId, paseo, true);
    return this.read(prepared);
  }

  async reportResults(teamId: string, paseo: PaseoApi) {
    const ids = await this.store.transaction((teams) => {
      const team = teams.find((team) => team.id === teamId)!;
      if (!["running", "completed"].includes(team.status)) return [];
      const ids: string[] = [];
      for (const task of team.tasks) {
        if (!task.attempt || task.attempt.agentId === team.captainAgentId || task.attempt.revokedAt || memberUnavailable(team, task.attempt.memberId) || !["completed", "failed"].includes(task.status) || !task.result)
          continue;
        const id = "result:" + task.attempt.id;
        if (!team.messages.some((message) => message.id === id))
          team.messages.push({
            id,
            senderKind: "system",
            sourceNotification: task.status === "failed" ? "errored" : "finished",
            senderAgentId: task.attempt.agentId,
            recipientAgentId: team.captainAgentId,
            recipient: "captain",
            sourceAttemptId: task.attempt.id,
            text: `Persisted task result: Task ${task.id} ${task.status}: ${task.result}`,
            status: "persisted",
            createdAt: new Date().toISOString(),
          });
        ids.push(id);
      }
      return ids;
    });
    await Promise.all(ids.map((id) => this.deliver(teamId, id, paseo)));
  }

  private validate(team: Team, message: TeamMessage) {
    if (!["running", "completed"].includes(team.status))
      throw new Error("The team is not accepting messages.");
    if (
      message.senderAgentId !== team.captainAgentId &&
      !(message.senderKind === "system" ? teamAgentSessions(team) : team.members).some((member) => member.agentId === message.senderAgentId)
    )
      throw new Error("The message sender is no longer a team member.");
    if (
      message.recipientAgentId !== team.captainAgentId &&
      !team.members.some((member) => member.agentId === message.recipientAgentId)
    )
      throw new Error("The message recipient is no longer a team member.");
    if (team.stop?.members.some((entry) => entry.status !== "stopped" &&
      [message.senderAgentId, message.recipientAgentId].includes(entry.agentId)))
      throw new Error("This member is still awaiting stop confirmation.");
    if (teamAgentSessions(team).some((member) => [message.senderAgentId, message.recipientAgentId].includes(member.agentId) && memberUnavailable(team, member.id)))
      throw new Error("The message member is removed or awaiting handoff confirmation.");
    const source = team.tasks.find((task) => task.attempt && task.attempt.id === message.sourceAttemptId && !task.attempt.revokedAt);
    const active = team.tasks.find(
      (task) => task.attempt?.agentId === message.senderAgentId && open(task),
    );
    if (message.senderKind === "system") {
      if (
        !source ||
        !["completed", "failed"].includes(source.status) ||
        message.recipientAgentId !== team.captainAgentId
      )
        throw new Error("The reported attempt is no longer valid.");
    } else if (message.sourceAttemptId) {
      if (
        !source ||
        source.attempt?.agentId !== message.senderAgentId ||
        (!open(source) &&
          !(
            ["completed", "failed"].includes(source.status) &&
            message.recipientAgentId === team.captainAgentId
          ))
      )
        throw new Error("The source attempt is no longer valid for this message.");
    } else if (active)
      throw new Error("Include the current sourceAttemptId when sending from a task.");
    if (message.targetAttemptId) {
      const target = team.tasks.find((task) => task.id === message.targetTaskId);
      if (
        !target ||
        target.attempt?.id !== message.targetAttemptId ||
        target.attempt.agentId !== message.recipientAgentId ||
        !open(target) || target.attempt.revokedAt
      )
        throw new Error("The target attempt is no longer valid for this message.");
    }
  }

  private read(teamId: string) {
    return this.store.transaction((teams) => teams.find((team) => team.id === teamId)!, false);
  }

  private deliver(teamId: string, messageId: string, paseo: PaseoApi, retry = false) {
    const key = `${teamId}:${messageId}`;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.deliverNow(teamId, messageId, paseo, retry));
    this.tails.set(key, next);
    return next.finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
  }

  private async deliverNow(teamId: string, messageId: string, paseo: PaseoApi, retry: boolean) {
    if (this.closed) return;
    let team = await this.read(teamId);
    let message = team.messages.find((message) => message.id === messageId)!;
    if (
      message.status === "revoked" ||
      message.status === "delivered" ||
      (message.status === "failed" && (!retry || !message.retryable))
    )
      return;
    if (["stopped", "archived"].includes(team.status) || team.recovery?.status === "pending")
      return;
    const scopeId =
      message.deliveryScopeId ??
      (await new WorkScopes(this.store).ensure(teamId, paseo, { messageId }));
    const handle = paseo.agents.ref(message.recipientAgentId);
    let receipt: Awaited<ReturnType<typeof handle.messageReceipt>>;
    try {
      receipt = await handle.messageReceipt(message.id);
    } catch (error) {
      return this.record(teamId, messageId, { status: "unknown", reason: String(error) });
    }
    if (
      receipt.status !== "not_found" &&
      !(retry && receipt.status === "failed" && receipt.retryable)
    ) {
      await this.recordReceipt(teamId, messageId, receipt, paseo);
      if (["queued", "unknown"].includes(receipt.status)) this.watch(teamId, messageId, paseo);
      return;
    }

    try {
      this.validate(team, message);
    } catch (error) {
      return this.record(teamId, messageId, {
        status: "failed",
        reason: String(error),
        retryable: false,
      });
    }
    let source, target;
    try {
      [source, target] = await Promise.all([
        message.senderKind === "system"
          ? Promise.resolve(null)
          : paseo.agents.ref(message.senderAgentId).refresh(),
        handle.refresh(),
      ]);
      if (!target && message.recipientSessionPending) {
        const member = team.members.find((member) => member.agentId === message.recipientAgentId)!;
        await createMemberSession(team, member, paseo);
        target = await handle.refresh();
        await this.record(teamId, messageId, { recipientSessionPending: false });
      }
    } catch (error) {
      await this.record(teamId, messageId, { status: "unknown", reason: String(error) });
      this.watch(teamId, messageId, paseo);
      return;
    }
    if (
      (message.senderKind !== "system" &&
        (!source?.agent ||
          source.agent.archivedAt ||
          source.agent.workspaceId !== agentWorkspaceId(team, message.senderAgentId))) ||
      !target?.agent ||
      target.agent.archivedAt ||
      target.agent.workspaceId !== agentWorkspaceId(team, message.recipientAgentId)
    )
      return this.record(teamId, messageId, {
        status: "failed",
        reason: "The sender or recipient session is no longer available in this workspace.",
        retryable: false,
      });
    if (message.status === "unknown" && !retry) return;
    const member = team.members.find((member) => member.agentId === message.recipientAgentId);
    if (member && configurationChanged(member, target.agent))
      return this.record(teamId, messageId, {
        status: "failed",
        reason:
          "Native configuration changed from the approved snapshot. Restore the approved model, mode and reasoning setting before continuing.",
        retryable: true,
      });
    let recipientExecution = message.execution;
    if (!recipientExecution && target.agent.activeTurn) {
      try {
        const captured = await handle.captureExecution();
        if (!captured || captured.turnId !== target.agent.activeTurn.turnId)
          throw new Error("The recipient execution changed before this message was admitted.");
        recipientExecution = captured;
      } catch (error) {
        return this.record(teamId, messageId, { status: "unknown", reason: String(error) });
      }
    }
    if (this.closed) return;
    // Recheck ownership under the storage lock immediately before native admission.
    await this.store.transaction((teams) => {
      team = teams.find((team) => team.id === teamId)!;
      message = team.messages.find((message) => message.id === messageId)!;
      this.validate(team, message);
      message.deliveryScopeId ??= scopeId;
      message.execution ??= recipientExecution;
      message.status = "pending";
      delete message.reason;
    });
    try {
      const result = await handle.sendWithReceipt(message.text, {
        deliveryScopeId: message.deliveryScopeId,
        messageId: message.id,
        sourceAgentId: message.senderAgentId,
        sourceNotification: message.sourceNotification,
        expectedExecution: message.execution,
        activeTurnBehavior: "steer",
      });
      await this.record(teamId, messageId, {
        status: result.deliveryStatus === "queued" ? "queued" : "unknown",
      });
      await this.recordReceipt(teamId, messageId, await handle.messageReceipt(message.id), paseo);
      this.watch(teamId, messageId, paseo);
    } catch (error) {
      await this.record(teamId, messageId, {
        status: "unknown",
        reason: error instanceof Error ? error.message : String(error),
      });
      this.watch(teamId, messageId, paseo);
    }
  }

  private record(teamId: string, messageId: string, update: Partial<TeamMessage>) {
    return this.store.transaction((teams) => {
      const team = teams.find((team) => team.id === teamId)!;
      const message = team.messages.find((message) => message.id === messageId)!;
      if (["stopped", "archived"].includes(team.status) || message.status === "revoked") return;
      Object.assign(message, update);
    });
  }

  private async recordReceipt(
    teamId: string,
    messageId: string,
    receipt: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["messageReceipt"]>>,
    paseo: PaseoApi,
  ) {
    let turnEnded = false;
    if (
      receipt.status === "delivered" &&
      receipt.guidanceStatus === "continued" &&
      receipt.execution
    ) {
      const handle = paseo.agents.ref(receipt.execution.agentId);
      try {
        const native = (await handle.refresh())?.agent;
        const execution = await handle.captureExecution({ messageId });
        turnEnded = Boolean(
          native?.status === "idle" &&
          !native.activeTurn &&
          execution?.runId === receipt.execution.runId &&
          execution.runtimeId === receipt.execution.runtimeId &&
          execution.turnId === receipt.execution.turnId,
        );
      } catch {
        // Delivery stays confirmed when the normal turn completion cannot yet be reconciled.
      }
    }
    await this.store.transaction((teams) => {
      const team = teams.find((team) => team.id === teamId)!;
      const message = team.messages.find((message) => message.id === messageId)!;
      if (receipt.status === "not_found" || ["stopped", "archived"].includes(team.status) || message.status === "revoked") return;
      message.status = receipt.status;
      message.reason = receipt.reason;
      message.retryable = receipt.retryable;
      const guidedTask = team.tasks.find((task) => task.guidance?.id === message.id);
      if (guidedTask?.guidance) {
        guidedTask.guidance.status =
          receipt.guidanceStatus ?? (receipt.status === "unknown" ? "unknown" : "pending");
        guidedTask.guidance.reason = receipt.reason;
      }
      if (receipt.execution && message.execution && receipt.status === "delivered") {
        const task = team.tasks.find(
          (task) =>
            task.attempt?.agentId === message.recipientAgentId &&
            (!message.targetAttemptId || task.attempt.id === message.targetAttemptId) &&
            task.attempt.execution?.runtimeId === message.execution!.runtimeId &&
            task.attempt.execution.runId === message.execution!.runId,
        );
        if (task?.attempt) {
          task.attempt.execution = receipt.execution;
          if (receipt.execution.turnId !== task.attempt.turnId) {
            task.attempt.turnId = receipt.execution.turnId;
            task.attempt.turnEnded = turnEnded;
          }
        }
      }
    });
    if (receipt.status === "delivered" && !this.closed)
      void this.onDelivery(teamId, paseo).catch(() => undefined);
  }

  private watch(teamId: string, messageId: string, paseo: PaseoApi) {
    const key = `${teamId}:${messageId}`;
    if (this.closed || this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (!this.closed) void this.deliver(teamId, messageId, paseo).catch(() => undefined);
    }, 2000);
    timer.unref();
    this.timers.set(key, timer);
  }

  async reconcile(teamId: string, paseo: PaseoApi): Promise<Team> {
    const team = await this.read(teamId);
    await Promise.all(
      team.messages
        .filter((message) => !["delivered", "failed", "revoked"].includes(message.status))
        .map((message) => this.deliver(teamId, message.id, paseo)),
    );
    return this.read(teamId);
  }
}
