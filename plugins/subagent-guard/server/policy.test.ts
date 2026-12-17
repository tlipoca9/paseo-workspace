import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHookPayload, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { ensureCodexNoSubagentWrapScript } from "./codex-wrap.ts";
import {
  PARENT_AGENT_ID_LABEL,
  PROMPT_MARKER,
  SUBAGENT_GUARD_DEFAULTS,
  SubagentDepthLimitError,
  evaluateAgentCreate,
  evaluateSessionOpen,
  resolveAgentNestingDepth,
  type SubagentGuardConfig,
} from "./policy.ts";

function makeOpenRequest(
  overrides: Partial<PluginSessionOpenRequest> = {},
): PluginSessionOpenRequest {
  return {
    agentId: "agent-1",
    workspaceId: "wks-1",
    provider: "cursor",
    cwd: "/tmp/work",
    reason: "create",
    purpose: "interactive",
    title: "Test Agent",
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: [],
    tools: [],
    env: { EXISTING: "1" },
    mcpServers: {},
    ...overrides,
  };
}

function makeCreateRequest(
  overrides: Partial<PluginHookPayload<"agent.create.before">["request"]> = {},
): PluginHookPayload<"agent.create.before">["request"] {
  return {
    config: {
      provider: "claude",
      cwd: "/tmp/work",
    },
    workspaceId: "wks-1",
    ...overrides,
  };
}

describe("resolveAgentNestingDepth", () => {
  it("computes depth 0/1/2/3 along the paseo.parent-agent-id chain", async () => {
    const graph: Record<string, Record<string, string>> = {
      root: {},
      child: { [PARENT_AGENT_ID_LABEL]: "root" },
      grandchild: { [PARENT_AGENT_ID_LABEL]: "child" },
      greatgrandchild: { [PARENT_AGENT_ID_LABEL]: "grandchild" },
    };
    const lookup = async (id: string) => graph[id];

    assert.equal(await resolveAgentNestingDepth("root", graph.root, lookup), 0);
    assert.equal(await resolveAgentNestingDepth("child", graph.child, lookup), 1);
    assert.equal(await resolveAgentNestingDepth("grandchild", graph.grandchild, lookup), 2);
    assert.equal(
      await resolveAgentNestingDepth("greatgrandchild", graph.greatgrandchild, lookup),
      3,
    );
  });

  it("stops safely on cycles and missing ancestors", async () => {
    const cyclic: Record<string, Record<string, string>> = {
      a: { [PARENT_AGENT_ID_LABEL]: "b" },
      b: { [PARENT_AGENT_ID_LABEL]: "a" },
    };
    assert.equal(await resolveAgentNestingDepth("a", cyclic.a, async (id) => cyclic[id]), 1);

    const dangling = { [PARENT_AGENT_ID_LABEL]: "archived-parent" };
    assert.equal(await resolveAgentNestingDepth("child", dangling, async () => null), 1);
  });
});

