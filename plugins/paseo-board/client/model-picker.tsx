import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  boardModelsCatalogRpc,
  formatProviderModel,
  type ModelCatalogProvider,
  type ModelProfile,
  type SubagentModelProfile,
} from "../shared/contracts.ts";

export type ModelOption = { label: string; value: string };
export type ModelPickerKind = "full" | "subagent";

export function encodeModelValue(profile: Pick<ModelProfile, "provider" | "model"> | null | undefined): string {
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

export function buildModelOptions(
  catalog: readonly ModelCatalogProvider[],
  kind: ModelPickerKind,
  inheritLabel: string,
  current?: ModelProfile | null,
): ModelOption[] {
  const options: ModelOption[] = [{ label: inheritLabel, value: "" }];
  for (const provider of catalog) {
    const models = kind === "subagent" ? provider.subagentModels : provider.models;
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
  const models = provider ? (kind === "subagent" ? provider.subagentModels : provider.models) : [];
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

export function useModelCatalog() {
  const load = useRpc(boardModelsCatalogRpc);
  const [catalog, setCatalog] = useState<ModelCatalogProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const reload = useCallback(() => {
    let live = true;
    setLoading(true);
    setError("");
    void load({}).then(result => {
      if (!live) return;
      if (result.ok) setCatalog(result.data);
      else setError(result.error);
    }).catch(reason => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, [load]);

  useEffect(() => reload(), [reload]);

  return { catalog, loading, error };
}
