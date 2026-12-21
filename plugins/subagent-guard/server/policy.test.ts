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
  SUBAGENT_GUARD_DEFAULTS,
  SubagentDepthLimitError,
  SubagentModelNotAllowedError,
  evaluateAgentCreate,
  evaluateSessionOpen,
  isModelInShownModels,
  normalizeShownModels,
  resolveAgentNestingDepth,
  resolveDefaultSubagentThinkingOption,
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
    assert.deepEqual(root.result.appendSystemPrompt, []);

    const child = evaluateSessionOpen(
      makeOpenRequest({ labels: { [PARENT_AGENT_ID_LABEL]: "root" } }),
      SUBAGENT_GUARD_DEFAULTS,
      1,
      null,
    );
    assert.ok(child?.result);
    assert.equal(child.level, 2);
    assert.equal(child.result.env.PASEO_SUBAGENT_LEVEL, "2");
    assert.deepEqual(child.result.appendSystemPrompt, []);

    const grandchild = evaluateSessionOpen(
      makeOpenRequest({ labels: { [PARENT_AGENT_ID_LABEL]: "child" } }),
      SUBAGENT_GUARD_DEFAULTS,
      2,
      null,
    );
    assert.ok(grandchild?.result);
    assert.equal(grandchild.level, 3);
    assert.equal(grandchild.result.env.PASEO_SUBAGENT_LEVEL, "3");
    assert.deepEqual(grandchild.result.appendSystemPrompt, []);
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
    assert.equal(resumed.result.env.PASEO_SUBAGENT_LEVEL, "4");
    assert.deepEqual(resumed.result.appendSystemPrompt, []);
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

