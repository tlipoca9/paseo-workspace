import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createProviderModelService,
  filterSubagentModels,
  isModelInShownModels,
  normalizeShownModels,
  type ProviderAgentMode,
  type ProviderModelDefinition,
  type ProviderModelPaseoApi,
  type ProviderSnapshotEntry,
} from "./provider-models.ts";

function makeFakePaseo(overrides: {
  snapshot?: () => Promise<{ entries: ProviderSnapshotEntry[] }>;
  waitForReady?: (opts?: { cwd?: string; timeoutMs?: number }) => Promise<{ entries: ProviderSnapshotEntry[] }>;
  listModels?: (provider: string) => Promise<{ models: ProviderModelDefinition[] }>;
  listModes?: (provider: string, opts?: { cwd?: string }) => Promise<{ modes: ProviderAgentMode[] }>;
  configGet?: () => Promise<{ config: { providers?: Record<string, { enabled?: boolean; shownModels?: string[] }> } }>;
}): ProviderModelPaseoApi {
  return {
    providers: {
      snapshot: overrides.snapshot ?? (async () => ({ entries: [] })),
      waitForReady: overrides.waitForReady ?? (async () => ({ entries: [] })),
      listModels: overrides.listModels ?? (async () => ({ models: [] })),
      listModes: overrides.listModes ?? (async () => ({ modes: [] })),
    },
    config: {
      get: overrides.configGet ?? (async () => ({ config: { providers: {} } })),
    },
  } as unknown as ProviderModelPaseoApi;
}

