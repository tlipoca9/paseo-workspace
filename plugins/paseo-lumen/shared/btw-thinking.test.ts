import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBtwThinkingLabel,
  pickFastThinkingOptionFromList,
  resolveBtwThinkingOption,
} from "./btw-thinking.ts";

const GEMINI_NEON_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra" },
];

const CODEX_OPTIONS = [
  { id: "low", label: "low", description: "Fast responses" },
  { id: "medium", label: "medium", description: "Balanced" },
  { id: "high", label: "high", description: "Greater depth" },
  { id: "xhigh", label: "xhigh", description: "Extra high depth" },
  { id: "max", label: "max", description: "Maximum depth" },
  { id: "ultra", label: "ultra", description: "Ultra reasoning" },
];

test("formatBtwThinkingLabel normalizes xhigh and lowercase labels like Paseo", () => {
  assert.equal(formatBtwThinkingLabel({ id: "low", label: "low" }), "Low");
  assert.equal(formatBtwThinkingLabel({ id: "xhigh", label: "xhigh" }), "Extra high");
  assert.equal(formatBtwThinkingLabel({ id: "xhigh", label: "Extra" }), "Extra");
  assert.equal(formatBtwThinkingLabel({ id: "think-hard" }), "Think hard");
});

test("pickFastThinkingOptionFromList prefers off/none/minimal/low", () => {
  assert.equal(pickFastThinkingOptionFromList(GEMINI_NEON_OPTIONS)?.id, "low");
  assert.equal(
    pickFastThinkingOptionFromList([
      { id: "high", label: "High" },
      { id: "none", label: "None" },
      { id: "low", label: "Low" },
    ])?.id,
    "none",
  );
  assert.equal(pickFastThinkingOptionFromList([]), undefined);
});

test("resolveBtwThinkingOption handles fast default, follow main, explicit override, and unsupported models", () => {
  assert.deepEqual(
    resolveBtwThinkingOption({
      requestedThinking: "",
      mainThinkingOptionId: "high",
      options: GEMINI_NEON_OPTIONS,
      defaultThinkingOptionId: "high",
    }),
    { thinkingOptionId: "low", label: "Low" },
  );

  assert.deepEqual(
    resolveBtwThinkingOption({
      requestedThinking: "follow",
      mainThinkingOptionId: "high",
      options: GEMINI_NEON_OPTIONS,
      defaultThinkingOptionId: "medium",
    }),
    { thinkingOptionId: "high", label: "High" },
  );

  assert.deepEqual(
    resolveBtwThinkingOption({
      requestedThinking: "follow",
      mainThinkingOptionId: "ultra",
      options: GEMINI_NEON_OPTIONS,
      defaultThinkingOptionId: "high",
    }),
    { thinkingOptionId: "high", label: "High" },
  );

  assert.deepEqual(
    resolveBtwThinkingOption({
      requestedThinking: "XHIGH",
      mainThinkingOptionId: "low",
      options: CODEX_OPTIONS,
      defaultThinkingOptionId: "xhigh",
    }),
    { thinkingOptionId: "xhigh", label: "Extra high" },
  );

  assert.deepEqual(
    resolveBtwThinkingOption({
      requestedThinking: "high",
      mainThinkingOptionId: "high",
      options: [],
      defaultThinkingOptionId: null,
    }),
    { thinkingOptionId: undefined, label: null },
  );
});
