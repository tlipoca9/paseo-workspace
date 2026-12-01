import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStepTrailPresentation,
  buildTrailFileChanges,
  buildUnifiedDiffFromStrings,
  computeStepTrailTiming,
  countDiffChanges,
  detectPositiveShellOutcome,
  extractReasoningPreview,
  formatDuration,
  formatShellDisplayCommand,
  formatStepTrailDuration,
  isGroupableToolCall,
  normalizeToolCall,
  splitPathForDisplay,
  summarizeTrailEntry,
} from "./model.ts";

test("isGroupableToolCall excludes subagent notifications and active retry/quota banners", () => {
  assert.equal(isGroupableToolCall({ name: "read_file", status: "completed" }), true);
  assert.equal(isGroupableToolCall({ name: "agent_message", status: "completed" }), false);
  assert.equal(
    isGroupableToolCall({ name: "custom", status: "completed", agentMessage: { event: "finished" } }),
    false,
  );
  assert.equal(isGroupableToolCall({ name: "antigravity_quota_wait", status: "running" }), false);
  assert.equal(isGroupableToolCall({ name: "antigravity_quota_wait", status: "completed" }), true);
  assert.equal(isGroupableToolCall({ name: "codex_retry", status: "running" }), false);
});

test("formatShellDisplayCommand strips leading cd prefix and surfaces directory hint", () => {
  const res = formatShellDisplayCommand(
    "cd /Users/dev/workspace/plugins/paseo-lumen && npm run typecheck && npm test",
  );
  assert.equal(res.display, "npm run typecheck && npm test");
  assert.equal(res.cdHint, "paseo-lumen");

  const gitRes = normalizeToolCall({
    name: "run_command",
    status: "completed",
    detail: { type: "shell", command: 'cd "/repo/paseo" && git status --short' },
  });
  assert.equal(gitRes.category, "git");
  assert.equal(gitRes.verb, "Git");
  assert.equal(gitRes.target, "$ git status --short");
  assert.equal(gitRes.subpath, "paseo");
  assert.equal(gitRes.command, 'cd "/repo/paseo" && git status --short');
});

test("normalizeToolCall unwraps Antigravity shell output envelopes into clean output, duration, and exitCode", () => {
  const withOutput = normalizeToolCall({
    name: "run_command",
    status: "completed",
    detail: {
      type: "shell",
      command: "npm test",
      output: [
        "Created At: 2026-11-28T02:00:54+08:00",
        "Completed At: 2026-11-28T02:00:58+08:00",
        "Command exited with code 0.",
        "",
        "Command output:",
        "ℹ pass 19",
        "ℹ fail 0",
      ].join("\n"),
    },
  });
  assert.equal(withOutput.output, "ℹ pass 19\nℹ fail 0");
  assert.equal(withOutput.exitCode, 0);
  assert.equal(withOutput.durationMs, 4000);
  assert.equal(withOutput.positiveOutcome, "19 passed");
  assert.equal(withOutput.hasExpandableBody, true);

  const noOutputShort = normalizeToolCall({
    name: "run_command",
    status: "completed",
    detail: {
      type: "shell",
      command: "mkdir -p dist",
      output: [
        "Created At: 2026-11-28T02:00:54+08:00",
        "Completed At: 2026-11-28T02:00:55+08:00",
        "Command exited with code 0.",
        "",
        "No output from the command.",
      ].join("\n"),
      exitCode: 0,
    },
  });
  assert.equal(noOutputShort.output, undefined);
  assert.equal(noOutputShort.durationMs, 1000);
  assert.equal(noOutputShort.hasExpandableBody, false);

  const noOutputLong = normalizeToolCall({
    name: "run_command",
    status: "completed",
    detail: {
      type: "shell",
      command:
        "cd /Users/dev/workspace/plugins/paseo-lumen && mkdir -p dist/very/long/nested/output/directory/name",
      output: [
        "Created At: 2026-11-28T02:00:54+08:00",
        "Completed At: 2026-11-28T02:00:55+08:00",
        "Command exited with code 0.",
        "",
        "No output from the command.",
      ].join("\n"),
      exitCode: 0,
    },
  });
  assert.equal(noOutputLong.output, undefined);
  assert.equal(noOutputLong.hasExpandableBody, true);
});

