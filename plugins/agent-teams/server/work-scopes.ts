import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";
import type { TeamStore } from "./store.ts";

type PaseoApi = AgentToolContext["paseo"];

export function requireDeliveryScopes(paseo: PaseoApi) {
  if (
    !paseo.deliveryScopes?.create ||
    !paseo.deliveryScopes?.revoke ||
    !paseo.deliveryScopes?.get ||
    !paseo.deliveryScopes?.bindExecution
  )
    throw new Error(
      "Update the Paseo host to support revocable delivery scopes before running a team.",
    );
  return paseo.deliveryScopes;
}

export class WorkScopes {
  private readonly store: TeamStore;
  constructor(store: TeamStore) {
    this.store = store;
  }

  async ensure(
    teamId: string,
    paseo: PaseoApi,
    owner?: { attemptId: string } | { messageId: string },
  ) {
    const scopes = requireDeliveryScopes(paseo);
    let created: string | undefined;
    try {
      return await this.store.transaction(async (teams) => {
        const team = teams.find((team) => team.id === teamId)!;
        if (team.recovery?.status === "pending")
          throw new Error("The team is reconciling its previous work.");
        if (!["running", "completed"].includes(team.status))
          throw new Error("The team is stopped.");
        const target = !owner
          ? team
          : "attemptId" in owner
            ? team.tasks.find(
                (task) => task.attempt?.id === owner.attemptId && !task.attempt.revokedAt,
              )?.attempt
            : team.messages.find(
                (message) => message.id === owner.messageId && message.status !== "revoked",
              );
        if (!target) throw new Error("The delivery owner was revoked.");
        if (target.deliveryScopeId) {
          const scope = await scopes.get(target.deliveryScopeId);
          if (scope.status !== "active")
            throw new Error(
              "The team's delivery scope expired. Reconcile and stop its previous work before resuming.",
            );
          return target.deliveryScopeId;
        }
        created = (await scopes.create()).id;
        target.deliveryScopeId = created;
        return created;
      });
    } catch (error) {
      if (created) await scopes.revoke(created).catch(() => undefined);
      throw error;
    }
  }
}

type Execution = NonNullable<AgentToolContext["execution"]>;
type BindCaptain = (team: Team, execution: Execution) => Promise<void>;
interface CaptainWrite<T> {
  store: TeamStore;
  paseo: PaseoApi;
  change(teams: Team[], bind: BindCaptain): Promise<T>;
}

export async function withCaptainExecution<T>({
  store,
  paseo,
  change,
}: CaptainWrite<T>): Promise<T> {
  const created: string[] = [];
  try {
    return await store.transaction((teams) =>
      change(teams, async (team, execution) => {
        const scopes = requireDeliveryScopes(paseo);
        if (!team.deliveryScopeId) {
          team.deliveryScopeId = (await scopes.create()).id;
          created.push(team.deliveryScopeId);
        }
        await scopes.bindExecution(team.deliveryScopeId, execution);
        const executions = (team.captainExecutions ??= []);
        if (
          !executions.some(
            (item) => item.runId === execution.runId && item.runtimeId === execution.runtimeId,
          )
        )
          executions.push(execution);
      }),
    );
  } catch (error) {
    await Promise.allSettled(created.map((id) => paseo.deliveryScopes.revoke(id)));
    throw error;
  }
}
