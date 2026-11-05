import type { AgentToolContext } from "@getpaseo/plugin/server";
import { archiveBlocker, archiveCleanupComplete } from "../shared/archive.ts";
import { auditDelivery } from "./artifacts.ts";
import type { Team } from "../shared/contracts.ts";
import type { TeamStore } from "./store.ts";
import { findCaptainTeam, teamAgentSessions } from "./team-context.ts";
import { prepareTeamStop, TeamStop } from "./team-stop.ts";

type PaseoApi = AgentToolContext["paseo"];

export class TeamArchive {
  private readonly store: TeamStore;
  private readonly stopping: TeamStop;

  constructor(store: TeamStore, stopping: TeamStop) {
    this.store = store;
    this.stopping = stopping;
  }

  async archive(agentId: string, paseo: PaseoApi, panel = false) {
    const handle = paseo.agents.ref(agentId);
    const serverId = handle.address.serverId;
    const page = await handle.timeline.refetch({ direction: "tail", limit: 100 });
    if (page.error) throw new Error(page.error);
    const latest = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
    const team = await this.store.transaction(async (teams) => {
      const team = findCaptainTeam(teams, serverId, agentId);
      if (!team) throw new Error("Only the team's captain can archive it.");
      if (team.status === "archived") return team;
      if (!["running", "completed", "stopped"].includes(team.status))
        throw new Error("Only an approved team can be archived.");
      const blocker = archiveBlocker(team);
      if (blocker === "tasks") throw new Error("Finish pending tasks or explicitly stop the team before archiving.");
      if (blocker === "members") throw new Error("Members still have pending team work. Wait for it to finish or explicitly stop the team.");
      if (blocker === "handoffs") throw new Error("Confirm pending handoffs before archiving the team.");
      if (team.status !== "stopped") await this.confirmMemberWorkEnded(team, paseo);
      if (team.tasks.some((task) => task.kind !== "work")) team.delivery = await auditDelivery(team);
      const previousStatus = team.status as NonNullable<Team["archive"]>["previousStatus"];
      const at = new Date().toISOString();
      prepareTeamStop(team, "Team archived.", {
        kind: panel ? "panel" : "captain", at, epoch: page.epoch, userSeq: latest?.seqEnd ?? -1,
      });
      team.archive = { at, byAgentId: agentId, source: panel ? "panel" : "captain", previousStatus };
      team.status = "archived";
      return team;
    });
    return this.clean(team, paseo, panel);
  }

  private async confirmMemberWorkEnded(team: Team, paseo: PaseoApi) {
    for (const member of teamAgentSessions(team)) {
      const messages = team.messages.filter((message) =>
        message.recipientAgentId === member.agentId && message.status === "delivered");
      const unconfirmedAssignment = team.tasks.some((task) =>
        task.attempt?.agentId === member.agentId && !task.attempt.execution && !task.attempt.turnEnded);
      if (!member.agentId || (!messages.length && !unconfirmedAssignment)) continue;
      const handle = paseo.agents.ref(member.agentId);
      const native = (await handle.refresh())?.agent;
      if (!native) throw new Error("Member team work is unavailable. Reconcile it or explicitly stop the team before archiving.");
      if (!native.activeTurn && !native.pendingPermissions.length &&
        !["running", "initializing"].includes(native.status)) continue;
      if (unconfirmedAssignment)
        throw new Error("Members still have pending team work. Wait for it to finish or explicitly stop the team.");
      for (const message of messages) {
        const receipt = await handle.messageReceipt(message.id);
        const execution = receipt.execution ?? await handle.captureExecution({ messageId: message.id });
        if (execution && native.activeTurn && execution.turnId !== native.activeTurn.turnId) continue;
        throw new Error("Members still have pending team work. Wait for it to finish or explicitly stop the team.");
      }
    }
  }

  async retry(agentId: string, paseo: PaseoApi, panel = false) {
    const serverId = paseo.agents.ref(agentId).address.serverId;
    const team = await this.store.transaction((teams) => {
      const team = findCaptainTeam(teams, serverId, agentId);
      if (team?.status !== "archived" || !team.archive || !team.stop)
        throw new Error("There is no archived team cleanup to retry.");
      return team;
    }, false);
    return this.clean(team, paseo, panel);
  }

  private clean(team: Team, paseo: PaseoApi, panel: boolean) {
    if (archiveCleanupComplete(team))
      return team;
    if (panel) return this.stopping.finish(team.id, paseo);
    this.stopping.defer(team.id, paseo);
    return team;
  }
}
