import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  TURN_RETRY_DEFAULTS, evaluateTurnFinishDetailed, turnRetrySettingsDefinition,
  type TurnRetryConfig,
} from "./server/policy.ts";

export default function contribute(server: PluginServerContext) {
  let config = TURN_RETRY_DEFAULTS;
  const settings = server.registerSettings(turnRetrySettingsDefinition);
  const apply = (state: { status: string; values?: TurnRetryConfig }) => {
    config = state.status === "ready" && state.values ? state.values : TURN_RETRY_DEFAULTS;
  };
  void settings.read().then(apply).catch(() => {});
  const unsubscribe = settings.subscribe(apply);

  const removeHook = server.addHook("agent.turn.finish.before", async event => {
    const { decision, reason, maxAttempts } = evaluateTurnFinishDetailed(event, config);
    const { id: agentId, provider, background } = event.agent;
    const audit = { reason, agentId, provider, background, turnId: event.turnId };
    if (decision.action === "continue") {
      console.log(JSON.stringify({
        event: "turn_retry.continue", ...audit, attempt: event.attempt + 1,
        maxAttempts: maxAttempts ?? 0, delayMs: decision.delayMs ?? 0,
        reloadSession: decision.reloadSession ?? false, statusLabel: decision.statusLabel,
      }));
    } else if (decision.action === "fail") {
      console.warn(JSON.stringify({
        event: "turn_retry.exhausted", ...audit, attempts: event.attempt,
        code: decision.code, error: decision.error,
      }));
    }
    return decision;
  });

  return () => {
    removeHook();
    unsubscribe();
  };
}
