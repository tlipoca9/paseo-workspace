import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const omRelevanceSchema = z.enum(["low", "medium", "high", "critical"]);
export type OmRelevance = z.infer<typeof omRelevanceSchema>;

export const omWorkerRoleSchema = z.enum(["observer", "reflector", "dropper"]);
export type OmWorkerRole = z.infer<typeof omWorkerRoleSchema>;

export const omCompactModeSchema = z.enum(["calibrated", "ratio"]);
export type OmCompactMode = z.infer<typeof omCompactModeSchema>;

export const workerRouteRuleSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  /** `"*"` for any provider, or exact / comma-separated provider ids (e.g. `"codex"`, `"cursor,antigravity"`). */
  matchProvider: z.string().default("*"),
  /** `"*"` for any model, or case-insensitive glob/comma-separated patterns (e.g. `"gpt-5.4*"`, `"gemini-3-pro*"`). */
  matchModelPattern: z.string().default("*"),
  /** `"provider/model"`, `"provider"`, or `""` to follow the active session model. */
  observerTarget: z.string().default(""),
  /** Optional override for Reflector and Dropper; `""` reuses `observerTarget`. */
  reflectorTarget: z.string().default(""),
  /** Optional thinking/effort option id passed to the worker agent. */
  thinkingOptionId: z.string().default(""),
  /** Optional per-rule fallback target when the primary worker fails. */
  fallbackTarget: z.string().default(""),
});
export type WorkerRouteRule = z.infer<typeof workerRouteRuleSchema>;

export const observationalMemorySettingsSchema = z.object({
  uiLanguage: z.enum(["auto", "zh-CN", "en"]).default("auto"),
  enabled: z.boolean().default(true),
  passive: z.boolean().default(false),
  autoRolloverEnabled: z.boolean().default(true),
  enableRecallTool: z.boolean().default(true),
  enableExternalHookBridge: z.boolean().default(true),
  enabledProviders: z
    .array(z.string())
    .default(["codex", "antigravity", "cursor", "claude", "pi"]),
  defaultWorkerTarget: z.string().default(""),
  fallbackWorkerTarget: z.string().default(""),
  defaultThinkingOptionId: z.string().default(""),
  workerRoutes: z.array(workerRouteRuleSchema).default([]),
  observeAfterTokens: z.number().int().min(1_000).max(500_000).default(10_000),
  reflectAfterTokens: z.number().int().min(1_000).max(500_000).default(20_000),
  compactAfterTokensMode: omCompactModeSchema.default("calibrated"),
  compactAfterTokens: z.number().int().min(10_000).max(2_000_000).default(81_000),
  compactAfterTokensRatio: z.number().min(0.2).max(0.95).default(0.68),
  observationsPoolMaxTokens: z.number().int().min(2_000).max(200_000).default(20_000),
  observationsPoolTargetTokens: z.number().int().min(1_000).max(200_000).default(10_000),
  compactionSummaryMaxTokens: z.number().int().min(0).max(100_000).default(8_000),
  workerMemoryMaxTokens: z.number().int().min(0).max(200_000).default(16_000),
  observerChunkMaxTokens: z.number().int().min(0).max(200_000).default(60_000),
  recentTailBudgetChars: z.number().int().min(0).max(100_000).default(12_000),
});

export type ObservationalMemorySettings = z.infer<typeof observationalMemorySettingsSchema>;

export const OM_SETTINGS_DEFAULTS: ObservationalMemorySettings =
  observationalMemorySettingsSchema.parse({});

export const observationalMemorySettingsDefinition = defineSettings({
  id: "om-settings",
  scope: "host",
  version: 1,
  schema: observationalMemorySettingsSchema,
});

export const omThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type OmThinkingOption = z.infer<typeof omThinkingOptionSchema>;

export const omModelOptionSchema = z.object({
  provider: z.string(),
  providerLabel: z.string(),
  modelId: z.string(),
  modelLabel: z.string(),
  contextWindowMaxTokens: z.number().nullable().optional(),
  thinkingOptions: z.array(omThinkingOptionSchema).optional(),
});
export type OmModelOption = z.infer<typeof omModelOptionSchema>;

export const omProviderOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type OmProviderOption = z.infer<typeof omProviderOptionSchema>;

export const omResolvedRouteSchema = z.object({
  target: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  fallbackTarget: z.string().nullable(),
  matchedRuleId: z.string().nullable(),
  source: z.enum(["rule", "default", "session"]),
});
export type OmResolvedRoute = z.infer<typeof omResolvedRouteSchema>;

