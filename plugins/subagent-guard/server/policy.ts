import { defineSettings } from "@getpaseo/plugin";
import type {
  PluginHookPayload,
  PluginHookResult,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
export const PROMPT_MARKER = "[Paseo Subagent Guard]";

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
});

export type SubagentGuardConfig = z.infer<typeof subagentGuardSettingsSchema>;

export const SUBAGENT_GUARD_DEFAULTS: SubagentGuardConfig = {
  enabled: true,
  maxLevels: 3,
  wrapCodex: true,
  blockAntigravityBrowserSubagent: true,
  disableClaudeNativeSubagents: true,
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

export function buildSubagentGuidancePrompt(options: {
  provider: string;
  depth: number;
  maxLevels: number;
  blockAntigravityBrowserSubagent: boolean;
}): string {
  const { provider, depth, maxLevels, blockAntigravityBrowserSubagent } = options;
  const level = depth + 1;

  const browserGuidance = blockAntigravityBrowserSubagent
    ? provider === "antigravity"
      ? "Antigravity's native browser tools (`browser_subagent`, `open_browser_url`, etc.) are blocked inside Paseo. For all web and browser operations, use Paseo's built-in `browser_*` tools via compact MCP proxy `call_tool` (call `list_tools` with `group: \"browser\"` first to inspect schemas — e.g. `browser_new_tab`, `browser_list_tabs`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_evaluate`)."
      : provider === "codex"
        ? "Codex's native browser features are disabled inside Paseo. For all web and browser operations, use Paseo's built-in `browser_*` MCP tools directly (e.g. `browser_new_tab`, `browser_list_tabs`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_evaluate`)."
        : "For all web and browser operations inside Paseo, use Paseo's built-in `browser_*` MCP tools directly (e.g. `browser_new_tab`, `browser_list_tabs`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_evaluate`) instead of native or external headless browsers."
    : null;

  if (level >= maxLevels) {
    return [
      PROMPT_MARKER,
      `You are a nested Paseo subagent at maximum nesting depth (level ${level}/${maxLevels}).`,
      "Do NOT spawn any further subagents — neither native harness subagents nor Paseo `create_agent`.",
      "Complete the delegated task directly yourself.",
      ...(browserGuidance ? [browserGuidance] : []),
    ].join(" ");
  }

  const nativeBlockedDesc =
    provider === "codex"
      ? "Codex's native `spawn_agent` / multi-agent tools are disabled inside Paseo."
      : provider === "antigravity"
        ? blockAntigravityBrowserSubagent
          ? "Antigravity's native subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`) are blocked inside Paseo."
          : "Antigravity's native subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`) are blocked inside Paseo (`browser_subagent` remains available for browser automation)."
        : provider === "cursor"
          ? "Cursor's native `Task` / `Agent` subagent tools are blocked inside Paseo."
          : "Native harness subagent tools are disabled inside Paseo.";

  const createAgentUsage =
    provider === "antigravity"
      ? "To spawn a subagent, call Paseo's compact MCP proxy `call_tool` with `name: \"create_agent\"` (call `list_tools` first if you need its schema)."
      : "To spawn a subagent, call Paseo's `create_agent` tool directly.";

  const visibilityRules =
    "Always create a standard visible Paseo subagent so it appears in the composer subagent track: omit `background` (or pass `background: false`), do NOT use `relationship: { kind: \"detached\" }`, and keep `notifyOnFinish: true` (default) instead of polling.";

  const modeGuidance =
    provider === "antigravity"
      ? "For subagent permissions, omit `settings.modeId` so Paseo inherits your current mode (or pass `modeId: \"full-access\"` when you are already in `full-access`); do NOT downgrade read-only/review subagents to `\"auto\"`, because Antigravity's `auto` mode intercepts third-party MCP tools (such as `agy-fast`) and bounces repeated permission prompts back to you via `notifyOnFinish`."
      : "For subagent permissions, omit `settings.modeId` so Paseo inherits your current mode (or match your unattended mode such as `\"full-access\"` when applicable) instead of downgrading read-only/review subagents to `\"auto\"`, which can bounce repeated permission prompts back to you via `notifyOnFinish`.";

  const antigravityWaitGuidance =
    provider === "antigravity"
      ? "After spawning Paseo subagents, do NOT use `schedule` timers, `sleep`, or repeated `get_agent_status` / `get_agent_activity` polling loops to wait for them — end your current turn (or work on unrelated tasks) and let Paseo deliver subagent completion and permission notifications automatically via `notifyOnFinish` (including under `/goal`, do not spin `schedule` timers while waiting)."
      : null;

  const depthNote =
    level === maxLevels - 1
      ? `Nesting depth: you are at level ${level}/${maxLevels}; you may spawn direct subagents (level ${level + 1}/${maxLevels}), and those subagents will NOT be permitted to spawn further subagents.`
      : `Nesting depth: you are at level ${level}/${maxLevels} (max ${maxLevels} levels total including the root agent).`;

  return [
    PROMPT_MARKER,
    nativeBlockedDesc,
    createAgentUsage,
    visibilityRules,
    modeGuidance,
    ...(antigravityWaitGuidance ? [antigravityWaitGuidance] : []),
    depthNote,
    ...(browserGuidance ? [browserGuidance] : []),
  ].join(" ");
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

  // Only inject interactive guard env, system prompt guidance, and launch wrap on interactive sessions.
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

  const existingPrompts = request.appendSystemPrompt ?? [];
  const hasMarker = existingPrompts.some((entry) => entry.includes(PROMPT_MARKER));
  const guidance = buildSubagentGuidancePrompt({
    provider: request.provider,
    depth,
    maxLevels: config.maxLevels,
    blockAntigravityBrowserSubagent: config.blockAntigravityBrowserSubagent,
  });
  const nextAppendSystemPrompt = hasMarker ? [...existingPrompts] : [...existingPrompts, guidance];

  const shouldWrapCodex =
    config.wrapCodex && request.provider === "codex" && !request.wrap && Boolean(codexWrapPath);

  const nextResult: PluginHookResult<"agent.open.before"> = {
    ...request,
    env: nextEnv,
    appendSystemPrompt: nextAppendSystemPrompt,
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

export function evaluateAgentCreate(
  request: PluginHookPayload<"agent.create.before">["request"],
  config: SubagentGuardConfig,
): PluginHookResult<"agent.create.before"> {
  if (!config.enabled || !config.disableClaudeNativeSubagents) {
    return;
  }
  if (request.config.provider !== "claude") {
    return;
  }

  const existingOptions =
    request.config.providerOptions && typeof request.config.providerOptions === "object"
      ? (request.config.providerOptions as Record<string, unknown>)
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

  return {
    ...request,
    config: {
      ...request.config,
      providerOptions: {
        ...existingOptions,
        disallowedTools: mergedDisallowed,
      },
    },
  };
}
