import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginAgentHandoffRequest, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  OM_SETTINGS_DEFAULTS,
  resolveWorkerRoute,
  type ObservationalMemorySettings,
} from "../shared/om-contracts.ts";
import { createAgyTranscriptTracker } from "./agy-transcript.ts";
import { ObservationalMemoryLedgerStore } from "./ledger-store.ts";
import {
  boundWorkerMemory,
  computeCompactionProjection,
  computeFullProjection,
  computeObservationCoverage,
  computeObservationPoolMetrics,
  computeProjectionDiff,
  computeVisibleProjection,
  renderSummaryWithBudget,
  selectDropCandidates,
} from "./projection.ts";
import {
  runObserverPass,
  runReflectorAndDropperPass,
  runScheduledPipelineStep,
} from "./pipeline.ts";
import {
  extractOmJsonPayload,
  parseObserverOutput,
  parseReflectorOutput,
} from "./prompts.ts";
import { createObservationalMemoryRuntime } from "./runtime.ts";
import {
  hashRecordId,
  observationLineTokens,
  reflectionLineTokens,
  resolveCompactAfterTokens,
} from "./tokens.ts";
import type { ObservationRecord, ReflectionRecord } from "./types.ts";
import type { OmWorkerRunner, WorkerExecutionRequest } from "./worker-runner.ts";

function makeObservation(
  id: string,
  seq: number,
  content: string,
  relevance: ObservationRecord["relevance"] = "medium",
  sourceEntryIds: string[] = [`seq:${seq}`],
): ObservationRecord {
  const obs = {
    id,
    agentId: "agent-1",
    seq,
    content,
    timestamp: "2026-12-01 12:00",
    relevance,
    sourceEntryIds,
    tokenCount: 0,
    createdAt: "2026-12-01T04:00:00.000Z",
  };
  obs.tokenCount = observationLineTokens(obs);
  return obs;
}

function makeReflection(
  id: string,
  seq: number,
  content: string,
  supportingObservationIds: string[],
): ReflectionRecord {
  const ref = {
    id,
    agentId: "agent-1",
    seq,
    content,
    supportingObservationIds,
    tokenCount: 0,
    createdAt: "2026-12-01T04:00:00.000Z",
  };
  ref.tokenCount = reflectionLineTokens(ref);
  return ref;
}

describe("resolveWorkerRoute", () => {
  it("matches ordered (provider, model) rules with glob patterns and per-role targets", () => {
    const settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      defaultWorkerTarget: "antigravity/gemini-3-flash",
      fallbackWorkerTarget: "codex/gpt-5.4-mini",
      defaultThinkingOptionId: "low",
      workerRoutes: [
        {
          id: "r-disabled",
          enabled: false,
          matchProvider: "codex",
          matchModelPattern: "*",
          observerTarget: "cursor/fast",
          reflectorTarget: "",
          thinkingOptionId: "",
          fallbackTarget: "",
        },
        {
          id: "r-codex-54",
          enabled: true,
          matchProvider: "codex",
          matchModelPattern: "gpt-5.4*",
          observerTarget: "codex/gpt-5.4-mini",
          reflectorTarget: "codex/gpt-5.4",
          thinkingOptionId: "minimal",
          fallbackTarget: "antigravity/gemini-3-flash",
        },
        {
          id: "r-cursor-any",
          enabled: true,
          matchProvider: "cursor,antigravity",
          matchModelPattern: "gemini-3-pro*,claude-opus*",
          observerTarget: "antigravity/gemini-3-flash",
          reflectorTarget: "",
          thinkingOptionId: "",
          fallbackTarget: "",
        },
      ],
    };

    const obsCodex = resolveWorkerRoute(settings, "codex", "gpt-5.4-max", "observer");
    assert.equal(obsCodex.target, "codex/gpt-5.4-mini");
    assert.equal(obsCodex.matchedRuleId, "r-codex-54");
    assert.equal(obsCodex.thinkingOptionId, "minimal");
    assert.equal(obsCodex.fallbackTarget, "antigravity/gemini-3-flash");

    const refCodex = resolveWorkerRoute(settings, "codex", "gpt-5.4-max", "reflector");
    assert.equal(refCodex.target, "codex/gpt-5.4");
    assert.equal(refCodex.matchedRuleId, "r-codex-54");

    const obsCursor = resolveWorkerRoute(settings, "cursor", "claude-opus-4.5", "observer");
    assert.equal(obsCursor.target, "antigravity/gemini-3-flash");
    assert.equal(obsCursor.matchedRuleId, "r-cursor-any");
    assert.equal(obsCursor.thinkingOptionId, "low");
    assert.equal(obsCursor.fallbackTarget, "codex/gpt-5.4-mini");

    // Unmatched model falls back to global defaultWorkerTarget.
    const unmatched = resolveWorkerRoute(settings, "claude", "claude-sonnet-4", "observer");
    assert.equal(unmatched.target, "antigravity/gemini-3-flash");
    assert.equal(unmatched.source, "default");
    assert.equal(unmatched.matchedRuleId, null);

    // Without defaultWorkerTarget, follows active session model.
    const followSession = resolveWorkerRoute(
      { ...OM_SETTINGS_DEFAULTS, workerRoutes: [], defaultWorkerTarget: "" },
      "cursor",
      "gpt-5.4",
      "observer",
    );
    assert.equal(followSession.target, "cursor/gpt-5.4");
    assert.equal(followSession.source, "session");
  });
});

