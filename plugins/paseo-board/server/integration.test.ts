import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  AgentToolContext,
  PluginHookContext,
  PluginHookPayload,
  PluginServerPaseoApi,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  BOARD_BOT_ROLE_KEY,
  BOARD_SETTINGS_DEFAULTS,
  BOARD_TOPIC_CARD_KIND,
  BOARD_TOPIC_ID_KEY,
  type BoardSettings,
  type BoardTopicCardData,
} from "../shared/contracts.ts";
import {
  SUBAGENT_GUARD_DEFAULTS,
  evaluateAgentCreate,
} from "../../subagent-guard/server/policy.ts";
import { BoardStore } from "./board-store.ts";
import { createBotEventCoordinator } from "./bot-events.ts";
import { createBotSessionManager } from "./bot-session.ts";
import { BOT_SYSTEM_PROMPT, createBotOpenHook, createBotTools } from "./bot-tools.ts";
import { createProviderModelService, type ProviderModelService } from "./provider-models.ts";
import { createSubagentRoutingHook, PARENT_AGENT_ID_LABEL } from "./subagent-routing.ts";

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface FakeWorkspaceRecord {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  projectKind: "git" | "non_git" | "directory";
  name: string;
  title: string;
  status: string;
  archivingAt: string | null;
  gitRuntime?: { currentBranch?: string };
  metadata: Record<string, unknown>;
}

interface FakeAgentRecord {
  id: string;
  workspaceId: string;
  parentAgentId: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  title: string;
  status: string;
  background: boolean;
  archivedAt: string | null;
  currentModeId: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  prompt?: string;
}

interface BotOperationLog {
  kind: "send" | "timeline.append";
  agentId: string;
  text?: string;
  cardId?: string;
  data?: BoardTopicCardData;
}

