import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStepTrailPresentation,
  buildUnifiedDiffFromStrings,
  countDiffChanges,
  extractReasoningPreview,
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

test("normalizeToolCall handles shell, git, read, edit, search, fetch, sub_agent, and MCP", () => {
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

  const editCall = normalizeToolCall({
    name: "edit_file",
    status: "completed",
    detail: {
      type: "edit",
      filePath: "src/app.ts",
      oldString: "const a = 1;\nconst b = 2;",
      newString: "const a = 10;",
    },
  });
  assert.equal(editCall.category, "edit");
  assert.equal(editCall.diffAdded, 1);
  assert.equal(editCall.diffRemoved, 2);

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

test("buildStepTrailPresentation reflects Gemini-chan active/idle states and failure counts", () => {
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
  assert.equal(active.count, 2);
  assert.equal(active.unit, "steps");
  assert.equal(active.categories, "1 thought · 1 search");
  assert.equal(active.isActive, true);
  assert.equal(active.mascotMode, "gemini-active");
  assert.deepEqual(active.statuses, [{ kind: "running", count: 1 }]);
  assert.match(active.headline, /\.\.\.$/);

  const idle = buildStepTrailPresentation({
    entries: [
      { id: "1", sourceId: "s1", kind: "lumen-tool-call", toolKind: "edit", status: "failed" },
    ],
    actor: "Gemini",
    isTail: false,
    agentRunning: false,
    seed: "s1",
  });
  assert.equal(idle.isActive, false);
  assert.equal(idle.mascotMode, "gemini-idle");
  assert.deepEqual(idle.statuses, [{ kind: "failed", count: 1 }]);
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
});
