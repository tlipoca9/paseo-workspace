import { defineSettings } from "@getpaseo/plugin";
import type {
  PluginHookPayload,
  PluginHookResult,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

export const subagentGuardSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /**
   * Maximum total agent hierarchy levels including the root agent.
   * Example: 3 = Level 1 (root) -> Level 2 (subagent) -> Level 3 (nested subagent).
   * Level 3 agents cannot spawn Level 4 subagents.
   */
  maxLevels: z.number().int().min(1).max(10).default(3),
  /**
   * Apply a launch wrapper to Paseo-spawned Codex `app-server` processes that passes
   * `--disable multi_agent --disable multi_agent_v2 -c agents.enabled=false`.
   */
  wrapCodex: z.boolean().default(true),
  /**
   * Block native harness browser tools inside Paseo (Antigravity `browser_subagent` /
   * `open_browser_url` / etc., Codex native browser features via launch wrap) and instruct
   * agents to use Paseo's built-in `browser_*` tools for all web/browser operations.
   */
  blockAntigravityBrowserSubagent: z.boolean().default(true),
  /**
   * Append `Agent` and `Task` to Claude Code's `providerOptions.disallowedTools`.
   */
  disableClaudeNativeSubagents: z.boolean().default(true),
  /**
   * Default `thinkingOptionId` automatically applied to spawned subagents when the caller
   * omits `settings.thinkingOptionId` and the target model supports that option.
   * Empty string disables automatic defaulting.
   */
  defaultSubagentThinking: z.string().default("medium"),
});

export type SubagentGuardConfig = z.infer<typeof subagentGuardSettingsSchema>;

export const SUBAGENT_GUARD_DEFAULTS: SubagentGuardConfig = {
  enabled: true,
  maxLevels: 3,
  wrapCodex: true,
  blockAntigravityBrowserSubagent: true,
  disableClaudeNativeSubagents: true,
  defaultSubagentThinking: "medium",
};

export const subagentGuardSettingsDefinition = defineSettings({
  id: "subagent-guard",
  scope: "host",
  version: 1,
  schema: subagentGuardSettingsSchema,
});

export type ParentLabelsLookup = (
  agentId: string,
) => Promise<Readonly<Record<string, unknown>> | null | undefined>;

export function getParentAgentId(
  labels: Readonly<Record<string, unknown>> | null | undefined,
): string | null {
  const raw = labels?.[PARENT_AGENT_ID_LABEL];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Computes 0-based nesting depth for an agent from its `paseo.parent-agent-id` chain:
 * - 0 = root agent (Level 1)
 * - 1 = direct child subagent (Level 2)
 * - 2 = nested grandchild subagent (Level 3)
 * - 3 = 4th-level subagent (Level 4, rejected when maxLevels === 3)
 */
export async function resolveAgentNestingDepth(
  agentId: string,
  labels: Readonly<Record<string, unknown>> | null | undefined,
  lookupParentLabels: ParentLabelsLookup,
  maxHops = 16,
): Promise<number> {
  const visited = new Set<string>([agentId]);
  let currentParentId = getParentAgentId(labels);
  let depth = 0;

  while (currentParentId && depth < maxHops) {
    if (visited.has(currentParentId)) {
      break;
    }
    visited.add(currentParentId);
    depth += 1;

    let parentLabels: Readonly<Record<string, unknown>> | null | undefined;
    try {
      parentLabels = await lookupParentLabels(currentParentId);
    } catch {
      break;
    }
    currentParentId = getParentAgentId(parentLabels);
  }

  return depth;
}

export interface ParentAgentModelSpec {
  provider: string;
  model: string | null;
}

export interface ProviderAllowlistSpec {
  /** Whether the provider is enabled in Paseo. */
  enabled: boolean;
  /** Configured `shownModels` allowlist for this provider (empty denies all non-inherited models). */
  shownModels: readonly string[];
}

export interface SubagentModelPolicyContext {
  parent?: ParentAgentModelSpec | null;
  targetProvider?: ProviderAllowlistSpec | null;
}

export type SubagentModelNotAllowedReason =
  | "provider_disabled"
  | "empty_allowlist"
  | "not_in_allowlist";

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  const normalizedProvider = provider.trim();
  const normalizedModel = typeof model === "string" ? model.trim() : "";
  return normalizedModel ? `${normalizedProvider}/${normalizedModel}` : normalizedProvider;
}