describe("V3 projections, coverage, dropper ranking, and summary budgeting", () => {
  it("computes coverage tiers and ranks dropper candidates deterministically", () => {
    const o1 = makeObservation("000000000001", 1, "Routine command check.", "low");
    const o2 = makeObservation("000000000002", 2, "Critical user preference: Postgres.", "critical");
    const o3 = makeObservation("000000000003", 3, "Medium status note.", "medium");
    const o4 = makeObservation("000000000004", 4, "Older medium note.", "medium");

    const r1 = makeReflection("aaaaaaaaaaa1", 5, "User uses Postgres.", [o2.id, o3.id, o3.id]);
    const r2 = makeReflection("aaaaaaaaaaa2", 6, "Postgres is authoritative.", [o3.id]);

    const coverage = computeObservationCoverage([o1, o2, o3, o4], [r1, r2]);
    assert.equal(coverage.get(o1.id), "none");
    assert.equal(coverage.get(o2.id), "partial");
    assert.equal(coverage.get(o3.id), "strong");
    assert.equal(coverage.get(o4.id), "none");

    // Ranking: strong before partial before none; then low before medium before high before critical; then older first.
    const selected = selectDropCandidates({
      proposedIds: [o4.id, o2.id, o1.id, o3.id, "nonexistent00"],
      activeObservations: [o1, o2, o3, o4],
      coverageById: coverage,
      maxDropsAllowed: 3,
    });
    assert.deepEqual(selected, [o3.id, o2.id, o1.id]);

    const metrics = computeObservationPoolMetrics([o1, o2, o3, o4], 20);
    assert.ok(metrics.poolTokens > 20);
    assert.ok(metrics.maxDropsAllowed >= 1 && metrics.maxDropsAllowed <= 4);
  });

  it("holds reflections/drops on cheap compaction and full-folds once observation pool reaches max", () => {
    const o1 = makeObservation("000000000001", 10, "Old observation text ".repeat(5), "low");
    const o2 = makeObservation("000000000002", 20, "Newer observation text ".repeat(5), "high");
    const r1 = makeReflection("aaaaaaaaaaa1", 10, "Earlier reflection.", [o1.id]);
    const r2 = makeReflection("aaaaaaaaaaa2", 25, "Later reflection.", [o2.id]);
    const drop = {
      agentId: "agent-1",
      observationId: o1.id,
      seq: 25,
      reason: "pool-pruned",
      createdAt: "2026-12-01T04:05:00.000Z",
    };

    // Held boundary at seq=10 with high pool max -> does NOT fold r2 or drop yet.
    const cheap = computeCompactionProjection({
      observations: [o1, o2],
      reflections: [r1, r2],
      drops: [drop],
      lastFullFoldSeq: 10,
      observationsPoolMaxTokens: 5_000,
    });
    assert.equal(cheap.fullFold, false);
    assert.deepEqual(
      cheap.reflections.map((r) => r.id),
      [r1.id],
    );
    assert.deepEqual(
      cheap.observations.map((o) => o.id),
      [o1.id, o2.id],
    );

    // Once pool >= max -> full fold includes r2 and applies drop of o1.
    const fullFold = computeCompactionProjection({
      observations: [o1, o2],
      reflections: [r1, r2],
      drops: [drop],
      lastFullFoldSeq: 10,
      observationsPoolMaxTokens: 10,
    });
    assert.equal(fullFold.fullFold, true);
    assert.deepEqual(
      fullFold.reflections.map((r) => r.id),
      [r1.id, r2.id],
    );
    assert.deepEqual(
      fullFold.observations.map((o) => o.id),
      [o2.id],
    );

    const diff = computeProjectionDiff(
      computeFullProjection({ observations: [o1, o2], reflections: [r1, r2], drops: [drop] }),
      computeVisibleProjection({
        observations: [o1, o2],
        reflections: [r1, r2],
        drops: [drop],
        latestFold: {
          id: 1,
          agentId: "agent-1",
          seq: 20,
          fullFold: false,
          reflectionIds: [r1.id],
          observationIds: [o1.id, o2.id],
          summaryText: "",
          createdAt: "",
        },
      }),
    );
    assert.equal(diff.unfoldedReflections, 1);
    assert.equal(diff.unfoldedDrops, 1);
  });

  it("reserves >=50% budget for observations in renderSummaryWithBudget and bounds worker memory", () => {
    const observations = Array.from({ length: 10 }, (_, i) =>
      makeObservation(
        String(i + 1).padStart(12, "0"),
        i + 1,
        `Observation #${i + 1}: important step completed in src/mod${i}.ts.`,
      ),
    );
    const reflections = Array.from({ length: 8 }, (_, i) =>
      makeReflection(
        `f${String(i + 1).padStart(11, "0")}`,
        i + 1,
        `Reflection #${i + 1}: durable decision about architecture module ${i} with detailed rationale.`,
        [observations[i]!.id],
      ),
    );

    const rendered = renderSummaryWithBudget(reflections, observations, { maxTokens: 360 });
    assert.ok(rendered.observations.length > 0);
    assert.ok(rendered.text.includes("## Observations"));
    assert.ok(rendered.omittedObservations > 0 || rendered.omittedReflections > 0);

    // boundWorkerMemory with observationsFrom: "oldest" keeps oldest observations for Dropper.
    const oldestSlice = boundWorkerMemory(reflections, observations, 120, {
      observationsFrom: "oldest",
    });
    assert.equal(oldestSlice.observations[0]?.id, observations[0]?.id);
  });
});

describe("prompts output parsing & provenance validation", () => {
  it("extracts <om-json> and rejects entries with missing or invented provenance ids", () => {
    const rawObserver = `Sure!\n<om-json>
    {
      "observations": [
        { "content": "User stated they use PostgreSQL 16.", "timestamp": "2026-12-01 12:15", "relevance": "critical", "sourceEntryIds": ["seq:1", "seq:999"] },
        { "content": "Hallucinated item", "timestamp": "2026-12-01 12:15", "relevance": "low", "sourceEntryIds": ["seq:999"] }
      ]
    }
    </om-json>`;
    const parsedObs = parseObserverOutput(rawObserver, new Set(["seq:1", "seq:2"]), "2026-12-01 12:00");
    assert.equal(parsedObs.proposals.length, 1);
    assert.equal(parsedObs.rejectedCount, 1);
    assert.deepEqual(parsedObs.proposals[0]?.sourceEntryIds, ["seq:1"]);

    const rawReflector = "```json\n" +
      JSON.stringify({
        reflections: [
          { content: "Project database is PostgreSQL 16.", supportingObservationIds: ["a1b2c3d4e5f6"] },
          { content: "Unbacked claim.", supportingObservationIds: ["000000000000"] },
        ],
      }) +
      "\n```";
    const parsedRef = parseReflectorOutput(rawReflector, new Set(["a1b2c3d4e5f6"]));
    assert.equal(parsedRef.proposals.length, 1);
    assert.equal(parsedRef.rejectedCount, 1);
  });

  it("repairs common malformed LLM JSON (missing commas, trailing commas, unescaped quotes, comments, raw newlines)", () => {
    const rawMalformed = `<om-json>
    {
      // LLM omitted comma between array objects and between properties, added trailing commas, and left internal quotes unescaped.
      "observations": [
        {
          "content": "User fixed "Redirect" mapping, said "hello", wrote "key": ["a", "b"], and checked {"x": "y"} ok."
          "timestamp": "2026-12-01 12:15",
          "relevance": "high",
          "sourceEntryIds": ["seq:1" "seq:2",],
        }
        {
          "content": "User confirmed "Redirect"
\tworks in packaged app",
          "timestamp": "2026-12-01 12:16",
          "relevance": "critical",
          "sourceEntryIds": ["seq:2"]
        },
      ], /* trailing comma before closing brace */
    }
    </om-json>`;

    const parsed = parseObserverOutput(rawMalformed, new Set(["seq:1", "seq:2"]), "2026-12-01 12:00");
    assert.equal(parsed.rejectedCount, 0);
    assert.equal(parsed.proposals.length, 2);
    assert.equal(
      parsed.proposals[0]?.content,
      'User fixed "Redirect" mapping, said "hello", wrote "key": ["a", "b"], and checked {"x": "y"} ok.',
    );
    assert.deepEqual(parsed.proposals[0]?.sourceEntryIds, ["seq:1", "seq:2"]);
    assert.equal(parsed.proposals[1]?.content, 'User confirmed "Redirect" works in packaged app');
    assert.equal(parsed.proposals[1]?.relevance, "critical");
  });

  it("prefers the last valid <om-json> block, tolerates an unclosed trailing tag, and throws on truncated JSON", () => {
    const multipleBlocks = `Example:
<om-json>{"observations": [{"content": "broken</om-json>
Final answer:
<om-json>{"observations": [{"content": "Final fact", "timestamp": "2026-12-01 12:20", "relevance": "medium", "sourceEntryIds": ["seq:1"]}]}</om-json>`;
    const parsedMulti = parseObserverOutput(multipleBlocks, new Set(["seq:1"]), "2026-12-01 12:00");
    assert.equal(parsedMulti.proposals.length, 1);
    assert.equal(parsedMulti.proposals[0]?.content, "Final fact");

    const unclosedTag = `<om-json>\n{"observations": [{"content": "No closing tag", "timestamp": "2026-12-01 12:21", "relevance": "low", "sourceEntryIds": ["seq:1"]}]}`;
    const parsedUnclosed = parseObserverOutput(unclosedTag, new Set(["seq:1"]), "2026-12-01 12:00");
    assert.equal(parsedUnclosed.proposals.length, 1);
    assert.equal(parsedUnclosed.proposals[0]?.content, "No closing tag");

    assert.throws(() => extractOmJsonPayload('<om-json>{"observations": [{"content": "cut off'), SyntaxError);
  });
});