describe("evaluateSessionOpen nesting depth enforcement (max 3 levels)", () => {
  it("allows Level 1 (root), Level 2 (child), and Level 3 (grandchild)", () => {
    const root = evaluateSessionOpen(makeOpenRequest({ labels: {} }), SUBAGENT_GUARD_DEFAULTS, 0, null);
    assert.ok(root?.result);
    assert.equal(root.level, 1);
    assert.equal(root.result.env.PASEO_SUBAGENT_GUARD, "1");
    assert.equal(root.result.env.PASEO_SUBAGENT_DEPTH, "0");
    assert.equal(root.result.env.PASEO_SUBAGENT_LEVEL, "1");
    assert.equal(root.result.env.PASEO_SUBAGENT_MAX_LEVELS, "3");
    assert.equal(root.result.env.EXISTING, "1");
    assert.match(root.result.appendSystemPrompt?.at(-1) ?? "", /create_agent/);

    const child = evaluateSessionOpen(
      makeOpenRequest({ labels: { [PARENT_AGENT_ID_LABEL]: "root" } }),
      SUBAGENT_GUARD_DEFAULTS,
      1,
      null,
    );
    assert.ok(child?.result);
    assert.equal(child.level, 2);
    assert.equal(child.result.env.PASEO_SUBAGENT_LEVEL, "2");
    assert.match(
      child.result.appendSystemPrompt?.at(-1) ?? "",
      /level 2\/3; you may spawn direct subagents \(level 3\/3\)/,
    );

    const grandchild = evaluateSessionOpen(
      makeOpenRequest({ labels: { [PARENT_AGENT_ID_LABEL]: "child" } }),
      SUBAGENT_GUARD_DEFAULTS,
      2,
      null,
    );
    assert.ok(grandchild?.result);
    assert.equal(grandchild.level, 3);
    assert.equal(grandchild.result.env.PASEO_SUBAGENT_LEVEL, "3");
    assert.match(
      grandchild.result.appendSystemPrompt?.at(-1) ?? "",
      /maximum nesting depth \(level 3\/3\).*Do NOT spawn any further subagents/,
    );
    assert.match(
      grandchild.result.appendSystemPrompt?.at(-1) ?? "",
      /browser_\*/,
    );
  });

  it("blocks Level 4 creation with SubagentDepthLimitError even if background: true", () => {
    assert.throws(
      () =>
        evaluateSessionOpen(
          makeOpenRequest({
            reason: "create",
            labels: { [PARENT_AGENT_ID_LABEL]: "grandchild" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          3,
          null,
        ),
      (err: unknown) =>
        err instanceof SubagentDepthLimitError &&
        err.level === 4 &&
        err.maxLevels === 3 &&
        /maximum allowed is 3 levels/.test(err.message),
    );

    assert.throws(
      () =>
        evaluateSessionOpen(
          makeOpenRequest({
            reason: "create",
            background: true,
            labels: { [PARENT_AGENT_ID_LABEL]: "grandchild" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          3,
          null,
        ),
      SubagentDepthLimitError,
    );
  });

  it("does not block resuming an existing session even if depth exceeds maxLevels", () => {
    const resumed = evaluateSessionOpen(
      makeOpenRequest({
        reason: "resume",
        labels: { [PARENT_AGENT_ID_LABEL]: "grandchild" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      3,
      null,
    );
    assert.ok(resumed?.result);
    assert.match(
      resumed.result.appendSystemPrompt?.at(-1) ?? "",
      /Do NOT spawn any further subagents/,
    );
  });

  it("skips unparented background workers and non-interactive history sessions", () => {
    assert.equal(
      evaluateSessionOpen(
        makeOpenRequest({ background: true, labels: {} }),
        SUBAGENT_GUARD_DEFAULTS,
        0,
        "/tmp/wrap.sh",
      ),
      null,
    );
    assert.equal(
      evaluateSessionOpen(
        makeOpenRequest({ purpose: "history", reason: "resume" }),
        SUBAGENT_GUARD_DEFAULTS,
        0,
        "/tmp/wrap.sh",
      ),
      null,
    );
  });
});

describe("provider-specific wrapping and prompt guidance", () => {
  it("applies launch wrap only for Codex when no existing wrap is present", () => {
    const codex = evaluateSessionOpen(
      makeOpenRequest({ provider: "codex" }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      "/abs/codex-no-subagent-wrap.sh",
    );
    assert.ok(codex?.result);
    assert.equal(codex.appliedCodexWrap, true);
    assert.deepEqual(codex.result.wrap, ["/abs/codex-no-subagent-wrap.sh"]);
    assert.match(codex.result.appendSystemPrompt?.at(-1) ?? "", /spawn_agent/);

    const codexWithExistingWrap = evaluateSessionOpen(
      makeOpenRequest({ provider: "codex", wrap: ["/other/wrap.sh"] }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      "/abs/codex-no-subagent-wrap.sh",
    );
    assert.ok(codexWithExistingWrap?.result);
    assert.equal(codexWithExistingWrap.appliedCodexWrap, false);
    assert.deepEqual(codexWithExistingWrap.result.wrap, ["/other/wrap.sh"]);

    const cursor = evaluateSessionOpen(
      makeOpenRequest({ provider: "cursor" }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      "/abs/codex-no-subagent-wrap.sh",
    );
    assert.ok(cursor?.result);
    assert.equal(cursor.appliedCodexWrap, false);
    assert.equal(cursor.result.wrap, undefined);
  });

  it("instructs Antigravity to use compact MCP call_tool for subagents and Paseo browser_* by default, and respects opt-out toggle", () => {
    const agyDefault = evaluateSessionOpen(
      makeOpenRequest({ provider: "antigravity" }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      null,
    );
    assert.ok(agyDefault?.result);
    assert.equal(agyDefault.result.env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER, "1");
    assert.match(agyDefault.result.appendSystemPrompt?.at(-1) ?? "", /call_tool.*create_agent/);
    assert.match(
      agyDefault.result.appendSystemPrompt?.at(-1) ?? "",
      /omit `settings\.modeId`.*modeId: "full-access".*do NOT downgrade.*`agy-fast`/,
    );
    assert.match(
      agyDefault.result.appendSystemPrompt?.at(-1) ?? "",
      /do NOT use `schedule` timers.*notifyOnFinish.*\/goal/,
    );
    assert.match(
      agyDefault.result.appendSystemPrompt?.at(-1) ?? "",
      /Antigravity's native browser tools \(`browser_subagent`, `open_browser_url`, etc\.\) are blocked/,
    );
    assert.match(
      agyDefault.result.appendSystemPrompt?.at(-1) ?? "",
      /list_tools.*group: "browser"/,
    );

    const agyMaxDepth = evaluateSessionOpen(
      makeOpenRequest({ provider: "antigravity", labels: { [PARENT_AGENT_ID_LABEL]: "child" } }),
      SUBAGENT_GUARD_DEFAULTS,
      2,
      null,
    );
    assert.ok(agyMaxDepth?.result);
    assert.match(
      agyMaxDepth.result.appendSystemPrompt?.at(-1) ?? "",
      /Do NOT spawn any further subagents/,
    );
    assert.doesNotMatch(
      agyMaxDepth.result.appendSystemPrompt?.at(-1) ?? "",
      /do NOT use `schedule` timers/,
    );
    assert.doesNotMatch(
      agyMaxDepth.result.appendSystemPrompt?.at(-1) ?? "",
      /settings\.modeId/,
    );
    assert.match(
      agyMaxDepth.result.appendSystemPrompt?.at(-1) ?? "",
      /list_tools.*group: "browser"/,
    );

    const cursorDefault = evaluateSessionOpen(
      makeOpenRequest({ provider: "cursor" }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      null,
    );
    assert.doesNotMatch(
      cursorDefault?.result?.appendSystemPrompt?.at(-1) ?? "",
      /do NOT use `schedule` timers/,
    );
    assert.match(
      cursorDefault?.result?.appendSystemPrompt?.at(-1) ?? "",
      /omit `settings\.modeId`.*downgrading read-only\/review subagents to `"auto"`/,
    );

    const agyAllowBrowser = evaluateSessionOpen(
      makeOpenRequest({ provider: "antigravity" }),
      { ...SUBAGENT_GUARD_DEFAULTS, blockAntigravityBrowserSubagent: false },
      0,
      null,
    );
    assert.ok(agyAllowBrowser?.result);
    assert.equal(agyAllowBrowser.result.env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER, "0");
    assert.match(
      agyAllowBrowser.result.appendSystemPrompt?.at(-1) ?? "",
      /`browser_subagent` remains available/,
    );
  });

  it("does not duplicate prompt marker if already present", () => {
    const evaluated = evaluateSessionOpen(
      makeOpenRequest({ appendSystemPrompt: [`${PROMPT_MARKER} already set`] }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      null,
    );
    assert.equal(evaluated?.result?.appendSystemPrompt?.length, 1);
  });

  it("adds Agent and Task to Claude providerOptions.disallowedTools without duplicates", () => {
    const patched = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "claude",
          cwd: "/tmp/work",
          providerOptions: { disallowedTools: ["Task", "NotebookEdit"] },
        },
      }),
      SUBAGENT_GUARD_DEFAULTS,
    );
    assert.ok(patched);
    assert.deepEqual(
      (patched.config.providerOptions as Record<string, unknown>).disallowedTools,
      ["Task", "NotebookEdit", "Agent"],
    );

    assert.equal(
      evaluateAgentCreate(
        makeCreateRequest({ config: { provider: "codex", cwd: "/tmp/work" } }),
        SUBAGENT_GUARD_DEFAULTS,
      ),
      undefined,
    );

    const disabled: SubagentGuardConfig = {
      ...SUBAGENT_GUARD_DEFAULTS,
      disableClaudeNativeSubagents: false,
    };
    assert.equal(evaluateAgentCreate(makeCreateRequest(), disabled), undefined);
  });
});

describe("ensureCodexNoSubagentWrapScript", () => {
  it("writes an executable script that disables Codex multi-agent and browser features for app-server", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-subagent-guard-test-"));
    try {
      const scriptPath = ensureCodexNoSubagentWrapScript(tmpDir);
      assert.ok(path.isAbsolute(scriptPath));
      assert.equal(statSync(scriptPath).mode & 0o111, 0o111);

      const dumpArgv = [
        process.execPath,
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))",
        "--",
      ];

      const appServerDefaultEnv = { ...process.env };
      delete appServerDefaultEnv.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER;
      const appServerRes = spawnSync(
        scriptPath,
        [...dumpArgv, "app-server", "--enable", "goals"],
        { encoding: "utf8", env: appServerDefaultEnv },
      );
      assert.equal(appServerRes.status, 0, appServerRes.stderr);
      assert.deepEqual(JSON.parse(appServerRes.stdout.trim()), [
        "app-server",
        "--enable",
        "goals",
        "--disable",
        "multi_agent",
        "--disable",
        "multi_agent_v2",
        "-c",
        "agents.enabled=false",
        "--disable",
        "browser_use",
        "--disable",
        "browser_use_external",
        "--disable",
        "browser_use_full_cdp_access",
        "--disable",
        "browser_annotation_api",
        "--disable",
        "in_app_browser",
      ]);

      const appServerAllowBrowserRes = spawnSync(
        scriptPath,
        [...dumpArgv, "app-server", "--enable", "goals"],
        {
          encoding: "utf8",
          env: { ...process.env, PASEO_SUBAGENT_GUARD_BLOCK_BROWSER: "0" },
        },
      );
      assert.equal(appServerAllowBrowserRes.status, 0, appServerAllowBrowserRes.stderr);
      assert.deepEqual(JSON.parse(appServerAllowBrowserRes.stdout.trim()), [
        "app-server",
        "--enable",
        "goals",
        "--disable",
        "multi_agent",
        "--disable",
        "multi_agent_v2",
        "-c",
        "agents.enabled=false",
      ]);

      const passthroughRes = spawnSync(scriptPath, [...dumpArgv, "exec", "hello"], {
        encoding: "utf8",
      });
      assert.equal(passthroughRes.status, 0, passthroughRes.stderr);
      assert.deepEqual(JSON.parse(passthroughRes.stdout.trim()), ["exec", "hello"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
