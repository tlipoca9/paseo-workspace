import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BTW_OVERLAY_COPY, formatBtwTurnMeta } from "./btw-overlay.ts";
import { PROMPT_ASSIST_COPY, formatPromptAssistMeta } from "./prompt-assist-overlay.ts";

describe("humanized /btw presentation", () => {
  it("formats model, thinking effort, mode, and canceled status concisely", () => {
    const doneMeta = formatBtwTurnMeta({
      status: "done",
      model: "google/gemini-2.5-flash",
      provider: "antigravity",
      thinkingLabel: "Low",
      modeLabel: "Chat only",
      mode: "chat-only",
    });

    assert.equal(doneMeta, "gemini-2.5-flash · Low · Chat only");

    const canceledMeta = formatBtwTurnMeta({
      status: "canceled",
      model: null,
      provider: "claude",
      thinkingLabel: null,
      modeLabel: null,
      mode: "plan",
    });

    assert.equal(canceledMeta, "已取消 · claude · Plan");
  });

  it("uses natural human copy in /btw overlay", () => {
    assert.equal(BTW_OVERLAY_COPY.badge, "顺便问一句");
    const allCopy = Object.values(BTW_OVERLAY_COPY).join("\n");
    assert.doesNotMatch(allCopy, /\b(warm|cold|cache|slot)\b/i);
  });
});

describe("humanized Prompt Assist presentation", () => {
  it("formats model and thinking effort with natural Chinese title", () => {
    assert.equal(PROMPT_ASSIST_COPY.title, "润色或继续");
    const meta = formatPromptAssistMeta({
      model: "anthropic/claude-sonnet-4",
      provider: "claude",
      thinkingLabel: "Low",
    });

    assert.equal(meta, "claude-sonnet-4 · Low");
  });
});
