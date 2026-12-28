import type {
  PluginHookContext,
  PluginHookPayload,
  PluginHookResult,
  PluginServerPaseoApi,
} from "@getpaseo/plugin/server";
import {
  BOARD_TOPIC_ID_KEY,
  type BoardSettings,
  type BoardTopic,
  type SubagentModelProfile,
} from "../shared/contracts.ts";
import { findTopicByWorkspaceId, type BoardStore } from "./board-store.ts";
import {
  isModelInShownModels,
  normalizeShownModels,
  type ProviderAgentMode,
  type ProviderAllowlistSpec,
  type ProviderModelService,
} from "./provider-models.ts";

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
export const MAX_ANCESTOR_HOPS = 16;

export type ModeTier = "planning" | "safe" | "moderate" | "dangerous";

export const MODE_TIER_RANK: Readonly<Record<ModeTier, number>> = {
  planning: 1,
  safe: 2,
  moderate: 3,
  dangerous: 4,
};

const PLANNING_MODE_IDS = new Set(["plan", "read-only", "readonly"]);
const SAFE_MODE_IDS = new Set(["default", "ask"]);
const MODERATE_MODE_IDS = new Set([
  "accept-edits",
  "acceptedits",
  "auto",
  "auto-review",
  "build",
  "write",
]);

export type SubagentRoutingErrorCode =
  | "provider_disabled"
  | "empty_allowlist"
  | "not_in_allowlist"
  | "unsafe_cross_provider_mode";

export class SubagentRoutingError extends Error {
  readonly code: SubagentRoutingErrorCode;
  readonly source: string;
  readonly provider: string;
  readonly model: string;
  readonly allowedModels: readonly string[];
  readonly parentModeId: string | null;

  constructor(params: {
    code: SubagentRoutingErrorCode;
    source: string;
    provider: string;
    model: string;
    allowedModels?: readonly string[];
    parentModeId?: string | null;
    message?: string;
  }) {
    const target = `${params.provider.trim()}/${params.model.trim()}`;
    const allowedModels = [...(params.allowedModels ?? [])];
    let message = params.message;
    if (!message) {
      if (params.code === "provider_disabled") {
        message =
          `${params.source}配置的 Subagent 模型「${target}」无法使用（provider_disabled）：Provider「${params.provider.trim()}」在 Paseo 中未启用。` +
          "请在 Paseo 设置中启用该 Provider，或在主题详情 / Board & Bot 设置中更换 Subagent 模型。";
      } else if (params.code === "empty_allowlist") {
        message =
          `${params.source}配置的 Subagent 模型「${target}」无法使用（empty_allowlist）：Provider「${params.provider.trim()}」未配置 shownModels 白名单。` +
          "请在 Paseo 设置中为该 Provider 配置 shownModels，或在主题详情 / Board & Bot 设置中更换 Subagent 模型。";
      } else if (params.code === "not_in_allowlist") {
        message =
          `${params.source}配置的 Subagent 模型「${target}」无法使用（not_in_allowlist）：该模型不在 Provider「${params.provider.trim()}」的 shownModels 白名单（${allowedModels.join(", ")}）中。` +
          "请在 Paseo 设置中将其加入 shownModels，或在主题详情 / Board & Bot 设置中改选白名单内的模型。";
      } else {
        message =
          `无法将受限模式 '${params.parentModeId ?? "default"}' 安全地跨 Provider 路由到 '${params.provider.trim()}'` +
          `（来源：${params.source}，目标模型：${target}）；请使用同 Provider Subagent 或调整父会话模式。`;
      }
    }
    super(message);
    this.name = "SubagentRoutingError";
    this.code = params.code;
    this.source = params.source;
    this.provider = params.provider.trim();
    this.model = params.model.trim();
    this.allowedModels = allowedModels;
    this.parentModeId = params.parentModeId ?? null;
  }
}

export interface ParentAgentInfo {
  id?: string;
  provider: string;
  model: string | null;
  currentModeId: string | null;
}

export interface CrossProviderModeMappingInput {
  parentModeId: string | null | undefined;
  parentModes: readonly ProviderAgentMode[];
  targetProvider: string;
  targetModes: readonly ProviderAgentMode[];
  source?: string;
  targetModel?: string;
}