describe("provider-models", () => {
  it("normalizes shownModels and strictly filters subagentModels (empty denies all)", () => {
    assert.deepEqual(normalizeShownModels([" sonnet ", "", "sonnet", "opus"]), ["sonnet", "opus"]);
    assert.equal(isModelInShownModels(["Claude-Sonnet"], "claude-sonnet"), true);
    assert.equal(isModelInShownModels([], "claude-sonnet"), false);
    assert.equal(isModelInShownModels(undefined, "claude-sonnet"), false);

    const models = [{ id: "sonnet" }, { id: "opus" }, { id: "haiku" }];
    assert.deepEqual(filterSubagentModels(models, []), []);
    assert.deepEqual(filterSubagentModels(models, ["OPUS", "haiku"]), [{ id: "opus" }, { id: "haiku" }]);
  });

  it("awaits waitForReady when snapshot is empty or loading and builds separate full vs subagent catalogs", async () => {
    let snapshotCalls = 0;
    let waitCalls = 0;
    const readyEntries: ProviderSnapshotEntry[] = [
      {
        provider: "claude",
        label: "Claude Code",
        status: "ready",
        enabled: true,
        shownModels: ["claude-sonnet-4-5"],
      },
      {
        provider: "codex",
        label: "Codex",
        status: "ready",
        enabled: true,
        shownModels: [],
      },
      {
        provider: "disabled-p",
        label: "Disabled",
        status: "ready",
        enabled: false,
        shownModels: ["x"],
      },
    ];

    const paseo = makeFakePaseo({
      snapshot: async () => {
        snapshotCalls++;
        if (snapshotCalls === 1) {
          return {
            entries: [{ provider: "claude", status: "loading", enabled: true }],
          };
        }
        return { entries: readyEntries };
      },
      waitForReady: async opts => {
        waitCalls++;
        assert.equal(opts?.timeoutMs, 10_000);
        return { entries: readyEntries };
      },
      listModels: async provider => {
        if (provider === "claude") {
          return {
            models: [
              {
                provider: "claude",
                id: "claude-sonnet-4-5",
                label: "Claude Sonnet 4.5",
                isDefault: true,
                thinkingOptions: [{ id: "medium", label: "Medium" }],
              },
              {
                provider: "claude",
                id: "claude-opus-4-5",
                label: "Claude Opus 4.5",
              },
              {
                provider: "claude",
                id: "hidden-nonselectable",
                label: "Hidden",
                isSelectable: false,
              },
            ],
          };
        }
        return {
          models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
        };
      },
    });

    const service = createProviderModelService(paseo);
    const catalog = await service.getModelCatalog();
    assert.equal(waitCalls, 1);
    assert.equal(catalog.length, 2);

    const claude = catalog.find(p => p.provider === "claude")!;
    assert.equal(claude.label, "Claude Code");
    assert.deepEqual(claude.models.map(m => m.id), ["claude-sonnet-4-5", "claude-opus-4-5"]);
    assert.deepEqual(claude.shownModels, ["claude-sonnet-4-5"]);
    assert.deepEqual(claude.subagentModels.map(m => m.id), ["claude-sonnet-4-5"]);

    const codex = catalog.find(p => p.provider === "codex")!;
    assert.deepEqual(codex.models.map(m => m.id), ["gpt-5.4"]);
    assert.deepEqual(codex.shownModels, []);
    assert.deepEqual(codex.subagentModels, []);
  });

  it("falls back to latest snapshot and config.get when waitForReady fails or provider is absent from snapshot", async () => {
    const paseo = makeFakePaseo({
      snapshot: async () => ({ entries: [] }),
      waitForReady: async () => { throw new Error("timeout"); },
      configGet: async () => ({
        config: {
          providers: {
            codex: { enabled: true, shownModels: ["gpt-5.4"] },
            gemini: { enabled: false, shownModels: ["gemini-2.5-pro"] },
          },
        },
      }),
    });

    const service = createProviderModelService(paseo);
    assert.deepEqual(await service.getProviderAllowlist("codex"), {
      enabled: true,
      shownModels: ["gpt-5.4"],
    });
    assert.deepEqual(await service.getProviderAllowlist("gemini"), {
      enabled: false,
      shownModels: ["gemini-2.5-pro"],
    });
  });

  it("resolves cold-start default model with priority isDefault -> shownModels -> first model, and fails closed", async () => {
    const paseo = makeFakePaseo({
      snapshot: async () => ({
        entries: [
          { provider: "codex", status: "ready", enabled: true, shownModels: ["gpt-5.4-mini"] },
          { provider: "disabled-p", status: "ready", enabled: false, shownModels: ["x"] },
        ],
      }),
      listModels: async provider => {
        if (provider === "codex") {
          return {
            models: [
              { provider: "codex", id: "gpt-5.4", label: "GPT-5.4" },
              { provider: "codex", id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
            ],
          };
        }
        return { models: [] };
      },
    });

    const service = createProviderModelService(paseo);

    // Preferred enabled provider succeeds.
    assert.deepEqual(
      await service.resolveColdStartModel({ provider: "codex", model: "gpt-5.4", thinkingOptionId: "high" }),
      { provider: "codex", model: "gpt-5.4", thinkingOptionId: "high" },
    );

    // Preferred disabled provider fails closed.
    await assert.rejects(
      service.resolveColdStartModel({ provider: "disabled-p", model: "x", thinkingOptionId: null }),
      /未启用/,
    );

    // Null preferred picks shownModels match when no isDefault exists.
    assert.deepEqual(await service.resolveColdStartModel(null), {
      provider: "codex",
      model: "gpt-5.4-mini",
      thinkingOptionId: null,
    });

    // Empty providers fail closed with actionable Chinese error.
    const emptyService = createProviderModelService(makeFakePaseo({}));
    await assert.rejects(emptyService.resolveColdStartModel(null), /没有可用的默认模型/);
  });

  it("caches listModes with TTL and retries immediately after failure", async () => {
    let clock = 1_000;
    let calls = 0;
    let failNext = false;
    const paseo = makeFakePaseo({
      listModes: async () => {
        calls++;
        if (failNext) throw new Error("transient");
        return {
          modes: [
            { id: "plan", label: "Plan", colorTier: "planning" },
            { id: "bypassPermissions", label: "Bypass", colorTier: "dangerous" },
          ],
        };
      },
    });

    const service = createProviderModelService(paseo, { cacheTtlMs: 5_000, now: () => clock });
    const first = await service.listModes("claude");
    const second = await service.listModes("claude");
    assert.equal(calls, 1);
    assert.equal(first.length, 2);
    assert.deepEqual(second, first);

    clock += 6_000;
    failNext = true;
    const stale = await service.listModes("claude");
    assert.equal(calls, 2);
    assert.deepEqual(stale, first);

    // Error must not renew TTL, so next call retries immediately.
    failNext = false;
    await service.listModes("claude");
    assert.equal(calls, 3);
  });
});
