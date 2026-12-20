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

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  const normalizedProvider = provider.trim();
  const normalizedModel = typeof model === "string" ? model.trim() : "";
  return normalizedModel ? `${normalizedProvider}/${normalizedModel}` : normalizedProvider;
}

export class SubagentModelMismatchError extends Error {
  readonly parentProvider: string;
  readonly parentModel: string | null;
  readonly requestedProvider: string;
  readonly requestedModel: string | null;

  constructor(params: {
    parentProvider: string;
    parentModel: string | null;
    requestedProvider: string;
    requestedModel: string | null;
  }) {
    const expected = formatProviderModel(params.parentProvider, params.parentModel);
    const received = formatProviderModel(params.requestedProvider, params.requestedModel);
    super(
      `Subagent model mismatch: subagents must inherit their parent agent's exact provider/model ("${expected}"), received "${received}". Retry create_agent with provider: "${expected}"; you may only adjust settings.thinkingOptionId.`,
    );
    this.name = "SubagentModelMismatchError";
    this.parentProvider = params.parentProvider;
    this.parentModel = params.parentModel;
    this.requestedProvider = params.requestedProvider;
    this.requestedModel = params.requestedModel;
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
  parentModelSpec?: ParentAgentModelSpec | null,
  resolvedDefaultThinking?: string | null,
): PluginHookResult<"agent.create.before"> {
  if (!config.enabled) {
    return;
  }

  const parentAgentId = getParentAgentId(request.labels);
  if (parentAgentId && parentModelSpec) {
    const parentProvider = parentModelSpec.provider.trim();
    const parentModel =
      typeof parentModelSpec.model === "string" && parentModelSpec.model.trim().length > 0
        ? parentModelSpec.model.trim()
        : null;
    const requestedProvider = request.config.provider.trim();
    const requestedModel =
      typeof request.config.model === "string" && request.config.model.trim().length > 0
        ? request.config.model.trim()
        : null;

    const providerMatches = requestedProvider === parentProvider;
    const modelMatches = parentModel === null || requestedModel === parentModel;
    if (!providerMatches || !modelMatches) {
      throw new SubagentModelMismatchError({
        parentProvider,
        parentModel,
        requestedProvider,
        requestedModel,
      });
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
