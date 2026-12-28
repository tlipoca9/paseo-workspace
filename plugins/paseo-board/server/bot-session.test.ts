import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  BOARD_BOT_ROLE_KEY,
  BOARD_SETTINGS_DEFAULTS,
  BOARD_TOPIC_CARD_KIND,
  type BoardSettings,
  type ModelProfile,
} from "../shared/contracts.ts";
import { BoardStore } from "./board-store.ts";
import { buildBotProviderGuardConfig, createBotSessionManager } from "./bot-session.ts";
import type { ProviderModelService } from "./provider-models.ts";

interface FakeWorkspaceState {
  id: string;
  projectId: string;
  archivingAt: string | null;
  title: string | null;
  metadata: Record<string, unknown>;
}

interface FakeAgentState {
  id: string;
  workspaceId: string;
  archivedAt: string | null;
  config: Record<string, unknown>;
  title?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

function createHarness(options?: {
  settings?: Partial<BoardSettings>;
  resolvedModel?: ModelProfile;
  openDelayMs?: number;
  timelineAppendError?: Error;
  archiveError?: Error;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-bot-session-test-"));
  const store = new BoardStore(path.join(dir, "board.json"));
  const botDir = path.join(dir, "nested", "bot");

  const workspaces = new Map<string, FakeWorkspaceState>();
  const agents = new Map<string, FakeAgentState>();
  const openCalls: Array<{ cwd: string }> = [];
  const createAgentCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = [];
  const sendCalls: Array<{ agentId: string; text: string; options: unknown }> = [];
  const appendCalls: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const archiveCalls: string[] = [];
  let wsCounter = 0;

  let currentSettings: BoardSettings = { ...BOARD_SETTINGS_DEFAULTS, ...options?.settings };
  let currentPrompt = "You are Paseo Board Bot.";
  const resolvedModel: ModelProfile = options?.resolvedModel ?? {
    provider: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: "high",
  };

  function makeWorkspaceHandle(id: string) {
    const state = workspaces.get(id);
    return {
      id,
      projectId: state?.projectId ?? null,
      refresh: async () => {
        const ws = workspaces.get(id);
        return ws ? { id: ws.id, projectId: ws.projectId, archivingAt: ws.archivingAt } : null;
      },
      setTitle: async (title: string | null) => {
        const ws = workspaces.get(id);
        if (ws) ws.title = title;
        return { title };
      },
      setMetadata: async (patch: Record<string, unknown>) => {
        const ws = workspaces.get(id);
        if (ws) Object.assign(ws.metadata, patch);
      },
      agents: {
        create: async (opts: Record<string, unknown>) => {
          createAgentCalls.push({ workspaceId: id, options: opts });
          const agentId = String(opts.agentId);
          agents.set(agentId, {
            id: agentId,
            workspaceId: id,
            archivedAt: null,
            config: (opts.config as Record<string, unknown>) ?? {},
            title: opts.title as string | undefined,
            labels: opts.labels as Record<string, string> | undefined,
            metadata: opts.metadata as Record<string, unknown> | undefined,
          });
          return { id: agentId };
        },
      },
    };
  }

  const paseo = {
    workspaces: {
      open: async (input: { cwd: string }) => {
        openCalls.push(input);
        if (options?.openDelayMs) {
          await new Promise(resolve => setTimeout(resolve, options.openDelayMs));
        }
        const id = `ws-bot-${++wsCounter}`;
        workspaces.set(id, {
          id,
          projectId: `proj-bot-${wsCounter}`,
          archivingAt: null,
          title: null,
          metadata: {},
        });
        return makeWorkspaceHandle(id);
      },
      ref: (id: string) => makeWorkspaceHandle(id),
    },
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => {
          const ag = agents.get(agentId);
          return ag ? { agent: { id: ag.id, workspaceId: ag.workspaceId, archivedAt: ag.archivedAt } } : null;
        },
        send: async (text: string, sendOpts?: unknown) => {
          sendCalls.push({ agentId, text, options: sendOpts });
        },
        archive: async () => {
          archiveCalls.push(agentId);
          if (options?.archiveError) throw options.archiveError;
          const ag = agents.get(agentId);
          if (ag) ag.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          append: async (item: Record<string, unknown>) => {
            appendCalls.push({ agentId, item });
            if (options?.timelineAppendError) throw options.timelineAppendError;
            return { seq: 1, epoch: "e1" };
          },
        },
      }),
    },
  } as unknown as PluginServerPaseoApi;

  const modelService = {
    resolveColdStartModel: async (preferred?: ModelProfile | null) => preferred ?? resolvedModel,
  } as unknown as ProviderModelService;

  const manager = createBotSessionManager({
    store,
    getSettings: () => currentSettings,
    getModelService: () => modelService,
    getSystemPrompt: () => currentPrompt,
    botDir,
  });

  return {
    dir,
    botDir,
    store,
    paseo,
    manager,
    workspaces,
    agents,
    openCalls,
    createAgentCalls,
    sendCalls,
    appendCalls,
    archiveCalls,
    setSettings(next: BoardSettings) { currentSettings = next; },
    setPrompt(next: string) { currentPrompt = next; },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("createBotSessionManager", () => {
  it("cold-starts botDir, workspace, idle agent, and persists state.bot", async () => {
    const h = createHarness();
    try {
      assert.equal(existsSync(h.botDir), false);
      const first = await h.manager.ensureBotSession(h.paseo);

      assert.equal(existsSync(h.botDir), true);
      assert.equal(first.created, true);
      assert.equal(first.workspaceId, "ws-bot-1");
      assert.equal(first.projectId, "proj-bot-1");
      assert.equal(h.openCalls.length, 1);
      assert.equal(h.openCalls[0]?.cwd, h.botDir);

      const ws = h.workspaces.get(first.workspaceId);
      assert.equal(ws?.title, "Bot");
      assert.equal(ws?.metadata[BOARD_BOT_ROLE_KEY], "bot");

      assert.equal(h.createAgentCalls.length, 1);
      const createdAgent = h.agents.get(first.agentId);
      assert.equal(createdAgent?.title, "Bot");
      assert.deepEqual(createdAgent?.labels, { "paseo.board.role": "bot" });
      assert.deepEqual(createdAgent?.metadata, { [BOARD_BOT_ROLE_KEY]: "bot" });
      assert.deepEqual(createdAgent?.config, {
        provider: "claude/claude-sonnet-4-6",
        thinkingOptionId: "high",
        options: {
          disallowedTools: [
            "Bash",
            "Edit",
            "Write",
            "NotebookEdit",
            "WebFetch",
            "WebSearch",
            "Agent",
            "Task",
          ],
        },
        systemPrompt: "You are Paseo Board Bot.",
      });

      assert.deepEqual(h.store.getState().bot, {
        workspaceId: first.workspaceId,
        agentId: first.agentId,
        projectId: first.projectId,
      });

      // Second call reuses existing healthy session.
      const second = await h.manager.ensureBotSession(h.paseo);
      assert.equal(second.created, false);
      assert.equal(second.workspaceId, first.workspaceId);
      assert.equal(second.agentId, first.agentId);
      assert.equal(h.openCalls.length, 1);
      assert.equal(h.createAgentCalls.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it("deduplicates concurrent ensureBotSession calls with a single in-flight promise", async () => {
    const h = createHarness({ openDelayMs: 30 });
    try {
      const results = await Promise.all([
        h.manager.ensureBotSession(h.paseo),
        h.manager.ensureBotSession(h.paseo),
        h.manager.ensureBotSession(h.paseo),
      ]);

      assert.equal(h.openCalls.length, 1);
      assert.equal(h.createAgentCalls.length, 1);
      assert.equal(results[0]?.agentId, results[1]?.agentId);
      assert.equal(results[1]?.agentId, results[2]?.agentId);
    } finally {
      h.cleanup();
    }
  });

  it("self-heals when the Bot workspace is archiving or the Bot agent is archived", async () => {
    const h = createHarness();
    try {
      const initial = await h.manager.ensureBotSession(h.paseo);

      // Mark agent archived -> should self-heal.
      h.agents.get(initial.agentId)!.archivedAt = "2026-12-27T00:00:00.000Z";
      const healedAgent = await h.manager.ensureBotSession(h.paseo);
      assert.equal(healedAgent.created, true);
      assert.notEqual(healedAgent.agentId, initial.agentId);
      assert.equal(h.store.getState().bot?.agentId, healedAgent.agentId);

      // Mark workspace archiving -> should reopen workspace and recreate agent.
      h.workspaces.get(healedAgent.workspaceId)!.archivingAt = "2026-12-27T00:05:00.000Z";
      const healedWs = await h.manager.ensureBotSession(h.paseo);
      assert.equal(healedWs.created, true);
      assert.notEqual(healedWs.workspaceId, healedAgent.workspaceId);
      assert.notEqual(healedWs.agentId, healedAgent.agentId);
    } finally {
      h.cleanup();
    }
  });

  it("rolls over on reset: true inside existing Bot workspace and archives superseded agent", async () => {
    const h = createHarness();
    try {
      const initial = await h.manager.ensureBotSession(h.paseo);
      h.setPrompt("Updated Bot system prompt");
      h.setSettings({
        ...BOARD_SETTINGS_DEFAULTS,
        botModel: { provider: "codex", model: "gpt-5.4", thinkingOptionId: null },
      });

      const rolled = await h.manager.ensureBotSession(h.paseo, { reset: true });
      assert.equal(rolled.created, true);
      assert.equal(rolled.workspaceId, initial.workspaceId);
      assert.notEqual(rolled.agentId, initial.agentId);
      assert.equal(h.openCalls.length, 1);
      assert.deepEqual(h.archiveCalls, [initial.agentId]);
      assert.deepEqual(h.agents.get(rolled.agentId)?.config, {
        provider: "codex/gpt-5.4",
        ...buildBotProviderGuardConfig("codex"),
        systemPrompt: "Updated Bot system prompt",
      });
      assert.equal(h.store.getState().bot?.agentId, rolled.agentId);
    } finally {
      h.cleanup();
    }
  });

  it("ignores archive errors during reset rollover", async () => {
    const h = createHarness({ archiveError: new Error("already archived") });
    try {
      const initial = await h.manager.ensureBotSession(h.paseo);
      const rolled = await h.manager.ensureBotSession(h.paseo, { reset: true });
      assert.equal(rolled.created, true);
      assert.notEqual(rolled.agentId, initial.agentId);
      assert.deepEqual(h.archiveCalls, [initial.agentId]);
    } finally {
      h.cleanup();
    }
  });

  it("delivers sendToBot with activeTurnBehavior: queue and keeps appendBotCard non-fatal", async () => {
    const h = createHarness({ timelineAppendError: new Error("timeline unavailable") });
    try {
      const bot = await h.manager.sendToBot(h.paseo, "Organize pending todos");
      assert.equal(h.sendCalls.length, 1);
      assert.deepEqual(h.sendCalls[0], {
        agentId: bot.agentId,
        text: "Organize pending todos",
        options: { activeTurnBehavior: "queue" },
      });

      // Must not throw even when timeline.append rejects.
      await assert.doesNotReject(() =>
        h.manager.appendBotCard(h.paseo, "topic-triage:t1:1", {
          topicId: "t1",
          title: "Refactor auth",
          columnId: "backlog",
          workspaceId: null,
          eventKind: "triage",
        }),
      );
      assert.equal(h.appendCalls.length, 1);
      assert.equal(h.appendCalls[0]?.agentId, bot.agentId);
      assert.equal(h.appendCalls[0]?.item.kind, BOARD_TOPIC_CARD_KIND);
      assert.equal(h.appendCalls[0]?.item.version, 1);
    } finally {
      h.cleanup();
    }
  });

  it("applies no-web-search option for Codex without overriding sandbox_mode, disallowedTools for Claude, and empty config for others", async () => {
    const codexGuard = buildBotProviderGuardConfig("codex");
    assert.deepEqual(codexGuard, {
      options: {
        web_search: "disabled",
      },
    });
    assert.equal("toolPolicy" in codexGuard, false);
    assert.equal("sandbox_mode" in (codexGuard.options ?? {}), false);
    assert.deepEqual(buildBotProviderGuardConfig("antigravity"), {});

    const h = createHarness({
      resolvedModel: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "low" },
    });
    try {
      const bot = await h.manager.ensureBotSession(h.paseo);
      const createdAgent = h.agents.get(bot.agentId);
      assert.deepEqual(createdAgent?.config, {
        provider: "codex/gpt-6.3-astra",
        thinkingOptionId: "low",
        options: codexGuard.options,
        systemPrompt: "You are Paseo Board Bot.",
      });
    } finally {
      h.cleanup();
    }
  });
});
