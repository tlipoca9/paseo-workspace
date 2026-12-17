import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ensureCodexNoSubagentWrapScript } from "./server/codex-wrap";
import {
  SUBAGENT_GUARD_DEFAULTS,
  SubagentDepthLimitError,
  evaluateAgentCreate,
  evaluateSessionOpen,
  resolveAgentNestingDepth,
  subagentGuardSettingsDefinition,
  type SubagentGuardConfig,
} from "./server/policy";

export default function contribute(server: PluginServerContext) {
  let config: SubagentGuardConfig = SUBAGENT_GUARD_DEFAULTS;
  let codexWrapPath: string | null = null;

  const ensureWrapPath = (): string | null => {
    try {
      codexWrapPath = ensureCodexNoSubagentWrapScript();
      return codexWrapPath;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "subagent_guard.codex_wrap_prepare_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return codexWrapPath;
    }
  };

  ensureWrapPath();

  const settingsHandle = server.registerSettings(subagentGuardSettingsDefinition);
  const applySettings = (state: { status: string; values?: SubagentGuardConfig }) => {
    config = state.status === "ready" && state.values ? state.values : SUBAGENT_GUARD_DEFAULTS;
  };
  void settingsHandle.read().then(applySettings).catch(() => {});
  const unsubscribeSettings = settingsHandle.subscribe((state) => applySettings(state));

  const removeCreateHook = server.addHook("agent.create.before", async ({ request }) => {
    return evaluateAgentCreate(request, config);
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (!config.enabled) {
      return;
    }

    const depth = await resolveAgentNestingDepth(
      request.agentId,
      request.labels,
      async (ancestorId) => {
        const ref = paseo.agents.ref(ancestorId);
        const current = ref.current();
        if (current) {
          return current.labels;
        }
        const fetched = await ref.refresh();
        return fetched?.agent.labels;
      },
      config.maxLevels + 2,
    );

    const wrapPath =
      config.wrapCodex && request.provider === "codex" ? ensureWrapPath() : codexWrapPath;

    try {
      const evaluated = evaluateSessionOpen(request, config, depth, wrapPath);
      if (!evaluated) {
        return;
      }

      if (evaluated.appliedCodexWrap || request.reason === "create") {
        console.log(
          JSON.stringify({
            event: "subagent_guard.session_open",
            agentId: request.agentId,
            provider: request.provider,
            reason: request.reason,
            level: evaluated.level,
            maxLevels: config.maxLevels,
            appliedCodexWrap: evaluated.appliedCodexWrap,
          }),
        );
      }

      return evaluated.result;
    } catch (error) {
      if (error instanceof SubagentDepthLimitError) {
        console.warn(
          JSON.stringify({
            event: "subagent_guard.depth_limit_blocked",
            agentId: request.agentId,
            provider: request.provider,
            level: error.level,
            maxLevels: error.maxLevels,
          }),
        );
      }
      throw error;
    }
  });

  return () => {
    removeCreateHook();
    removeOpenHook();
    unsubscribeSettings();
  };
}
