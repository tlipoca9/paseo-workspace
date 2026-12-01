import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBtwSystemPrompt,
  buildFollowUpBtwPrompt,
  buildInitialBtwPrompt,
  classifyBtwModePolicy,
  extractMainSessionContext,
  normalizeBtwMode,
  summarizeToolCallForContext,
} from "./btw-context.ts";

test("summarizeToolCallForContext captures shell exit errors, edit diffs, read paths, and search counts", () => {
  const failedShell = summarizeToolCallForContext({
    name: "bash",
    status: "failed",
    detail: { type: "shell", command: "npm test", exitCode: 1, output: "line1\nFAIL app.test.ts" },
  });
  assert.match(failedShell, /\[Tool Shell \(failed\) exit=1\] \$ npm test/);
  assert.match(failedShell, /FAIL app\.test\.ts/);

  const edit = summarizeToolCallForContext({
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/foo.ts",
      unifiedDiff: "--- a/src/foo.ts\n+++ b/src/foo.ts\n-old\n+new1\n+new2",
    },
  });
  assert.equal(edit, "[Tool Edit] src/foo.ts (+2/-1)");

  const search = summarizeToolCallForContext({
    name: "grep",
    status: "completed",
    detail: {
      type: "search",
      toolName: "grep",
      query: "ResizeObserver",
      numFiles: 2,
      filePaths: ["a.ts", "b.ts"],
    },
  });
  assert.equal(search, '[Tool grep] "ResizeObserver" (2 files) -> a.ts, b.ts');

  const cursorMcp = summarizeToolCallForContext({
    name: "other",
    status: "completed",
    metadata: { kind: "other", title: "paseo: om_recall" },
    detail: {
      type: "unknown",
      input: { providerIdentifier: "paseo", toolName: "om_recall", args: { id: "7d6a14914cb7" } },
    },
  });
  assert.equal(cursorMcp, "[Tool paseo:om_recall]");

  const cursorOther = summarizeToolCallForContext({
    name: "other",
    status: "running",
    metadata: { kind: "other", title: "Watching: build" },
    detail: { type: "unknown", input: null },
  });
  assert.equal(cursorOther, "[Tool Watching: build (running)]");
});

test("extractMainSessionContext includes tool digests, running activity, and supports delta afterSeq", () => {
  const entries = [
    { seq: 1, item: { type: "user_message", text: "Fix the scroll bug" } },
    {
      seq: 2,
      item: {
        type: "tool_call",
        name: "read_file",
        status: "completed",
        detail: { type: "read", filePath: "src/strategy-web.tsx", offset: 40 },
      },
    },
    { seq: 3, item: { type: "assistant_message", text: "Found the ResizeObserver loop." } },
    { seq: 4, item: { type: "user_message", text: "Run the tests" } },
    {
      seq: 5,
      item: {
        type: "tool_call",
        name: "bash",
        status: "running",
        detail: { type: "shell", command: "vitest run strategy-web" },
      },
    },
  ];

  const initial = extractMainSessionContext({
    entries,
    mainAgent: {
      id: "ag-1",
      title: "Scroll Perf",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo",
      status: "running",
    },
  });

  assert.equal(initial.lastSeq, 5);
  assert.match(initial.contextText, /Session: Scroll Perf/);
  assert.match(initial.contextText, /\[Tool Read\] src\/strategy-web\.tsx:40/);
  assert.match(initial.liveActivity ?? "", /\[Tool Shell \(running\)\] \$ vitest run strategy-web/);

  const delta = extractMainSessionContext({ entries, afterSeq: 3 });
  assert.equal(delta.lastSeq, 5);
  assert.doesNotMatch(delta.contextText, /Fix the scroll bug/);
  assert.match(delta.contextText, /Run the tests/);
});

test("prompt builders normalize legacy modes, support execution modes, and replay btw history", () => {
  assert.equal(normalizeBtwMode("fast"), "chat-only");
  assert.equal(normalizeBtwMode("inspect"), "plan");
  assert.equal(classifyBtwModePolicy("chat-only"), "chat-only");
  assert.equal(classifyBtwModePolicy("plan"), "read-only");
  assert.equal(classifyBtwModePolicy("auto"), "execute");
  assert.equal(classifyBtwModePolicy("full-access"), "execute");

  assert.match(buildBtwSystemPrompt("chat-only"), /DO NOT call any tools/);
  assert.match(buildBtwSystemPrompt("plan"), /read-only tools/i);
  assert.match(buildBtwSystemPrompt("auto"), /command execution enabled/i);

  const init = buildInitialBtwPrompt({
    contextText: "User: hi",
    liveActivity: "[Tool Shell (running)] $ npm test",
    priorBtwTurns: [
      {
        question: "Should we use A or B?",
        answer: "Option A fixes the root cause, Option B is a quick workaround.",
      },
    ],
    question: "A",
    mode: "auto",
  });
  assert.match(init, /<btw_conversation_history>/);
  assert.match(init, /Option A fixes the root cause/);
  assert.match(init, /<side_question>\nA\n<\/side_question>/);
  assert.doesNotMatch(init, /without invoking any tools/);

  const follow = buildFollowUpBtwPrompt({
    deltaContext: "Assistant: done",
    liveActivity: null,
    question: "summarize?",
    mode: "plan",
  });
  assert.match(follow, /<main_session_updates>/);
  assert.doesNotMatch(follow, /without calling tools/);
});
