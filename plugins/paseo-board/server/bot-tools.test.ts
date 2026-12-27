import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerPaseoApi,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  BOARD_BOT_ROLE_KEY,
  BOARD_SETTINGS_DEFAULTS,
  BOARD_TOPIC_ID_KEY,
  type BoardSettings,
  type BoardTopicCardData,
  type ModelProfile,
} from "../shared/contracts.ts";
import { BoardStore } from "./board-store.ts";
import type { BotSessionManager } from "./bot-session.ts";
import {
  BOT_SYSTEM_PROMPT,
  createBotOpenHook,
  createBotTools,
  isBotAgent,
} from "./bot-tools.ts";
import type { ProviderModelService } from "./provider-models.ts";

interface FakeProject {
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  projectKind: "git" | "non_git" | "directory";
}

interface FakeWorkspace {
  id: string;
  projectId: string;
  projectRootPath: string;
  name: string;
  title: string | null;
  status: string;
  archivingAt: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
}

interface FakeAgent {
  id: string;
  workspaceId: string;
  title: string | null;
  status: string;
  background?: boolean;
  archivedAt?: string | null;
  labels: Record<string, string>;
}

function makeOpenRequest(
  overrides: Partial<PluginSessionOpenRequest> = {},
): PluginSessionOpenRequest {
  return {
    agentId: "agent-bot-1",
    workspaceId: "ws-bot-1",
    provider: "claude",
    cwd: "/tmp/bot",
    reason: "resume",
    purpose: "interactive",
    title: "Bot",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

function createHarness(options?: {
  settings?: Partial<BoardSettings>;
  resolvedModel?: ModelProfile;
  projects?: FakeProject[];
  workspaces?: FakeWorkspace[];
  agents?: FakeAgent[];
  timelineEntries?: Array<{ item: Record<string, unknown> }>;
  agentCreateError?: Error;
  sendError?: Error;
  onAgentCreate?: (store: BoardStore, wsId: string, opts: Record<string, unknown>) => void;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-bot-tools-test-"));
  const store = new BoardStore(path.join(dir, "board.json"));
  const botDir = path.join(dir, "bot");

  const projects: FakeProject[] = options?.projects ?? [
    {
      projectId: "proj-bot",
      projectDisplayName: "bot",
      projectRootPath: botDir,
      projectKind: "non_git",
    },
    {
      projectId: "proj-alpha",
      projectDisplayName: "alpha",
      projectRootPath: "/repos/alpha",
      projectKind: "git",
    },
    {
      projectId: "proj-beta",
      projectDisplayName: "beta",
      projectRootPath: "/repos/beta",
      projectKind: "directory",
    },
  ];
  const workspaces: FakeWorkspace[] = options?.workspaces ?? [];
  const agents: FakeAgent[] = options?.agents ?? [];

  const workspaceCreateCalls: Array<Record<string, unknown>> = [];
  const workspaceArchiveCalls: string[] = [];
  const agentCreateCalls: Array<{ workspaceId: string; opts: Record<string, unknown> }> = [];
  const sendCalls: Array<{ agentId: string; text: string; options: unknown }> = [];
  const timelineRefetchCalls: Array<{ agentId: string; options: unknown }> = [];
  const appendCardCalls: Array<{ cardId: string; data: BoardTopicCardData }> = [];

  let wsSeq = 0;
  const settings: BoardSettings = { ...BOARD_SETTINGS_DEFAULTS, ...options?.settings };
  const resolvedModel: ModelProfile = options?.resolvedModel ?? {
    provider: "claude",
    model: "claude-sonnet-4-6",
    thinkingOptionId: "high",
  };

  const paseo = {
    projects: {
      list: async () => ({ requestId: "req-p", projects }),
    },
    workspaces: {
      list: async () => ({
        requestId: "req-w",
        entries: workspaces,
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      }),
      create: async (opts: Record<string, unknown>) => {
        workspaceCreateCalls.push(opts);
        const wsId = `ws-worker-${++wsSeq}`;
        return {
          id: wsId,
          archive: async () => {
            workspaceArchiveCalls.push(wsId);
            return { requestId: "req-a", workspaceId: wsId, archivedAt: new Date().toISOString(), error: null };
          },
          agents: {
            create: async (createOpts: Record<string, unknown>) => {
              options?.onAgentCreate?.(store, wsId, createOpts);
              agentCreateCalls.push({ workspaceId: wsId, opts: createOpts });
              if (options?.agentCreateError) throw options.agentCreateError;
              return { id: String(createOpts.agentId) };
            },
          },
        };
      },
    },
    agents: {
      list: async () => {
        return {
          requestId: "req-ag",
          entries: agents.map(agent => ({ agent })),
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        };
      },
      ref: (agentId: string) => ({
        send: async (text: string, sendOpts?: unknown) => {
          sendCalls.push({ agentId, text, options: sendOpts });
          if (options?.sendError) throw options.sendError;
        },
        timeline: {
          refetch: async (refetchOpts?: unknown) => {
            timelineRefetchCalls.push({ agentId, options: refetchOpts });
            return {
              entries: options?.timelineEntries ?? [],
            };
          },
        },
      }),
    },
  } as unknown as PluginServerPaseoApi;

  const modelService = {
    resolveColdStartModel: async (preferred?: ModelProfile | null) => preferred ?? resolvedModel,
  } as unknown as ProviderModelService;

  const botSession = {
    resolveBotDir: () => botDir,
    appendBotCard: async (
      _paseo: PluginServerPaseoApi,
      cardId: string,
      data: BoardTopicCardData,
    ) => {
      appendCardCalls.push({ cardId, data });
    },
  } as unknown as BotSessionManager;

  const tools = createBotTools({
    store,
    getSettings: () => settings,
    getModelService: () => modelService,
    botSession,
  });

  const toolMap = new Map<string, AgentToolDefinition>(tools.map(tool => [tool.name, tool]));
  const context: AgentToolContext = {
    agent: {
      id: "agent-bot-1",
      workspaceId: "ws-bot-1",
      parentAgentId: null,
      provider: "claude",
      cwd: botDir,
      title: "Bot",
      background: false,
      metadata: { [BOARD_BOT_ROLE_KEY]: "bot" },
    },
    paseo,
    signal: new AbortController().signal,
  };

  async function callTool(name: string, input: unknown) {
    const tool = toolMap.get(name);
    assert.ok(tool, `tool ${name} not found`);
    const parsed = tool.input.parse(input);
    return tool.execute(parsed, context);
  }

  return {
    dir,
    botDir,
    store,
    paseo,
    tools,
    callTool,
    workspaceCreateCalls,
    workspaceArchiveCalls,
    agentCreateCalls,
    sendCalls,
    timelineRefetchCalls,
    appendCardCalls,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("isBotAgent & createBotOpenHook", () => {
  it("matches only interactive non-background non-subagent Bot opens", () => {
    const h = createHarness();
    try {
      h.store.mutate({
        type: "setBotSession",
        bot: { workspaceId: "ws-bot-1", agentId: "agent-bot-1", projectId: "proj-bot" },
      });
      const state = h.store.getState();

      // Active interactive Bot matches.
      assert.equal(isBotAgent(makeOpenRequest({ agentId: "agent-bot-1" }), state), true);

      // Initial create with role metadata matches even when agentId differs from previous bot.
      assert.equal(
        isBotAgent(
          makeOpenRequest({
            agentId: "agent-bot-new",
            reason: "create",
            metadata: { [BOARD_BOT_ROLE_KEY]: "bot" },
          }),
          state,
        ),
        true,
      );

      // Superseded old Bot resume must NOT match.
      assert.equal(
        isBotAgent(
          makeOpenRequest({
            agentId: "agent-bot-old",
            reason: "resume",
            metadata: { [BOARD_BOT_ROLE_KEY]: "bot" },
          }),
          state,
        ),
        false,
      );

      // History opens, background agents, subagents, and normal workers must NOT match.
      assert.equal(isBotAgent(makeOpenRequest({ purpose: "history" }), state), false);
      assert.equal(isBotAgent(makeOpenRequest({ background: true }), state), false);
      assert.equal(
        isBotAgent(
          makeOpenRequest({ labels: { "paseo.parent-agent-id": "agent-bot-1" } }),
          state,
        ),
        false,
      );
      assert.equal(
        isBotAgent(
          makeOpenRequest({
            agentId: "agent-worker-1",
            reason: "create",
            metadata: { [BOARD_BOT_ROLE_KEY]: "worker" },
          }),
          state,
        ),
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it("injects deduplicated Bot tools only for Bot opens and returns undefined otherwise", async () => {
    const h = createHarness();
    try {
      h.store.mutate({
        type: "setBotSession",
        bot: { workspaceId: "ws-bot-1", agentId: "agent-bot-1", projectId: "proj-bot" },
      });
      const hook = createBotOpenHook({ store: h.store, tools: h.tools });
      // Non-Bot agent receives undefined.
      const ignored = hook({ request: makeOpenRequest({ agentId: "worker-1" }) });
      assert.equal(ignored, undefined);

      // Bot agent with one pre-existing tool gets the remaining 4 without duplicates or mutation.
      const existingTool = h.tools[0]!;
      const originalTools = [existingTool];
      const injected = hook(
        { request: makeOpenRequest({ agentId: "agent-bot-1", tools: originalTools }) },
      );
      assert.ok(injected);
      assert.equal(originalTools.length, 1);
      assert.deepEqual(
        injected.tools.map(t => t.name),
        [
          "board_get_state",
          "board_triage_todo",
          "board_upsert_topic",
          "board_dispatch_worker",
          "board_worker_action",
        ],
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("board_get_state", () => {
  it("returns enriched topics, pending todos, and projects strictly excluding Bot's project/dir", async () => {
    const longNote = "x".repeat(520);
    const h = createHarness({
      workspaces: [
        {
          id: "ws-1",
          projectId: "proj-alpha",
          projectRootPath: "/repos/alpha",
          name: "alpha-feat",
          title: "Fix login",
          status: "running",
          archivingAt: null,
          gitRuntime: { currentBranch: "feat/login" },
        },
      ],
    });
    try {
      h.store.mutate({
        type: "setBotSession",
        bot: { workspaceId: "ws-bot-1", agentId: "agent-bot-1", projectId: "proj-bot" },
      });
      const created = h.store.mutate({
        type: "createTopic",
        title: "Auth",
        columnId: "active",
        note: longNote,
        defaultProjectPath: "/repos/alpha",
        workspaceIds: ["ws-1"],
      });
      const archived = h.store.mutate({
        type: "createTopic",
        title: "Old",
        columnId: "done",
      });
      h.store.mutate({ type: "updateTopic", topicId: archived.topicId!, archived: true });
      h.store.mutate({ type: "addTodo", text: "Pending task" });
      const dismissed = h.store.mutate({ type: "addTodo", text: "Old task" });
      h.store.mutate({ type: "triageTodo", todoIds: [dismissed.todoId!], action: "dismiss" });

      const res = await h.callTool("board_get_state", {});
      assert.equal(res.isError, undefined);
      const data = res.structuredContent as {
        columns: unknown[];
        topics: Array<{ id: string; note: string; workspaces: Array<Record<string, unknown>> }>;
        pendingTodos: Array<{ text: string }>;
        projects: Array<{ projectId: string; rootPath: string }>;
      };

      assert.equal(data.columns.length, 5);
      assert.equal(data.topics.length, 1);
      assert.equal(data.topics[0]?.id, created.topicId);
      assert.equal(data.topics[0]?.note.length, 400);
      assert.deepEqual(data.topics[0]?.workspaces, [
        {
          id: "ws-1",
          title: "Fix login",
          status: "running",
          branch: "feat/login",
          projectRootPath: "/repos/alpha",
          archivingAt: null,
        },
      ]);
      assert.equal(data.pendingTodos.length, 1);
      assert.equal(data.pendingTodos[0]?.text, "Pending task");
      assert.deepEqual(
        data.projects.map(p => p.projectId),
        ["proj-alpha", "proj-beta"],
      );

      // includeArchived: true returns archived topics too.
      const withArchived = await h.callTool("board_get_state", { includeArchived: true });
      const archivedData = withArchived.structuredContent as { topics: unknown[] };
      assert.equal(archivedData.topics.length, 2);
    } finally {
      h.cleanup();
    }
  });
});

describe("board_triage_todo", () => {
  it("refuses active column without allowActive, triages atomically, and appends card", async () => {
    const h = createHarness();
    try {
      const todo1 = h.store.mutate({
        type: "addTodo",
        text: "Add rate limiting",
        sourceProjectPath: "/repos/alpha",
      });

      // Refused when columnId === "active" without allowActive.
      const blocked = await h.callTool("board_triage_todo", {
        todoIds: [todo1.todoId!],
        action: "create_topic",
        title: "Rate limit",
        columnId: "active",
      });
      assert.equal(blocked.isError, true);
      assert.equal(h.store.getState().topics.length, 0);
      assert.equal(h.store.getState().todos[0]?.status, "pending");

      // Succeeds into backlog and appends triage card.
      const created = await h.callTool("board_triage_todo", {
        todoIds: [todo1.todoId!],
        action: "create_topic",
        title: "Rate limit",
      });
      assert.equal(created.isError, undefined);
      const topicId = (created.structuredContent as { topicId: string }).topicId;
      assert.equal(h.store.getState().topics[0]?.columnId, "backlog");
      assert.equal(h.store.getState().todos[0]?.status, "triaged");
      assert.equal(h.appendCardCalls.length, 1);
      assert.equal(h.appendCardCalls[0]?.data.eventKind, "triage");
      assert.equal(h.appendCardCalls[0]?.data.topicId, topicId);

      // Dismiss does not append a card.
      const todo2 = h.store.mutate({ type: "addTodo", text: "Noise" });
      const dismissed = await h.callTool("board_triage_todo", {
        todoIds: [todo2.todoId!],
        action: "dismiss",
      });
      assert.equal(dismissed.isError, undefined);
      assert.equal(h.appendCardCalls.length, 1);

      // Explicit allowActive: true is permitted.
      const todo3 = h.store.mutate({ type: "addTodo", text: "Urgent fix" });
      const activeAllowed = await h.callTool("board_triage_todo", {
        todoIds: [todo3.todoId!],
        action: "create_topic",
        title: "Urgent fix",
        columnId: "active",
        allowActive: true,
      });
      assert.equal(activeAllowed.isError, undefined);
      assert.equal(h.store.getState().topics.at(-1)?.columnId, "active");
    } finally {
      h.cleanup();
    }
  });
});

describe("board_upsert_topic", () => {
  it("creates backlog topics, updates existing topics, and appends clarification card", async () => {
    const h = createHarness();
    try {
      const missingTitle = await h.callTool("board_upsert_topic", { note: "No title" });
      assert.equal(missingTitle.isError, true);

      const created = await h.callTool("board_upsert_topic", {
        title: "Migrate DB",
        note: "Draft plan",
        defaultProjectPath: "/repos/alpha",
      });
      assert.equal(created.isError, undefined);
      const topicId = (created.structuredContent as { topicId: string }).topicId;
      assert.equal(h.store.getState().topics[0]?.columnId, "backlog");
      assert.equal(h.appendCardCalls.length, 0);

      const clarified = await h.callTool("board_upsert_topic", {
        topicId,
        columnId: "active",
        dispatchStatus: "needs_clarification",
      });
      assert.equal(clarified.isError, undefined);
      assert.equal(h.store.getState().topics[0]?.dispatch?.status, "needs_clarification");
      assert.equal(h.appendCardCalls.length, 1);
      assert.equal(h.appendCardCalls[0]?.data.eventKind, "clarification");
      assert.match(h.appendCardCalls[0]!.cardId, /^topic-clarify:/);
    } finally {
      h.cleanup();
    }
  });
});

describe("board_dispatch_worker", () => {
  it("skips auto_column cleanly when topic left active, already has workspace, or token mismatches", async () => {
    const h = createHarness();
    try {
      const created = h.store.mutate({
        type: "createTopic",
        title: "Refactor",
        columnId: "backlog",
        defaultProjectPath: "/repos/alpha",
      });
      const topicId = created.topicId!;

      // Not active -> skipped.
      const notActive = await h.callTool("board_dispatch_worker", {
        topicId,
        prompt: "Do work",
        dispatchReason: "auto_column",
        dispatchToken: "tok-1",
      });
      assert.equal(notActive.isError, undefined);
      assert.equal((notActive.structuredContent as { skipped: boolean }).skipped, true);
      assert.equal(h.workspaceCreateCalls.length, 0);

      // Move to active with token "tok-2", pass stale "tok-1" -> skipped.
      h.store.mutate({
        type: "updateTopic",
        topicId,
        columnId: "active",
        dispatch: { status: "queued", token: "tok-2", updatedAt: new Date().toISOString() },
      });
      const mismatch = await h.callTool("board_dispatch_worker", {
        topicId,
        prompt: "Do work",
        dispatchReason: "auto_column",
        dispatchToken: "tok-1",
      });
      assert.equal((mismatch.structuredContent as { skipped: boolean }).skipped, true);
      assert.equal(h.workspaceCreateCalls.length, 0);

      // Already has workspace -> skipped.
      h.store.mutate({ type: "attachWorkspace", topicId, workspaceId: "ws-existing" });
      const hasWs = await h.callTool("board_dispatch_worker", {
        topicId,
        prompt: "Do work",
        dispatchReason: "auto_column",
        dispatchToken: "tok-2",
      });
      assert.equal((hasWs.structuredContent as { skipped: boolean }).skipped, true);
      assert.equal(h.workspaceCreateCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("attaches and arms BEFORE agents.create, launches standalone root worker, and appends dispatch card", async () => {
    let attachedBeforeCreate = false;
    let armedBeforeCreate = false;
    let dispatchStatusBeforeCreate: string | undefined;

    const h = createHarness({
      onAgentCreate(store, wsId) {
        const topic = store.getState().topics[0];
        attachedBeforeCreate = Boolean(topic?.workspaceIds.includes(wsId));
        armedBeforeCreate = Boolean(topic?.armedWorkspaceIds.includes(wsId));
        dispatchStatusBeforeCreate = topic?.dispatch?.status;
      },
    });
    try {
      const created = h.store.mutate({
        type: "createTopic",
        title: "Build API",
        columnId: "active",
        defaultProjectPath: "/repos/alpha",
      });
      const topicId = created.topicId!;
      h.store.mutate({
        type: "updateTopic",
        topicId,
        dispatch: { status: "queued", token: "tok-ok", updatedAt: new Date().toISOString() },
      });

      const res = await h.callTool("board_dispatch_worker", {
        topicId,
        prompt: "Implement the endpoint",
        dispatchReason: "auto_column",
        dispatchToken: "tok-ok",
      });

      assert.equal(res.isError, undefined);
      assert.equal(attachedBeforeCreate, true);
      assert.equal(armedBeforeCreate, true);
      assert.equal(dispatchStatusBeforeCreate, "dispatched");

      assert.equal(h.workspaceCreateCalls.length, 1);
      assert.deepEqual(h.workspaceCreateCalls[0], {
        source: { kind: "worktree", cwd: "/repos/alpha", projectId: "proj-alpha" },
        title: "Build API",
        metadata: { [BOARD_TOPIC_ID_KEY]: topicId, [BOARD_BOT_ROLE_KEY]: "worker" },
      });

      assert.equal(h.agentCreateCalls.length, 1);
      const agentOpts = h.agentCreateCalls[0]!.opts;
      assert.equal("parent" in agentOpts, false);
      assert.equal("background" in agentOpts, false);
      assert.deepEqual(agentOpts.config, {
        provider: "claude/claude-sonnet-4-6",
        thinkingOptionId: "high",
      });
      assert.deepEqual(agentOpts.labels, { "paseo.board.role": "worker" });
      assert.deepEqual(agentOpts.metadata, {
        [BOARD_TOPIC_ID_KEY]: topicId,
        [BOARD_BOT_ROLE_KEY]: "worker",
      });
      assert.equal(agentOpts.prompt, "Implement the endpoint");

      assert.equal(h.appendCardCalls.length, 1);
      assert.equal(h.appendCardCalls[0]?.cardId, `topic-dispatch:${topicId}:ws-worker-1`);
      assert.equal(h.appendCardCalls[0]?.data.eventKind, "dispatch");
      assert.equal(h.appendCardCalls[0]?.data.workspaceId, "ws-worker-1");
    } finally {
      h.cleanup();
    }
  });

  it("rolls back attach/arm and archives orphan workspace if agents.create throws", async () => {
    const h = createHarness({
      agentCreateError: new Error("provider unavailable"),
    });
    try {
      const created = h.store.mutate({
        type: "createTopic",
        title: "Failing dispatch",
        columnId: "active",
        defaultProjectPath: "/repos/beta",
      });
      const topicId = created.topicId!;

      const res = await h.callTool("board_dispatch_worker", {
        topicId,
        prompt: "Run task",
      });

      assert.equal(res.isError, true);
      // Non-git project should have used directory mode.
      assert.deepEqual(h.workspaceCreateCalls[0]?.source, {
        kind: "directory",
        path: "/repos/beta",
        projectId: "proj-beta",
      });
      assert.deepEqual(h.workspaceArchiveCalls, ["ws-worker-1"]);

      const topic = h.store.getState().topics[0]!;
      assert.deepEqual(topic.workspaceIds, []);
      assert.deepEqual(topic.armedWorkspaceIds, []);
      assert.equal(topic.dispatch, null);
      assert.equal(h.appendCardCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("rejects Bot's own directory/project and archived topics", async () => {
    const h = createHarness();
    try {
      h.store.mutate({
        type: "setBotSession",
        bot: { workspaceId: "ws-bot-1", agentId: "agent-bot-1", projectId: "proj-bot" },
      });
      const created = h.store.mutate({
        type: "createTopic",
        title: "Self target",
        columnId: "active",
      });

      const botDirRes = await h.callTool("board_dispatch_worker", {
        topicId: created.topicId!,
        projectPath: h.botDir,
        prompt: "Should fail",
      });
      assert.equal(botDirRes.isError, true);
      assert.equal(h.workspaceCreateCalls.length, 0);

      h.store.mutate({ type: "updateTopic", topicId: created.topicId!, archived: true });
      const archivedRes = await h.callTool("board_dispatch_worker", {
        topicId: created.topicId!,
        projectPath: "/repos/alpha",
        prompt: "Should fail",
      });
      assert.equal(archivedRes.isError, true);
    } finally {
      h.cleanup();
    }
  });
});

describe("board_worker_action", () => {
  it("inspects root interactive worker (ignoring background/subagent) and truncates to <= 1200 chars", async () => {
    const longReply = "A".repeat(2_000);
    const h = createHarness({
      agents: [
        {
          id: "ag-bg",
          workspaceId: "ws-1",
          title: "BG",
          status: "idle",
          background: true,
          labels: {},
        },
        {
          id: "ag-sub",
          workspaceId: "ws-1",
          title: "Sub",
          status: "idle",
          labels: { "paseo.parent-agent-id": "ag-root" },
        },
        {
          id: "ag-root",
          workspaceId: "ws-1",
          title: "Worker",
          status: "idle",
          labels: { "paseo.board.role": "worker" },
        },
      ],
      timelineEntries: [
        { item: { type: "assistant_message", text: longReply } },
      ],
    });
    try {
      const created = h.store.mutate({
        type: "createTopic",
        title: "Inspectable",
        workspaceIds: ["ws-1"],
      });

      const unowned = await h.callTool("board_worker_action", {
        topicId: created.topicId!,
        workspaceId: "ws-other",
        action: "inspect",
      });
      assert.equal(unowned.isError, true);

      const res = await h.callTool("board_worker_action", {
        topicId: created.topicId!,
        workspaceId: "ws-1",
        action: "inspect",
      });
      assert.equal(res.isError, undefined);
      assert.equal(h.timelineRefetchCalls.length, 1);
      assert.deepEqual(h.timelineRefetchCalls[0], {
        agentId: "ag-root",
        options: { direction: "tail", limit: 1, wholeTurns: true },
      });
      assert.ok((res.text?.length ?? 0) <= 1_200);
      const data = res.structuredContent as { agentId: string; latestTurn: string };
      assert.equal(data.agentId, "ag-root");
      assert.ok(data.latestTurn.length <= 1_200);
    } finally {
      h.cleanup();
    }
  });

  it("arms workspace on send_message and rolls back disarm if .send throws", async () => {
    const hOk = createHarness({
      agents: [
        { id: "ag-root", workspaceId: "ws-1", title: "Worker", status: "idle", labels: {} },
      ],
    });
    try {
      const created = hOk.store.mutate({
        type: "createTopic",
        title: "Follow up",
        workspaceIds: ["ws-1"],
      });
      const res = await hOk.callTool("board_worker_action", {
        topicId: created.topicId!,
        workspaceId: "ws-1",
        action: "send_message",
        message: "Please add unit tests",
      });
      assert.equal(res.isError, undefined);
      assert.deepEqual(hOk.sendCalls, [
        {
          agentId: "ag-root",
          text: "Please add unit tests",
          options: { activeTurnBehavior: "queue" },
        },
      ]);
      assert.deepEqual(hOk.store.getState().topics[0]?.armedWorkspaceIds, ["ws-1"]);
    } finally {
      hOk.cleanup();
    }

    const hFail = createHarness({
      agents: [
        { id: "ag-root", workspaceId: "ws-1", title: "Worker", status: "idle", labels: {} },
      ],
      sendError: new Error("agent offline"),
    });
    try {
      const created = hFail.store.mutate({
        type: "createTopic",
        title: "Follow up fail",
        workspaceIds: ["ws-1"],
      });
      const res = await hFail.callTool("board_worker_action", {
        topicId: created.topicId!,
        workspaceId: "ws-1",
        action: "send_message",
        message: "Ping",
      });
      assert.equal(res.isError, true);
      assert.deepEqual(hFail.store.getState().topics[0]?.armedWorkspaceIds, []);
    } finally {
      hFail.cleanup();
    }
  });
});

describe("BOT_SYSTEM_PROMPT & static hygiene", () => {
  it("exports a concise Bot system prompt and zero forbidden prompt-injection references", () => {
    assert.ok(BOT_SYSTEM_PROMPT.length > 50);
    const source = readFileSync(new URL("./bot-tools.ts", import.meta.url), "utf8");
    const forbidden = ["append", "System", "Prompt"].join("");
    assert.equal(source.includes(forbidden), false);
  });
});
