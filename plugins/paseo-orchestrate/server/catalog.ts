import type { PaseoApi } from "@getpaseo/client";
import type { CatalogModeOption, CatalogModelOption } from "../shared/contracts.ts";

export interface ValidatedThinkingResult {
  thinkingOptionId?: string;
  fallbackNote: string | null;
}

export function resolveValidatedThinkingOption(input: {
  requested: string | undefined;
  modelId: string | null;
  thinkingOptions?: readonly { id: string; label?: string }[];
  defaultThinkingOptionId?: string | null;
}): ValidatedThinkingResult {
  const requested = input.requested?.trim();
  if (!requested) {
    return { thinkingOptionId: undefined, fallbackNote: null };
  }

  const options = input.thinkingOptions;
  if (!options) {
    // Provider metadata unavailable — avoid blind pass-through if unknown? No, if metadata
    // couldn't be fetched at all, omit nothing only when we have no option list to disprove it.
    return { thinkingOptionId: requested, fallbackNote: null };
  }

  if (options.length === 0) {
    return {
      thinkingOptionId: undefined,
      fallbackNote: `thinking "${requested}" is not supported by ${input.modelId ?? "this model"}; omitted`,
    };
  }

  const exact = options.find((opt) => opt.id.toLowerCase() === requested.toLowerCase());
  if (exact) {
    return { thinkingOptionId: exact.id, fallbackNote: null };
  }

  const fallback =
    input.defaultThinkingOptionId &&
    options.some((opt) => opt.id === input.defaultThinkingOptionId)
      ? input.defaultThinkingOptionId
      : undefined;

  return {
    thinkingOptionId: fallback,
    fallbackNote: fallback
      ? `thinking "${requested}" unsupported by ${input.modelId ?? "model"}; fell back to "${fallback}"`
      : `thinking "${requested}" unsupported by ${input.modelId ?? "model"}; using model default`,
  };
}

export async function listExecutorCatalog(paseo: PaseoApi): Promise<{
  models: CatalogModelOption[];
  providerModes: Record<string, CatalogModeOption[]>;
}> {
  const available = await paseo.providers.listAvailable().catch(() => ({ providers: [] }));
  const enabled = (available.providers ?? []).filter((entry) => entry.available);

  const models: CatalogModelOption[] = [];
  const providerModes: Record<string, CatalogModeOption[]> = {};

  await Promise.all(
    enabled.map(async (entry) => {
      const provider = entry.provider;
      const [modelsRes, modesRes] = await Promise.all([
        paseo.providers.listModels(provider as never).catch(() => ({ models: [] })),
        paseo.providers.listModes(provider as never).catch(() => ({ modes: [] })),
      ]);

      providerModes[provider] = (modesRes.modes ?? []).map((m) => ({
        id: m.id,
        label: m.label || m.id,
      }));

      for (const m of modelsRes.models ?? []) {
        models.push({
          provider,
          modelId: m.id,
          modelLabel: m.label || m.id,
          ...(m.isDefault !== undefined ? { isDefault: m.isDefault } : {}),
          ...(m.thinkingOptions
            ? {
                thinkingOptions: m.thinkingOptions.map((t) => ({
                  id: t.id,
                  label: t.label || t.id,
                })),
              }
            : {}),
          ...(m.defaultThinkingOptionId !== undefined
            ? { defaultThinkingOptionId: m.defaultThinkingOptionId }
            : {}),
        });
      }
    }),
  );

  models.sort((a, b) =>
    a.provider === b.provider
      ? a.modelLabel.localeCompare(b.modelLabel)
      : a.provider.localeCompare(b.provider),
  );

  return { models, providerModes };
}
