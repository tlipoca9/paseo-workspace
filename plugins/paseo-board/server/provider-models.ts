import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import { createProviderModelCache } from "@paseo-ws/kit/server";
import type {
  ModelCatalogModel, ModelCatalogProvider, ModelProfile,
} from "../shared/contracts.ts";

export type ProviderSnapshotEntry = Awaited<ReturnType<PluginServerPaseoApi["providers"]["snapshot"]>>["entries"][number];
export type ProviderModelDefinition = NonNullable<Awaited<ReturnType<PluginServerPaseoApi["providers"]["listModels"]>>["models"]>[number];
export type ProviderAgentMode = NonNullable<Awaited<ReturnType<PluginServerPaseoApi["providers"]["listModes"]>>["modes"]>[number];

export interface ProviderAllowlistSpec {
  enabled: boolean;
  shownModels: readonly string[];
}

export interface ProviderModelServiceOptions {
  waitTimeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

export type ProviderModelPaseoApi = Pick<PluginServerPaseoApi, "providers" | "config">;

function nonBlank(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function normalizeShownModels(models?: readonly string[] | null): string[] {
  return [...new Set(models?.map(model => model.trim()).filter(Boolean))];
}

export function isModelInShownModels(
  models: readonly string[] | null | undefined,
  modelId: string | null | undefined,
): boolean {
  const id = nonBlank(modelId)?.toLowerCase();
  return !!id && !!models?.some(model => model.trim().toLowerCase() === id);
}

export function filterSubagentModels<T extends { id: string }>(
  models: readonly T[],
  shownModels: readonly string[] | null | undefined,
): T[] {
  const allowed = normalizeShownModels(shownModels);
  if (allowed.length === 0) return [];
  return models.filter(model => isModelInShownModels(allowed, model.id));
}

function toCatalogModel(model: ProviderModelDefinition): ModelCatalogModel {
  return {
    id: model.id,
    label: model.label?.trim() || model.id,
    ...(model.isDefault ? { isDefault: true } : {}),
    ...(model.defaultThinkingOptionId ? { defaultThinkingOptionId: model.defaultThinkingOptionId } : {}),
    thinkingOptions: (model.thinkingOptions ?? []).map(opt => ({
      id: opt.id,
      label: opt.label?.trim() || opt.id,
      ...(opt.description ? { description: opt.description } : {}),
      ...(opt.isDefault ? { isDefault: true } : {}),
    })),
  };
}

function needsReadyWait(entries: readonly ProviderSnapshotEntry[] | undefined): boolean {
  if (!entries || entries.length === 0) return true;
  return entries.some(entry => entry.enabled !== false && entry.status === "loading");
}

function createProviderModeCache(
  providers: ProviderModelPaseoApi["providers"],
  { ttlMs = 60_000, maxEntries = 64, now = Date.now } = {},
) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("Invalid mode cache capacity");
  }
  const cached = new Map<string, { modes: readonly ProviderAgentMode[]; expires: number }>();
  const pending = new Map<string, Promise<readonly ProviderAgentMode[]>>();

  async function load(key: string, provider: string, cwd?: string, previous?: readonly ProviderAgentMode[]) {
    try {
      const result = await providers.listModes(provider, cwd ? { cwd } : undefined);
      if (!Array.isArray(result?.modes)) return previous ?? [];
      const modes = result.modes;
      cached.delete(key);
      if (cached.size >= maxEntries) cached.delete(cached.keys().next().value!);
      cached.set(key, { modes, expires: now() + ttlMs });
      return modes;
    } catch {
      return previous ?? [];
    }
  }

