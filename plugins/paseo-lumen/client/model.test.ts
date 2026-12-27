import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStepTrailPresentation,
  buildTrailFileChanges,
  computeRailSegmentStops,
  groupFileEdits,
  computeStepTrailTiming,
  detectPositiveShellOutcome,
  extractReasoningPreview,
  formatDuration,
  formatShellDisplayCommand,
  formatStepTrailDuration,
  isGroupableToolCall,
  normalizeToolCall,
  reasoningPayload,
  splitPathForDisplay,
  summarizeTrailEntry,
  toolPayload,
} from "./model.ts";

test("isGroupableToolCall excludes subagent notifications and active retry/quota banners", () => {
  assert.equal(isGroupableToolCall({ name: "read_file", status: "completed" }), true);
  assert.equal(isGroupableToolCall({ name: "agent_message", status: "completed" }), false);
  assert.equal(
    isGroupableToolCall({
      name: "custom",
      status: "completed",
      agentMessage: { event: "finished" },
    }),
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
    detail: {
      type: "shell",
      command: "git status -s\ngit diff --stat",
      output: "M a.ts",
      exitCode: 0,
    },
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
    detectPositiveShellOutcome(
      "npx vitest run",
      "Test Files  3 passed (3)\n     Tests  11 passed (11)",
      0,
    ),
    "11 passed",
  );
  assert.equal(detectPositiveShellOutcome("npm run typecheck", "", 0), "typecheck ok");
  assert.equal(
    detectPositiveShellOutcome("paseo plugin reload paseo-lumen", "[paseo] Plugin ready", 0),
    "reloaded",
  );
  assert.equal(detectPositiveShellOutcome("npm test", "ℹ pass 18\nℹ fail 1", 1), undefined);
  assert.equal(detectPositiveShellOutcome("ls -la", "file.ts", 0), undefined);
});

