import {
  formatProviderModel,
  type ModelCatalogModel,
  type ModelCatalogProvider,
  type ModelProfile,
  type SubagentModelProfile,
} from "../shared/contracts.ts";

export type ModelOption = { label: string; value: string };
export type ModelPickerKind = "full" | "subagent";
export type ModelFilterScope = "shown" | "all" | `provider:${string}`;

export interface ModelCatalogChoice {
  value: string;
  provider: string;
  providerLabel: string;
  modelId: string;
  modelLabel: string;
  isShown: boolean;
  isDefault: boolean;
}

export interface ModelCatalogGroup {
  provider: string;
  providerLabel: string;
  models: ModelCatalogChoice[];
}

export interface FilteredModelCatalog {
  groups: ModelCatalogGroup[];
  flat: ModelCatalogChoice[];
  totalCount: number;
  shownCount: number;
  providerChips: { provider: string; label: string; count: number }[];
  includeInherit: boolean;
  staleSelection: ModelCatalogChoice | null;
}

export function encodeModelValue(
  profile: Pick<ModelProfile, "provider" | "model"> | null | undefined,
): string {
  if (!profile) return "";
  return formatProviderModel(profile);
}

export function parseModelValue(value: string): { provider: string; model: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!provider || !model) return null;
  return { provider, model };
}

function distinctOptions(options: readonly ModelOption[]): ModelOption[] {
  const map = new Map<string, ModelOption>();
  for (const option of options) {
    if (!map.has(option.value)) map.set(option.value, option);
  }
  return [...map.values()];
}

export function hasSubagentModels(catalog: readonly ModelCatalogProvider[]): boolean {
  return catalog.some(provider => provider.subagentModels.length > 0);
}

function providerModelsForKind(
  provider: ModelCatalogProvider,
  kind: ModelPickerKind,
): readonly ModelCatalogModel[] {
  return kind === "subagent" ? provider.subagentModels : provider.models;
}

function isModelShownInProvider(provider: ModelCatalogProvider, modelId: string): boolean {
  const target = modelId.trim().toLowerCase();
  return provider.shownModels.some(entry => entry.trim().toLowerCase() === target);
}

export function buildModelOptions(
  catalog: readonly ModelCatalogProvider[],
  kind: ModelPickerKind,
  inheritLabel: string,
  current?: ModelProfile | null,
): ModelOption[] {
  const options: ModelOption[] = [{ label: inheritLabel, value: "" }];
  for (const provider of catalog) {
    const models = providerModelsForKind(provider, kind);
    const providerLabel = provider.label.trim() || provider.provider;
    for (const model of models) {
      const value = formatProviderModel({ provider: provider.provider, model: model.id });
      const modelLabel = model.label.trim() || model.id;
      options.push({ label: `${providerLabel} · ${modelLabel}`, value });
    }
  }
  const deduped = distinctOptions(options);
  if (current) {
    const currentValue = formatProviderModel(current);
    if (!deduped.some(option => option.value === currentValue)) {
      deduped.push({ label: `${currentValue}（已保存，当前不可用）`, value: currentValue });
    }
  }
  return deduped;
}

export function buildThinkingOptions(
  catalog: readonly ModelCatalogProvider[],
  profile: ModelProfile | null | undefined,
  kind: ModelPickerKind = "full",
): ModelOption[] {
  const options: ModelOption[] = [{ label: "默认 / 自动", value: "" }];
  if (!profile) return options;
  const provider = catalog.find(item => item.provider === profile.provider);
  const models = provider ? providerModelsForKind(provider, kind) : [];
  const model = models.find(item => item.id === profile.model);
  if (model) {
    for (const option of model.thinkingOptions) {
      options.push({ label: option.label.trim() || option.id, value: option.id });
    }
  }
  const deduped = distinctOptions(options);
  if (profile.thinkingOptionId && !deduped.some(option => option.value === profile.thinkingOptionId)) {
    deduped.push({
      label: `${profile.thinkingOptionId}（已保存）`,
      value: profile.thinkingOptionId,
    });
  }
  return deduped;
}

export function resolveModelDisplay(
  catalog: readonly ModelCatalogProvider[],
  kind: ModelPickerKind,
  profile: Pick<ModelProfile, "provider" | "model"> | null | undefined,
  inheritLabel: string,
): { label: string; provider: string | null; stale: boolean } {
  if (!profile) return { label: inheritLabel, provider: null, stale: false };
  const provider = catalog.find(item => item.provider === profile.provider);
  const models = provider ? providerModelsForKind(provider, kind) : [];
  const model = models.find(item => item.id === profile.model);
  if (provider && model) {
    const providerLabel = provider.label.trim() || provider.provider;
    const modelLabel = model.label.trim() || model.id;
    return {
      label: `${providerLabel} · ${modelLabel}`,
      provider: provider.provider,
      stale: false,
    };
  }
  return {
    label: `${formatProviderModel(profile)}（不可用）`,
    provider: profile.provider,
    stale: true,
  };
}