function createFakePaseoEnv(options: {
  botDir: string;
  projectPath: string;
  onWorkerAgentCreate?: (workspaceId: string) => void;
}) {
  let wsSeq = 0;
  const workspaces = new Map<string, FakeWorkspaceRecord>();
  const agents = new Map<string, FakeAgentRecord>();
  const botOps: BotOperationLog[] = [];
  const workerTimelines = new Map<string, Array<{ turnId: string | null; item: Record<string, unknown> }>>();

  const projects = [
    {
      projectId: "proj-app",
      projectDisplayName: "demo-app",
      projectRootPath: options.projectPath,
      projectKind: "git" as const,
    },
    {
      projectId: "proj-bot",
      projectDisplayName: "bot",
      projectRootPath: options.botDir,
      projectKind: "directory" as const,
    },
  ];

  const providerEntries = [
    {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      shownModels: ["claude-sonnet-4-6", "claude-haiku-4-5"],
      models: [
        { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true, isSelectable: true },
        { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", isSelectable: true },
      ],
    },
    {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      shownModels: ["gpt-5.4-mini"],
      models: [
        { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", isDefault: true, isSelectable: true },
      ],
    },
  ];

  const modesByProvider: Record<string, Array<{ id: string; label: string; colorTier: string }>> = {
    claude: [
      { id: "plan", label: "Plan", colorTier: "planning" },
      { id: "default", label: "Ask", colorTier: "safe" },
      { id: "accept-edits", label: "Accept Edits", colorTier: "moderate" },
      { id: "bypass", label: "Bypass", colorTier: "dangerous" },
    ],
    codex: [
      { id: "read-only", label: "Read Only", colorTier: "planning" },
      { id: "default", label: "Ask", colorTier: "safe" },
      { id: "auto", label: "Auto", colorTier: "moderate" },
      { id: "full-access", label: "Full Access", colorTier: "dangerous" },
    ],
  };

  function makeWorkspaceHandle(ws: FakeWorkspaceRecord) {
    return {
      id: ws.id,
      projectId: ws.projectId,
      async setTitle(title: string) {
        ws.title = title;
      },
      async setMetadata(meta: Record<string, unknown>) {
        ws.metadata = { ...ws.metadata, ...meta };
      },
      async refresh() {
        return workspaces.get(ws.id) ?? null;
      },
      async archive() {
        ws.archivingAt = new Date().toISOString();
      },
      agents: {
        async create(input: {
          agentId: string;
          config: { provider: string; thinkingOptionId?: string; systemPrompt?: string };
          title?: string;
          labels?: Record<string, string>;
          metadata?: Record<string, unknown>;
          prompt?: string;
        }) {
          if (input.labels?.["paseo.board.role"] === "worker") {
            options.onWorkerAgentCreate?.(ws.id);
          }
          const [provider, model] = input.config.provider.includes("/")
            ? input.config.provider.split("/", 2) as [string, string]
            : [input.config.provider, null];
          const record: FakeAgentRecord = {
            id: input.agentId,
            workspaceId: ws.id,
            parentAgentId: null,
            provider,
            model,
            cwd: ws.projectRootPath,
            title: input.title ?? ws.title,
            status: "running",
            background: false,
            archivedAt: null,
            currentModeId: "accept-edits",
            labels: input.labels ?? {},
            metadata: input.metadata ?? {},
            prompt: input.prompt,
          };
          agents.set(record.id, record);
          return { agent: record };
        },
      },
    };
  }

  const paseo = {
    providers: {
      async snapshot() {
        return { entries: providerEntries };
      },
      async waitForReady() {
        return { entries: providerEntries };
      },
      async listModels(provider: string) {
        const entry = providerEntries.find(item => item.provider === provider);
        return { models: entry?.models ?? [] };
      },
      async listModes(provider: string) {
        return { modes: modesByProvider[provider] ?? [] };
      },
    },
    config: {
      async get() {
        return {
          config: {
            providers: Object.fromEntries(
              providerEntries.map(entry => [
                entry.provider,
                { enabled: entry.enabled, shownModels: entry.shownModels },
              ]),
            ),
          },
        };
      },
    },
    projects: {
      async list() {
        return { projects };
      },
    },
    workspaces: {
      async open(input: { cwd: string }) {
        wsSeq++;
        const isBot = path.resolve(input.cwd) === path.resolve(options.botDir);
        const ws: FakeWorkspaceRecord = {
          id: isBot ? "ws-bot" : `ws-open-${wsSeq}`,
          projectId: isBot ? "proj-bot" : "proj-app",
          projectDisplayName: isBot ? "bot" : "demo-app",
          projectRootPath: input.cwd,
          projectKind: isBot ? "directory" : "git",
          name: isBot ? "bot" : `ws-${wsSeq}`,
          title: isBot ? "Bot" : `Workspace ${wsSeq}`,
          status: "done",
          archivingAt: null,
          metadata: {},
        };
        workspaces.set(ws.id, ws);
        return makeWorkspaceHandle(ws);
      },
      async create(input: {
        source: { kind: "worktree"; cwd: string; projectId: string } | { kind: "directory"; path: string; projectId: string };
        title?: string;
        metadata?: Record<string, unknown>;
      }) {
        wsSeq++;
        const rootPath = input.source.kind === "worktree" ? input.source.cwd : input.source.path;
        const ws: FakeWorkspaceRecord = {
          id: `ws-worker-${wsSeq}`,
          projectId: input.source.projectId,
          projectDisplayName: "demo-app",
          projectRootPath: rootPath,
          projectKind: "git",
          name: `worker-${wsSeq}`,
          title: input.title ?? `Worker ${wsSeq}`,
          status: "running",
          archivingAt: null,
          gitRuntime: { currentBranch: `feat/worker-${wsSeq}` },
          metadata: input.metadata ?? {},
        };
        workspaces.set(ws.id, ws);
        return makeWorkspaceHandle(ws);
      },
      async list() {
        return { entries: [...workspaces.values()] };
      },
      ref(workspaceId: string) {
        const ws = workspaces.get(workspaceId);
        if (ws) return makeWorkspaceHandle(ws);
        return {
          id: workspaceId,
          projectId: null,
          async refresh() {
            return null;
          },
          async archive() {},
        };
      },
    },
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map(agent => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(agentId: string) {
        return {
          current() {
            return agents.get(agentId) ?? null;
          },
          async refresh() {
            const agent = agents.get(agentId);
            return agent ? { agent } : null;
          },
          async archive() {
            const agent = agents.get(agentId);
            if (agent) agent.archivedAt = new Date().toISOString();
          },
          async send(text: string) {
            botOps.push({ kind: "send", agentId, text });
          },
          timeline: {
            async append(item: { id: string; kind: string; version: number; data: BoardTopicCardData }) {
              assert.equal(item.kind, BOARD_TOPIC_CARD_KIND);
              botOps.push({ kind: "timeline.append", agentId, cardId: item.id, data: item.data });
            },
            async refetch() {
              return { entries: workerTimelines.get(agentId) ?? [] };
            },
          },
        };
      },
    },
  } as unknown as PluginServerPaseoApi;

  return { paseo, workspaces, agents, botOps, workerTimelines };
}

describe("paseo-board end-to-end integration", () => {
  it("runs /todo -> triage -> drag dispatch -> worker subagent routing -> permission -> reload -> turn disarm -> silent manual turn", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-board-e2e-"));
    const boardFile = path.join(tmpDir, "board.json");
    const botDir = path.join(tmpDir, "bot");
    const projectPath = path.join(tmpDir, "demo-app");

    let store = new BoardStore(boardFile);
    let currentSettings: BoardSettings = {
      ...BOARD_SETTINGS_DEFAULTS,
      botModel: { provider: "claude", model: "claude-sonnet-4-6", thinkingOptionId: null },
      defaultWorkerModel: { provider: "claude", model: "claude-sonnet-4-6", thinkingOptionId: null },
      autoMoveOnWorkerTurn: true,
    };

    let workerAttachedAndArmedBeforeLaunch = false;
    const env = createFakePaseoEnv({
      botDir,
      projectPath,
      onWorkerAgentCreate(workspaceId) {
        const snap = store.getState();
        const attachedTopic = snap.topics.find(t => t.workspaceIds.includes(workspaceId));
        workerAttachedAndArmedBeforeLaunch = Boolean(
          attachedTopic && attachedTopic.armedWorkspaceIds.includes(workspaceId),
        );
      },
    });

    const modelServices = new WeakMap<object, ProviderModelService>();
    const getModelService = (paseo: PluginServerPaseoApi) => {
      let svc = modelServices.get(paseo);
      if (!svc) {
        svc = createProviderModelService(paseo);
        modelServices.set(paseo, svc);
      }
      return svc;
    };
    const getSettings = () => currentSettings;

    const botSession = createBotSessionManager({
      store,
      getSettings,
      getModelService,
      getSystemPrompt: () => BOT_SYSTEM_PROMPT,
      botDir,
    });
    const botTools = createBotTools({ store, getSettings, getModelService, botSession });
    const botOpenHook = createBotOpenHook({ store, tools: botTools });
    const subagentHook = createSubagentRoutingHook({ store, getSettings, getModelService });
    const botEvents = createBotEventCoordinator({
      store,
      getSettings,
      botSession,
      todoDebounceMs: 15,
      dispatchDebounceMs: 20,
    });

    const findTool = (name: string) => {
      const tool = botTools.find(item => item.name === name);
      assert.ok(tool, `expected tool ${name}`);
      return tool;
    };

    try {
      // 1. /todo submitted -> persisted -> coalesced Bot wakeup -> board_triage_todo creates backlog Topic + triage card
      const todo1 = botEvents.handleTodoAdd(
        {
          text: "优化登录页渲染性能",
          sourceWorkspaceId: "ws-origin-1",
          sourceWorkspaceTitle: "App",
          sourceProjectPath: projectPath,
          idempotencyKey: "k-1",
        },
        env.paseo,
      );
      const todo2 = botEvents.handleTodoAdd(
        {
          text: "补充登录态单测",
          sourceWorkspaceId: "ws-origin-1",
          sourceWorkspaceTitle: "App",
          sourceProjectPath: projectPath,
          idempotencyKey: "k-2",
        },
        env.paseo,
      );
      assert.equal(store.getState().todos.length, 2);

      await sleep(45);

      const botPtr = store.getState().bot;
      assert.ok(botPtr, "Bot session should be created on first todo wakeup");
      const todoSends = env.botOps.filter(op => op.kind === "send");
      assert.equal(todoSends.length, 1, "Two rapid /todo submissions should coalesce into 1 Bot wakeup");
      assert.ok(todoSends[0]!.text?.includes(todo1.todoId));
      assert.ok(todoSends[0]!.text?.includes(todo2.todoId));

      // Verify agent.open.before injects all 5 Bot tools for Bot agent
      const openReq: PluginSessionOpenRequest = {
        agentId: botPtr.agentId,
        workspaceId: botPtr.workspaceId,
        provider: "claude",
        purpose: "interactive",
        reason: "create",
        background: false,
        labels: { "paseo.board.role": "bot" },
        metadata: { [BOARD_BOT_ROLE_KEY]: "bot" },
        tools: [],
      } as unknown as PluginSessionOpenRequest;
      const patchedOpen = botOpenHook({ request: openReq });
      assert.equal(patchedOpen?.tools.length, 5);

      const triageResult = await findTool("board_triage_todo").execute(
        {
          todoIds: [todo1.todoId, todo2.todoId],
          action: "create_topic",
          title: "优化登录页与单测",
          defaultProjectPath: projectPath,
          columnId: "backlog",
        },
        { paseo: env.paseo } as unknown as AgentToolContext,
      );
      assert.equal(triageResult.isError, undefined);
      const topicId = (triageResult.structuredContent as { topicId: string }).topicId;
      assert.ok(topicId);

      const triageCardOp = env.botOps.find(
        op => op.kind === "timeline.append" && op.data?.eventKind === "triage",
      );
      assert.ok(triageCardOp, "board_triage_todo should append a triage card");
      assert.equal(triageCardOp.data?.topicId, topicId);
      assert.equal(triageCardOp.data?.columnId, "backlog");

      // Configure topic-level cross-provider subagent model (codex/gpt-5.4-mini) before moving to active
      store.mutate({
        type: "updateTopic",
        topicId,
        origin: "ui",
        subagentModel: {
          provider: "codex",
          model: "gpt-5.4-mini",
          thinkingOptionId: null,
          mode: "default",
        },
      });

      // 2. UI moves Topic backlog -> active (origin: "ui") -> debounce fires -> dispatchToken queued -> Bot woken -> board_dispatch_worker
      const beforeMove = store.getState();
      const moveAction = {
        type: "moveCard" as const,
        cardKind: "topic" as const,
        id: topicId,
        targetColumnId: "active",
        origin: "ui" as const,
      };
      const afterMove = store.mutate(moveAction);
      botEvents.onBoardMutation({
        before: beforeMove,
        after: afterMove.state,
        action: moveAction,
        paseo: env.paseo,
      });

      await sleep(50);

      const queuedTopic = store.getState().topics.find(t => t.id === topicId)!;
      assert.equal(queuedTopic.dispatch?.status, "queued");
      const dispatchToken = queuedTopic.dispatch?.token;
      assert.ok(dispatchToken, "dispatchToken should be generated and persisted");

      const dispatchSend = env.botOps.filter(op => op.kind === "send").at(-1);
      assert.ok(dispatchSend?.text?.includes(dispatchToken), "Bot drag wakeup should include dispatchToken");

      const dispatchResult = await findTool("board_dispatch_worker").execute(
        {
          topicId,
          prompt: "请优化登录页渲染性能并补充单测",
          dispatchReason: "auto_column",
          dispatchToken,
        },
        { paseo: env.paseo } as unknown as AgentToolContext,
      );
      assert.equal(dispatchResult.isError, undefined);
      assert.equal(
        workerAttachedAndArmedBeforeLaunch,
        true,
        "Worker workspace must be attached and armed before launching initial prompt",
      );

      const dispatched = dispatchResult.structuredContent as {
        workspaceId: string;
        agentId: string;
      };
      const workerWsId = dispatched.workspaceId;
      const workerAgentId = dispatched.agentId;

      const dispatchedTopic = store.getState().topics.find(t => t.id === topicId)!;
      assert.equal(dispatchedTopic.dispatch?.status, "dispatched");
      assert.deepEqual(dispatchedTopic.workspaceIds, [workerWsId]);
      assert.deepEqual(dispatchedTopic.armedWorkspaceIds, [workerWsId]);

      const dispatchCardOp = env.botOps.find(
        op => op.kind === "timeline.append" && op.data?.eventKind === "dispatch",
      );
      assert.ok(dispatchCardOp, "board_dispatch_worker should append a dispatch card");
      assert.equal(dispatchCardOp.data?.workspaceId, workerWsId);

      // 3. Worker spawns a Paseo subagent -> agent.create.before routes to Topic's subagentModel & passes subagent-guard
      const subagentReq: PluginHookPayload<"agent.create.before">["request"] = {
        agentId: "ag-sub-1",
        workspaceId: workerWsId,
        labels: { [PARENT_AGENT_ID_LABEL]: workerAgentId },
        metadata: {},
        config: {
          provider: "claude",
          model: "claude-sonnet-4-6",
          cwd: projectPath,
          modeId: "accept-edits",
        },
      } as unknown as PluginHookPayload<"agent.create.before">["request"];

      const routedSubagent = await subagentHook(
        { request: subagentReq },
        { paseo: env.paseo } as unknown as AgentToolContext,
      );
      assert.ok(routedSubagent, "Subagent hook should rewrite inherited subagent model");
      assert.equal(routedSubagent.config.provider, "codex");
      assert.equal(routedSubagent.config.model, "gpt-5.4-mini");
      assert.equal(routedSubagent.config.modeId, "auto");
      assert.equal(routedSubagent.metadata?.[BOARD_TOPIC_ID_KEY], topicId);

      // Verify routed subagent passes subagent-guard's evaluateAgentCreate without throwing
      const mergedSubagentReq: PluginHookPayload<"agent.create.before">["request"] = {
        ...subagentReq,
        ...routedSubagent,
        workspaceId: routedSubagent.workspaceId ?? subagentReq.workspaceId,
      };
      const guardResult = evaluateAgentCreate(
        mergedSubagentReq,
        SUBAGENT_GUARD_DEFAULTS,
        {
          parent: { provider: "claude", model: "claude-sonnet-4-6" },
          targetProvider: { enabled: true, shownModels: ["gpt-5.4-mini"] },
        },
        "medium",
      );
      assert.equal(guardResult?.config.provider, "codex");
      assert.equal(guardResult?.config.model, "gpt-5.4-mini");
      assert.equal(guardResult?.config.thinkingOptionId, "medium");

      // 4. Worker hits agent.permission.before -> moves active -> waiting, calls .send BEFORE timeline.append
      const opsBeforePerm = env.botOps.length;
      await botEvents.handleWorkerPermissionBefore(
        {
          agent: {
            id: workerAgentId,
            workspaceId: workerWsId,
            parentAgentId: null,
            provider: "claude",
            cwd: projectPath,
            title: "优化登录页与单测",
            background: false,
            metadata: { [BOARD_TOPIC_ID_KEY]: topicId },
          },
          request: {
            id: "perm-e2e-1",
            provider: "claude",
            name: "Bash",
            kind: "tool",
            title: "Run test suite",
            description: "npm test",
          },
        } as unknown as PluginHookPayload<"agent.permission.before">,
        env.paseo,
      );

      assert.equal(store.getState().topics.find(t => t.id === topicId)?.columnId, "waiting");
      const permOps = env.botOps.slice(opsBeforePerm);
      assert.equal(permOps.length, 2);
      assert.equal(permOps[0]!.kind, "send", ".send must happen BEFORE timeline.append on permission");
      assert.equal(permOps[1]!.kind, "timeline.append");
      assert.equal(permOps[1]!.data?.eventKind, "permission");
      assert.equal(permOps[1]!.data?.columnId, "waiting");

      // 5. Simulate daemon restart / BoardStore reload into a fresh coordinator, then Worker finishes agent.turn.after
      botEvents.dispose();
      store = new BoardStore(boardFile);
      const reloadedBotSession = createBotSessionManager({
        store,
        getSettings,
        getModelService,
        getSystemPrompt: () => BOT_SYSTEM_PROMPT,
        botDir,
      });
      const reloadedBotEvents = createBotEventCoordinator({
        store,
        getSettings,
        botSession: reloadedBotSession,
        todoDebounceMs: 15,
        dispatchDebounceMs: 20,
      });

      try {
        // Confirm armed state survived disk reload
        assert.deepEqual(
          store.getState().topics.find(t => t.id === topicId)?.armedWorkspaceIds,
          [workerWsId],
        );

        env.workerTimelines.set(workerAgentId, [
          {
            turnId: "turn-e2e-1",
            item: { type: "assistant_message", text: "已完成登录页渲染优化，并新增 4 条单测全部通过。" },
          },
        ]);

        const opsBeforeTurn = env.botOps.length;
        await reloadedBotEvents.handleWorkerTurnAfter(
          {
            agent: {
              id: workerAgentId,
              workspaceId: workerWsId,
              parentAgentId: null,
              provider: "claude",
              cwd: projectPath,
              title: "优化登录页与单测",
              background: false,
              metadata: { [BOARD_TOPIC_ID_KEY]: topicId },
            },
            turnId: "turn-e2e-1",
            outcome: { kind: "completed" },
          } as unknown as PluginHookPayload<"agent.turn.after">,
          env.paseo,
        );

        const afterTurnTopic = store.getState().topics.find(t => t.id === topicId)!;
        assert.deepEqual(afterTurnTopic.armedWorkspaceIds, [], "Worker must be disarmed atomically");
        assert.equal(afterTurnTopic.columnId, "review", "Topic should auto-move waiting -> review");

        const turnOps = env.botOps.slice(opsBeforeTurn);
        assert.equal(turnOps.length, 2);
        assert.equal(turnOps[0]!.kind, "send", ".send must happen BEFORE timeline.append on turn");
        assert.equal(turnOps[1]!.kind, "timeline.append");
        assert.equal(turnOps[1]!.data?.eventKind, "turn");
        assert.equal(turnOps[1]!.data?.columnId, "review");
        assert.ok(turnOps[1]!.data?.summary?.includes("登录页渲染优化"));

        // 6. Subsequent manual user turn on the same Worker stays 100% silent (no Bot spam, no card yanking)
        store.mutate({
          type: "moveCard",
          cardKind: "topic",
          id: topicId,
          targetColumnId: "active",
          origin: "bot",
        });
        const opsBeforeManual = env.botOps.length;
        await reloadedBotEvents.handleWorkerTurnAfter(
          {
            agent: {
              id: workerAgentId,
              workspaceId: workerWsId,
              parentAgentId: null,
              provider: "claude",
              cwd: projectPath,
              title: "优化登录页与单测",
              background: false,
              metadata: { [BOARD_TOPIC_ID_KEY]: topicId },
            },
            turnId: "turn-manual-2",
            outcome: { kind: "completed" },
          } as unknown as PluginHookPayload<"agent.turn.after">,
          env.paseo,
        );

        assert.equal(env.botOps.length, opsBeforeManual, "Disarmed worker turn must not wake Bot or append card");
        assert.equal(
          store.getState().topics.find(t => t.id === topicId)?.columnId,
          "active",
          "Disarmed worker turn must not yank topic out of its column",
        );
      } finally {
        reloadedBotEvents.dispose();
      }
    } finally {
      botEvents.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
