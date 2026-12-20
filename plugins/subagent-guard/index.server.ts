import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ensureCodexNoSubagentWrapScript } from "./server/codex-wrap";
import {
  SUBAGENT_GUARD_DEFAULTS,
  SubagentDepthLimitError,
  SubagentModelMismatchError,
  evaluateAgentCreate,
  evaluateSessionOpen,
  getParentAgentId,
  resolveAgentNestingDepth,
  resolveDefaultSubagentThinkingOption,
  subagentGuardSettingsDefinition,
  type ParentAgentModelSpec,
  type SubagentGuardConfig,
  type ThinkingOptionLike,
} from "./server/policy";

interface CachedProviderModel {
  id: string;
  isDefault?: boolean;
  thinkingOptions?: readonly ThinkingOptionLike[];
}

const PROVIDER_MODELS_TTL_MS = 60_000;

export default function contribute(server: PluginServerContext) {
  let config: SubagentGuardConfig = SUBAGENT_GUARD_DEFAULTS;
  let codexWrapPath: string | null = null;
  const providerModelsCache = new Map<
    string,
    { fetchedAt: number; models: readonly CachedProviderModel[] }
  >();

  const loadProviderModels = async (
    paseo: { providers: { listModels(provider: string): Promise<{ models?: readonly CachedProviderModel[] }> } },
    provider: string,
    forceRefresh = false,
  ): Promise<readonly CachedProviderModel[]> => {
    const cached = providerModelsCache.get(provider);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < PROVIDER_MODELS_TTL_MS) {
      return cached.models;
    }
    try {
      const res = await paseo.providers.listModels(provider);
      const models = Array.isArray(res?.models) ? res.models : [];
      providerModelsCache.set(provider, { fetchedAt: Date.now(), models });
      return models;
    } catch {
      return cached?.models ?? [];
    }
  };

  const findModel = (
    models: readonly CachedProviderModel[],
    modelId: string | null,
  ): CachedProviderModel | undefined => {
    if (modelId) {
      const lower = modelId.toLowerCase();
      return models.find((m) => m.id === modelId || m.id.toLowerCase() === lower);
    }
    return models.find((m) => m.isDefault) ?? (models.length === 1 ? models[0] : undefined);
  };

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

  const removeCreateHook = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    if (!config.enabled) {
      return;
    }

    const parentAgentId = getParentAgentId(request.labels);
    let parentModelSpec: ParentAgentModelSpec | null = null;
    if (parentAgentId) {
      const ref = paseo.agents.ref(parentAgentId);
      const refreshed = await ref.refresh().catch(() => null);
      const parent = refreshed?.agent ?? ref.current();
      if (parent) {
        parentModelSpec = {
          provider: parent.provider,
          model: parent.model,
        };
      }
    }

    let resolvedDefaultThinking: string | null = null;
    const hasExplicitThinking =
      typeof request.config.thinkingOptionId === "string" &&
      request.config.thinkingOptionId.trim().length > 0;
    const preferredThinking = config.defaultSubagentThinking.trim();
    if (parentAgentId && !hasExplicitThinking && preferredThinking) {
      const targetModel =
        typeof request.config.model === "string" && request.config.model.trim().length > 0
          ? request.config.model.trim()
          : (parentModelSpec?.model ?? null);
      let models = await loadProviderModels(paseo, request.config.provider);
      let matchedModel = findModel(models, targetModel);
      if (!matchedModel && targetModel) {
        models = await loadProviderModels(paseo, request.config.provider, true);
        matchedModel = findModel(models, targetModel);
      }
      resolvedDefaultThinking = resolveDefaultSubagentThinkingOption(
        matchedModel?.thinkingOptions,
        preferredThinking,
      );
    }

    try {
      const evaluated = evaluateAgentCreate(
        request,
        config,
        parentModelSpec,
        resolvedDefaultThinking,
      );
      if (parentAgentId && !hasExplicitThinking && evaluated?.config.thinkingOptionId) {
        console.log(
          JSON.stringify({
            event: "subagent_guard.default_thinking_applied",
            parentAgentId,
            provider: evaluated.config.provider,
            model: evaluated.config.model ?? null,
            thinkingOptionId: evaluated.config.thinkingOptionId,
          }),
        );
      }
      return evaluated;
    } catch (error) {
      if (error instanceof SubagentModelMismatchError) {
        console.warn(
          JSON.stringify({
            event: "subagent_guard.model_mismatch_blocked",
            parentAgentId,
            parentProvider: error.parentProvider,
            parentModel: error.parentModel,
            requestedProvider: error.requestedProvider,
            requestedModel: error.requestedModel,
          }),
        );
      }
      throw error;
    }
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