test("buildTrailFileChanges collapses repeated edits to one file into a clean net diff", () => {
  const v0 = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  const v1 = "const a = 10;\nconst b = 2;\nconst c = 3;\n";
  const v2 = "const a = 10;\nconst b = 2;\nconst c = 30;\n";

  const changes = buildTrailFileChanges(
    groupFileEdits(
      [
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
      ].map(summarizeTrailEntry),
    ),
  );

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
          file_path:
            "sandhub/internal/repository/database/migrations/20260813000001_create_tasks.up.sql",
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
    metadata: { kind: "other", title: "paseo: get_agent_status" },
    detail: { type: "unknown", input: null, output: null },
  });
  assert.equal(pendingMcp.category, "mcp");
  assert.equal(pendingMcp.verb, "MCP · paseo");
  assert.equal(pendingMcp.target, "get_agent_status");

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
      input: {
        _toolName: "createPlan",
        name: "Improve collapsed tools",
        plan: "# Plan\n1. Fix model",
      },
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
    detail: {
      type: "unknown",
      input: { shells: [{ shellId: 1, reason: "dev server" }] },
      output: null,
    },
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
        metadata: { kind: "other", title: "paseo: get_agent_status" },
        detail: {
          type: "unknown",
          input: {
            providerIdentifier: "paseo",
            toolName: "get_agent_status",
            args: { id: "7d6a14914cb7" },
          },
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

test("provider aliases drive the same trail and tool families, even with unknown details", () => {
  for (const [name, category, target] of [
    ["exec_command", "shell", "$ make all"],
    ["exec", "shell", "$ make all"],
    ["web_search", "search", "routes"],
    ["glob", "search", "routes"],
    ["subagent", "task", "Explore"],
    ["mcp__docs__search", "mcp", "search"],
    ["mcp_docs_search", "mcp", "search"],
    ["constructor", "other", "constructor"],
    ["config.ts", "other", "config.ts"],
  ] as const) {
    const data = {
      name,
      status: "in_progress",
      detail: {
        type: "unknown",
        args: { cmd: "make all", pattern: "routes", description: "Explore" },
      },
    };
    const tool = normalizeToolCall(data);
    assert.equal(tool.category, category);
    assert.equal(tool.target, target);
    const entry = summarizeTrailEntry({
      id: name,
      sourceId: name,
      timestamp: 1,
      kind: "lumen-tool-call",
      data,
    });
    assert.equal(entry.toolKind, category);
    assert.equal(entry.status, "running");
  }
});

test("worktree logs, task actions, status text, web results and notifications retain detail", () => {
  const tool = (detail: Record<string, unknown>) =>
    normalizeToolCall({ name: "other", status: "completed", detail });
  const command = {
    command: "make",
    durationMs: 3500,
    exitCode: 1,
    status: "failed",
    log: "no target",
  };
  const worktree = tool({
    type: "worktree_setup",
    branchName: "feature",
    commands: [null, {}, command],
  });
  assert.equal(worktree.target, "feature");
  assert.deepEqual(worktree.worktreeCommands, [command]);
  const action = { toolName: "read", summary: "a.ts" };
  assert.deepEqual(tool({ type: "sub_agent", actions: [action, {}] }).subagentActions, [action]);
  const banner = tool({ type: "plain_text", label: "Retry", text: "Waiting\nAttempt 2" });
  assert.equal(banner.verb, "Retry");
  assert.equal(banner.target, "Waiting");
  assert.equal(banner.output, "Waiting\nAttempt 2");
  const longLabel =
    "export CARGO_TARGET_DIR=/Users/tlipoca9/.local/state/agent-scratch/code/git.woa.com/agentrun/tools/zeroproxy/mr-23-redesign/target P=crates/zeroproxy-runtime-pingora/src; S=crates/zeroproxy-security/src";
  const longStatus = tool({ type: "plain_text", label: longLabel });
  assert.equal(longStatus.verb, "Status");
  assert.equal(longStatus.target, longLabel);
  assert.equal(longStatus.output, longLabel);
  assert.equal(longStatus.hasExpandableBody, true);
  const link = { title: "API", url: "https://example.org/" };
  const search = tool({ type: "search", toolName: "web_search", webResults: [link, null] });
  assert.equal(search.verb, "Web");
  assert.deepEqual(search.webResults, [link]);
  assert.equal(search.searchCountLabel, "1 result");
  const note = normalizeToolCall({
    name: "agent_message",
    status: "completed",
    agentMessage: {
      sender: { title: "Explorer" },
      event: "errored",
      text: "<agent-response>Offline</agent-response>",
    },
  });
  assert.deepEqual(note.agentNotification, {
    title: "Explorer",
    body: "Offline",
    eventLabel: "Errored",
    failed: true,
  });
});

test("Files uses one path set for nested arguments, skips canceled and failed edits and keeps disjoint hunks", () => {
  const entries = [
    ["completed", { file_path: "a.ts", old_string: "x", new_string: "y" }],
    ["completed", { file_path: "a.ts", old_string: "b", new_string: "c" }],
    ["cancelled", { file_path: "c.ts", new_string: "never" }],
    ["failed", { file_path: "d.ts", new_string: "never" }],
    ["completed", { path: "b.ts", oldString: "remove", newString: "" }],
  ].map(([status, input], i) =>
    summarizeTrailEntry({
      id: String(i),
      sourceId: String(i),
      kind: "lumen-tool-call",
      timestamp: i,
      data: { name: "edit_file", status, detail: { arguments: input } },
    }),
  );
  const files = groupFileEdits(entries);
  assert.deepEqual([...files.keys()], ["a.ts", "b.ts"]);
  const [edits, deletion] = buildTrailFileChanges(files);
  assert.equal(edits?.diffAdded, 2);
  assert.equal(edits?.diffRemoved, 2);
  assert.match(edits!.diff!, /-x\n\+y[\s\S]+-b\n\+c/);
  assert.equal(deletion?.kind, "edit");
  assert.equal(deletion?.diffRemoved, 1);
});

test("a delete followed by recreation shows a net edit, and explicit overwrites remain writes", () => {
  const files = groupFileEdits(
    [
      { type: "edit", filePath: "a", oldString: "before", newString: "" },
      { type: "write", filePath: "a", content: "after" },
      { type: "write", input: { path: "b", Overwrite: true, content: "new body" } },
    ].map((detail, i) =>
      summarizeTrailEntry({
        id: String(i),
        sourceId: String(i),
        kind: "lumen-tool-call",
        timestamp: i,
        data: { name: "file", status: "completed", detail },
      }),
    ),
  );
  const [edit, write] = buildTrailFileChanges(files);
  assert.equal(edit?.kind, "edit");
  assert.match(edit!.diff!, /-before\n\+after/);
  assert.equal(write?.kind, "write");
  assert.equal(write?.code, "new body");
});

test("active tail shows thinking between actions and canceled steps stay counted", () => {
  const result = buildStepTrailPresentation({
    entries: [
      { id: "1", sourceId: "s", kind: "lumen-tool-call", toolKind: "write", status: "canceled" },
    ],
    actor: "Gemini",
    agentRunning: true,
    isTail: true,
    seed: "s",
  });
  assert.equal(result.mascotMode, "gemini-active");
  assert.deepEqual(result.statuses, [
    { kind: "thinking", count: 1 },
    { kind: "canceled", count: 1 },
  ]);
  assert.equal(result.unit, "tool call");
  assert.match(result.headline, /^Gemini .*\.\.\.$/);
});

test("matching replacement text at different offsets retains both supplied hunks", () => {
  const edits = ["@@ -1 +1 @@\n-x\n+y", "@@ -10 +10 @@\n-y\n+x"].map((unifiedDiff, i) =>
    summarizeTrailEntry({
      id: String(i),
      sourceId: String(i),
      timestamp: i,
      kind: "lumen-tool-call",
      data: {
        name: "edit_file",
        status: "completed",
        detail: {
          unifiedDiff,
          input: { path: "file", old_string: i ? "y" : "x", new_string: i ? "x" : "y" },
        },
      },
    }),
  );
  const [file] = buildTrailFileChanges(groupFileEdits(edits));
  assert.equal(file?.diffAdded, 2);
  assert.equal(file?.diffRemoved, 2);
  assert.deepEqual(
    file?.diffLines?.filter((line) => line.type === "add").map((line) => line.newLine),
    [1, 10],
  );
});

test("an empty replacement in a raw string edit does not imply deletion of the file", () => {
  for (const [old_string, new_string] of [
    ["prefix", ""],
    ["", "suffix"],
  ]) {
    const call = normalizeToolCall({
      name: "edit",
      status: "completed",
      detail: { input: { path: "a.ts", old_string, new_string } },
    });
    assert.equal(call.verb, "Edit");
    assert.ok(call.diff);
  }
});

test("trail timing and shell card use the same envelope duration for mixed-case types", () => {
  const data = {
    name: "bash",
    status: "completed",
    detail: {
      type: "Shell",
      output: "Created At: 2026-12-26T00:00:00Z\nCompleted At: 2026-12-26T00:00:10Z\n",
    },
  };
  const timing = computeStepTrailTiming([
    { data, id: "a", sourceId: "a", kind: "lumen-tool-call", timestamp: 50 },
  ]);
  assert.equal(timing.durationMs, 10_000);
  assert.equal(timing.durationMs, normalizeToolCall(data).durationMs);
});

test("an overwrite without an original snapshot does not inflate later patch counts", () => {
  const changes = [
    { type: "write", content: "alpha\nbeta\n", input: { Overwrite: true } },
    { type: "edit", unifiedDiff: "@@ -1,2 +1,2 @@\n alpha\n-beta\n+beta2" },
  ].map((detail, i) =>
    summarizeTrailEntry({
      id: String(i),
      sourceId: String(i),
      kind: "lumen-tool-call",
      timestamp: i,
      data: { name: detail.type, status: "completed", detail: { ...detail, filePath: "a.txt" } },
    }),
  );
  const [change] = buildTrailFileChanges(groupFileEdits(changes));
  assert.equal(change?.editCount, 2);
  assert.equal(change?.diffAdded, 1);
  assert.equal(change?.diffRemoved, 1);
  assert.equal(change?.diff, "@@ -1,2 +1,2 @@\n alpha\n-beta\n+beta2");
});

test("a full overwrite supersedes earlier patch-only changes in Files", () => {
  const entries = [
    { type: "edit", unifiedDiff: "@@ -0,0 +1 @@\n+obsolete" },
    { type: "write", content: "replacement\n", input: { Overwrite: true } },
  ].map((detail, i) =>
    summarizeTrailEntry({
      id: String(i),
      sourceId: String(i),
      timestamp: i,
      kind: "lumen-tool-call",
      data: { name: detail.type, status: "completed", detail: { ...detail, filePath: "a.txt" } },
    }),
  );
  const [change] = buildTrailFileChanges(groupFileEdits(entries));
  assert.equal(change?.kind, "write");
  assert.equal(change?.editCount, 2);
  assert.equal(change?.code, "replacement\n");
  assert.equal(change?.diff, undefined);
});

test("an errored subagent notification allows diagnosis even when delivery succeeded", () => {
  const note = normalizeToolCall({
    name: "agent_message",
    status: "completed",
    agentMessage: { event: "errored", sender: { title: "Explorer" } },
  });
  assert.equal(note.canDiagnose, true);
  assert.equal(note.hasExpandableBody, true);
  const delivered = normalizeToolCall({
    name: "agent_message",
    status: "completed",
    agentMessage: { event: "finished" },
  });
  assert.equal(delivered.canDiagnose, false);
});

test("agent_message event=message moves Message into left verb, drops trailing badge, and surfaces body preview over bare UUID", () => {
  const fromUuid = normalizeToolCall({
    name: "agent_message",
    status: "completed",
    agentMessage: {
      event: "message",
      sender: { id: "743c46c0-a669-4ecb-894e-268284857a4a" },
      text: "构建完成了，测试全部通过\n详情见日志",
    },
  });
  assert.equal(fromUuid.verb, "Agent · Message");
  assert.equal(fromUuid.target, "构建完成了，测试全部通过");
  assert.equal(fromUuid.subpath, "743c46c0");
  assert.equal(fromUuid.agentNotification?.eventLabel, undefined);

  const fromNamed = normalizeToolCall({
    name: "agent_message",
    status: "completed",
    agentMessage: {
      event: "message",
      sender: { id: "agent-1", title: "Codebase Researcher" },
      text: "Found root cause in session.ts",
    },
  });
  assert.equal(fromNamed.verb, "Agent · Message");
  assert.equal(fromNamed.target, "Codebase Researcher");
  assert.equal(fromNamed.subpath, "Found root cause in session.ts");
  assert.equal(fromNamed.agentNotification?.eventLabel, undefined);
});

test("computeRailSegmentStops runs blue->lilac once for short trails and ping-pongs seamlessly on long trails", () => {
  assert.equal(computeRailSegmentStops(0, 1), undefined);
  assert.equal(computeRailSegmentStops(4, 5), undefined);

  for (let i = 0; i < 3; i++) {
    const cur = computeRailSegmentStops(i, 5)!;
    const next = computeRailSegmentStops(i + 1, 5)!;
    assert.equal(cur.toColor, next.fromColor);
  }
  assert.equal(computeRailSegmentStops(0, 5)!.from, 0);
  assert.equal(computeRailSegmentStops(3, 5)!.to, 1);

  assert.equal(computeRailSegmentStops(5, 15)!.to, 1);
  assert.equal(computeRailSegmentStops(6, 15)!.from, 1);
  assert.ok(computeRailSegmentStops(6, 15)!.to < 1);
  assert.equal(computeRailSegmentStops(11, 15)!.to, 0);
  assert.equal(computeRailSegmentStops(12, 15)!.from, 0);
  assert.ok(computeRailSegmentStops(12, 15)!.to > 0);
  for (let i = 0; i < 13; i++) {
    const cur = computeRailSegmentStops(i, 15)!;
    const next = computeRailSegmentStops(i + 1, 15)!;
    assert.equal(cur.toColor, next.fromColor);
  }
});

test("headerOnly edit normalization skips structured diffLines while preserving counts and WeakMap payload identity", () => {
  const rawTool = {
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/app.ts",
      oldString: "const a = 1;\nconst b = 2;\n",
      newString: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
    },
  };
  const payloadA = toolPayload(rawTool);
  const payloadB = toolPayload(rawTool);
  assert.equal(payloadA, payloadB);

  const rawReasoning = { text: "Thinking", phase: "complete" };
  assert.equal(reasoningPayload(rawReasoning), reasoningPayload(rawReasoning));

  const header = normalizeToolCall(payloadA, { headerOnly: true });
  assert.equal(header.diffAdded, 2);
  assert.equal(header.diffRemoved, 1);
  assert.equal(header.hasExpandableBody, true);
  assert.equal(header.diffLines, undefined);
  assert.equal(header.diff, undefined);
  assert.equal(normalizeToolCall(payloadA, { headerOnly: true }), header);

  const full = normalizeToolCall(payloadA);
  assert.equal(full.diffAdded, 2);
  assert.equal(full.diffRemoved, 1);
  assert.ok(full.diffLines && full.diffLines.length > 0);
  assert.equal(normalizeToolCall(payloadA, { headerOnly: true }), full);
});
