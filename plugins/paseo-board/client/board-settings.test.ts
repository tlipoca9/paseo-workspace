import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelCatalogProvider } from "../shared/contracts.ts";
import {
  buildModelOptions,
  buildThinkingOptions,
  encodeModelValue,
  formatInheritedModelLabel,
  formatModelSummary,
  hasSubagentModels,
  parseModelValue,
} from "./model-picker.tsx";

const CATALOG: ModelCatalogProvider[] = [
  {
    provider: "claude",
    label: "Claude",
    models: [
      {
        id: "opus",
        label: "Opus 4.6",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "sonnet",
        label: "Sonnet 4.5",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
    ],
    shownModels: ["sonnet"],
    subagentModels: [
      {
        id: "sonnet",
        label: "Sonnet 4.5",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
    ],
  },
  {
    provider: "codex",
    label: "Codex",
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
      },
    ],
    shownModels: [],
    subagentModels: [],
  },
];

describe("model-picker helpers", () => {
  it("builds full model options from provider.models and subagent options strictly from provider.subagentModels", () => {
    const full = buildModelOptions(CATALOG, "full", "跟随 Paseo 默认");
    assert.deepEqual(
      full.map(option => option.value),
      ["", "claude/opus", "claude/sonnet", "codex/gpt-5.4"],
    );
    assert.equal(full[0]?.label, "跟随 Paseo 默认");
    assert.equal(full[1]?.label, "Claude · Opus 4.6");

    const subagent = buildModelOptions(CATALOG, "subagent", "继承父会话模型");
    assert.deepEqual(
      subagent.map(option => option.value),
      ["", "claude/sonnet"],
    );
    assert.equal(hasSubagentModels(CATALOG), true);
    assert.equal(
      hasSubagentModels([CATALOG[1]!]),
      false,
    );
  });

  it("preserves stale saved models as fallback options without duplicating valid ones", () => {
    const withValid = buildModelOptions(CATALOG, "full", "继承全局默认", {
      provider: "claude",
      model: "opus",
      thinkingOptionId: null,
    });
    assert.equal(withValid.filter(option => option.value === "claude/opus").length, 1);

    const withStale = buildModelOptions(CATALOG, "subagent", "继承全局默认", {
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: null,
    });
    assert.deepEqual(
      withStale.map(option => option.value),
      ["", "claude/sonnet", "codex/gpt-5.4"],
    );
    assert.match(withStale[2]!.label, /codex\/gpt-5\.4/);
  });

  it("builds thinking options for the selected model and preserves stale saved thinkingOptionId", () => {
    assert.deepEqual(buildThinkingOptions(CATALOG, null, "full"), [
      { label: "默认 / 自动", value: "" },
    ]);

    const opusThinking = buildThinkingOptions(
      CATALOG,
      { provider: "claude", model: "opus", thinkingOptionId: "high" },
      "full",
    );
    assert.deepEqual(
      opusThinking.map(option => option.value),
      ["", "medium", "high"],
    );

    const staleThinking = buildThinkingOptions(
      CATALOG,
      { provider: "claude", model: "sonnet", thinkingOptionId: "ultra" },
      "subagent",
    );
    assert.deepEqual(
      staleThinking.map(option => option.value),
      ["", "low", "ultra"],
    );
  });

  it("formats model summaries and inherited labels cleanly", () => {
    assert.equal(formatModelSummary(null, "跟随 Paseo 默认"), "跟随 Paseo 默认");
    assert.equal(
      formatModelSummary({ provider: "claude", model: "opus", thinkingOptionId: null }, "默认"),
      "claude / opus",
    );
    assert.equal(
      formatModelSummary({ provider: "claude", model: "opus", thinkingOptionId: "high" }, "默认"),
      "claude / opus · high",
    );
    assert.equal(
      formatModelSummary(
        { provider: "claude", model: "sonnet", thinkingOptionId: "low", mode: "force" },
        "默认",
      ),
      "claude / sonnet · low · 强制",
    );
    assert.equal(
      formatModelSummary(
        { provider: "claude", model: "sonnet", thinkingOptionId: null, mode: "default" },
        "默认",
      ),
      "claude / sonnet",
    );
    assert.equal(formatInheritedModelLabel(null), "继承全局默认");
    assert.equal(
      formatInheritedModelLabel({ provider: "claude", model: "sonnet", thinkingOptionId: null }),
      "继承全局默认 · claude / sonnet",
    );
  });

  it("encodes and parses provider/model values including models with slashes", () => {
    assert.equal(encodeModelValue(null), "");
    assert.equal(
      encodeModelValue({ provider: "openrouter", model: "anthropic/claude-3.5-sonnet" }),
      "openrouter/anthropic/claude-3.5-sonnet",
    );
    assert.deepEqual(parseModelValue("openrouter/anthropic/claude-3.5-sonnet"), {
      provider: "openrouter",
      model: "anthropic/claude-3.5-sonnet",
    });
    assert.equal(parseModelValue(""), null);
    assert.equal(parseModelValue("claude"), null);
    assert.equal(parseModelValue("/opus"), null);
    assert.equal(parseModelValue("claude/"), null);
  });
});