test("normalizeToolCall computes compact real diffs, Create, Delete, and all tool variants", () => {
  const gitCall = normalizeToolCall({
    name: "bash",
    status: "completed",
    detail: { type: "shell", command: "git status -s\ngit diff --stat", output: "M a.ts", exitCode: 0 },
  });
  assert.equal(gitCall.category, "git");
  assert.equal(gitCall.verb, "Git");
  assert.equal(gitCall.target, "$ git status -s");
  assert.equal(gitCall.commandExtraLines, 1);

  const readCall = normalizeToolCall({
    name: "read_file",
    status: "completed",
    detail: {
      type: "read",
      filePath: "/Users/dev/repo/packages/app/src/strategy-web.tsx",
      offset: 10,
      limit: 50,
      content: "export const x = 1;",
    },
  });
  assert.equal(readCall.category, "read");
  assert.equal(readCall.target, "strategy-web.tsx");
  assert.equal(readCall.subpath, "…/app/src");
  assert.equal(readCall.lineRangeLabel, "L10–59");
  assert.equal(readCall.language, "typescript");

  // Full-file oldString/newString edit produces real hunk-folded diff instead of full replacement
  const beforeLines = Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`);
  const afterLines = [...beforeLines];
  afterLines[20] = "const line20 = 999;";
  const editCall = normalizeToolCall({
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/app.ts",
      oldString: beforeLines.join("\n"),
      newString: afterLines.join("\n"),
    },
  });
  assert.equal(editCall.category, "edit");
  assert.equal(editCall.verb, "Edit");
  assert.equal(editCall.diffAdded, 1);
  assert.equal(editCall.diffRemoved, 1);
  assert.ok(editCall.diffLines && editCall.diffLines.length < 15);

  // Antigravity new file via edit with no oldString classifies cleanly as Create (with new file badge, not diff +N)
  const createCall = normalizeToolCall({
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/new-helper.ts",
      newString: "export const a = 1;\nexport const b = 2;\n",
    },
  });
  assert.equal(createCall.category, "write");
  assert.equal(createCall.verb, "Create");
  assert.equal(createCall.code, "export const a = 1;\nexport const b = 2;\n");
  assert.equal(createCall.diff, undefined);
  assert.equal(createCall.isNewFile, true);
  assert.equal(createCall.fileBadge, "new · 2 lines");
  assert.equal(createCall.diffAdded, undefined);

  // Delete via edit with empty newString
  const deleteCall = normalizeToolCall({
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/obsolete.ts",
      oldString: "export const dead = true;\n",
      newString: "",
    },
  });
  assert.equal(deleteCall.verb, "Delete");
  assert.equal(deleteCall.diffRemoved, 1);

  const searchCall = normalizeToolCall({
    name: "grep",
    status: "completed",
    detail: {
      type: "search",
      toolName: "grep",
      query: "ResizeObserver",
      numFiles: 3,
      numMatches: 7,
      filePaths: ["a.ts", "b.ts", "c.ts"],
    },
  });
  assert.equal(searchCall.category, "search");
  assert.equal(searchCall.verb, "Grep");
  assert.equal(searchCall.searchCountLabel, "3 files · 7 matches");

  const fetchCall = normalizeToolCall({
    name: "fetch",
    status: "completed",
    detail: {
      type: "fetch",
      url: "https://paseo.sh/docs/plugins/reference",
      code: 200,
      codeText: "OK",
      result: "ok",
    },
  });
  assert.equal(fetchCall.category, "fetch");
  assert.equal(fetchCall.target, "paseo.sh/docs/plugins/reference");
  assert.equal(fetchCall.httpStatusLabel, "200 OK");

  const mcpCall = normalizeToolCall({
    name: "mcp__gongfeng__get_merge_request_changes",
    status: "completed",
    detail: {
      type: "unknown",
      input: { projectId: "agentrun/zeroproxy", iid: 42 },
      output: { content: [{ type: "text", text: "diff content" }] },
    },
  });
  assert.equal(mcpCall.category, "mcp");
  assert.equal(mcpCall.verb, "MCP · gongfeng");
  assert.equal(mcpCall.target, "get_merge_request_changes");
  assert.equal(mcpCall.paramRows?.length, 2);
  assert.equal(mcpCall.output, "diff content");
});

test("buildStepTrailPresentation keeps summaries minimal, tracks touched files, and silences intermediate failures", () => {
  const entries = [
    summarizeTrailEntry({
      id: "1",
      sourceId: "s1",
      kind: "lumen-reasoning",
      timestamp: 1,
      data: { text: "Checking layout", phase: "complete" },
    }),
    summarizeTrailEntry({
      id: "2",
      sourceId: "s2",
      kind: "lumen-tool-call",
      timestamp: 2,
      data: {
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/client/model.ts" },
      },
    }),
    summarizeTrailEntry({
      id: "3",
      sourceId: "s3",
      kind: "lumen-tool-call",
      timestamp: 3,
      data: { name: "grep", status: "running", detail: { type: "search", query: "foo" } },
    }),
  ];
  const active = buildStepTrailPresentation({
    entries,
    actor: "Gemini",
    isTail: true,
    agentRunning: true,
    seed: "s1",
  });
  assert.equal(active.count, 3);
  assert.equal(active.unit, "steps");
  assert.equal(active.isActive, true);
  assert.equal(active.mascotMode, "gemini-active");
  assert.deepEqual(active.statuses, [{ kind: "running", count: 1 }]);
  assert.match(active.headline, /\.\.\.$/);

  const idleWithFailed = buildStepTrailPresentation({
    entries: [
      { id: "1", sourceId: "s1", kind: "lumen-tool-call", toolKind: "read", status: "failed" },
      { id: "2", sourceId: "s2", kind: "lumen-tool-call", toolKind: "edit", status: "completed" },
    ],
    actor: "Gemini",
    isTail: false,
    agentRunning: false,
    seed: "s1",
  });
  assert.equal(idleWithFailed.isActive, false);
  assert.equal(idleWithFailed.mascotMode, "gemini-idle");
  // Intermediate failures are intentionally silent in the StepTrail header
  assert.deepEqual(idleWithFailed.statuses, []);

  // Historical trails in a completed/idle agent never animate even with stale running entries
  const staleHistorical = buildStepTrailPresentation({
    entries,
    actor: "Gemini",
    isTail: false,
    agentRunning: false,
    seed: "s1",
  });
  assert.equal(staleHistorical.isActive, false);
  assert.equal(staleHistorical.mascotMode, "gemini-idle");
  assert.deepEqual(staleHistorical.statuses, []);
  assert.equal(staleHistorical.headline, "Gemini 的行动记录");

  // Completed non-tail historical trails stay idle even while the agent is actively running a later turn
  const completedEarlierTurn = buildStepTrailPresentation({
    entries: [
      { id: "1", sourceId: "s1", kind: "lumen-tool-call", toolKind: "read", status: "completed" },
    ],
    actor: "Gemini",
    isTail: false,
    agentRunning: true,
    seed: "s1",
  });
  assert.equal(completedEarlierTurn.isActive, false);
  assert.equal(completedEarlierTurn.mascotMode, "gemini-idle");
  assert.deepEqual(completedEarlierTurn.statuses, []);
});

test("helpers format paths, diffs, and reasoning previews cleanly", () => {
  assert.deepEqual(splitPathForDisplay("a/b/c/d/file.ts"), {
    basename: "file.ts",
    subpath: "…/c/d",
  });
  const diff = buildUnifiedDiffFromStrings("old", "new1\nnew2")!;
  assert.deepEqual(countDiffChanges(diff), { added: 2, removed: 1 });
  const preview = extractReasoningPreview("## **Plan**\n\nCheck `strategy-web.tsx` first.");
  assert.equal(preview.excerpt, "Plan");
  assert.equal(preview.paragraphs.length, 2);

  // Duration noise reduction: hide fast calls (<3s), surface slow calls (>=3s)
  assert.equal(formatDuration(120), undefined);
  assert.equal(formatDuration(2999), undefined);
  assert.equal(formatDuration(4200), "4.2s");
  assert.equal(formatDuration(72_000), "1m 12s");
});

test("detectPositiveShellOutcome extracts test, typecheck, and reload wins while ignoring failures", () => {
  assert.equal(
    detectPositiveShellOutcome("npm test", "ℹ tests 19\nℹ pass 19\nℹ fail 0", 0),
    "19 passed",
  );
  assert.equal(
    detectPositiveShellOutcome("npx vitest run", "Test Files  3 passed (3)\n     Tests  11 passed (11)", 0),
    "11 passed",
  );
  assert.equal(
    detectPositiveShellOutcome("npm run typecheck", "", 0),
    "typecheck ok",
  );
  assert.equal(
    detectPositiveShellOutcome("paseo plugin reload paseo-lumen", "[paseo] Plugin ready", 0),
    "reloaded",
  );
  assert.equal(
    detectPositiveShellOutcome("npm test", "ℹ pass 18\nℹ fail 1", 1),
    undefined,
  );
  assert.equal(detectPositiveShellOutcome("ls -la", "file.ts", 0), undefined);
});

test("buildTrailFileChanges collapses repeated edits to one file into a clean net diff", () => {
  const v0 = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  const v1 = "const a = 10;\nconst b = 2;\nconst c = 3;\n";
  const v2 = "const a = 10;\nconst b = 2;\nconst c = 30;\n";

  const changes = buildTrailFileChanges([
    {
      id: "1",
      sourceId: "s1",
      kind: "lumen-tool-call",
      timestamp: 1,
      data: {
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/a.ts", oldString: v0, newString: v1 },
      },
    },
    {
      id: "2",
      sourceId: "s2",
      kind: "lumen-tool-call",
      timestamp: 2,
      data: {
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/a.ts", oldString: v1, newString: v2 },
      },
    },
    {
      id: "3",
      sourceId: "s3",
      kind: "lumen-tool-call",
      timestamp: 3,
      data: {
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/new.ts", newString: "export const x = 1;\n" },
      },
    },
    {
      id: "4",
      sourceId: "s4",
      kind: "lumen-tool-call",
      timestamp: 4,
      data: {
        name: "edit_file",
        status: "completed",
        detail: {
          type: "edit",
          filePath: "/repo/new.ts",
          oldString: "export const x = 1;\n",
          newString: "export const x = 2;\nexport const y = 3;\n",
        },
      },
    },
  ]);

  assert.equal(changes.length, 2);
  assert.equal(changes[0]?.basename, "a.ts");
  assert.equal(changes[0]?.kind, "edit");
  assert.equal(changes[0]?.editCount, 2);
  assert.equal(changes[0]?.diffAdded, 2);
  assert.equal(changes[0]?.diffRemoved, 2);

  // File created and then edited inside the same trail stays a clean Create with final content
  assert.equal(changes[1]?.basename, "new.ts");
  assert.equal(changes[1]?.kind, "create");
  assert.equal(changes[1]?.editCount, 2);
  assert.equal(changes[1]?.isNewFile, true);
  assert.equal(changes[1]?.fileBadge, "new · 2 lines");
  assert.equal(changes[1]?.code, "export const x = 2;\nexport const y = 3;\n");
});

test("computeStepTrailTiming and formatStepTrailDuration report overall trail elapsed time", () => {
  const timing = computeStepTrailTiming([
    { id: "1", sourceId: "s1", kind: "lumen-reasoning", timestamp: 1000, data: {} },
    {
      id: "2",
      sourceId: "s2",
      kind: "lumen-tool-call",
      timestamp: 15_000,
      data: { detail: { type: "shell", durationMs: 4200 } },
    },
  ]);
  assert.equal(timing.startedAtMs, 1000);
  // 15_000 + 4_200 - 1_000 = 18_200ms
  assert.equal(timing.durationMs, 18_200);
  assert.equal(formatStepTrailDuration(timing.durationMs), "18s");
  assert.equal(formatStepTrailDuration(4200), "4.2s");
  assert.equal(formatStepTrailDuration(74_000), "1m 14s");
  assert.equal(formatStepTrailDuration(120_000), "2m");
  assert.equal(formatStepTrailDuration(800), undefined);

  // Exact sealed endedAt computes wall-clock duration even for a 1-step trail without detail.durationMs
  const singleSealed = computeStepTrailTiming(
    [{ id: "1", sourceId: "s1", kind: "lumen-tool-call", timestamp: 10_000, data: {} }],
    19_500,
  );
  assert.equal(singleSealed.startedAtMs, 10_000);
  assert.equal(singleSealed.durationMs, 9_500);
  assert.equal(formatStepTrailDuration(singleSealed.durationMs), "9.5s");
});

test("normalizeToolCall resolves Cursor ACP kind=other tools and dot-namespaced MCP calls", () => {
  // Cursor ACP mcpToolCall with providerIdentifier + toolName + args
  const cursorMcp = normalizeToolCall({
    name: "other",
    status: "completed",
    metadata: { kind: "other", title: "gongfeng: get_blob_content" },
    detail: {
      type: "unknown",
      input: {
        providerIdentifier: "gongfeng",
        toolName: "get_blob_content",
        args: {
          project_id: "1586288",
          file_path: "sandhub/internal/repository/database/migrations/20260813000001_create_tasks.up.sql",
          sha: "develop",
        },
      },
      output: { success: true },
    },
  });
  assert.equal(cursorMcp.category, "mcp");
  assert.equal(cursorMcp.verb, "MCP · gongfeng");
  assert.equal(cursorMcp.target, "get_blob_content");
  assert.equal(cursorMcp.subpath, "…/migrations/20260813000001_create_tasks.up.sql");
  assert.equal(cursorMcp.paramRows?.length, 3);
  assert.equal(cursorMcp.rawInputJson, undefined);

  // Pending Cursor ACP MCP call where only metadata.title is available
  const pendingMcp = normalizeToolCall({
    name: "other",
    status: "running",
    metadata: { kind: "other", title: "paseo: om_recall" },
    detail: { type: "unknown", input: null, output: null },
  });
  assert.equal(pendingMcp.category, "mcp");
  assert.equal(pendingMcp.verb, "MCP · paseo");
  assert.equal(pendingMcp.target, "om_recall");

  // Dot-namespaced MCP call (e.g. Antigravity paseo.create_agent)
  const dotMcp = normalizeToolCall({
    name: "paseo.get_agent_status",
    status: "completed",
    detail: {
      type: "unknown",
      input: { agentId: "ebc4048b-8189-416e-930c-6b7f7b8a65dc" },
      output: '{"status":"running"}',
    },
  });
  assert.equal(dotMcp.category, "mcp");
  assert.equal(dotMcp.verb, "MCP · paseo");
  assert.equal(dotMcp.target, "get_agent_status");
  assert.equal(dotMcp.subpath, "ebc4048b-8189-416e-930c-6b7f7b8a65dc");

  // Cursor ACP taskToolCall
  const cursorTask = normalizeToolCall({
    name: "other",
    status: "completed",
    metadata: { kind: "other", title: "Task: Audit ACP tool calls" },
    detail: {
      type: "unknown",
      input: {
        _toolName: "task",
        description: "Audit ACP tool calls",
        subagentType: "explore",
        prompt: "Inspect all ACP tool mappings",
      },
      output: { durationMs: 4200, isBackground: false },
    },
  });
  assert.equal(cursorTask.category, "task");
  assert.equal(cursorTask.verb, "Agent · explore");
  assert.equal(cursorTask.target, "Audit ACP tool calls");
  assert.equal(cursorTask.durationMs, 4200);

  // Cursor ACP createPlanToolCall
  const cursorPlan = normalizeToolCall({
    name: "other",
    status: "completed",
    metadata: { kind: "other", title: "Create Plan: Improve collapsed tools" },
    detail: {
      type: "unknown",
      input: { _toolName: "createPlan", name: "Improve collapsed tools", plan: "# Plan\n1. Fix model" },
      output: null,
    },
  });
  assert.equal(cursorPlan.category, "plan");
  assert.equal(cursorPlan.verb, "Plan");
  assert.equal(cursorPlan.target, "Improve collapsed tools");
  assert.equal(cursorPlan.output, "# Plan\n1. Fix model");

  // Cursor ACP updateTodosToolCall & generic titled kind=other fallback
  const cursorTodos = normalizeToolCall({
    name: "other",
    status: "completed",
    metadata: { kind: "other", title: "Update TODOs: Fix parser, Add tests" },
    detail: {
      type: "unknown",
      input: {
        _toolName: "updateTodos",
        todos: [
          { content: "Fix parser", status: "completed" },
          { content: "Add tests", status: "in_progress" },
        ],
      },
      output: null,
    },
  });
  assert.equal(cursorTodos.verb, "Todos");
  assert.equal(cursorTodos.target, "Add tests (1/2)");

  const cursorWatch = normalizeToolCall({
    name: "other",
    status: "running",
    metadata: { kind: "other", title: "Watching: dev server" },
    detail: { type: "unknown", input: { shells: [{ shellId: 1, reason: "dev server" }] }, output: null },
  });
  assert.equal(cursorWatch.verb, "Watching");
  assert.equal(cursorWatch.target, "dev server");

  // StepTrail entry classification matches resolved tool kinds
  assert.equal(
    summarizeTrailEntry({
      id: "m1",
      sourceId: "sm1",
      kind: "lumen-tool-call",
      timestamp: 1,
      data: {
        name: "other",
        status: "running",
        metadata: { kind: "other", title: "paseo: om_recall" },
        detail: {
          type: "unknown",
          input: { providerIdentifier: "paseo", toolName: "om_recall", args: { id: "7d6a14914cb7" } },
        },
      },
    }).toolKind,
    "mcp",
  );
  assert.equal(
    summarizeTrailEntry({
      id: "t1",
      sourceId: "st1",
      kind: "lumen-tool-call",
      timestamp: 2,
      data: {
        name: "other",
        status: "running",
        metadata: { kind: "other", title: "Task: Explore" },
        detail: { type: "unknown", input: { _toolName: "task", description: "Explore" } },
      },
    }).toolKind,
    "task",
  );
});