export interface CrossProviderModeMappingResult {
  modeId: string | undefined;
  parentTier: ModeTier;
  targetTier: ModeTier | null;
}

export interface SubagentRewriteInput {
  request: PluginHookPayload<"agent.create.before">["request"];
  matchedTopic: Pick<BoardTopic, "id" | "title" | "subagentModel"> | null;
  globalPolicy: SubagentModelProfile | null;
  parent: ParentAgentInfo | null;
  targetAllowlist?: ProviderAllowlistSpec | null;
  sourceModes?: readonly ProviderAgentMode[];
  parentModes?: readonly ProviderAgentMode[];
  targetModes?: readonly ProviderAgentMode[];
}

export type AgentCreateBeforeHookHandler = (
  payload: PluginHookPayload<"agent.create.before">,
  context: PluginHookContext,
) => Promise<PluginHookResult<"agent.create.before">>;

export interface SubagentRoutingDependencies {
  store: Pick<BoardStore, "getState">;
  getSettings: () => BoardSettings;
  getModelService: (
    paseo: PluginServerPaseoApi,
  ) => Pick<ProviderModelService, "getProviderAllowlist" | "listModes">;
}

function nonBlank(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function getParentAgentId(labels?: Readonly<Record<string, unknown>> | null): string | null {
  return nonBlank(labels?.[PARENT_AGENT_ID_LABEL]);
}

export function matchesParentModel(
  parent: Pick<ParentAgentInfo, "provider" | "model"> | null | undefined,
  provider: string,
  model: string | null | undefined,
): boolean {
  if (!parent || parent.provider.trim() !== provider.trim()) return false;
  const inherited = nonBlank(parent.model);
  return inherited === null || inherited === nonBlank(model);
}

function matchesExactParentModel(
  parent: Pick<ParentAgentInfo, "provider" | "model"> | null | undefined,
  provider: string,
  model: string | null | undefined,
): boolean {
  if (!parent || parent.provider.trim() !== provider.trim()) return false;
  const inherited = nonBlank(parent.model);
  const requested = nonBlank(model);
  return inherited !== null && inherited === requested;
}

export function isExplicitProviderSelection(
  request: PluginHookPayload<"agent.create.before">["request"],
  parent: Pick<ParentAgentInfo, "provider" | "model"> | null | undefined,
): boolean {
  if (typeof request.providerExplicit === "boolean") {
    return request.providerExplicit;
  }
  return !matchesParentModel(parent, request.config.provider, request.config.model);
}

export function classifyModeTier(
  mode: Pick<ProviderAgentMode, "id" | "colorTier"> | null | undefined,
): ModeTier | null {
  if (!mode) return null;
  const colorTier = nonBlank(mode.colorTier)?.toLowerCase();
  if (colorTier) {
    if (
      colorTier === "dangerous" ||
      colorTier === "planning" ||
      colorTier === "safe" ||
      colorTier === "moderate"
    ) {
      return colorTier;
    }
    return null;
  }

  const id = nonBlank(mode.id)?.toLowerCase();
  if (!id) return null;
  if (PLANNING_MODE_IDS.has(id) || id.endsWith("#plan")) return "planning";
  if (SAFE_MODE_IDS.has(id)) return "safe";
  if (MODERATE_MODE_IDS.has(id) || id.endsWith("#agent")) return "moderate";
  return null;
}

function findModeById(
  modes: readonly ProviderAgentMode[],
  modeId: string,
): ProviderAgentMode | undefined {
  const exact = modes.find(mode => mode.id === modeId);
  if (exact) return exact;
  const normalized = modeId.trim().toLowerCase();
  return modes.find(mode => mode.id.trim().toLowerCase() === normalized);
}

function resolveModeTierFromCatalog(
  modeId: string | null,
  modes: readonly ProviderAgentMode[],
): ModeTier | null {
  if (!modeId) return "moderate";
  const matched = findModeById(modes, modeId);
  return classifyModeTier(matched ?? { id: modeId });
}

export function mapCrossProviderMode(
  input: CrossProviderModeMappingInput,
): CrossProviderModeMappingResult {
  const normalizedParentModeId = nonBlank(input.parentModeId);
  const parentTier = resolveModeTierFromCatalog(normalizedParentModeId, input.parentModes);
  const targetProvider = input.targetProvider.trim();
  const source = input.source ?? "Board & Bot 设置";
  const targetModel = input.targetModel ?? "";

  if (!parentTier) {
    throw new SubagentRoutingError({
      code: "unsafe_cross_provider_mode",
      source,
      provider: targetProvider,
      model: targetModel,
      parentModeId: normalizedParentModeId,
    });
  }

  const parentRank = MODE_TIER_RANK[parentTier];
  if (parentRank === MODE_TIER_RANK.dangerous) {
    const dangerousTarget = input.targetModes.find(mode => classifyModeTier(mode) === "dangerous");
    return {
      modeId: dangerousTarget?.id,
      parentTier: "dangerous",
      targetTier: dangerousTarget ? "dangerous" : null,
    };
  }

  let bestMode: ProviderAgentMode | null = null;
  let bestTier: ModeTier | null = null;
  let bestRank = 0;

  for (const mode of input.targetModes) {
    const tier = classifyModeTier(mode);
    if (!tier) continue;
    const rank = MODE_TIER_RANK[tier];
    if (rank <= parentRank && rank > bestRank) {
      bestMode = mode;
      bestTier = tier;
      bestRank = rank;
    }
  }

  if (!bestMode || !bestTier) {
    throw new SubagentRoutingError({
      code: "unsafe_cross_provider_mode",
      source,
      provider: targetProvider,
      model: targetModel,
      parentModeId: normalizedParentModeId,
    });
  }

  return {
    modeId: bestMode.id,
    parentTier,
    targetTier: bestTier,
  };
}

function validateTargetAllowlist(params: {
  parent: ParentAgentInfo | null;
  targetAllowlist: ProviderAllowlistSpec | null | undefined;
  provider: string;
  model: string;
  source: string;
}) {
  if (matchesExactParentModel(params.parent, params.provider, params.model)) return;
  const allowlist = params.targetAllowlist;
  if (!allowlist || !allowlist.enabled) {
    throw new SubagentRoutingError({
      code: "provider_disabled",
      source: params.source,
      provider: params.provider,
      model: params.model,
    });
  }
  const shownModels = normalizeShownModels(allowlist.shownModels);
  if (shownModels.length === 0) {
    throw new SubagentRoutingError({
      code: "empty_allowlist",
      source: params.source,
      provider: params.provider,
      model: params.model,
    });
  }
  if (!isModelInShownModels(shownModels, params.model)) {
    throw new SubagentRoutingError({
      code: "not_in_allowlist",
      source: params.source,
      provider: params.provider,
      model: params.model,
      allowedModels: shownModels,
    });
  }
}

function resolveEffectiveSourceMode(params: {
  requestModeId: string | null;
  parentModeId: string | null;
  sourceModes: readonly ProviderAgentMode[];
  parentModes: readonly ProviderAgentMode[];
  targetProvider: string;
  targetModel: string;
  source: string;
}): { modeId: string | null; modes: readonly ProviderAgentMode[] } {
  const { requestModeId, parentModeId, sourceModes, parentModes } = params;
  if (!requestModeId) {
    return { modeId: parentModeId, modes: parentModes };
  }
  const reqTier = resolveModeTierFromCatalog(requestModeId, sourceModes);
  if (!reqTier) {
    throw new SubagentRoutingError({
      code: "unsafe_cross_provider_mode",
      source: params.source,
      provider: params.targetProvider,
      model: params.targetModel,
      parentModeId: requestModeId,
    });
  }
  const parentTier = resolveModeTierFromCatalog(parentModeId, parentModes);
  if (!parentTier) {
    throw new SubagentRoutingError({
      code: "unsafe_cross_provider_mode",
      source: params.source,
      provider: params.targetProvider,
      model: params.targetModel,
      parentModeId,
    });
  }
  return MODE_TIER_RANK[reqTier] <= MODE_TIER_RANK[parentTier]
    ? { modeId: requestModeId, modes: sourceModes }
    : { modeId: parentModeId, modes: parentModes };
}

export function resolveSubagentRewrite(
  input: SubagentRewriteInput,
): PluginHookResult<"agent.create.before"> {
  const { request, matchedTopic, globalPolicy, parent } = input;
  const existingTopicId = nonBlank(request.metadata?.[BOARD_TOPIC_ID_KEY]);
  const metadataChanged = matchedTopic !== null && existingTopicId !== matchedTopic.id;
  const nextMetadata = matchedTopic
    ? { ...(request.metadata ?? {}), [BOARD_TOPIC_ID_KEY]: matchedTopic.id }
    : request.metadata;

  const metadataOnly = (): PluginHookResult<"agent.create.before"> =>
    metadataChanged ? { ...request, metadata: nextMetadata } : undefined;

  const policy = matchedTopic?.subagentModel ?? globalPolicy ?? null;
  const source = matchedTopic?.subagentModel
    ? `主题「${matchedTopic.title}」`
    : "Board & Bot 全局设置";

  if (!policy) return metadataOnly();

  if (policy.mode === "default" && isExplicitProviderSelection(request, parent)) {
    return metadataOnly();
  }

  const targetProvider = policy.provider.trim();
  const targetModel = policy.model.trim();
  validateTargetAllowlist({
    parent,
    targetAllowlist: input.targetAllowlist,
    provider: targetProvider,
    model: targetModel,
    source,
  });

  const incomingProvider = request.config.provider.trim();
  const providerChanged = targetProvider !== incomingProvider;
  const policyThinking = nonBlank(policy.thinkingOptionId);

  if (!providerChanged) {
    const nextThinking = policyThinking ?? nonBlank(request.config.thinkingOptionId) ?? undefined;
    const nextConfig = {
      ...request.config,
      provider: targetProvider,
      model: targetModel,
    };
    if (nextThinking !== undefined) {
      nextConfig.thinkingOptionId = nextThinking;
    } else {
      delete nextConfig.thinkingOptionId;
    }
    const configUnchanged =
      request.config.provider === nextConfig.provider &&
      request.config.model === nextConfig.model &&
      request.config.thinkingOptionId === nextConfig.thinkingOptionId;
    if (configUnchanged) return metadataOnly();
    return {
      ...request,
      config: nextConfig,
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
    };
  }

  if (!parent) {
    throw new SubagentRoutingError({
      code: "unsafe_cross_provider_mode",
      source,
      provider: targetProvider,
      model: targetModel,
      parentModeId: nonBlank(request.config.modeId),
      message:
        `无法获取父会话信息以校验权限上限，已阻止跨 Provider 路由到 '${targetProvider}'` +
        `（来源：${source}，目标模型：${targetProvider}/${targetModel}）；请使用同 Provider Subagent 或检查父会话状态。`,
    });
  }

  const parentModes = input.parentModes ?? input.sourceModes ?? [];
  const sourceModes = input.sourceModes ?? parentModes;
  const effectiveSource = resolveEffectiveSourceMode({
    requestModeId: nonBlank(request.config.modeId),
    parentModeId: nonBlank(parent?.currentModeId),
    sourceModes,
    parentModes,
    targetProvider,
    targetModel,
    source,
  });

  const mappedMode = mapCrossProviderMode({
    parentModeId: effectiveSource.modeId,
    parentModes: effectiveSource.modes,
    targetProvider,
    targetModes: input.targetModes ?? [],
    source,
    targetModel,
  });

  const {
    providerOptions: _strippedProviderOptions,
    featureValues: _strippedFeatureValues,
    modeId: _strippedModeId,
    thinkingOptionId: _strippedThinking,
    ...preservedConfig
  } = request.config;

  const nextConfig: PluginHookPayload<"agent.create.before">["request"]["config"] = {
    ...preservedConfig,
    provider: targetProvider,
    model: targetModel,
    ...(mappedMode.modeId !== undefined ? { modeId: mappedMode.modeId } : {}),
    ...(policyThinking !== null ? { thinkingOptionId: policyThinking } : {}),
  };

  return {
    ...request,
    config: nextConfig,
    ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
  };
}

export function createSubagentRoutingHook(
  deps: SubagentRoutingDependencies,
): AgentCreateBeforeHookHandler {
  return async ({ request }, { paseo }) => {
    const parentAgentId = getParentAgentId(request.labels);
    if (!parentAgentId) return undefined;

    const state = deps.store.getState();
    const visited = new Set<string>();
    let currentId: string | null = parentAgentId;
    let directParent: Awaited<ReturnType<ReturnType<PluginServerPaseoApi["agents"]["ref"]>["current"]>> = null;
    let matchedTopic: BoardTopic | null = null;
    let hops = 0;

    const loadAgent = async (agentId: string) => {
      const ref = paseo.agents.ref(agentId);
      const current = ref.current();
      if (current) return current;
      const refreshed = await ref.refresh().catch(() => null);
      return refreshed?.agent ?? null;
    };

    while (currentId && hops < MAX_ANCESTOR_HOPS && !visited.has(currentId)) {
      visited.add(currentId);
      hops++;
      const agent = await loadAgent(currentId);
      if (!agent) break;
      if (hops === 1) directParent = agent;

      const metaTopicId = nonBlank(agent.metadata?.[BOARD_TOPIC_ID_KEY]);
      if (metaTopicId) {
        const byMeta = state.topics.find(topic => topic.id === metaTopicId && !topic.archived);
        if (byMeta) {
          matchedTopic = byMeta;
          break;
        }
      }

      const workspaceId = nonBlank(agent.workspaceId);
      if (workspaceId) {
        const byWorkspace = findTopicByWorkspaceId(state, workspaceId);
        if (byWorkspace) {
          matchedTopic = byWorkspace;
          break;
        }
      }

      currentId = getParentAgentId(agent.labels);
    }

    if (!matchedTopic && nonBlank(request.workspaceId)) {
      matchedTopic = findTopicByWorkspaceId(state, request.workspaceId!) ?? null;
    }

    const globalPolicy = deps.getSettings().defaultSubagentModel ?? null;
    const policy = matchedTopic?.subagentModel ?? globalPolicy;
    const parentInfo: ParentAgentInfo | null = directParent
      ? {
          id: directParent.id,
          provider: directParent.provider,
          model: nonBlank(directParent.model),
          currentModeId: nonBlank(directParent.currentModeId),
        }
      : null;

    if (!policy) {
      return resolveSubagentRewrite({
        request,
        matchedTopic,
        globalPolicy,
        parent: parentInfo,
      });
    }

    if (policy.mode === "default" && isExplicitProviderSelection(request, parentInfo)) {
      return resolveSubagentRewrite({
        request,
        matchedTopic,
        globalPolicy,
        parent: parentInfo,
      });
    }

    const modelService = deps.getModelService(paseo);
    const targetProvider = policy.provider.trim();
    const targetModel = policy.model.trim();
    const targetInherited = matchesExactParentModel(parentInfo, targetProvider, targetModel);
    const targetAllowlist = targetInherited
      ? null
      : await modelService.getProviderAllowlist(targetProvider, request.config.cwd);

    const incomingProvider = request.config.provider.trim();
    const providerChanged = targetProvider !== incomingProvider;
    const allowlistValid =
      targetInherited ||
      (!!targetAllowlist?.enabled &&
        isModelInShownModels(normalizeShownModels(targetAllowlist.shownModels), targetModel));

    let targetModes: readonly ProviderAgentMode[] = [];
    let sourceModes: readonly ProviderAgentMode[] = [];
    let parentModes: readonly ProviderAgentMode[] = [];

    if (providerChanged && allowlistValid && parentInfo) {
      const parentProvider = parentInfo.provider.trim();
      const modeProviders = new Set<string>([targetProvider, incomingProvider, parentProvider]);

      const loadedModes = new Map<string, readonly ProviderAgentMode[]>();
      await Promise.all(
        [...modeProviders].map(async provider => {
          const modes = await modelService.listModes(provider, request.config.cwd);
          loadedModes.set(provider, modes);
        }),
      );

      targetModes = loadedModes.get(targetProvider) ?? [];
      sourceModes = loadedModes.get(incomingProvider) ?? [];
      const resolvedParentModes = parentProvider ? (loadedModes.get(parentProvider) ?? []) : [];
      parentModes =
        resolvedParentModes.length > 0
          ? resolvedParentModes
          : (directParent?.availableModes ?? []);
    }

    return resolveSubagentRewrite({
      request,
      matchedTopic,
      globalPolicy,
      parent: parentInfo,
      targetAllowlist,
      sourceModes,
      parentModes,
      targetModes,
    });
  };
}