describe("worker parse-failure retry in pipeline", () => {
  function seedObserverStore(): {
    store: ObservationalMemoryLedgerStore;
    settings: ObservationalMemorySettings;
  } {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    store.ensureAgentMeta("agent-retry", {
      workspaceId: "ws-retry",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/tmp/retry",
    });
    store.upsertSourceEntries([
      {
        agentId: "agent-retry",
        entryId: "seq:1",
        seqStart: 1,
        seqEnd: 1,
        kind: "user_message",
        turnId: "turn-1",
        timestamp: "2026-12-01 12:30",
        serializedText: "[User @ 2026-12-01 12:30]: Keep PostgreSQL 16 and verify JSON repair retry.",
        rawText: "[User @ 2026-12-01 12:30]: Keep PostgreSQL 16 and verify JSON repair retry.",
        tokenCount: 80,
      },
    ]);
    return {
      store,
      settings: {
        ...OM_SETTINGS_DEFAULTS,
        observeAfterTokens: 20,
        reflectAfterTokens: 20,
        observationsPoolTargetTokens: 10,
      },
    };
  }

  it("retries Observer once with parse error feedback on truncated JSON and succeeds on retry", async () => {
    const { store, settings } = seedObserverStore();
    const calls: WorkerExecutionRequest[] = [];
    const runner: OmWorkerRunner = {
      async run(req) {
        calls.push(req);
        if (calls.length === 1) {
          return {
            text: '<om-json>{"observations": [{"content": "truncated',
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        return {
          text: `<om-json>${JSON.stringify({
            observations: [
              {
                content: "User wants PostgreSQL 16 kept and JSON repair retry verified.",
                timestamp: "2026-12-01 12:30",
                relevance: "high",
                sourceEntryIds: ["seq:1"],
              },
            ],
          })}</om-json>`,
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    const result = await runObserverPass({ store, runner, settings, agentId: "agent-retry" });
    assert.equal(result.ran, true);
    assert.equal(result.recorded, 1);
    assert.equal(calls.length, 2);
    assert.ok(!calls[0]!.userPrompt.includes("Retry Notice"));
    assert.ok(calls[1]!.userPrompt.includes("Retry Notice (Strict JSON Required)"));
    assert.equal(store.getAgentMeta("agent-retry")?.lastError, null);
  });

  it("stops after 1 retry on persistent invalid JSON and does not retry runner errors", async () => {
    const { store, settings } = seedObserverStore();
    let parseFailCalls = 0;
    const brokenJsonRunner: OmWorkerRunner = {
      async run(req) {
        parseFailCalls += 1;
        return {
          text: '<om-json>{"observations": [{"content": "still broken',
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    await assert.rejects(() => runObserverPass({ store, runner: brokenJsonRunner, settings, agentId: "agent-retry" }));
    assert.equal(parseFailCalls, 2);
    assert.ok(store.getAgentMeta("agent-retry")?.lastError?.startsWith("Observer failed:"));

    let runnerErrCalls = 0;
    const crashingRunner: OmWorkerRunner = {
      async run() {
        runnerErrCalls += 1;
        throw new Error("provider timeout");
      },
      dispose() {},
    };

    await assert.rejects(
      () => runObserverPass({ store, runner: crashingRunner, settings, agentId: "agent-retry" }),
      /provider timeout/,
    );
    assert.equal(runnerErrCalls, 1);
    assert.equal(store.getAgentMeta("agent-retry")?.lastError, "Observer failed: provider timeout");
  });

  it("retries Reflector and Dropper once on unparseable JSON outputs", async () => {
    const { store, settings } = seedObserverStore();
    const obs1 = makeObservation("111111111111", 1, "Durable preference: use PostgreSQL 16.", "critical");
    const obs2 = makeObservation("222222222222", 2, "Routine status check completed cleanly.", "low");
    obs1.agentId = "agent-retry";
    obs2.agentId = "agent-retry";
    store.appendObservations([obs1, obs2]);
    store.updateAgentMeta("agent-retry", { observedUpToSeq: 2, syncedUpToSeq: 2 });

    const roleCounts: Record<string, number> = { reflector: 0, dropper: 0 };
    const runner: OmWorkerRunner = {
      async run(req) {
        roleCounts[req.role] = (roleCounts[req.role] ?? 0) + 1;
        if (roleCounts[req.role] === 1) {
          return {
            text: "<om-json>{broken",
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        assert.ok(req.userPrompt.includes("Retry Notice (Strict JSON Required)"));
        if (req.role === "reflector") {
          return {
            text: `<om-json>${JSON.stringify({
              reflections: [
                {
                  content: "PostgreSQL 16 is the required database.",
                  supportingObservationIds: [obs1.id],
                },
              ],
            })}</om-json>`,
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        return {
          text: `<om-json>${JSON.stringify({ dropObservationIds: [obs2.id] })}</om-json>`,
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    const result = await runReflectorAndDropperPass({ store, runner, settings, agentId: "agent-retry" });
    assert.equal(result.ran, true);
    assert.equal(result.recordedReflections, 1);
    assert.equal(result.droppedObservations, 1);
    assert.equal(roleCounts.reflector, 2);
    assert.equal(roleCounts.dropper, 2);
    assert.equal(store.getAgentMeta("agent-retry")?.lastError, null);
  });
});

describe("end-to-end Observational Memory runtime, recall tool, and IPC bridge", () => {
  it("runs observer -> reflector -> dropper, serves om_recall, bridges agy/cursor/codex hooks, and handles rollover handoff", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    let settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      observeAfterTokens: 40,
      reflectAfterTokens: 60,
      compactAfterTokens: 200,
      observationsPoolTargetTokens: 15,
      observationsPoolMaxTokens: 25,
      workerRoutes: [
        {
          id: "route-codex",
          enabled: true,
          matchProvider: "codex",
          matchModelPattern: "gpt-5.4*",
          observerTarget: "codex/gpt-5.4-mini",
          reflectorTarget: "codex/gpt-5.4",
          thinkingOptionId: "low",
          fallbackTarget: "",
        },
      ],
    };

    const timelineEntries = [
      {
        provider: "codex",
        turnId: "turn-1",
        timestamp: "2026-12-01T04:00:00.000Z",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ start: 1, end: 1 }],
        collapsed: [],
        item: {
          type: "user_message",
          text: "We are migrating our payments service from MySQL to PostgreSQL 16 and deploying on port 5432 with strict ACID transactions.",
        },
      },
      {
        provider: "codex",
        turnId: "turn-1",
        timestamp: "2026-12-01T04:01:00.000Z",
        seqStart: 2,
        seqEnd: 2,
        sourceSeqRanges: [{ start: 2, end: 2 }],
        collapsed: [],
        item: {
          type: "assistant_message",
          text: "Acknowledged. I checked src/db/pool.ts and prepared the PostgreSQL 16 connection pool configuration.",
        },
      },
    ];

    let providerContextUsed = 120;
    const switchCalls: unknown[] = [];

    const mockPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            id: agentId,
            async refresh() {
              return {
                agent: {
                  id: agentId,
                  workspaceId: "ws-1",
                  cwd: "/tmp/project",
                  provider: "codex",
                  model: "gpt-5.4",
                  status: "idle",
                  labels: {},
                  lastUsage: {
                    contextWindowUsedTokens: providerContextUsed,
                    contextWindowMaxTokens: 200_000,
                  },
                },
              };
            },
            timeline: {
              async refetch() {
                return {
                  requestId: "req-1",
                  agentId,
                  agent: {
                    id: agentId,
                    workspaceId: "ws-1",
                    cwd: "/tmp/project",
                    provider: "codex",
                    model: "gpt-5.4",
                    status: "idle",
                    labels: {},
                    lastUsage: {
                      contextWindowUsedTokens: providerContextUsed,
                      contextWindowMaxTokens: 200_000,
                    },
                  },
                  direction: "tail",
                  projection: "projected",
                  epoch: "epoch-1",
                  reset: false,
                  staleCursor: false,
                  gap: false,
                  window: { minSeq: 1, maxSeq: timelineEntries.length, nextSeq: timelineEntries.length + 1 },
                  startCursor: null,
                  endCursor: null,
                  hasOlder: false,
                  hasNewer: false,
                  entries: timelineEntries,
                  activeSegmentStartSeq: 0,
                  error: null,
                };
              },
            },
            async switchProvider(options: unknown) {
              switchCalls.push(options);
              return { id: agentId };
            },
          };
        },
      },
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                label: "Codex",
                enabled: true,
                models: [{ id: "gpt-5.4", label: "GPT-5.4", contextWindowMaxTokens: 200_000 }],
              },
            ],
          };
        },
        async listModels() {
          return { models: [{ id: "gpt-5.4", label: "GPT-5.4", contextWindowMaxTokens: 200_000 }] };
        },
      },
    } as unknown as PaseoApi;

    const workerCalls: WorkerExecutionRequest[] = [];
    const obs1Content = "User stated payments service is migrating from MySQL to PostgreSQL 16 on port 5432.";
    const obs2Content = "Routine file survey completed on src/db/pool.ts.";
    const obs1Id = hashRecordId(obs1Content);
    const obs2Id = hashRecordId(obs2Content);

    const mockRunner: OmWorkerRunner = {
      async run(req) {
        workerCalls.push(req);
        if (req.role === "observer") {
          return {
            text: `<om-json>${JSON.stringify({
              observations: [
                {
                  content: obs1Content,
                  timestamp: "2026-12-01 12:00",
                  relevance: "critical",
                  sourceEntryIds: ["seq:1"],
                },
                {
                  content: obs2Content,
                  timestamp: "2026-12-01 12:01",
                  relevance: "low",
                  sourceEntryIds: ["seq:2"],
                },
              ],
            })}</om-json>`,
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        if (req.role === "reflector") {
          return {
            text: `<om-json>${JSON.stringify({
              reflections: [
                {
                  content: "Payments service uses PostgreSQL 16 on port 5432 (migrating from MySQL).",
                  supportingObservationIds: [obs1Id],
                },
              ],
            })}</om-json>`,
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        return {
          text: `<om-json>${JSON.stringify({ dropObservationIds: [obs2Id] })}</om-json>`,
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    const runtime = createObservationalMemoryRuntime({
      paseo: mockPaseo,
      getSettings: () => settings,
      store,
      runner: mockRunner,
      enableBridge: true,
    });

    await runtime.start();
    try {
      // 1. agent.open.before injects om_recall + IPC env vars, skips background workers.
      const openReq: PluginSessionOpenRequest = {
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "codex",
        cwd: "/tmp/project",
        reason: "create",
        purpose: "interactive",
        title: "Main",
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        env: {},
        mcpServers: {},
      };
      const openPatch = await runtime.handleSessionOpenBefore(openReq);
      assert.ok(openPatch);
      assert.equal(openPatch.tools?.some((t) => t.name === "om_recall"), true);
      assert.equal(openPatch.env?.PASEO_OM_IPC, runtime.bridge.baseUrl);
      assert.equal(openPatch.env?.PASEO_OM_AGENT_ID, "agent-1");

      const bgPatch = await runtime.handleSessionOpenBefore({ ...openReq, background: true });
      assert.equal(bgPatch, undefined);

      // 2. First turn triggers Observer (routed to codex/gpt-5.4-mini).
      await runtime.handleTurnAfter({
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "codex",
        cwd: "/tmp/project",
        background: false,
        outcomeKind: "completed",
      });
      await runtime.waitForIdle("agent-1");

      assert.equal(workerCalls.length, 1);
      assert.equal(workerCalls[0]?.role, "observer");
      assert.equal(workerCalls[0]?.route.target, "codex/gpt-5.4-mini");
      assert.equal(switchCalls.length, 0);

      // 3. Second turn (small, below observe threshold, total >= reflect threshold) triggers Reflector -> Dropper!
      timelineEntries.push({
        provider: "codex",
        turnId: "turn-2",
        timestamp: "2026-12-01T04:05:00.000Z",
        seqStart: 3,
        seqEnd: 3,
        sourceSeqRanges: [{ start: 3, end: 3 }],
        collapsed: [],
        item: {
          type: "user_message",
          text: "Proceed with the schema migration script now.",
        },
      });
      // Push context above compactAfterTokens to trigger idle same-provider rollover!
      providerContextUsed = 260;

      await runtime.handleTurnAfter({
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "codex",
        cwd: "/tmp/project",
        background: false,
        outcomeKind: "completed",
      });
      await runtime.waitForIdle("agent-1");

      assert.equal(workerCalls.map((c) => c.role).join(","), "observer,reflector,dropper");
      assert.equal(workerCalls[1]?.route.target, "codex/gpt-5.4");
      assert.equal(switchCalls.length, 1);
      assert.deepEqual(switchCalls[0], { provider: "codex", allowSameProvider: true });

      const status = await runtime.getStatus("agent-1");
      assert.equal(status.activeObservations, 1);
      assert.equal(status.droppedObservations, 1);
      assert.equal(status.recordedReflections, 1);

      // 4. om_recall recovers active observation, dropped observation, and reflection with raw source!
      const recallObs = await runtime.recallTool.execute(
        { id: obs2Id },
        {
          agent: {
            id: "agent-1",
            workspaceId: "ws-1",
            parentAgentId: null,
            provider: "codex",
            cwd: "/tmp/project",
            title: "Main",
            background: false,
            metadata: {},
          },
          paseo: mockPaseo,
          signal: new AbortController().signal,
        },
      );
      assert.ok(recallObs.text?.includes("[dropped from active memory]"));
      assert.ok(recallObs.text?.includes("src/db/pool.ts"));

      const refId = hashRecordId("Payments service uses PostgreSQL 16 on port 5432 (migrating from MySQL).");
      const recallRef = await runtime.recallTool.execute(
        { id: refId },
        {
          agent: {
            id: "agent-1",
            workspaceId: "ws-1",
            parentAgentId: null,
            provider: "codex",
            cwd: "/tmp/project",
            title: "Main",
            background: false,
            metadata: {},
          },
          paseo: mockPaseo,
          signal: new AbortController().signal,
        },
      );
      assert.ok(recallRef.text?.includes("Supporting Observations (1)"));
      assert.ok(recallRef.text?.includes("PostgreSQL 16"));

      // 5. agent.handoff.before returns deterministic <observational-memory> + unobserved tail & records fold!
      const handoffReq: PluginAgentHandoffRequest = {
        agentId: "agent-1",
        workspaceId: "ws-1",
        cwd: "/tmp/project",
        title: "Main",
        background: false,
        labels: {},
        metadata: {},
        fromProvider: "codex",
        toProvider: "codex",
        fromModel: "gpt-5.4",
        toModel: "gpt-5.4",
        reason: "session_rollover",
        phase: "first_turn",
        segmentStartSeq: 4,
        handoffText: "<chat-history-summary>default</chat-history-summary>",
        handoffTitle: "Chat History",
        summary: { includedItems: 3, truncated: false, charCount: 50, budgetChars: 1000 },
      };
      const handoffPatch = await runtime.handleHandoffBefore(handoffReq);
      assert.ok(handoffPatch);
      assert.equal(handoffPatch.handoffTitle, "Observational Memory");
      assert.ok(handoffPatch.handoffText?.includes("<observational-memory>"));
      assert.ok(handoffPatch.handoffText?.includes("## Reflections"));
      assert.ok(handoffPatch.handoffText?.includes("## Observations"));
      assert.ok(handoffPatch.handoffText?.includes("## Recent Unobserved Turns"));
      assert.ok(handoffPatch.handoffText?.includes("Proceed with the schema migration script now."));

      const postFoldStatus = await runtime.getStatus("agent-1");
      assert.equal(postFoldStatus.foldCount, 1);

      // 6. Loopback IPC bridge: unauthorized rejected; cursor preCompact + postToolUse + agy dedupe + codex SessionStart!
      const unauthRes = await fetch(`${runtime.bridge.baseUrl}/hook/cursor/pre-compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauthRes.status, 401);

      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${runtime.bridge.token}`,
        "x-paseo-om-agent-id": "agent-1",
      };

      const preCompactRes = await fetch(`${runtime.bridge.baseUrl}/hook/cursor/pre-compact`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ context_tokens: 145_000, context_window_size: 200_000, trigger: "auto" }),
      });
      assert.equal(preCompactRes.status, 200);
      assert.equal(store.getAgentMeta("agent-1")?.bridgeContextTokens, 145_000);
      assert.equal(store.getAgentMeta("agent-1")?.pendingRollover, true);

      // First postToolUse after preCompact injects additional_context; second does NOT duplicate!
      const postTool1 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/cursor/post-tool-use`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ tool_name: "Shell" }),
        })
      ).json()) as Record<string, unknown>;
      assert.equal(typeof postTool1.additional_context, "string");
      assert.ok(String(postTool1.additional_context).includes("<observational-memory>"));

      const postTool2 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/cursor/post-tool-use`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ tool_name: "Shell" }),
        })
      ).json()) as Record<string, unknown>;
      assert.equal(postTool2.additional_context, undefined);

      // Agy PreInvocation deduplicates duplicate symlink delivery by (conversationId, invocationNum).
      store.updateAgentMeta("agent-1", { bridgeCompactEpoch: 5, bridgeInjectedEpoch: 4 });
      const agy1 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/agy/pre-invocation`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ conversationId: "conv-1", invocationNum: 7 }),
        })
      ).json()) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      assert.ok(agy1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes("<observational-memory>"));

      // Reset epoch to prove dedupe blocks duplicate invocationNum=7 even if pending!
      store.updateAgentMeta("agent-1", { bridgeCompactEpoch: 6, bridgeInjectedEpoch: 5 });
      const agyDup = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/agy/pre-invocation`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ conversationId: "conv-1", invocationNum: 7 }),
        })
      ).json()) as Record<string, unknown>;
      assert.deepEqual(agyDup, {});

      // Codex SessionStart(source="compact") returns hookSpecificOutput.additionalContext.
      const codexRes = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/codex/session-start`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ source: "compact" }),
        })
      ).json()) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      assert.equal(codexRes.hookSpecificOutput?.hookEventName, "SessionStart");
      assert.ok(
        codexRes.hookSpecificOutput?.additionalContext?.includes("<observational-memory>"),
      );

      // 7. Real hook bridge script (`hooks/paseo-om-hook.mjs`): fail-open without env, real round-trip with env!
      const hookScript = path.resolve(import.meta.dirname, "../hooks/paseo-om-hook.mjs");
      const runHookScript = (env: NodeJS.ProcessEnv, stdinJson: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const child = execFile(
            process.execPath,
            [hookScript, "codex/session-start"],
            { env, encoding: "utf8" },
            (err, stdout) => {
              if (err) reject(err);
              else resolve(stdout.trim());
            },
          );
          child.stdin?.end(stdinJson);
        });

      const noEnvOut = await runHookScript(
        { PATH: process.env.PATH ?? "" },
        JSON.stringify({ source: "compact" }),
      );
      assert.equal(noEnvOut, "{}");

      const withEnvOut = await runHookScript(
        {
          PATH: process.env.PATH ?? "",
          PASEO_OM_IPC: runtime.bridge.baseUrl,
          PASEO_OM_TOKEN: runtime.bridge.token,
          PASEO_OM_AGENT_ID: "agent-1",
        },
        JSON.stringify({ source: "compact" }),
      );
      const parsedBridgeOut = JSON.parse(withEnvOut) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      assert.equal(parsedBridgeOut.hookSpecificOutput?.hookEventName, "SessionStart");
      assert.ok(
        parsedBridgeOut.hookSpecificOutput?.additionalContext?.includes("<observational-memory>"),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("enforces deliberate-empty backoff, passive mode, fail-open empty handoff, and reset", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    const settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      passive: true,
      observeAfterTokens: 20,
      reflectAfterTokens: 500,
      compactAfterTokens: 100,
    };

    const timelineEntries = [
      {
        provider: "antigravity",
        turnId: "t1",
        timestamp: "2026-12-01T04:00:00.000Z",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ start: 1, end: 1 }],
        collapsed: [],
        item: {
          type: "user_message",
          text: "hello there, checking in briefly for a quick status ping on this repo today",
        },
      },
    ];

    const switchCalls: unknown[] = [];
    let workerCallCount = 0;

    const mockPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            id: agentId,
            async refresh() {
              return {
                agent: {
                  id: agentId,
                  workspaceId: "ws-2",
                  cwd: "/tmp/p2",
                  provider: "antigravity",
                  model: "gemini-3-pro",
                  status: "idle",
                  labels: {},
                  lastUsage: { contextWindowUsedTokens: 500, contextWindowMaxTokens: 1_000_000 },
                },
              };
            },
            timeline: {
              async refetch() {
                return {
                  requestId: "r2",
                  agentId,
                  agent: {
                    id: agentId,
                    workspaceId: "ws-2",
                    cwd: "/tmp/p2",
                    provider: "antigravity",
                    model: "gemini-3-pro",
                    status: "idle",
                    labels: {},
                    lastUsage: { contextWindowUsedTokens: 500, contextWindowMaxTokens: 1_000_000 },
                  },
                  direction: "tail",
                  projection: "projected",
                  epoch: "ep-1",
                  reset: false,
                  staleCursor: false,
                  gap: false,
                  window: { minSeq: 1, maxSeq: timelineEntries.length, nextSeq: timelineEntries.length + 1 },
                  startCursor: null,
                  endCursor: null,
                  hasOlder: false,
                  hasNewer: false,
                  entries: timelineEntries,
                  activeSegmentStartSeq: 0,
                  error: null,
                };
              },
            },
            async switchProvider(opt: unknown) {
              switchCalls.push(opt);
              return { id: agentId };
            },
          };
        },
      },
      providers: {
        async snapshot() {
          return { entries: [] };
        },
      },
    } as unknown as PaseoApi;

    const mockRunner: OmWorkerRunner = {
      async run(req) {
        workerCallCount++;
        return {
          text: `<om-json>{"observations": []}</om-json>`,
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    const runtime = createObservationalMemoryRuntime({
      paseo: mockPaseo,
      getSettings: () => settings,
      store,
      runner: mockRunner,
      enableBridge: false,
    });

    try {
      // Fail-open when zero observations/reflections exist.
      const emptyHandoff = await runtime.handleHandoffBefore({
        agentId: "agent-2",
        workspaceId: "ws-2",
        cwd: "/tmp/p2",
        title: null,
        background: false,
        labels: {},
        metadata: {},
        fromProvider: "antigravity",
        toProvider: "antigravity",
        fromModel: "gemini-3-pro",
        toModel: "gemini-3-pro",
        reason: "session_rollover",
        phase: "first_turn",
        segmentStartSeq: 2,
        handoffText: "<chat-history-summary>keep me</chat-history-summary>",
        handoffTitle: "Chat History",
        summary: { includedItems: 1, truncated: false, charCount: 40, budgetChars: 1000 },
      });
      assert.equal(emptyHandoff, undefined);

      // Turn 1: deliberate empty sets backoff watermark; passive mode prevents auto-rollover!
      await runtime.handleTurnAfter({
        agentId: "agent-2",
        workspaceId: "ws-2",
        provider: "antigravity",
        cwd: "/tmp/p2",
        background: false,
        outcomeKind: "completed",
      });
      await runtime.waitForIdle("agent-2");
      assert.equal(workerCallCount, 1);
      assert.equal(switchCalls.length, 0);

      // Turn 2 with tiny delta (< observeAfterTokens): backoff prevents re-running observer!
      timelineEntries.push({
        provider: "antigravity",
        turnId: "t2",
        timestamp: "2026-12-01T04:01:00.000Z",
        seqStart: 2,
        seqEnd: 2,
        sourceSeqRanges: [{ start: 2, end: 2 }],
        collapsed: [],
        item: { type: "user_message", text: "ok" },
      });
      await runtime.handleTurnAfter({
        agentId: "agent-2",
        workspaceId: "ws-2",
        provider: "antigravity",
        cwd: "/tmp/p2",
        background: false,
        outcomeKind: "completed",
      });
      await runtime.waitForIdle("agent-2");
      assert.equal(workerCallCount, 1);

      // Reset action clears ledger cleanly.
      const resetRes = await runtime.triggerAction("agent-2", "reset");
      assert.equal(resetRes.ok, true);
      assert.equal(resetRes.status.unobservedTokens, 0);
    } finally {
      await runtime.dispose();
    }
  });

  it("dispatches manual observe/reflect/rollover asynchronously without blocking RPC and blocks concurrent runs", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    const settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      observeAfterTokens: 50_000,
      reflectAfterTokens: 50_000,
    };

    const timelineEntries = [
      {
        provider: "cursor",
        turnId: "t1",
        timestamp: "2026-12-01T05:30:00.000Z",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ start: 1, end: 1 }],
        collapsed: [],
        item: {
          type: "user_message",
          text: "Trigger a long-running manual observer task that exceeds 30 seconds in production.",
        },
      },
    ];

    const switchCalls: unknown[] = [];
    const listModelsCalls: string[] = [];
    const mockPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            id: agentId,
            async refresh() {
              return {
                agent: {
                  id: agentId,
                  workspaceId: "ws-async",
                  cwd: "/tmp/async",
                  provider: "cursor",
                  model: "gemini-4-neon",
                  status: "idle",
                  labels: {},
                  lastUsage: { contextWindowUsedTokens: 1_000, contextWindowMaxTokens: 200_000 },
                },
              };
            },
            timeline: {
              async refetch() {
                return {
                  requestId: "r-async",
                  agentId,
                  agent: {
                    id: agentId,
                    workspaceId: "ws-async",
                    cwd: "/tmp/async",
                    provider: "cursor",
                    model: "gemini-4-neon",
                    status: "idle",
                    labels: {},
                    lastUsage: { contextWindowUsedTokens: 1_000, contextWindowMaxTokens: 200_000 },
                  },
                  direction: "tail",
                  projection: "projected",
                  epoch: "ep-async",
                  reset: false,
                  staleCursor: false,
                  gap: false,
                  window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
                  startCursor: null,
                  endCursor: null,
                  hasOlder: false,
                  hasNewer: false,
                  entries: timelineEntries,
                  activeSegmentStartSeq: 0,
                  error: null,
                };
              },
            },
            async switchProvider(opt: unknown) {
              switchCalls.push(opt);
              return { id: agentId };
            },
          };
        },
      },
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "cursor",
                label: "Cursor",
                enabled: true,
                status: "ready",
                models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
              },
              {
                provider: "codex",
                label: "Codex",
                enabled: true,
                status: "ready",
                models: [],
              },
              {
                provider: "claude",
                label: "Claude",
                enabled: true,
                status: "unavailable",
                models: [],
              },
            ],
          };
        },
        async listModels(providerId: string) {
          listModelsCalls.push(providerId);
          return { models: [{ id: "gpt-5.4", label: "GPT-5.4" }] };
        },
      },
    } as unknown as PaseoApi;

    let releaseWorker: ((text: string) => void) | null = null;
    let rejectWorker: ((err: Error) => void) | null = null;
    let workerInvocations = 0;

    const mockRunner: OmWorkerRunner = {
      run(req) {
        workerInvocations++;
        return new Promise((resolve, reject) => {
          releaseWorker = (text: string) =>
            resolve({ text, usedTarget: req.route.target, usedFallback: false });
          rejectWorker = reject;
        });
      },
      dispose() {},
    };

    const runtime = createObservationalMemoryRuntime({
      paseo: mockPaseo,
      getSettings: () => settings,
      store,
      runner: mockRunner,
      enableBridge: false,
    });

    const snapshots: Array<{ activity: string; lastActionCode?: string; lastOk?: boolean }> = [];
    const unsubscribe = runtime.subscribe("agent-async", (snap) => {
      snapshots.push({
        activity: snap.activity,
        lastActionCode: snap.lastActionResult?.actionCode,
        lastOk: snap.lastActionResult?.ok,
      });
    });

    try {
      // listModels skips unavailable providers and only probes ready providers missing snapshot models.
      const listed = await runtime.listModels();
      assert.deepEqual(listModelsCalls, ["codex"]);
      assert.equal(listed.models.length, 2);

      // Manual observe returns immediately while worker is still pending (never blocks 30s RPC timeout).
      const observeStart = await runtime.triggerAction("agent-async", "observe");
      assert.equal(observeStart.ok, true);
      assert.equal(observeStart.pending, true);
      assert.equal(observeStart.actionCode, "observe_started");
      assert.equal(observeStart.status.activity, "observing");

      // Concurrent trigger while worker is in-flight is rejected cleanly without spawning a 2nd worker.
      const concurrent = await runtime.triggerAction("agent-async", "observe");
      assert.equal(concurrent.ok, false);
      assert.equal(concurrent.actionCode, "worker_in_flight");
      assert.equal(workerInvocations, 1);

      // Finish the deferred observer worker and wait for background completion.
      const obsContent = "Manual observe completed asynchronously without RPC timeout.";
      releaseWorker!(
        `<om-json>${JSON.stringify({
          observations: [
            {
              content: obsContent,
              timestamp: "2026-12-01 13:38",
              relevance: "high",
              sourceEntryIds: ["seq:1"],
            },
          ],
        })}</om-json>`,
      );
      await runtime.waitForIdle("agent-async");

      const afterObserve = await runtime.getStatus("agent-async");
      assert.equal(afterObserve.activity, "idle");
      assert.equal(afterObserve.activeObservations, 1);
      assert.equal(afterObserve.lastActionResult?.ok, true);
      assert.equal(afterObserve.lastActionResult?.actionCode, "observe_done_via");

      // Manual reflect failure propagates via lastActionResult and clears activity back to idle.
      const reflectStart = await runtime.triggerAction("agent-async", "reflect");
      assert.equal(reflectStart.ok, true);
      assert.equal(reflectStart.pending, true);
      assert.equal(reflectStart.actionCode, "reflect_started");
      assert.equal(reflectStart.status.activity, "reflecting");

      rejectWorker!(new Error("simulated worker failure"));
      await runtime.waitForIdle("agent-async");

      const afterReflectErr = await runtime.getStatus("agent-async");
      assert.equal(afterReflectErr.activity, "idle");
      assert.equal(afterReflectErr.lastActionResult?.ok, false);
      assert.equal(afterReflectErr.lastActionResult?.actionCode, "reflect_failed");

      // Manual rollover also dispatches asynchronously and records completion.
      const rolloverStart = await runtime.triggerAction("agent-async", "rollover");
      assert.equal(rolloverStart.ok, true);
      assert.equal(rolloverStart.pending, true);
      assert.equal(rolloverStart.actionCode, "rollover_started");
      await runtime.waitForIdle("agent-async");

      assert.equal(switchCalls.length, 1);
      const afterRollover = await runtime.getStatus("agent-async");
      assert.equal(afterRollover.activity, "idle");
      assert.equal(afterRollover.lastActionResult?.ok, true);
      assert.equal(afterRollover.lastActionResult?.actionCode, "rollover_success");
      assert.ok(snapshots.some((s) => s.activity === "observing"));
      assert.ok(snapshots.some((s) => s.lastActionCode === "observe_done_via" && s.lastOk === true));
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  });

  it("defers auto and manual rollover when background work, permissions, or subagents are active, but allows daemon watches", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    const settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      observeAfterTokens: 999_999,
      reflectAfterTokens: 999_999,
      compactAfterTokens: 500,
      autoRolloverEnabled: true,
      passive: false,
    };

    const switchCalls: unknown[] = [];
    let currentBackgroundWork: { count: number; runningCount?: number } | undefined;
    let currentPendingPermissions: Array<{ id: string }> = [];
    let switchError: Error | null = null;
    let currentContextTokens = 900;

    const mockPaseo = {
      agents: {
        ref(agentId: string) {
          const buildAgent = () => ({
            id: agentId,
            provider: "cursor",
            model: "claude-4.6-sonnet",
            cwd: "/tmp/proj",
            workspaceId: "ws-1",
            status: "idle",
            labels: {},
            pendingPermissions: currentPendingPermissions,
            ...(currentBackgroundWork ? { backgroundWork: currentBackgroundWork } : {}),
            lastUsage: {
              contextWindowUsedTokens: currentContextTokens,
              contextWindowMaxTokens: 200_000,
            },
          });
          return {
            async refresh() {
              return { agent: buildAgent() };
            },
            timeline: {
              async refetch() {
                return {
                  epoch: "ep-bg",
                  staleCursor: false,
                  reset: false,
                  activeSegmentStartSeq: 0,
                  window: { minSeq: 1, maxSeq: 1 },
                  agent: buildAgent(),
                  entries: [
                    {
                      seqStart: 1,
                      seqEnd: 1,
                      timestamp: "2026-12-01T16:00:00Z",
                      item: { type: "user_message", text: "Kick off background work" },
                    },
                  ],
                };
              },
            },
            async switchProvider(opt: unknown) {
              switchCalls.push(opt);
              if (switchError) throw switchError;
              return null;
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const runtime = createObservationalMemoryRuntime({
      paseo: mockPaseo,
      getSettings: () => settings,
      store,
      runner: {
        async run() {
          throw new Error("worker not expected");
        },
        dispose() {},
      },
      enableBridge: false,
    });

    try {
      store.ensureAgentMeta("agent-bg", {
        provider: "cursor",
        model: "claude-4.6-sonnet",
        cwd: "/tmp/proj",
      });
      store.appendObservations([
        {
          id: "bgobs0000001",
          agentId: "agent-bg",
          seq: 1,
          content: "Existing memory",
          timestamp: "2026-12-01 16:00",
          relevance: "high",
          tokenCount: 10,
          sourceEntryIds: ["seq:1"],
          createdAt: "2026-12-01T16:00:00Z",
        },
      ]);

      // 1. Running provider background work defers auto-rollover without calling switchProvider or setting lastError.
      currentBackgroundWork = { count: 1, runningCount: 1 };
      await runtime.handleTurnAfter({
        agentId: "agent-bg",
        workspaceId: "ws-1",
        provider: "cursor",
        cwd: "/tmp/proj",
        background: false,
        outcomeKind: "completed",
      });
      assert.equal(switchCalls.length, 0);
      assert.equal(store.getAgentMeta("agent-bg")?.pendingRollover, true);
      assert.equal(store.getAgentMeta("agent-bg")?.lastError, null);

      // Manual rollover also defers cleanly with rollover_deferred_background_work.
      const manualBg = await runtime.triggerAction("agent-bg", "rollover");
      assert.equal(manualBg.ok, false);
      assert.equal(manualBg.actionCode, "rollover_deferred_background_work");
      assert.equal(switchCalls.length, 0);

      // 2. Pending permission request defers rollover.
      currentBackgroundWork = undefined;
      currentPendingPermissions = [{ id: "perm-1" }];
      const manualPerm = await runtime.triggerAction("agent-bg", "rollover");
      assert.equal(manualPerm.ok, false);
      assert.equal(manualPerm.actionCode, "rollover_deferred_permissions");
      assert.equal(switchCalls.length, 0);

      // 3. Server-side running subagent rejection defers rollover without recording a permanent lastError.
      currentPendingPermissions = [];
      switchError = new Error("Cannot switch provider while agent agent-bg has running subagents");
      await runtime.handleTurnAfter({
        agentId: "agent-bg",
        workspaceId: "ws-1",
        provider: "cursor",
        cwd: "/tmp/proj",
        background: false,
        outcomeKind: "completed",
      });
      assert.equal(switchCalls.length, 1);
      assert.equal(store.getAgentMeta("agent-bg")?.pendingRollover, true);
      assert.equal(store.getAgentMeta("agent-bg")?.lastError, null);

      const manualSub = await runtime.triggerAction("agent-bg", "rollover");
      assert.equal(manualSub.ok, true);
      assert.equal(manualSub.pending, true);
      await runtime.waitForIdle("agent-bg");
      const statusAfterSubDefer = await runtime.getStatus("agent-bg");
      assert.equal(statusAfterSubDefer.lastError, null);
      assert.equal(statusAfterSubDefer.lastActionResult?.ok, false);
      assert.equal(statusAfterSubDefer.lastActionResult?.actionCode, "rollover_deferred_subagents");

      // 4. Once subagents finish, daemon-owned background work (runningCount: 0, e.g. heartbeat)
      // does NOT block rollover, and the deferred rollover succeeds on the next turn.
      switchError = null;
      currentBackgroundWork = { count: 1, runningCount: 0 };
      currentContextTokens = 900;
      await runtime.handleTurnAfter({
        agentId: "agent-bg",
        workspaceId: "ws-1",
        provider: "cursor",
        cwd: "/tmp/proj",
        background: false,
        outcomeKind: "completed",
      });
      assert.equal(switchCalls.length, 3);
      assert.equal(store.getAgentMeta("agent-bg")?.pendingRollover, false);
      assert.equal(store.getAgentMeta("agent-bg")?.lastError, null);
    } finally {
      await runtime.dispose();
    }
  });

  it("caps Antigravity rollover window below its built-in ~512k CHECKPOINT ceiling", () => {
    const ratioSettings = {
      compactAfterTokensMode: "ratio" as const,
      compactAfterTokens: 81_000,
      compactAfterTokensRatio: 0.68,
    };
    // 1M Antigravity window caps at 500k -> 340k, safely below Antigravity's ~512k CHECKPOINT.
    assert.equal(resolveCompactAfterTokens(ratioSettings, 1_048_576, "antigravity"), 340_000);
    // Smaller Antigravity windows keep their real size.
    assert.equal(resolveCompactAfterTokens(ratioSettings, 200_000, "antigravity"), 136_000);
    // Other providers keep their full advertised window.
    assert.equal(resolveCompactAfterTokens(ratioSettings, 1_048_576, "codex"), 713_031);
    assert.equal(resolveCompactAfterTokens(ratioSettings, 1_048_576, "cursor"), 713_031);

    // Calibrated mode preserves small thresholds and clamps oversized ones below 85% of cap.
    const calibratedSmall = {
      compactAfterTokensMode: "calibrated" as const,
      compactAfterTokens: 81_000,
      compactAfterTokensRatio: 0.68,
    };
    assert.equal(resolveCompactAfterTokens(calibratedSmall, 1_048_576, "antigravity"), 81_000);
    const calibratedHuge = {
      compactAfterTokensMode: "calibrated" as const,
      compactAfterTokens: 600_000,
      compactAfterTokensRatio: 0.68,
    };
    assert.equal(resolveCompactAfterTokens(calibratedHuge, 1_048_576, "antigravity"), 425_000);
  });

  it("detects Antigravity CHECKPOINT compactions from transcriptPath and injects nested systemMessage once", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-om-agy-"));
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");
    const store = new ObservationalMemoryLedgerStore(":memory:");

    const mockRunner: OmWorkerRunner = {
      async run() {
        return { text: `<om-json>{"observations":[]}</om-json>`, usedTarget: "antigravity", usedFallback: false };
      },
      dispose() {},
    };

    const runtime = createObservationalMemoryRuntime({
      getSettings: () => OM_SETTINGS_DEFAULTS,
      store,
      runner: mockRunner,
      enableBridge: true,
    });

    try {
      await runtime.start();
      store.ensureAgentMeta("agent-agy", {
        workspaceId: "ws-agy",
        cwd: tmpDir,
        provider: "antigravity",
        model: "gemini-4-neon",
      });
      store.appendObservations([
        {
          ...makeObservation("aaaaaaaaaaaa", 10, "Hyper sandbox mounts host vsock into node daemon.", "high"),
          agentId: "agent-agy",
        },
      ]);

      // Seed transcript with an already-occurred CHECKPOINT that had no <observational-memory> after it.
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 400_000, cache_read_tokens: 112_000 }),
          JSON.stringify({ step_index: 2, type: "CHECKPOINT", content: "# Resuming from a compaction" }),
          JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", input_tokens: 12_000, cache_read_tokens: 30_000 }),
        ].join("\n") + "\n",
      );

      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${runtime.bridge.token}`,
        "x-paseo-om-agent-id": "agent-agy",
      };

      // First PreInvocation detects un-injected CHECKPOINT and injects nested protojson systemMessage.
      const res1 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/agy/pre-invocation`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            conversationId: "conv-agy",
            invocationNum: 10,
            transcriptPath,
          }),
        })
      ).json()) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      assert.ok(
        res1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes("<observational-memory>"),
      );
      assert.ok(
        res1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes("Hyper sandbox mounts host vsock"),
      );
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeContextTokens, 42_000);
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeCompactEpoch, 1);
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeInjectedEpoch, 1);

      // Next PreInvocation without a new CHECKPOINT returns empty (no duplicate injection).
      const res2 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/agy/pre-invocation`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            conversationId: "conv-agy",
            invocationNum: 11,
            transcriptPath,
          }),
        })
      ).json()) as Record<string, unknown>;
      assert.deepEqual(res2, {});

      // Append injected system message + a second CHECKPOINT mid-turn; PostInvocation arms next PreInvocation.
      appendFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", content: "<observational-memory>\n## Observations\n</observational-memory>" }),
          JSON.stringify({ step_index: 5, type: "CHECKPOINT", content: "# Resuming from a compaction" }),
          JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 35_000 }),
        ].join("\n") + "\n",
      );

      await fetch(`${runtime.bridge.baseUrl}/hook/agy/post-invocation`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          conversationId: "conv-agy",
          invocationNum: 11,
          transcriptPath,
        }),
      });
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeCompactEpoch, 2);
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeInjectedEpoch, 1);
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeContextTokens, 45_000);

      const res3 = (await (
        await fetch(`${runtime.bridge.baseUrl}/hook/agy/pre-invocation`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            conversationId: "conv-agy",
            invocationNum: 12,
            transcriptPath,
          }),
        })
      ).json()) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      assert.ok(
        res3.injectSteps?.[0]?.systemMessage?.systemMessage?.includes("<observational-memory>"),
      );
      assert.equal(store.getAgentMeta("agent-agy")?.bridgeInjectedEpoch, 2);

      // Fresh tracker (simulating plugin reload) sees OM after last CHECKPOINT -> no duplicate injection.
      appendFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: 7,
          type: "SYSTEM_MESSAGE",
          content: "<observational-memory>\n## Observations\n</observational-memory>",
        }) + "\n",
      );
      const freshTracker = createAgyTranscriptTracker();
      const reloadedScan = freshTracker.inspect(transcriptPath);
      assert.equal(reloadedScan.initialScan, true);
      assert.equal(reloadedScan.checkpointCount, 2);
      assert.equal(reloadedScan.hasUninjectedCheckpoint, false);
      assert.equal(reloadedScan.lastContextTokens, 45_000);
    } finally {
      await runtime.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("arms Antigravity injection on silent turn-end context drop without double-arming after bridge injection", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    let providerContextUsed = 260_000;

    const mockPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            id: agentId,
            async refresh() {
              return {
                agent: {
                  id: agentId,
                  workspaceId: "ws-drop",
                  cwd: "/tmp/drop",
                  provider: "antigravity",
                  model: "gemini-4-neon",
                  status: "idle",
                  labels: {},
                  lastUsage: {
                    contextWindowUsedTokens: providerContextUsed,
                    contextWindowMaxTokens: 1_048_576,
                  },
                },
              };
            },
            async switchProvider() {
              return {};
            },
            timeline: {
              async refetch() {
                return {
                  epoch: "ep-drop",
                  staleCursor: false,
                  reset: false,
                  activeSegmentStartSeq: 0,
                  window: { maxSeq: 1 },
                  entries: [],
                };
              },
            },
          };
        },
      },
      providers: {
        async snapshot() {
          return { entries: [] };
        },
        async listModels() {
          return { models: [] };
        },
      },
    } as unknown as PaseoApi;

    const mockRunner: OmWorkerRunner = {
      async run() {
        return { text: `<om-json>{"observations":[]}</om-json>`, usedTarget: "antigravity", usedFallback: false };
      },
      dispose() {},
    };

    const runtime = createObservationalMemoryRuntime({
      paseo: mockPaseo,
      getSettings: () => ({ ...OM_SETTINGS_DEFAULTS, autoRolloverEnabled: false }),
      store,
      runner: mockRunner,
      enableBridge: false,
    });

    try {
      store.ensureAgentMeta("agent-drop", {
        workspaceId: "ws-drop",
        cwd: "/tmp/drop",
        provider: "antigravity",
        model: "gemini-4-neon",
      });
      store.updateAgentMeta("agent-drop", { providerContextTokens: 260_000 });

      // Silent mid-turn compaction drops context from 260k -> 45k.
      providerContextUsed = 45_000;
      await runtime.handleTurnAfter({
        agentId: "agent-drop",
        workspaceId: "ws-drop",
        provider: "antigravity",
        cwd: "/tmp/drop",
        background: false,
        outcomeKind: "completed",
      });
      assert.equal(store.getAgentMeta("agent-drop")?.bridgeCompactEpoch, 1);
      assert.equal(store.getAgentMeta("agent-drop")?.bridgeInjectedEpoch, 0);
    } finally {
      await runtime.dispose();
    }
  });

  it("drains multi-chunk Observer backlog in one scheduled step and runs overdue Reflector without starvation", async () => {
    const store = new ObservationalMemoryLedgerStore(":memory:");
    const agentId = "agent-drain";
    store.ensureAgentMeta(agentId, {
      workspaceId: "ws-drain",
      cwd: "/tmp/drain",
      provider: "antigravity",
      model: "gemini-4-neon",
    });

    // 3 entries of 90 tokens each (270 total) with chunk max 100 -> requires 3 Observer chunks.
    const filler = "x".repeat(360);
    store.upsertSourceEntries([
      {
        agentId,
        entryId: "seq:1",
        seqStart: 1,
        seqEnd: 1,
        timestamp: "2026-12-02 10:00",
        kind: "tool_call",
        turnId: "t-big",
        serializedText: filler,
        rawText: filler,
        tokenCount: 90,
      },
      {
        agentId,
        entryId: "seq:2",
        seqStart: 2,
        seqEnd: 2,
        timestamp: "2026-12-02 10:01",
        kind: "tool_call",
        turnId: "t-big",
        serializedText: filler,
        rawText: filler,
        tokenCount: 90,
      },
      {
        agentId,
        entryId: "seq:3",
        seqStart: 3,
        seqEnd: 3,
        timestamp: "2026-12-02 10:02",
        kind: "tool_call",
        turnId: "t-big",
        serializedText: filler,
        rawText: filler,
        tokenCount: 90,
      },
    ]);
    store.updateAgentMeta(agentId, { syncedUpToSeq: 3 });

    const calls: string[] = [];
    let obsIdx = 0;
    const obsContents = [
      "Chunk 1 verified host kernel modules.",
      "Chunk 2 confirmed Pingora dispatch path.",
      "Chunk 3 verified log-sidecar CLS uploader.",
    ];
    const mockRunner: OmWorkerRunner = {
      async run(req) {
        calls.push(req.role);
        if (req.role === "observer") {
          const i = obsIdx++;
          const seqId = `seq:${i + 1}`;
          return {
            text: `<om-json>${JSON.stringify({
              observations: [
                {
                  content: obsContents[i],
                  relevance: "high",
                  sourceEntryIds: [seqId],
                },
              ],
            })}</om-json>`,
            usedTarget: req.route.target,
            usedFallback: false,
          };
        }
        const firstObsId = hashRecordId(obsContents[0]!);
        return {
          text: `<om-json>${JSON.stringify({
            reflections: [
              {
                content: "Hyper sandbox combines Pingora proxy and CLS log sidecar.",
                supportingObservationIds: [firstObsId],
              },
            ],
          })}</om-json>`,
          usedTarget: req.route.target,
          usedFallback: false,
        };
      },
      dispose() {},
    };

    const settings: ObservationalMemorySettings = {
      ...OM_SETTINGS_DEFAULTS,
      observeAfterTokens: 50,
      reflectAfterTokens: 100, // 270 >= 2 * 100 -> overdue, must not starve Reflector
      observerChunkMaxTokens: 100,
    };

    const result = await runScheduledPipelineStep({
      store,
      runner: mockRunner,
      settings,
      agentId,
    });

    assert.equal(result.stage, "observer_and_reflector");
    assert.equal(result.observerPasses, 3);
    assert.deepEqual(calls, ["observer", "observer", "observer", "reflector"]);
    assert.equal(store.getAgentMeta(agentId)?.observedUpToSeq, 3);
    assert.equal(store.getAgentMeta(agentId)?.reflectedUpToSeq, 3);
    assert.equal(store.listObservations(agentId).length, 3);
    assert.equal(store.listReflections(agentId).length, 1);
  });
});