export const omWorkerActivitySchema = z.enum([
  "idle",
  "observing",
  "reflecting",
  "dropping",
  "rolling_over",
]);
export type OmWorkerActivity = z.infer<typeof omWorkerActivitySchema>;

export const omActionKindSchema = z.enum(["observe", "reflect", "rollover", "reset"]);
export type OmActionKind = z.infer<typeof omActionKindSchema>;

export const omActionResultSchema = z.object({
  seq: z.number().int(),
  action: omActionKindSchema,
  ok: z.boolean(),
  message: z.string(),
  actionCode: z.string().optional(),
  actionParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  completedAt: z.string(),
});
export type OmActionResult = z.infer<typeof omActionResultSchema>;

export const omAgentStatusSnapshotSchema = z.object({
  agentId: z.string(),
  enabled: z.boolean(),
  passive: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  activity: omWorkerActivitySchema,
  activeObservations: z.number().int(),
  droppedObservations: z.number().int(),
  visibleObservations: z.number().int(),
  recordedReflections: z.number().int(),
  visibleReflections: z.number().int(),
  unfoldedObservations: z.number().int(),
  unfoldedReflections: z.number().int(),
  unfoldedDrops: z.number().int(),
  poolTokens: z.number().int(),
  poolTargetTokens: z.number().int(),
  poolMaxTokens: z.number().int(),
  unobservedTokens: z.number().int(),
  observeAfterTokens: z.number().int(),
  unreflectedTokens: z.number().int(),
  reflectAfterTokens: z.number().int(),
  contextTokens: z.number().int(),
  contextSource: z.enum(["provider", "bridge", "estimated"]),
  contextWindowMaxTokens: z.number().int().nullable(),
  compactAfterTokens: z.number().int(),
  foldCount: z.number().int(),
  lastCompactionSeq: z.number().int(),
  lastFullFoldSeq: z.number().int(),
  observedUpToSeq: z.number().int(),
  reflectedUpToSeq: z.number().int(),
  observerRoute: omResolvedRouteSchema.nullable(),
  reflectorRoute: omResolvedRouteSchema.nullable(),
  lastError: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastActionResult: omActionResultSchema.nullable().optional(),
  bridgeActive: z.boolean(),
});
export type OmAgentStatusSnapshot = z.infer<typeof omAgentStatusSnapshotSchema>;

export const omObservationItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  timestamp: z.string(),
  relevance: omRelevanceSchema,
  tokenCount: z.number().int(),
  coverage: z.enum(["none", "partial", "strong"]),
  sourceEntryIds: z.array(z.string()),
  dropped: z.boolean(),
});
export type OmObservationItem = z.infer<typeof omObservationItemSchema>;

export const omReflectionItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  tokenCount: z.number().int(),
  supportingObservationIds: z.array(z.string()),
});
export type OmReflectionItem = z.infer<typeof omReflectionItemSchema>;

export const omMemoryViewSchema = z.object({
  agentId: z.string(),
  mode: z.enum(["visible", "full"]),
  renderedText: z.string(),
  observations: z.array(omObservationItemSchema),
  reflections: z.array(omReflectionItemSchema),
  omittedObservations: z.number().int(),
  omittedReflections: z.number().int(),
});
export type OmMemoryView = z.infer<typeof omMemoryViewSchema>;

export const omGetStatusRpc = defineRpc({
  name: "om.get-status",
  input: z.object({ agentId: z.string() }),
  output: omAgentStatusSnapshotSchema,
});

export const omGetViewRpc = defineRpc({
  name: "om.get-view",
  input: z.object({
    agentId: z.string(),
    mode: z.enum(["visible", "full"]).default("visible"),
  }),
  output: omMemoryViewSchema,
});

export const omListModelsRpc = defineRpc({
  name: "om.list-models",
  input: z.object({}),
  output: z.object({
    providers: z.array(omProviderOptionSchema),
    models: z.array(omModelOptionSchema),
  }),
});

export const omTriggerActionRpc = defineRpc({
  name: "om.trigger-action",
  input: z.object({
    agentId: z.string(),
    action: omActionKindSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    pending: z.boolean().optional(),
    message: z.string(),
    actionCode: z.string().optional(),
    actionParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    status: omAgentStatusSnapshotSchema,
  }),
});

export const omPinNoteInputSchema = z.object({
  agentId: z.string().trim().min(1),
  content: z.string().trim().min(1).max(4_000),
  relevance: omRelevanceSchema.default("high"),
  workspaceId: z.string().trim().min(1).optional(),
});
export type OmPinNoteInput = z.input<typeof omPinNoteInputSchema>;

