import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  TURN_RETRY_DEFAULTS,
  evaluateTurnFinishDetailed,
  turnRetrySettingsDefinition,
  type TurnRetryConfig,
} from "./server/policy";

export default function contribute(server: PluginServerContext) {
  let config: TurnRetryConfig = TURN_RETRY_DEFAULTS;

  const settingsHandle = server.registerSettings(turnRetrySettingsDefinition);
  const applySettings = (state: { status: string; values?: TurnRetryConfig }) => {
    config = state.status === "ready" && state.values ? state.values : TURN_RETRY_DEFAULTS;
  };
  void settingsHandle.read().then(applySettings).catch(() => {});
  const unsubscribeSettings = settingsHandle.subscribe((state) => applySettings(state));

  const removeHook = server.addHook("agent.turn.finish.before", async (event) => {
    const { decision, reason, maxAttempts } = evaluateTurnFinishDetailed(event, config);

    if (decision.action === "continue") {
      console.log(
        JSON.stringify({
          event: "turn_retry.continue",
          reason,
          agentId: event.agent.id,
          provider: event.agent.provider,
          background: event.agent.background,
          turnId: event.turnId,
          attempt: event.attempt + 1,
          maxAttempts: maxAttempts ?? 0,
          delayMs: decision.delayMs ?? 0,
          reloadSession: decision.reloadSession ?? false,
          statusLabel: decision.statusLabel,
        }),
      );
    } else if (decision.action === "fail") {
      console.warn(
        JSON.stringify({
          event: "turn_retry.exhausted",
          reason,
          agentId: event.agent.id,
          provider: event.agent.provider,
          background: event.agent.background,
          turnId: event.turnId,
          attempts: event.attempt,
          code: decision.code,
          error: decision.error,
        }),
      );
    }
    return decision;
  });

  return () => {
    removeHook();
    unsubscribeSettings();
  };
}
