import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createProviderModelCache } from "@paseo-ws/kit/server";
import { ensureCodexNoSubagentWrapScript } from "./server/codex-wrap.ts";
import {
  SUBAGENT_GUARD_DEFAULTS, SubagentDepthLimitError, SubagentModelNotAllowedError,
  evaluateAgentCreate, evaluateSessionOpen, getParentAgentId, isModelInShownModels,
  matchesParentModel, nonBlank, normalizeShownModels, resolveAgentNestingDepth,
  resolveDefaultSubagentThinkingOption, subagentGuardSettingsDefinition,
  type ProviderAllowlistSpec, type ThinkingOptionLike,
} from "./server/policy.ts";

interface Model {
  id: string;
  isDefault?: boolean;
  thinkingOptions?: readonly ThinkingOptionLike[];
}

function findModel(models: readonly Model[], id: string | null) {
  if (id) return models.find(model => model.id.toLowerCase() === id.toLowerCase());
  return models.find(model => model.isDefault) ?? (models.length === 1 ? models[0] : undefined);
}

async function allowlist(paseo: PaseoApi, provider: string, cwd?: string): Promise<ProviderAllowlistSpec> {
  const snapshot = await paseo.providers.snapshot(cwd ? { cwd } : undefined).catch(() => null);
  const entry = snapshot?.entries?.find(item => item.provider === provider);
  const fallback = entry ? null : await paseo.config.get().catch(() => null);
  const configured = fallback?.config?.providers?.[provider];
  return {
    enabled: entry ? entry.enabled : configured?.enabled !== false,
    shownModels: normalizeShownModels((entry ?? configured)?.shownModels),
  };
}

function audit(level: "log" | "warn" | "error", event: string, details: object) {
  console[level](JSON.stringify({ event: `subagent_guard.${event}`, ...details }));
}

export default function contribute(server: PluginServerContext) {
  let config = SUBAGENT_GUARD_DEFAULTS;
  let models: ReturnType<typeof createProviderModelCache<Model>> | undefined;
  let codexWrapPath: string | null = null;
  function prepareWrapper() {
    try {
      codexWrapPath = ensureCodexNoSubagentWrapScript();
    } catch (error) {
      audit("error", "codex_wrap_prepare_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  prepareWrapper();

  const settings = server.registerSettings(subagentGuardSettingsDefinition);
  const apply = (state: { status: string; values?: typeof config }) => {
    config = state.status === "ready" && state.values ? state.values : SUBAGENT_GUARD_DEFAULTS;
  };
  void settings.read().then(apply).catch(() => {});
  const unsubscribe = settings.subscribe(apply);

  const removeCreate = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    if (!config.enabled) return;
    const parentAgentId = getParentAgentId(request.labels);
    if (!parentAgentId) return evaluateAgentCreate(request, config);

    const ref = paseo.agents.ref(parentAgentId);
    const refreshed = await ref.refresh().catch(() => null);
    const parent = refreshed?.agent ?? ref.current();
    const { provider, cwd, thinkingOptionId } = request.config;
    const model = nonBlank(request.config.model);
    const inherited = matchesParentModel(parent, provider, model);
    const targetProvider = inherited ? null : await allowlist(paseo, provider.trim(), cwd);
    const permitted = inherited ||
      (targetProvider?.enabled && isModelInShownModels(targetProvider.shownModels, model));

    let thinking: string | null = null;
    const preferred = config.defaultSubagentThinking.trim();
    if (permitted && !nonBlank(thinkingOptionId) && preferred) {
      models ??= createProviderModelCache<Model>(paseo.providers);
      const target = model ?? (parent?.provider.trim() === provider.trim() ? parent.model : null);
      let match = findModel(await models.get(provider), target);
      if (!match && target) match = findModel(await models.get(provider, true), target);
      thinking = resolveDefaultSubagentThinkingOption(match?.thinkingOptions, preferred);
    }

    try {
      const result = evaluateAgentCreate(request, config, { parent, targetProvider }, thinking);
      if (!nonBlank(thinkingOptionId) && result?.config.thinkingOptionId) {
        audit("log", "default_thinking_applied", {
          parentAgentId, provider, model: result.config.model ?? null,
          thinkingOptionId: result.config.thinkingOptionId,
        });
      }
      return result;
    } catch (error) {
      if (error instanceof SubagentModelNotAllowedError) {
        const { reason, parentProvider, parentModel, requestedProvider, requestedModel, allowedModels } = error;
        audit("warn", "model_not_allowed_blocked", {
          parentAgentId, reason, parentProvider, parentModel, requestedProvider, requestedModel, allowedModels,
        });
      }
      throw error;
    }
  });

  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (!config.enabled) return;
    const { agentId, provider, reason } = request;
    const depth = await resolveAgentNestingDepth(agentId, request.labels, async id => {
      const ref = paseo.agents.ref(id);
      const current = ref.current();
      return current ? current.labels : (await ref.refresh())?.agent.labels;
    }, config.maxLevels + 2);

    if (config.wrapCodex && provider === "codex") prepareWrapper();
    try {
      const evaluated = evaluateSessionOpen(request, config, depth, codexWrapPath);
      if (!evaluated) return;
      const { appliedCodexWrap, level } = evaluated;
      if (appliedCodexWrap || reason === "create") {
        audit("log", "session_open", {
          agentId, provider, reason, level, maxLevels: config.maxLevels, appliedCodexWrap,
        });
      }
      return evaluated.result;
    } catch (error) {
      if (error instanceof SubagentDepthLimitError) {
        audit("warn", "depth_limit_blocked", {
          agentId, provider, level: error.level, maxLevels: error.maxLevels,
        });
      }
      throw error;
    }
  });

  return () => {
    removeCreate();
    removeOpen();
    unsubscribe();
  };
}
