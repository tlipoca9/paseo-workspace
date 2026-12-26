import assert from "node:assert/strict";
import test from "node:test";
import { Answer, buildPrompt, extractContext, parseAssist } from "./btw-context.ts";

test("builds a bounded context delta including failed tool output without private reasoning", () => {
  const result = extractContext([
    { seq: 2, item: { type: "user_message", text: "old" } },
    { seqStart: 3, item: { type: "user_message", text: "new" } },
    { seqEnd: 6, item: { type: "reasoning", text: "private" } },
    { seq: 7, item: { type: "tool_call", name: "shell", status: "failed", detail: { command: "npm test", output: "boom" } } },
  ], 2, 2);
  assert.equal(result.lastSeq, 7);
  assert.match(result.text, /new.*\n.*npm test boom/);
  assert.doesNotMatch(result.text, /private|old/);
  const entries = Array.from({ length: 50 }, () => ({ item: { type: "user_message", text: "x".repeat(2000) } }));
  assert.ok(extractContext(entries, 20).text.length <= 12000);
  assert.equal(extractContext(entries, 2).text.split("\n").length, 2);
});

test("escapes historical and user commands but leaves paths intact", () => {
  const prompt = buildPrompt({ kind: "ask", agentId: "a", question: "what is /goal?" }, "/plan /tmp /a/b", []);
  assert.ok(prompt.includes("\\/plan /tmp /a/b"));
  assert.ok(prompt.includes("\\/goal?"));
});

test("reconciles final assistant text without losing prior tool-separated blocks", () => {
  const answer = new Answer();
  answer.append("first", "a");
  answer.separate();
  answer.append("second", "a");
  answer.append(" part", "a");
  assert.equal(answer.text("second part."), "first\n\nsecond part.");
  assert.equal(answer.text("end"), "first\n\nsecond part\n\nend");
});

test("accepts JSON, fenced JSON and plain numbered suggestions and rejects empty output", () => {
  const json = JSON.stringify({ refinedPrompt: "\\/goal ship", changeSummary: "shorter" });
  assert.equal(parseAssist("```json\n" + json + "\n```", "optimize")[0]?.prompt, "/goal ship");
  assert.equal(parseAssist("1. one\n2. two", "suggest")[1]?.prompt, "two");
  assert.equal(parseAssist('{"candidates":[{"title":"A","prompt":"Ship"}]}', "suggest")[0]?.prompt, "Ship");
  assert.throws(() => parseAssist(" ", "optimize"));
  assert.throws(() => parseAssist('{"candidates":[]}', "suggest"));
});
