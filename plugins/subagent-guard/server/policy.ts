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
  maxLevels: z.number().int().min(1).max(10).default(3),
  wrapCodex: z.boolean().default(true),
  blockAntigravityBrowserSubagent: z.boolean().default(true),
  disableClaudeNativeSubagents: z.boolean().default(true),
  defaultSubagentThinking: z.string().default("medium"),
});

export type SubagentGuardConfig = z.infer<typeof subagentGuardSettingsSchema>;

export const SUBAGENT_GUARD_DEFAULTS = subagentGuardSettingsSchema.parse({});

export const subagentGuardSettingsDefinition = defineSettings({
  id: "subagent-guard",
  scope: "host",
  version: 1,
  schema: subagentGuardSettingsSchema,
});

type Labels = Readonly<Record<string, unknown>> | null | undefined;
export type ParentLabelsLookup = (agentId: string) => Promise<Labels>;

export function nonBlank(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function getParentAgentId(labels: Labels): string | null {
  return nonBlank(labels?.[PARENT_AGENT_ID_LABEL]);
}

// Depth counts edges from the root. Missing ancestors still count as a hop.
export async function resolveAgentNestingDepth(
  agentId: string, labels: Labels, lookupParentLabels: ParentLabelsLookup, maxHops = 16,
): Promise<number> {
  const visited = new Set([agentId]);
  let parent = getParentAgentId(labels);
  let depth = 0;
  while (parent && depth < maxHops && !visited.has(parent)) {
    visited.add(parent);
    depth++;
    try {
      parent = getParentAgentId(await lookupParentLabels(parent));
    } catch {
      break;
    }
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

export function normalizeShownModels(models?: readonly string[] | null): string[] {
  return [...new Set(models?.map(model => model.trim()).filter(Boolean))];
}

export function isModelInShownModels(
  models: readonly string[] | null | undefined, modelId: string | null | undefined,
): boolean {
  const id = nonBlank(modelId)?.toLowerCase();
  return !!id && !!models?.some(model => model.trim().toLowerCase() === id);
}

export function matchesParentModel(
  parent: ParentAgentModelSpec | null | undefined,
  provider: string,
  model: string | null | undefined,
): boolean {
  if (!parent || parent.provider.trim() !== provider.trim()) return false;
  const inherited = nonBlank(parent.model);
  return inherited === null || inherited === nonBlank(model);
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
  const parent = getParentAgentId(request.labels);
  if (!config.enabled || (request.background && !parent)) return null;
  const level = depth + 1;
  // Apply the creation cap before skipping non-interactive and background work.
  if (request.reason === "create" && parent && level > config.maxLevels) {
    throw new SubagentDepthLimitError(depth, config.maxLevels);
  }
  if (request.purpose !== "interactive") return null;

  const env = {
    ...request.env,
    PASEO_SUBAGENT_GUARD: "1",
    PASEO_SUBAGENT_DEPTH: String(depth),
    PASEO_SUBAGENT_LEVEL: String(level),
    PASEO_SUBAGENT_MAX_LEVELS: String(config.maxLevels),
    PASEO_SUBAGENT_PROVIDER: request.provider,
    PASEO_SUBAGENT_GUARD_BLOCK_BROWSER: config.blockAntigravityBrowserSubagent ? "1" : "0",
  };
  const wrap = config.wrapCodex && request.provider === "codex" && !request.wrap && codexWrapPath;
  return {
    result: { ...request, env, ...(wrap ? { wrap: [wrap] as const } : {}) },
    appliedCodexWrap: !!wrap,
    depth,
    level,
  };
}

export interface ThinkingOptionLike {
  readonly id: string;
}

export function resolveDefaultSubagentThinkingOption(
  options: readonly ThinkingOptionLike[] | null | undefined,
  preferred: string | null | undefined,
): string | null {
  const target = nonBlank(preferred)?.toLowerCase();
  if (!target) return null;
  return options?.find(opt => opt.id.trim().toLowerCase() === target)?.id ?? null;
}

function validateModel(
  { parent, targetProvider }: SubagentModelPolicyContext,
  provider: string, model?: string | null,
) {
  if (matchesParentModel(parent, provider, model)) return;
  const disabled = targetProvider && !targetProvider.enabled;
  const allowedModels = disabled ? [] : normalizeShownModels(targetProvider?.shownModels);
  if (isModelInShownModels(allowedModels, model)) return;

  throw new SubagentModelNotAllowedError({
    reason: disabled ? "provider_disabled" : allowedModels.length ? "not_in_allowlist" : "empty_allowlist",
    parentProvider: parent?.provider.trim() ?? null,
    parentModel: nonBlank(parent?.model),
    requestedProvider: provider.trim(),
    requestedModel: nonBlank(model),
    allowedModels,
  });
}

export function evaluateAgentCreate(
  request: PluginHookPayload<"agent.create.before">["request"],
  config: SubagentGuardConfig,
  modelContext?: SubagentModelPolicyContext | null,
  resolvedDefaultThinking?: string | null,
): PluginHookResult<"agent.create.before"> {
  if (!config.enabled) return;
  const parent = getParentAgentId(request.labels);
  let next = request.config;
  if (parent && modelContext) validateModel(modelContext, next.provider, next.model);

  const thinking = nonBlank(resolvedDefaultThinking);
  if (parent && !nonBlank(next.thinkingOptionId) && thinking) {
    next = { ...next, thinkingOptionId: thinking };
  }

  if (config.disableClaudeNativeSubagents && next.provider === "claude") {
    const options = next.providerOptions && typeof next.providerOptions === "object"
      ? next.providerOptions as Record<string, unknown> : {};
    const disallowedTools = Array.isArray(options.disallowedTools)
      ? options.disallowedTools.filter((item): item is string => typeof item === "string") : [];
    for (const tool of ["Agent", "Task"]) {
      if (!disallowedTools.includes(tool)) disallowedTools.push(tool);
    }
    next = { ...next, providerOptions: { ...options, disallowedTools } };
  }
  if (next !== request.config) return { ...request, config: next };
}
