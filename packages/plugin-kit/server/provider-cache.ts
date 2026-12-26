interface ModelSource<Model> {
  listModels(provider: string): Promise<{ models?: readonly Model[] }>;
}

interface Options {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

// Bind one cache per Paseo connection so provider names never mix across hosts.
export function createProviderModelCache<Model>(
  providers: ModelSource<Model>,
  { ttlMs = 60_000, maxEntries = 64, now = Date.now }: Options = {},
) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("Invalid model cache capacity");
  type Models = readonly Model[];
  const cached = new Map<string, { models: Models; expires: number }>();
  const pending = new Map<string, Promise<Models>>();

  async function load(provider: string, previous?: Models): Promise<Models> {
    try {
      const result = await providers.listModels(provider);
      if (!Array.isArray(result?.models)) return previous ?? [];
      const models = result.models;
      cached.delete(provider);
      if (cached.size >= maxEntries) cached.delete(cached.keys().next().value!);
      cached.set(provider, { models, expires: now() + ttlMs });
      return models;
    } catch {
      // Do not renew the TTL on failure. The next lookup can retry immediately.
      return previous ?? [];
    }
  }

  return {
    get(provider: string, forceRefresh = false): Promise<Models> {
      const entry = cached.get(provider);
      if (!forceRefresh && entry && now() < entry.expires) return Promise.resolve(entry.models);
      const running = pending.get(provider);
      if (running) return running;
      const request = load(provider, entry?.models).finally(() => pending.delete(provider));
      pending.set(provider, request);
      return request;
    },
  };
}
