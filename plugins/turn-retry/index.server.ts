import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  TURN_RETRY_DEFAULTS,
  evaluateTurnFinish,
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
    const decision = evaluateTurnFinish(event, config);

    if (decision.action === "continue") {
      const maxAttempts =
        event.agent.provider === "antigravity"
          ? decision.reloadSession
            ? config.antigravityMaxModelReloads
            : config.antigravityMaxResumes
          : config.maxRetries;
      console.log(
        JSON.stringify({
          event: "turn_retry.continue",
          agentId: event.agent.id,
          provider: event.agent.provider,
          background: event.agent.background,
          turnId: event.turnId,
          attempt: event.attempt + 1,
          maxAttempts,
          delayMs: decision.delayMs ?? 0,
          reloadSession: decision.reloadSession ?? false,
          statusLabel: decision.statusLabel,
        }),
      );
    } else if (decision.action === "fail") {
      console.warn(
        JSON.stringify({
          event: "turn_retry.exhausted",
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
