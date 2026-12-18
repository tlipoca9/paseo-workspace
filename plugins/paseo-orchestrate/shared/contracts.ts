import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ORCHESTRATE_METADATA_KEY = "paseo-orchestrate.active";
export const ORCHESTRATE_ROLE_LABEL = "orchestrate/role";
export const ORCHESTRATE_PARENT_LABEL = "orchestrate/parent";
export const EXECUTE_TASK_TOOL_NAME = "execute_task";

export const orchestrateSettingsSchema = z.object({
  executorProvider: z.string().default(""),
  executorModel: z.string().default(""),
  executorThinking: z.string().default("medium"),
  executorModeId: z.string().default(""),
  enabledByDefault: z.boolean().default(false),
  timeoutMinutes: z.number().int().min(1).max(60).default(15),
});

export type OrchestrateSettings = z.output<typeof orchestrateSettingsSchema>;

export const ORCHESTRATE_SETTINGS_DEFAULTS: OrchestrateSettings = {
  executorProvider: "",
  executorModel: "",
  executorThinking: "medium",
  executorModeId: "",
  enabledByDefault: false,
  timeoutMinutes: 15,
};

export const orchestrateSettingsDefinition = defineSettings({
  id: "orchestrate",
  scope: "host",
  version: 1,
  schema: orchestrateSettingsSchema,
});

export const thinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});

export const catalogModelSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
  modelLabel: z.string(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(thinkingOptionSchema).optional(),
  defaultThinkingOptionId: z.string().nullable().optional(),
});
export type CatalogModelOption = z.output<typeof catalogModelSchema>;

export const catalogModeSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type CatalogModeOption = z.output<typeof catalogModeSchema>;

export const orchestrateListCatalogRpc = defineRpc({
  name: "orchestrate.list-catalog",
  input: z.object({}),
  output: z.object({
    models: z.array(catalogModelSchema),
    providerModes: z.record(z.string(), z.array(catalogModeSchema)),
  }),
});