  return {
    get(provider: string, cwd?: string, forceRefresh = false): Promise<readonly ProviderAgentMode[]> {
      const key = `${provider.trim()}\0${cwd?.trim() ?? ""}`;
      const entry = cached.get(key);
      if (!forceRefresh && entry && now() < entry.expires) return Promise.resolve(entry.modes);
      const running = pending.get(key);
      if (running) return running;
      const request = load(key, provider.trim(), cwd, entry?.modes).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}

export function createProviderModelService(
  paseo: ProviderModelPaseoApi,
  options: ProviderModelServiceOptions = {},
) {
  const waitTimeoutMs = options.waitTimeoutMs ?? 10_000;
  const cacheOpts = {
    ttlMs: options.cacheTtlMs ?? 60_000,
    maxEntries: options.maxCacheEntries ?? 64,
    now: options.now ?? Date.now,
  };
  const modelCache = createProviderModelCache<ProviderModelDefinition>(paseo.providers, cacheOpts);
  const modeCache = createProviderModeCache(paseo.providers, cacheOpts);

  async function getReadySnapshot(cwd?: string): Promise<{ entries: ProviderSnapshotEntry[] }> {
    const query = cwd ? { cwd } : undefined;
    const initial = await paseo.providers.snapshot(query).catch(() => null);
    if (initial && !needsReadyWait(initial.entries)) {
      return { entries: initial.entries };
    }
    const waited = await paseo.providers
      .waitForReady({ ...(query ?? {}), timeoutMs: waitTimeoutMs })
      .catch(() => null);
    if (waited?.entries?.length) return { entries: waited.entries };
    const retry = await paseo.providers.snapshot(query).catch(() => null);
    return { entries: retry?.entries ?? initial?.entries ?? [] };
  }

  async function resolveSelectableModels(
    provider: string,
    snapshotModels?: readonly ProviderModelDefinition[],
  ): Promise<ProviderModelDefinition[]> {
    const fetched = await modelCache.get(provider);
    const source = fetched.length > 0 ? fetched : (snapshotModels ?? []);
    return source.filter(model => model.isSelectable !== false && !!nonBlank(model.id));
  }

  async function getProviderAllowlist(provider: string, cwd?: string): Promise<ProviderAllowlistSpec> {
    const target = provider.trim();
    const snapshot = await getReadySnapshot(cwd);
    const entry = snapshot.entries.find(item => item.provider === target);
    const fallback = entry ? null : await paseo.config.get().catch(() => null);
    const configured = fallback?.config?.providers?.[target];
    return {
      enabled: entry ? entry.enabled !== false : configured?.enabled !== false,
      shownModels: normalizeShownModels((entry ?? configured)?.shownModels),
    };
  }

  async function getModelCatalog(cwd?: string): Promise<ModelCatalogProvider[]> {
    const snapshot = await getReadySnapshot(cwd);
    const enabledEntries = snapshot.entries.filter(
      entry => entry.enabled !== false && entry.status !== "unavailable",
    );
    const needsConfigFallback =
      enabledEntries.length === 0 || enabledEntries.some(entry => entry.shownModels === undefined);
    const configResult = needsConfigFallback ? await paseo.config.get().catch(() => null) : null;
    const configProviders = configResult?.config?.providers;

    if (enabledEntries.length > 0) {
      return Promise.all(enabledEntries.map(async entry => {
        const rawModels = await resolveSelectableModels(entry.provider, entry.models);
        const models = rawModels.map(toCatalogModel);
        const shownModels = normalizeShownModels(
          entry.shownModels ?? configProviders?.[entry.provider]?.shownModels,
        );
        return {
          provider: entry.provider,
          label: entry.label?.trim() || entry.provider,
          models,
          shownModels,
          subagentModels: filterSubagentModels(models, shownModels),
        };
      }));
    }

    if (!configProviders) return [];
    const fallbackProviders = Object.entries(configProviders)
      .filter(([, cfg]) => cfg?.enabled !== false);
    return Promise.all(fallbackProviders.map(async ([provider, cfg]) => {
      const rawModels = await resolveSelectableModels(provider);
      const models = rawModels.map(toCatalogModel);
      const shownModels = normalizeShownModels(cfg?.shownModels);
      return {
        provider,
        label: provider,
        models,
        shownModels,
        subagentModels: filterSubagentModels(models, shownModels),
      };
    }));
  }

  async function resolveColdStartModel(
    preferred?: ModelProfile | null,
    cwd?: string,
  ): Promise<ModelProfile> {
    if (preferred) {
      const provider = preferred.provider.trim();
      const model = preferred.model.trim();
      const allowlist = await getProviderAllowlist(provider, cwd);
      if (!allowlist.enabled) {
        throw new Error(
          `模型 Provider "${provider}" 未启用，请在 Paseo 设置中启用该 Provider 或在 Board & Bot 设置中更换模型`,
        );
      }
      return {
        provider,
        model,
        thinkingOptionId: nonBlank(preferred.thinkingOptionId),
      };
    }

    const snapshot = await getReadySnapshot(cwd);
    const candidates = snapshot.entries
      .filter(entry => entry.enabled !== false && entry.status !== "unavailable" && entry.status !== "error")
      .sort((a, b) => (a.status === "ready" ? 0 : 1) - (b.status === "ready" ? 0 : 1));

    for (const entry of candidates) {
      const models = await resolveSelectableModels(entry.provider, entry.models);
      if (models.length === 0) continue;
      const defaultModel = models.find(model => model.isDefault);
      if (defaultModel) {
        return { provider: entry.provider, model: defaultModel.id, thinkingOptionId: null };
      }
      const shown = normalizeShownModels(entry.shownModels);
      for (const shownId of shown) {
        const matched = models.find(model => model.id.toLowerCase() === shownId.toLowerCase());
        if (matched) {
          return { provider: entry.provider, model: matched.id, thinkingOptionId: null };
        }
      }
      return { provider: entry.provider, model: models[0]!.id, thinkingOptionId: null };
    }

    throw new Error("没有可用的默认模型，请先在 Paseo 或 Board & Bot 设置中配置");
  }

  function listModes(provider: string, cwd?: string, forceRefresh = false): Promise<readonly ProviderAgentMode[]> {
    return modeCache.get(provider, cwd, forceRefresh);
  }

  return {
    getReadySnapshot,
    getModelCatalog,
    getProviderAllowlist,
    resolveColdStartModel,
    listModes,
  };
}

export type ProviderModelService = ReturnType<typeof createProviderModelService>;
