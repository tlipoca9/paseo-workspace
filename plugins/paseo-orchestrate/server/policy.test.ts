import assert from "node:assert/strict";
import test from "node:test";
import {
  ORCHESTRATE_METADATA_KEY,
  ORCHESTRATE_ROLE_LABEL,
  ORCHESTRATE_SETTINGS_DEFAULTS,
} from "../shared/contracts.ts";
import { resolveValidatedThinkingOption } from "./catalog.ts";
import {
  buildExecutorAssignmentPrompt,
  buildOrchestratorSystemPrompt,
  isExecutorAgent,
  isOrchestrateActive,
  resolveExecutorTarget,
} from "./policy.ts";

test("detects executor role label and prevents recursive orchestration", () => {
  assert.equal(isExecutorAgent({ [ORCHESTRATE_ROLE_LABEL]: "executor" }), true);
  assert.equal(isExecutorAgent({}), false);
});

test("resolves active state from per-agent metadata with default fallback", () => {
  assert.equal(isOrchestrateActive({}, ORCHESTRATE_SETTINGS_DEFAULTS), false);
  assert.equal(
    isOrchestrateActive({}, { ...ORCHESTRATE_SETTINGS_DEFAULTS, enabledByDefault: true }),
    true,
  );
  assert.equal(
    isOrchestrateActive(
      { [ORCHESTRATE_METADATA_KEY]: true },
      { ...ORCHESTRATE_SETTINGS_DEFAULTS, enabledByDefault: false },
    ),
    true,
  );
  assert.equal(
    isOrchestrateActive(
      { [ORCHESTRATE_METADATA_KEY]: false },
      { ...ORCHESTRATE_SETTINGS_DEFAULTS, enabledByDefault: true },
    ),
    false,
  );
});

test("resolves executor target with safe same-provider mode inheritance and default medium thinking preference", () => {
  const inherited = resolveExecutorTarget({
    parentProvider: "antigravity",
    parentModel: "gemini-4-neon",
    parentModeId: "full-access",
    settings: ORCHESTRATE_SETTINGS_DEFAULTS,
  });
  assert.deepEqual(inherited, {
    provider: "antigravity",
    model: "gemini-4-neon",
    providerSpec: "antigravity/gemini-4-neon",
    requestedThinking: "medium",
    modeId: "full-access",
  });

  const crossProvider = resolveExecutorTarget({
    parentProvider: "antigravity",
    parentModel: "gemini-4-neon",
    parentModeId: "full-access",
    settings: {
      ...ORCHESTRATE_SETTINGS_DEFAULTS,
      executorProvider: "pi",
      executorModel: "gpt-5.6-sol",
      executorThinking: "low",
      executorModeId: "",
    },
  });
  assert.deepEqual(crossProvider, {
    provider: "pi",
    model: "gpt-5.6-sol",
    providerSpec: "pi/gpt-5.6-sol",
    requestedThinking: "low",
  });
});

test("validates thinking option against model capabilities and falls back safely", () => {
  assert.deepEqual(
    resolveValidatedThinkingOption({
      requested: "LOW",
      modelId: "gpt-5.6-sol",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOptionId: "high",
    }),
    { thinkingOptionId: "low", fallbackNote: null },
  );

  const fallback = resolveValidatedThinkingOption({
    requested: "medium",
    modelId: "gemini-4-neon",
    thinkingOptions: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    defaultThinkingOptionId: "high",
  });
  assert.equal(fallback.thinkingOptionId, "high");
  assert.ok(fallback.fallbackNote?.includes('fell back to "high"'));

  const unsupported = resolveValidatedThinkingOption({
    requested: "medium",
    modelId: "plain-model",
    thinkingOptions: [],
    defaultThinkingOptionId: null,
  });
  assert.equal(unsupported.thinkingOptionId, undefined);
  assert.ok(unsupported.fallbackNote?.includes("not supported"));
});

test("builds focused assignment and orchestrator prompts", () => {
  const prompt = buildExecutorAssignmentPrompt({
    title: "Add CSV parser",
    assignment: "Implement RFC 4180 CSV parser.",
    files: ["shared/csv.ts"],
    checks: ["npm test"],
    constraints: ["Zero external deps"],
  });
  assert.ok(prompt.includes("# Assignment: Add CSV parser"));
  assert.ok(prompt.includes("- shared/csv.ts"));
  assert.ok(prompt.includes("- npm test"));
  assert.ok(prompt.includes("- Zero external deps"));

  const sys = buildOrchestratorSystemPrompt({
    ...ORCHESTRATE_SETTINGS_DEFAULTS,
    executorProvider: "pi",
    executorModel: "gpt-5.6-sol",
  });
  assert.ok(sys.includes("execute_task"));
  assert.ok(sys.includes("pi/gpt-5.6-sol"));
});