describe("provider-specific wrapping and runtime env flags", () => {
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
    assert.deepEqual(codex.result.appendSystemPrompt, []);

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

  it("sets browser-block env flag according to config and preserves existing appendSystemPrompt untouched", () => {
    const agyDefault = evaluateSessionOpen(
      makeOpenRequest({
        provider: "antigravity",
        appendSystemPrompt: ["existing-note"],
      }),
      SUBAGENT_GUARD_DEFAULTS,
      0,
      null,
    );
    assert.ok(agyDefault?.result);
    assert.equal(agyDefault.result.env.PASEO_SUBAGENT_GUARD, "1");
    assert.equal(agyDefault.result.env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER, "1");
    assert.deepEqual(agyDefault.result.appendSystemPrompt, ["existing-note"]);

    const agyAllowBrowser = evaluateSessionOpen(
      makeOpenRequest({ provider: "antigravity" }),
      { ...SUBAGENT_GUARD_DEFAULTS, blockAntigravityBrowserSubagent: false },
      0,
      null,
    );
    assert.ok(agyAllowBrowser?.result);
    assert.equal(agyAllowBrowser.result.env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER, "0");
    assert.deepEqual(agyAllowBrowser.result.appendSystemPrompt, []);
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

describe("evaluateAgentCreate subagent model allowlist enforcement", () => {
  const parentSpec = {
    provider: "pi",
    model: "cursor/gemini-4-neon@1m",
  };
  const piAllowlist = {
    enabled: true,
    shownModels: ["google-ai-ultra/gemini-4-neon", "cursor/gemini-4-neon@1m"],
  };
  const antigravityAllowlist = {
    enabled: true,
    shownModels: ["gemini-4-neon", "claude-opus-5-5", "gemini-helium"],
  };

  it("normalizes and matches shownModels case-insensitively", () => {
    assert.deepEqual(normalizeShownModels([" a ", "", "b", "a"]), ["a", "b"]);
    assert.equal(isModelInShownModels(["Claude-Opus-5-5"], "claude-opus-5-5"), true);
    assert.equal(isModelInShownModels([], "claude-opus-5-5"), false);
    assert.equal(isModelInShownModels(["claude-opus-5-5"], ""), false);
  });

  it("allows subagent with identical provider/model even when target provider has empty shownModels", () => {
    const codexParent = { provider: "codex", model: "gpt-5.4" };
    const result = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "codex",
          model: "gpt-5.4",
          thinkingOptionId: "low",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: codexParent, targetProvider: { enabled: true, shownModels: [] } },
    );
    assert.equal(result, undefined);
  });

  it("allows subagent using another shown model under the same provider", () => {
    const result = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "pi",
          model: "google-ai-ultra/gemini-4-neon",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: parentSpec, targetProvider: piAllowlist },
    );
    assert.equal(result, undefined);
  });

  it("allows cross-provider subagent when target provider is enabled and model is in shownModels", () => {
    const result = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "antigravity",
          model: "claude-opus-5-5",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: parentSpec, targetProvider: antigravityAllowlist },
      "medium",
    );
    assert.ok(result);
    assert.equal(result.config.thinkingOptionId, "medium");
  });

  it("rejects subagent with model not in target provider's shownModels allowlist", () => {
    assert.throws(
      () =>
        evaluateAgentCreate(
          makeCreateRequest({
            config: {
              provider: "antigravity",
              model: "unlisted-model",
              cwd: "/tmp/work",
            },
            labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          { parent: parentSpec, targetProvider: antigravityAllowlist },
        ),
      (err: unknown) =>
        err instanceof SubagentModelNotAllowedError &&
        err.reason === "not_in_allowlist" &&
        err.parentProvider === "pi" &&
        err.parentModel === "cursor/gemini-4-neon@1m" &&
        err.requestedProvider === "antigravity" &&
        err.requestedModel === "unlisted-model" &&
        /not in provider "antigravity"'s configured shownModels allowlist/.test(err.message) &&
        /inherit "pi\/cursor\/gemini-4-neon@1m"/.test(err.message),
    );
  });

  it("rejects subagent on enabled provider with empty shownModels allowlist", () => {
    assert.throws(
      () =>
        evaluateAgentCreate(
          makeCreateRequest({
            config: {
              provider: "codex",
              model: "gpt-5.4",
              cwd: "/tmp/work",
            },
            labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          { parent: parentSpec, targetProvider: { enabled: true, shownModels: [] } },
        ),
      (err: unknown) =>
        err instanceof SubagentModelNotAllowedError &&
        err.reason === "empty_allowlist" &&
        err.requestedProvider === "codex" &&
        /has no configured shownModels allowlist/.test(err.message),
    );
  });

  it("rejects subagent on disabled provider even if shownModels is non-empty", () => {
    assert.throws(
      () =>
        evaluateAgentCreate(
          makeCreateRequest({
            config: {
              provider: "claude",
              model: "claude-opus-4-6",
              cwd: "/tmp/work",
            },
            labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          {
            parent: parentSpec,
            targetProvider: { enabled: false, shownModels: ["claude-opus-4-6"] },
          },
        ),
      (err: unknown) =>
        err instanceof SubagentModelNotAllowedError &&
        err.reason === "provider_disabled" &&
        /provider "claude" is disabled in Paseo/.test(err.message),
    );
  });

  it("rejects subagent missing model when parent specifies a model", () => {
    assert.throws(
      () =>
        evaluateAgentCreate(
          makeCreateRequest({
            config: {
              provider: "pi",
              cwd: "/tmp/work",
            },
            labels: { [PARENT_AGENT_ID_LABEL]: "parent-1" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          { parent: parentSpec, targetProvider: piAllowlist },
        ),
      (err: unknown) =>
        err instanceof SubagentModelNotAllowedError && err.reason === "not_in_allowlist",
    );
  });

  it("allows root agent creation with any provider/model", () => {
    assert.equal(
      evaluateAgentCreate(
        makeCreateRequest({
          config: {
            provider: "codex",
            model: "gpt-5.4",
            cwd: "/tmp/work",
          },
          labels: {},
        }),
        SUBAGENT_GUARD_DEFAULTS,
        { parent: parentSpec, targetProvider: { enabled: true, shownModels: [] } },
      ),
      undefined,
    );
  });

  it("enforces allowlist and still applies Claude disallowedTools when allowed", () => {
    const claudeParent = { provider: "claude", model: "claude-opus-4-6" };
    const claudeAllowlist = {
      enabled: true,
      shownModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
    };
    const matched = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "claude",
          model: "claude-sonnet-4-6",
          thinkingOptionId: "high",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-claude" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: claudeParent, targetProvider: claudeAllowlist },
    );
    assert.ok(matched);
    assert.deepEqual(
      (matched.config.providerOptions as Record<string, unknown>).disallowedTools,
      ["Agent", "Task"],
    );

    assert.throws(
      () =>
        evaluateAgentCreate(
          makeCreateRequest({
            config: {
              provider: "claude",
              model: "claude-haiku-4-5",
              cwd: "/tmp/work",
            },
            labels: { [PARENT_AGENT_ID_LABEL]: "parent-claude" },
          }),
          SUBAGENT_GUARD_DEFAULTS,
          { parent: claudeParent, targetProvider: claudeAllowlist },
        ),
      (err: unknown) =>
        err instanceof SubagentModelNotAllowedError && err.reason === "not_in_allowlist",
    );
  });

  it("defaults subagent thinkingOptionId to medium when omitted, preserves explicit overrides, and ignores root agents", () => {
    const resolvedMedium = resolveDefaultSubagentThinkingOption(
      [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      "medium",
    );
    assert.equal(resolvedMedium, "medium");
    assert.equal(
      resolveDefaultSubagentThinkingOption([{ id: "low" }, { id: "high" }], "medium"),
      null,
    );
    assert.equal(resolveDefaultSubagentThinkingOption([{ id: "medium" }], ""), null);

    const agyParent = { provider: "antigravity", model: "gemini-4-neon" };
    const defaulted = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-agy" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: agyParent },
      resolvedMedium,
    );
    assert.ok(defaulted);
    assert.equal(defaulted.config.thinkingOptionId, "medium");

    const explicitHigh = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: "high",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-agy" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: agyParent },
      resolvedMedium,
    );
    assert.equal(explicitHigh, undefined);

    const rootAgent = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/tmp/work",
        },
        labels: {},
      }),
      SUBAGENT_GUARD_DEFAULTS,
      null,
      resolvedMedium,
    );
    assert.equal(rootAgent, undefined);

    const claudeParent = { provider: "claude", model: "claude-opus-4-6" };
    const claudeDefaulted = evaluateAgentCreate(
      makeCreateRequest({
        config: {
          provider: "claude",
          model: "claude-opus-4-6",
          cwd: "/tmp/work",
        },
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-claude" },
      }),
      SUBAGENT_GUARD_DEFAULTS,
      { parent: claudeParent },
      resolvedMedium,
    );
    assert.ok(claudeDefaulted);
    assert.equal(claudeDefaulted.config.thinkingOptionId, "medium");
    assert.deepEqual(
      (claudeDefaulted.config.providerOptions as Record<string, unknown>).disallowedTools,
      ["Agent", "Task"],
    );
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
