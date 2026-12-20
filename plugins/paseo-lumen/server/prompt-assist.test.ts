import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPromptAssistTurn,
  parsePromptAssistResponse,
  unescapeSlashCommands,
} from "./prompt-assist.ts";

test("buildPromptAssistTurn uses incremental updates on warm reuse and neutralizes slash commands", () => {
  const agySlashScanner = /(?:^|\s)(\/[^\s]+)/g;

  const coldSuggest = buildPromptAssistTurn({
    kind: "suggest",
    tone: "balanced",
    draft: "",
    isWarmReuse: false,
    contextText: "User: /goal fix auth\nAssistant: patched auth.ts",
    liveActivity: null,
  });
  assert.match(coldSuggest, /<main_session_context>/);
  assert.match(coldSuggest, /<prompt_assist mode="suggest" tone="balanced">/);
  assert.match(coldSuggest, /DO NOT call any tools/);
  assert.deepEqual(
    [...coldSuggest.matchAll(agySlashScanner)].map((m) => m[1]).filter((t) => t === "/goal"),
    [],
  );

  const warmOptimize = buildPromptAssistTurn({
    kind: "optimize",
    tone: "concise",
    draft: "/plan 帮我拆下刚才 auth.ts 的改动，顺便别碰 /goal",
    isWarmReuse: true,
    contextText: "Assistant: tests pass",
    liveActivity: "[Tool Shell (running)] $ npm test",
  });
  assert.match(warmOptimize, /<main_session_updates>/);
  assert.doesNotMatch(warmOptimize, /<main_session_context>/);
  assert.match(warmOptimize, /<prompt_assist mode="optimize" tone="concise">/);
  assert.match(warmOptimize, /<draft_prompt>\n\\\/plan 帮我拆下刚才 auth\.ts 的改动，顺便别碰 \\\/goal\n<\/draft_prompt>/);
  assert.deepEqual(
    [...warmOptimize.matchAll(agySlashScanner)]
      .map((m) => m[1])
      .filter((t) => t === "/plan" || t === "/goal"),
    [],
  );
});

test("parsePromptAssistResponse handles JSON, fenced JSON, slash unescaping, deduplication, and plain fallback", () => {
  assert.equal(
    unescapeSlashCommands("\\/tlipoca9-review 审查 auth.ts 别触发 \\/goal"),
    "/tlipoca9-review 审查 auth.ts 别触发 /goal",
  );

  const suggestJson = parsePromptAssistResponse(
    [
      "```json",
      JSON.stringify({
        candidates: [
          {
            title: "Review changes",
            prompt: "\\/tlipoca9-review 审查 auth.ts 和单测的边界条件",
            rationale: "改动已落盘，适合做一轮收敛审查。",
          },
          {
            title: "Duplicate",
            prompt: "/tlipoca9-review 审查 auth.ts 和单测的边界条件",
          },
          {
            title: "Add regression test",
            prompt: "为 auth.ts 补一条过期 token 刷新失败的回归测试",
            rationale: "覆盖刚修的边界路径。",
          },
        ],
      }),
      "```",
    ].join("\n"),
    "suggest",
  );
  assert.equal(suggestJson.candidates.length, 2);
  assert.equal(suggestJson.candidates[0]?.prompt, "/tlipoca9-review 审查 auth.ts 和单测的边界条件");
  assert.equal(suggestJson.candidates[0]?.rationale, "改动已落盘，适合做一轮收敛审查。");
  assert.equal(suggestJson.refinedPrompt, null);

  const optimizeJson = parsePromptAssistResponse(
    'Here you go:\n{"refinedPrompt":"\\/tlipoca9-design 对齐 auth.ts 刷新锁的并发边界","changeSummary":"补齐了具体文件和并发约束"}',
    "optimize",
  );
  assert.equal(optimizeJson.refinedPrompt, "/tlipoca9-design 对齐 auth.ts 刷新锁的并发边界");
  assert.equal(optimizeJson.changeSummary, "补齐了具体文件和并发约束");
  assert.deepEqual(optimizeJson.candidates, []);

  // Graceful fallback when model ignores JSON format
  const optimizeFallback = parsePromptAssistResponse("```\n请审查 auth.ts 的错误处理并补单测。\n```", "optimize");
  assert.equal(optimizeFallback.refinedPrompt, "请审查 auth.ts 的错误处理并补单测。");
  assert.equal(optimizeFallback.changeSummary, null);

  const suggestFallback = parsePromptAssistResponse(
    "1. **补测试**：为 auth.ts 补充失败分支测试\n2. **做审查**：检查这次改动有没有漏改调用方",
    "suggest",
  );
  assert.equal(suggestFallback.candidates.length, 2);
  assert.equal(suggestFallback.candidates[0]?.title, "补测试");
  assert.equal(suggestFallback.candidates[0]?.prompt, "为 auth.ts 补充失败分支测试");
});