export function normalizeShownModels(
  shownModels: readonly string[] | null | undefined,
): string[] {
  if (!shownModels || shownModels.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of shownModels) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function isModelInShownModels(
  shownModels: readonly string[] | null | undefined,
  modelId: string | null | undefined,
): boolean {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) {
    return false;
  }
  const normalized = normalizeShownModels(shownModels);
  if (normalized.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return normalized.some((entry) => entry === trimmed || entry.toLowerCase() === lower);
}

export function matchesParentModel(
  parent: ParentAgentModelSpec | null | undefined,
  requestedProvider: string,
  requestedModel: string | null | undefined,
): boolean {
  if (!parent) {
    return false;
  }
  const parentProvider = parent.provider.trim();
  const parentModel =
    typeof parent.model === "string" && parent.model.trim().length > 0
      ? parent.model.trim()
      : null;
  const targetProvider = requestedProvider.trim();
  const targetModel =
    typeof requestedModel === "string" && requestedModel.trim().length > 0
      ? requestedModel.trim()
      : null;

  return targetProvider === parentProvider && (parentModel === null || targetModel === parentModel);
}

export class SubagentModelNotAllowedError extends Error {
  readonly reason: SubagentModelNotAllowedReason;
  readonly parentProvider: string | null;
  readonly parentModel: string | null;
  readonly requestedProvider: string;
  readonly requestedModel: string | null;
  readonly allowedModels: readonly string[];

  constructor(params: {
    reason: SubagentModelNotAllowedReason;
    parentProvider: string | null;
    parentModel: string | null;
    requestedProvider: string;
    requestedModel: string | null;
    allowedModels: readonly string[];
  }) {
    const requestedProvider = params.requestedProvider.trim();
    const received = formatProviderModel(requestedProvider, params.requestedModel);
    const hint = params.parentProvider
      ? ` Omit provider to inherit "${formatProviderModel(params.parentProvider, params.parentModel)}", or choose a configured shown model via list_models.`
      : " Choose a configured shown model from an enabled provider via list_models.";
    let detail: string;
    if (params.reason === "provider_disabled") {
      detail = `provider "${requestedProvider}" is disabled in Paseo.`;
    } else if (params.reason === "empty_allowlist") {
      detail = `"${received}" cannot be used because provider "${requestedProvider}" has no configured shownModels allowlist.`;
    } else {
      detail = `"${received}" is not in provider "${requestedProvider}"'s configured shownModels allowlist (${params.allowedModels.join(", ")}).`;
    }
    super(`Subagent model not allowed: ${detail}${hint}`);
    this.name = "SubagentModelNotAllowedError";
    this.reason = params.reason;
    this.parentProvider = params.parentProvider;
    this.parentModel = params.parentModel;
    this.requestedProvider = requestedProvider;
    this.requestedModel = params.requestedModel;
    this.allowedModels = [...params.allowedModels];
  }
}

export class SubagentDepthLimitError extends Error {
  readonly depth: number;
  readonly level: number;
  readonly maxLevels: number;

  constructor(depth: number, maxLevels: number) {
    const level = depth + 1;
    super(
      `Subagent nesting limit reached: attempted level ${level}, maximum allowed is ${maxLevels} levels (including the root agent). Complete the task directly instead of spawning another subagent.`,
    );
    this.name = "SubagentDepthLimitError";
    this.depth = depth;
    this.level = level;
    this.maxLevels = maxLevels;
  }
}

export interface SessionOpenEvaluation {
  result: PluginHookResult<"agent.open.before">;
  appliedCodexWrap: boolean;
  depth: number;
  level: number;
}

export function evaluateSessionOpen(
  request: PluginSessionOpenRequest,
  config: SubagentGuardConfig,
  depth: number,
  codexWrapPath: string | null,
): SessionOpenEvaluation | null {
  if (!config.enabled) {
    return null;
  }

  const parentAgentId = getParentAgentId(request.labels);

  // Never interfere with unparented background helper workers (e.g. observational-memory).
  if (request.background && !parentAgentId) {
    return null;
  }

  const level = depth + 1;

  // Hard cap on new subagent creation (applies even if `background: true` is passed to prevent bypass).
  if (request.reason === "create" && parentAgentId && level > config.maxLevels) {
    throw new SubagentDepthLimitError(depth, config.maxLevels);
  }

  // Only inject interactive guard env and launch wrap on interactive sessions.
  if (request.purpose !== "interactive") {
    return null;
  }

  const nextEnv: Record<string, string> = {
    ...request.env,
    PASEO_SUBAGENT_GUARD: "1",
    PASEO_SUBAGENT_DEPTH: String(depth),
    PASEO_SUBAGENT_LEVEL: String(level),
    PASEO_SUBAGENT_MAX_LEVELS: String(config.maxLevels),
    PASEO_SUBAGENT_PROVIDER: request.provider,
    PASEO_SUBAGENT_GUARD_BLOCK_BROWSER: config.blockAntigravityBrowserSubagent ? "1" : "0",
  };

  const shouldWrapCodex =
    config.wrapCodex && request.provider === "codex" && !request.wrap && Boolean(codexWrapPath);

  const nextResult: PluginHookResult<"agent.open.before"> = {
    ...request,
    env: nextEnv,
    ...(shouldWrapCodex && codexWrapPath ? { wrap: [codexWrapPath] as const } : {}),
  };

  return {
    result: nextResult,
    appliedCodexWrap: shouldWrapCodex,
    depth,
    level,
  };
}

const CLAUDE_NATIVE_SUBAGENT_TOOLS = ["Agent", "Task"] as const;

export interface ThinkingOptionLike {
  readonly id: string;
}

/**
 * Resolves the configured default subagent thinking option against the target model's
 * supported `thinkingOptions`. Returns `null` if disabled or unsupported by the model so
 * agent creation never fails validation on non-thinking or custom models.
 */
export function resolveDefaultSubagentThinkingOption(
  options: readonly ThinkingOptionLike[] | null | undefined,
  preferred: string | null | undefined,
): string | null {
  const target = typeof preferred === "string" ? preferred.trim().toLowerCase() : "";
  if (!target || !options || options.length === 0) {
    return null;
  }
  const match = options.find((opt) => opt.id.trim().toLowerCase() === target);
  return match ? match.id : null;
}

export function evaluateAgentCreate(
  request: PluginHookPayload<"agent.create.before">["request"],
  config: SubagentGuardConfig,
  modelContext?: SubagentModelPolicyContext | null,
  resolvedDefaultThinking?: string | null,
): PluginHookResult<"agent.create.before"> {
  if (!config.enabled) {
    return;
  }

  const parentAgentId = getParentAgentId(request.labels);
  if (parentAgentId && modelContext) {
    const parent = modelContext.parent ?? null;
    const requestedProvider = request.config.provider.trim();
    const requestedModel =
      typeof request.config.model === "string" && request.config.model.trim().length > 0
        ? request.config.model.trim()
        : null;

    if (!matchesParentModel(parent, requestedProvider, requestedModel)) {
      const targetProvider = modelContext.targetProvider ?? null;
      const parentProvider = parent ? parent.provider.trim() : null;
      const parentModel =
        parent && typeof parent.model === "string" && parent.model.trim().length > 0
          ? parent.model.trim()
          : null;

      if (targetProvider && !targetProvider.enabled) {
        throw new SubagentModelNotAllowedError({
          reason: "provider_disabled",
          parentProvider,
          parentModel,
          requestedProvider,
          requestedModel,
          allowedModels: [],
        });
      }

      const allowedModels = normalizeShownModels(targetProvider?.shownModels);
      if (allowedModels.length === 0) {
        throw new SubagentModelNotAllowedError({
          reason: "empty_allowlist",
          parentProvider,
          parentModel,
          requestedProvider,
          requestedModel,
          allowedModels,
        });
      }

      if (!requestedModel || !isModelInShownModels(allowedModels, requestedModel)) {
        throw new SubagentModelNotAllowedError({
          reason: "not_in_allowlist",
          parentProvider,
          parentModel,
          requestedProvider,
          requestedModel,
          allowedModels,
        });
      }
    }
  }

  let nextConfig = request.config;
  let mutated = false;

  const hasExplicitThinking =
    typeof request.config.thinkingOptionId === "string" &&
    request.config.thinkingOptionId.trim().length > 0;
  const fallbackThinking =
    typeof resolvedDefaultThinking === "string" && resolvedDefaultThinking.trim().length > 0
      ? resolvedDefaultThinking.trim()
      : null;

  if (parentAgentId && !hasExplicitThinking && fallbackThinking) {
    nextConfig = {
      ...nextConfig,
      thinkingOptionId: fallbackThinking,
    };
    mutated = true;
  }

  if (config.disableClaudeNativeSubagents && nextConfig.provider === "claude") {
    const existingOptions =
      nextConfig.providerOptions && typeof nextConfig.providerOptions === "object"
        ? (nextConfig.providerOptions as Record<string, unknown>)
        : {};
    const existingDisallowed = Array.isArray(existingOptions.disallowedTools)
      ? existingOptions.disallowedTools.filter((item): item is string => typeof item === "string")
      : [];

    const mergedDisallowed = [...existingDisallowed];
    for (const tool of CLAUDE_NATIVE_SUBAGENT_TOOLS) {
      if (!mergedDisallowed.includes(tool)) {
        mergedDisallowed.push(tool);
      }
    }

    nextConfig = {
      ...nextConfig,
      providerOptions: {
        ...existingOptions,
        disallowedTools: mergedDisallowed,
      },
    };
    mutated = true;
  }

  if (!mutated) {
    return;
  }

  return {
    ...request,
    config: nextConfig,
  };
}
