import assert from "node:assert/strict";
import test from "node:test";
import { BtwAnswerAccumulator } from "./btw-answer.ts";

test("BtwAnswerAccumulator preserves earlier assistant messages when finalize receives only the last message", () => {
  const acc = new BtwAnswerAccumulator();
  acc.appendAssistantText("### 当前进展\n", "step-12");
  acc.appendAssistantText("- T01-T06 已合入，正在跑 Ticket 07。", "step-12");
  acc.markReasoning();
  acc.appendAssistantText("以上为最新进展汇总，回答完毕。", "step-14");

  const final = acc.finalize("以上为最新进展汇总，回答完毕。");
  assert.equal(
    final,
    "### 当前进展\n- T01-T06 已合入，正在跑 Ticket 07。\n\n以上为最新进展汇总，回答完毕。",
  );
});

test("BtwAnswerAccumulator splits assistant text across tool calls even with matching or missing messageId", () => {
  const withId = new BtwAnswerAccumulator();
  withId.appendAssistantText("Let me check the logs.", "msg-1");
  withId.markToolCall();
  withId.appendAssistantText("Found 3 failures.", "msg-1");
  assert.equal(withId.finalize("Found 3 failures."), "Let me check the logs.\n\nFound 3 failures.");

  const withoutId = new BtwAnswerAccumulator();
  withoutId.appendAssistantText("Checking ");
  withoutId.appendAssistantText("now.");
  withoutId.markToolCall();
  withoutId.appendAssistantText("All green.");
  assert.equal(withoutId.finalize("All green."), "Checking now.\n\nAll green.");
});

test("BtwAnswerAccumulator recovers missed trailing chunks and non-streamed replies via finalize", () => {
  // Trailing delta raced with waitForFinish on a multi-message turn
  const multi = new BtwAnswerAccumulator();
  multi.appendAssistantText("First analysis.", "m1");
  multi.markToolCall();
  multi.appendAssistantText("Final metric: 4", "m2");
  assert.equal(multi.finalize("Final metric: 42ms"), "First analysis.\n\nFinal metric: 42ms");

  // Second message finished before live subscription saw it
  const missedSecond = new BtwAnswerAccumulator();
  missedSecond.appendAssistantText("Detailed breakdown.", "m1");
  assert.equal(missedSecond.finalize("Verified."), "Detailed breakdown.\n\nVerified.");

  // Fast non-streamed reply where live stream emitted nothing
  const empty = new BtwAnswerAccumulator();
  assert.equal(empty.finalize("Direct answer."), "Direct answer.");
});

test("BtwAnswerAccumulator keeps streamed text when finalize receives null or empty lastMessage", () => {
  const acc = new BtwAnswerAccumulator();
  acc.appendAssistantText("Streamed answer.", "m1");
  assert.equal(acc.finalize(null), "Streamed answer.");
  assert.equal(acc.finalize("   "), "Streamed answer.");
});
