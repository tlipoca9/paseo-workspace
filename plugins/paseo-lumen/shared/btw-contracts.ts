import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * `/btw` mode identifier:
 * - `""` -> follow the main agent's active mode
 * - `"chat-only"` -> text-only Q&A without tool calls (fastest)
 * - any provider-native modeId (e.g. `"plan"`, `"auto"`, `"full-access"`, `"default"`, `"accept-edits"`, `"agent"`, `"ask"`)
 * Legacy `"fast"` / `"inspect"` values remain accepted and normalized server-side.
 */
export const btwModeSchema = z.string();
export type BtwMode = z.infer<typeof btwModeSchema>;

export const btwStatusSchema = z.enum(["pending", "running", "done", "error", "canceled"]);
export type BtwTurnStatus = z.infer<typeof btwStatusSchema>;

export const btwCacheStateSchema = z.enum(["warm", "cold"]);
export type BtwCacheState = z.infer<typeof btwCacheStateSchema>;

export const btwThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type BtwThinkingOption = z.infer<typeof btwThinkingOptionSchema>;

export const btwModeOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  colorTier: z.string().optional(),
});
export type BtwModeOption = z.infer<typeof btwModeOptionSchema>;

export const btwTurnSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  mode: btwModeSchema,
  modeLabel: z.string().nullable().optional(),
  question: z.string(),
  answer: z.string(),
  activity: z.string().nullable(),
  status: btwStatusSchema,
  error: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable().optional(),
  thinkingLabel: z.string().nullable().optional(),
  cacheState: btwCacheStateSchema.nullable().optional(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  elapsedMs: z.number().nullable(),
});
export type BtwTurn = z.infer<typeof btwTurnSchema>;

export const btwSnapshotSchema = z.object({
  agentId: z.string(),
  turns: z.array(btwTurnSchema),
  activeProvider: z.string().nullable(),
  activeModel: z.string().nullable(),
  activeMode: btwModeSchema,
  activeModeLabel: z.string().nullable().optional(),
  activeThinkingOptionId: z.string().nullable().optional(),
  activeThinkingLabel: z.string().nullable().optional(),
  hasThread: z.boolean(),
});
export type BtwSnapshot = z.infer<typeof btwSnapshotSchema>;

export const btwModelOptionSchema = z.object({
  provider: z.string(),
  providerLabel: z.string(),
  modelId: z.string(),
  modelLabel: z.string(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(btwThinkingOptionSchema).optional(),
  defaultThinkingOptionId: z.string().nullable().optional(),
});
export type BtwModelOption = z.infer<typeof btwModelOptionSchema>;

export const btwHistoryEntrySchema = z.object({
  question: z.string(),
  answer: z.string(),
});
export type BtwHistoryEntry = z.infer<typeof btwHistoryEntrySchema>;

export const btwSettingsSchema = z.object({
  /** `""` follows the main agent's mode; or pin `"chat-only"` / `"plan"` / `"auto"` / `"full-access"`, etc. */
  defaultMode: btwModeSchema.default(""),
  /** Format: `"provider/model"` or empty string to follow the main agent. */
  defaultTarget: z.string().default(""),
  /** `""` uses fastest thinking for the model; `"follow"` matches main agent; or explicit option id (e.g. `"low"`, `"medium"`, `"high"`, `"xhigh"`). */
  defaultThinking: z.string().default(""),
  idleArchiveMinutes: z.number().int().min(1).max(120).default(10),
  contextTurns: z.number().int().min(2).max(24).default(10),
});
export type BtwSettingsValues = z.infer<typeof btwSettingsSchema>;

export const BTW_SETTINGS_DEFAULTS: BtwSettingsValues = {
  defaultMode: "",
  defaultTarget: "",
  defaultThinking: "",
  idleArchiveMinutes: 10,
  contextTurns: 10,
};

export const btwSettingsDefinition = defineSettings({
  id: "btw",
  scope: "host",
  version: 1,
  schema: btwSettingsSchema,
});

export const btwAskRpc = defineRpc({
  name: "btw.ask",
  input: z.object({
    agentId: z.string().min(1),
    question: z.string().min(1),
    mode: btwModeSchema.optional(),
    /** Optional `"provider/model"` override; empty or omitted follows settings/main agent. */
    target: z.string().optional(),
    /** `""` -> fastest thinking for model; `"follow"` -> main agent's thinking; or explicit model thinkingOptionId. */
    thinkingOptionId: z.string().optional(),
    /** Client-side fallback history so multi-turn memory survives even across plugin reloads. */
    history: z.array(btwHistoryEntrySchema).optional(),
  }),
  output: z.object({
    turnId: z.string(),
    snapshot: btwSnapshotSchema,
  }),
});

export const btwGetStateRpc = defineRpc({
  name: "btw.state",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: btwSnapshotSchema,
});

export const btwCancelRpc = defineRpc({
  name: "btw.cancel",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: btwSnapshotSchema,
});

export const btwClearRpc = defineRpc({
  name: "btw.clear",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: btwSnapshotSchema,
});

export const btwListModelsRpc = defineRpc({
  name: "btw.models",
  input: z.object({}),
  output: z.object({
    models: z.array(btwModelOptionSchema),
    providerModes: z.record(z.string(), z.array(btwModeOptionSchema)).optional(),
  }),
});

export const btwSubscribe = defineSubscription({
  name: "btw.subscribe",
  input: z.object({
    agentId: z.string().min(1),
  }),
  event: btwSnapshotSchema,
});
