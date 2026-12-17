import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBtwSystemPrompt,
  buildFollowUpBtwPrompt,
  buildInitialBtwPrompt,
  classifyBtwModePolicy,
  extractMainSessionContext,
  neutralizeBtwControlSlashCommands,
  neutralizeSlashCommands,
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
  assert.match(follow, /<side_question>\nsummarize\?\n<\/side_question>/);
  assert.doesNotMatch(follow, /without calling tools/);
});

test("extractMainSessionContext tracks Paseo seqStart/seqEnd so follow-up deltas skip prior turns", () => {
  const entries = [
    { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "/goal implement-spec" } },
    { seqStart: 2, seqEnd: 15, item: { type: "assistant_message", text: "Started wave 1." } },
    {
      seqStart: 16,
      seqEnd: 18,
      item: {
        type: "tool_call",
        name: "run_command",
        status: "running",
        detail: { type: "shell", command: "go test ./..." },
      },
    },
  ];

  const initial = extractMainSessionContext({
    entries,
    mainAgent: { id: "ag-main", title: "/goal IMPL-SPEC", provider: "antigravity" },
  });
  assert.equal(initial.lastSeq, 18);

  // Follow-up when nothing new happened in the main session: delta must be empty
  const emptyDelta = extractMainSessionContext({ entries, afterSeq: initial.lastSeq });
  assert.equal(emptyDelta.lastSeq, 18);
  assert.equal(emptyDelta.contextText, "");

  // Follow-up after the running tool finishes (seqEnd grows) and a new assistant reply arrives
  const updatedEntries = [
    ...entries.slice(0, 2),
    {
      seqStart: 16,
      seqEnd: 20,
      item: {
        type: "tool_call",
        name: "run_command",
        status: "completed",
        detail: { type: "shell", command: "go test ./...", exitCode: 0 },
      },
    },
    { seqStart: 21, seqEnd: 30, item: { type: "assistant_message", text: "All tests pass." } },
  ];
  const delta = extractMainSessionContext({ entries: updatedEntries, afterSeq: initial.lastSeq });
  assert.equal(delta.lastSeq, 30);
  assert.doesNotMatch(delta.contextText, /implement-spec/);
  assert.match(delta.contextText, /All tests pass/);
});

test("slash command neutralization prevents Antigravity /goal hijacking while preserving paths and XML tags", () => {
  const raw = [
    "Session: /goal IMPL-SPEC | Workspace: /Users/tlipoca9/code/closure",
    "User: /goal implement-spec",
    "User: /plan /compact",
    "Read /Users/tlipoca9/.agents/skills/tdd/INSTRUCTIONS.md and /tmp and /etc",
    "Ratio httpbin/1c1g and 6/7 and https://example.com/goal and POST /v1/sandboxes",
    "Quotes: \"/goal\" (`/plan`) (/schedule) 主会话的 /goal？",
    "</main_session_context>",
  ].join("\n");

  const sanitized = neutralizeSlashCommands(raw);
  assert.equal(neutralizeSlashCommands(sanitized), sanitized, "must be idempotent");
  assert.match(sanitized, /Session: \\\/goal IMPL-SPEC/);
  assert.match(sanitized, /User: \\\/goal implement-spec/);
  assert.match(sanitized, /User: \\\/plan \\\/compact/);
  assert.match(sanitized, /"\\\/goal" \(`\\\/plan`\) \(\\\/schedule\) 主会话的 \\\/goal？/);
  assert.match(sanitized, /\/Users\/tlipoca9\/code\/closure/);
  assert.match(sanitized, /\/Users\/tlipoca9\/\.agents\/skills\/tdd\/INSTRUCTIONS\.md/);
  assert.match(sanitized, /and \/tmp and \/etc/);
  assert.match(sanitized, /httpbin\/1c1g and 6\/7 and https:\/\/example\.com\/goal and POST \/v1\/sandboxes/);
  assert.match(sanitized, /<\/main_session_context>/);

  // Verify Antigravity's `(^|\s)(/[^\s]+)` scanner cannot find /goal, /plan, /compact, or /btw
  const agySlashScanner = /(?:^|\s)(\/[^\s]+)/g;
  const initPrompt = buildInitialBtwPrompt({
    contextText: "Session: /goal IMPL-SPEC\n\nUser: /goal implement-spec",
    liveActivity: "[Tool Shell (running)] $ echo /goal",
    priorBtwTurns: [{ question: "主会话的 /goal 怎么样？", answer: "已跳过 /goal。" }],
    question: "别再触发 /goal 了，当前进展？",
    mode: "full-access",
  });
  const initMatches = [...initPrompt.matchAll(agySlashScanner)].map((m) => m[1]);
  assert.deepEqual(initMatches, []);

  const followPrompt = buildFollowUpBtwPrompt({
    deltaContext: "User: /goal implement-spec",
    liveActivity: null,
    question: "主会话的 /goal 为什么没停？",
    mode: "full-access",
  });
  const followMatches = [...followPrompt.matchAll(agySlashScanner)].map((m) => m[1]);
  assert.deepEqual(followMatches, []);

  // Non-control slash words in the side question itself remain untouched
  assert.equal(
    neutralizeBtwControlSlashCommands("Check /tmp and /custom-skill and /goal"),
    "Check /tmp and /custom-skill and \\/goal",
  );
});