export const omPinNoteOutputSchema = z.object({
  ok: z.boolean(),
  observation: omObservationItemSchema,
  status: omAgentStatusSnapshotSchema,
});
export type OmPinNoteOutput = z.infer<typeof omPinNoteOutputSchema>;

export const omPinNoteRpc = defineRpc({
  name: "om_pin_note",
  input: omPinNoteInputSchema,
  output: omPinNoteOutputSchema,
});

export const omSubscribeAgent = defineSubscription({
  name: "om.subscribe-agent",
  input: z.object({ agentId: z.string() }),
  event: omAgentStatusSnapshotSchema,
});

// ---------------------------------------------------------------------------
// Pure routing & formatting helpers (usable in both server and client bundles)
// ---------------------------------------------------------------------------

export function parseProviderModelTarget(target: string): {
  provider: string;
  model: string | null;
} | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { provider: trimmed, model: null };
  }
  const provider = trimmed.slice(0, slashIdx).trim();
  const model = trimmed.slice(slashIdx + 1).trim();
  if (!provider) return null;
  return { provider, model: model || null };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive glob matcher supporting `*` wildcards and comma-separated patterns. */
export function matchesGlobPattern(patternSpec: string, value: string): boolean {
  const normalizedValue = value.trim().toLowerCase();
  const parts = patternSpec
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return true;
  for (const part of parts) {
    if (part === "*") return true;
    if (!part.includes("*")) {
      if (normalizedValue === part) return true;
      continue;
    }
    const regexStr = `^${part.split("*").map(escapeRegExp).join(".*")}$`;
    if (new RegExp(regexStr, "i").test(normalizedValue)) return true;
  }
  return false;
}

export function isProviderEnabled(
  settings: Pick<ObservationalMemorySettings, "enabled" | "enabledProviders">,
  provider: string | null | undefined,
): boolean {
  if (!settings.enabled) return false;
  if (!provider) return false;
  if (settings.enabledProviders.length === 0) return true;
  const normalized = provider.trim().toLowerCase();
  return settings.enabledProviders.some((item) => {
    const p = item.trim().toLowerCase();
    return p === "*" || p === normalized;
  });
}

export function resolveWorkerRoute(
  settings: Pick<
    ObservationalMemorySettings,
    "workerRoutes" | "defaultWorkerTarget" | "fallbackWorkerTarget" | "defaultThinkingOptionId"
  >,
  sessionProvider: string,
  sessionModel: string | null | undefined,
  role: OmWorkerRole,
): OmResolvedRoute {
  const normalizedModel = (sessionModel ?? "").trim();
  const sessionTarget = normalizedModel ? `${sessionProvider}/${normalizedModel}` : sessionProvider;

  const chooseTarget = (rawTarget: string): { provider: string; model: string | null; target: string } => {
    const parsed = parseProviderModelTarget(rawTarget);
    if (!parsed) {
      return {
        provider: sessionProvider,
        model: normalizedModel || null,
        target: sessionTarget,
      };
    }
    return {
      provider: parsed.provider,
      model: parsed.model,
      target: parsed.model ? `${parsed.provider}/${parsed.model}` : parsed.provider,
    };
  };

  for (const rule of settings.workerRoutes) {
    if (!rule.enabled) continue;
    if (!matchesGlobPattern(rule.matchProvider || "*", sessionProvider)) continue;
    if (!matchesGlobPattern(rule.matchModelPattern || "*", normalizedModel)) continue;

    const preferredRaw =
      role === "observer"
        ? rule.observerTarget.trim()
        : (rule.reflectorTarget.trim() || rule.observerTarget.trim());
    const resolvedTarget = preferredRaw || settings.defaultWorkerTarget.trim();
    const chosen = chooseTarget(resolvedTarget);
    const thinking = rule.thinkingOptionId.trim() || settings.defaultThinkingOptionId.trim() || null;
    const fallback = rule.fallbackTarget.trim() || settings.fallbackWorkerTarget.trim() || null;
    return {
      ...chosen,
      thinkingOptionId: thinking,
      fallbackTarget: fallback && fallback !== chosen.target ? fallback : null,
      matchedRuleId: rule.id,
      source: "rule",
    };
  }

  const defaultRaw = settings.defaultWorkerTarget.trim();
  const chosen = chooseTarget(defaultRaw);
  const thinking = settings.defaultThinkingOptionId.trim() || null;
  const fallback = settings.fallbackWorkerTarget.trim() || null;
  return {
    ...chosen,
    thinkingOptionId: thinking,
    fallbackTarget: fallback && fallback !== chosen.target ? fallback : null,
    matchedRuleId: null,
    source: defaultRaw ? "default" : "session",
  };
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}