export function defaultModelFilterScope(
  catalog: readonly ModelCatalogProvider[],
  kind: ModelPickerKind,
  current?: Pick<ModelProfile, "provider" | "model"> | null,
): ModelFilterScope {
  if (kind === "subagent") return "all";
  let shownCount = 0;
  let currentIsShown = false;
  for (const provider of catalog) {
    for (const model of provider.models) {
      if (!isModelShownInProvider(provider, model.id)) continue;
      shownCount += 1;
      if (current && current.provider === provider.provider && current.model === model.id) {
        currentIsShown = true;
      }
    }
  }
  if (shownCount === 0) return "all";
  if (current && !currentIsShown) return "all";
  return "shown";
}

function matchesSearchTokens(choice: ModelCatalogChoice, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = `${choice.provider} ${choice.providerLabel} ${choice.modelId} ${choice.modelLabel} ${choice.value}`.toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

export function filterModelCatalog(input: {
  catalog: readonly ModelCatalogProvider[];
  kind: ModelPickerKind;
  scope: ModelFilterScope;
  query: string;
  inheritLabel: string;
  current?: Pick<ModelProfile, "provider" | "model"> | null;
}): FilteredModelCatalog {
  const { catalog, kind, scope, query, inheritLabel, current } = input;
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = tokens.length > 0;
  const activeProvider = scope.startsWith("provider:") ? scope.slice("provider:".length) : null;

  const allChoicesByProvider: {
    provider: string;
    label: string;
    choices: ModelCatalogChoice[];
    shownCount: number;
  }[] = [];
  const seenValues = new Set<string>();
  let totalCount = 0;
  let shownCount = 0;

  for (const provider of catalog) {
    const providerLabel = provider.label.trim() || provider.provider;
    const rawModels = providerModelsForKind(provider, kind);
    const choices: ModelCatalogChoice[] = [];
    let providerShown = 0;
    for (const model of rawModels) {
      const value = formatProviderModel({ provider: provider.provider, model: model.id });
      if (seenValues.has(value)) continue;
      seenValues.add(value);
      const isShown = kind === "subagent" || isModelShownInProvider(provider, model.id);
      if (isShown) providerShown += 1;
      choices.push({
        value,
        provider: provider.provider,
        providerLabel,
        modelId: model.id,
        modelLabel: model.label.trim() || model.id,
        isShown,
        isDefault: Boolean(model.isDefault),
      });
    }
    if (choices.length === 0) continue;
    // Sort curated shownModels first within each provider while preserving relative order.
    choices.sort((a, b) => Number(b.isShown) - Number(a.isShown));
    totalCount += choices.length;
    shownCount += providerShown;
    allChoicesByProvider.push({
      provider: provider.provider,
      label: providerLabel,
      choices,
      shownCount: providerShown,
    });
  }

  // Sort providers with configured shownModels first in full mode so curated models surface at top.
  const orderedProviders = kind === "full"
    ? [...allChoicesByProvider].sort((a, b) => Number(b.shownCount > 0) - Number(a.shownCount > 0))
    : allChoicesByProvider;

  const providerChips = orderedProviders.map(item => ({
    provider: item.provider,
    label: item.label,
    count: item.choices.length,
  }));

  const groups: ModelCatalogGroup[] = [];
  const flat: ModelCatalogChoice[] = [];

  for (const item of orderedProviders) {
    if (activeProvider && item.provider !== activeProvider) continue;
    const matched = item.choices.filter(choice => {
      if (!searching && scope === "shown" && !choice.isShown) return false;
      return matchesSearchTokens(choice, tokens);
    });
    if (matched.length === 0) continue;
    groups.push({
      provider: item.provider,
      providerLabel: item.label,
      models: matched,
    });
    flat.push(...matched);
  }

  const inheritHaystack = `${inheritLabel} 默认 继承 default inherit reset`.toLowerCase();
  const includeInherit = !searching || tokens.every(token => inheritHaystack.includes(token));

  let staleSelection: ModelCatalogChoice | null = null;
  if (current) {
    const currentValue = formatProviderModel(current);
    if (!seenValues.has(currentValue)) {
      const candidate: ModelCatalogChoice = {
        value: currentValue,
        provider: current.provider,
        providerLabel: current.provider,
        modelId: current.model,
        modelLabel: `${currentValue}（已保存，当前不可用）`,
        isShown: false,
        isDefault: false,
      };
      if (matchesSearchTokens(candidate, tokens)) {
        staleSelection = candidate;
      }
    }
  }

  return {
    groups,
    flat,
    totalCount,
    shownCount,
    providerChips,
    includeInherit,
    staleSelection,
  };
}

export function formatModelSummary(
  profile: ModelProfile | SubagentModelProfile | null | undefined,
  fallbackLabel: string,
): string {
  if (!profile) return fallbackLabel;
  const parts = [`${profile.provider} / ${profile.model}`];
  if (profile.thinkingOptionId) parts.push(profile.thinkingOptionId);
  if ("mode" in profile && profile.mode === "force") parts.push("强制");
  return parts.join(" · ");
}

export function formatInheritedModelLabel(
  globalProfile: ModelProfile | SubagentModelProfile | null | undefined,
  baseLabel = "继承全局默认",
): string {
  if (!globalProfile) return baseLabel;
  return `${baseLabel} · ${formatModelSummary(globalProfile, "")}`;
}
