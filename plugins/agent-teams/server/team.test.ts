import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, symlink, truncate } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import type { Team } from "../shared/contracts.ts";

type PaseoApi = AgentToolContext["paseo"];
type PaseoAgent = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];
type PaseoAgentCreateOptions = Parameters<PaseoApi["agents"]["create"]>[0];

const plan = {
  goal: "Explain this repository",
  members: [{ id: "researcher", name: "Researcher", role: "Read the project" }],
  tasks: [
    {
      id: "overview",
      title: "Describe the project",
      description: "Read README and summarize",
      memberId: "researcher",
      dependencies: [],
    },
  ],
};

// The host boundary controls native sessions and model turns; plugin handlers and storage run unchanged.
async function host() {
  const directory = await mkdtemp(join(tmpdir(), "paseo-teams-test-"));
  const workspace = join(directory, "workspace");
  await mkdir(join(workspace, "docs"), { recursive: true });
  await writeFile(join(workspace, "docs/entry.md"), "Entrypoint documentation\n");
  const oldHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = directory;
  const hooks = new Map<string, Function>();
  const rpcs = new Map<string, { contract: any; handler: Function }>();
  const agents = new Map<string, PaseoAgent>();
  const workspaces = new Map([["workspace-1", { id: "workspace-1", directory: workspace, status: "active", archivedAt: null }]]);
  const histories = new Map<string, any[]>();
  const creations: PaseoAgentCreateOptions[] = [];
  const prompts: { agentId: string; text: string; options?: any }[] = [];
  const receipts = new Map<string, any>();
  const peerErrors = new Map<string, string>();
  const peerMessages: { agentId: string; text: string; options: any }[] = [];
  let creationError: string | null = null;
  let nativeTools = true;
  let settings: unknown = {};
  const catalog: Awaited<ReturnType<PaseoApi["providers"]["waitForReady"]>>["entries"] = [
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      defaultModeId: "default",
      modes: [{ id: "default", label: "Default" }],
      models: [
        {
          provider: "codex",
          id: "gpt-5",
          label: "GPT 5",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
          defaultThinkingOptionId: "high",
        },
      ],
    },
    {
      provider: "claude",
      status: "ready",
      enabled: true,
      defaultModeId: "default",
      modes: [{ id: "default", label: "Default" }],
      models: [
        {
          provider: "claude",
          id: "sonnet",
          aliases: ["fast"],
          label: "Sonnet",
          isDefault: true,
        },
      ],
    },
  ];
  const unavailable = new Set<string>();
  let guidanceResult: "refused" | "continued" | "queued" = "refused";
  let guidanceReason = "tool still running";
  let humanTakeover = false;
  const executions = new Map<
    string,
    { agentId: string; runtimeId: string; runId: string; turnId: string }
  >();
  let executionControls = true;
  let execution: {
    agentId: string;
    runtimeId: string;
    runId: string;
    turnId: string | null;
  } | null = null;
  type CapturedExecution = Awaited<
    ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["captureExecution"]>
  >;
  const executionsByMessage = new Map<string, CapturedExecution>();
  let stopResult = {
    status: "stopped",
    reason: undefined as string | undefined,
  };
  const stops: unknown[] = [];
  let stopGate: { entered: () => void; wait: Promise<void> } | null = null;
  function snapshot(id: string): PaseoAgent {
    return {
      id,
      provider: "codex",
      cwd: workspace,
      workspaceId: "workspace-1",
      model: "gpt-5",
      thinkingOptionId: "high",
      effectiveThinkingOptionId: "high",
      createdAt: "2026-11-05T00:00:00.000Z",
      updatedAt: "2026-11-05T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      activeTurn: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: "default",
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: id,
      labels: {},
    };
  }
  agents.set("captain", snapshot("captain"));
  agents.set("outsider", snapshot("outsider"));
  function user(
    id: string,
    text: string,
    origin: { kind: "human" } | { kind: "plugin"; pluginId: string } | null = {
      kind: "human",
    },
    timestamp = "2026-11-05T00:00:00.000Z",
  ) {
    const rows = histories.get(id) ?? [];
    rows.push({
      timestamp,
      seqStart: rows.length,
      seqEnd: rows.length,
      turnId: `turn-${rows.length}`,
      item: {
        type: "user_message",
        text,
        messageId: `message-${rows.length}`,
        origin: origin ?? undefined,
      },
    });
    histories.set(id, rows);
    executionsByMessage.set(`message-${rows.length - 1}`, null);
  }
  user("captain", "Create a team to explain this project");
  function ref(id: string) {
    return {
      id,
      address: { serverId: "daemon-1", agentId: id },
      current: () => agents.get(id) ?? null,
      refresh: async () => {
        if (unavailable.has(id)) throw new Error("Native session connection unavailable");
        return agents.has(id) ? { agent: structuredClone(agents.get(id)), project: null } : null;
      },
      captureExecution: executionControls
        ? async (options?: { messageId?: string }) => {
            if (options?.messageId) {
              const assigned = receipts.get(`${id}:${options.messageId}`)?.execution ?? executions.get(`${id}:${options.messageId}`);
              if (assigned) return structuredClone(assigned);
              if (!executionsByMessage.has(options.messageId))
                throw new Error("The original planning execution is unknown.");
              return structuredClone(executionsByMessage.get(options.messageId));
            }
            return id === "captain"
              ? execution && structuredClone(execution)
              : {
                  agentId: id,
                  runtimeId: "runtime-1",
                  runId: humanTakeover ? "human-run" : "assigned-run",
                  turnId: humanTakeover ? "human-turn" : "turn-1",
                };
          }
        : undefined,
      stopExecution: async (captured: unknown) => {
        stops.push(captured);
        stopGate?.entered();
        if (stopGate) await stopGate.wait;
        return stopResult;
      },
      sendWithReceipt: async (text: string, options?: any) => ref(id).send(text, options),
      messageReceipt: async (messageId: string) =>
        receipts.get(`${id}:${messageId}`) ?? { status: "not_found" },
      send: async (
        text: string,
        options?: { messageId?: string; sourceAgentId?: string; expectedExecution?: any; deliveryScopeId?: string },
      ) => {
        if (options?.deliveryScopeId && scopes.get(options.deliveryScopeId) !== "active") throw new Error("Delivery scope revoked");
        if (options?.sourceAgentId) {
          const stored = JSON.parse(await readFile(join(directory, "agent-teams", "teams.json"), "utf8"));
          const team = stored.teams.find((team: Team) => team.messages.some((message) => message.id === options.messageId)) as Team;
          const message = team?.messages.find((message) => message.id === options.messageId);
          assert.equal(message?.status, "pending", "native delivery requires a durable message");
          if (message?.senderKind === "system") {
            const source = team.tasks.find((task) => task.attempt?.id === message.sourceAttemptId);
            assert.ok(source && ["completed", "failed"].includes(source.status));
            assert.ok(source.result && message.text.includes(source.result));
          }
          peerMessages.push({ agentId: id, text, options });
          if (peerErrors.has(options.messageId!)) {
            receipts.set(`${id}:${options.messageId}`, { status: "unknown" });
            throw new Error(peerErrors.get(options.messageId!));
          }
          receipts.set(
            `${id}:${options.messageId}`,
            options.expectedExecution
              ? guidanceResult === "queued" ? { status: "queued" } : guidanceResult === "refused"
                ? {
                    status: "failed",
                    retryable: true,
                    guidanceStatus: "refused",
                    reason: guidanceReason,
                  }
                : {
                    status: "delivered",
                    guidanceStatus: "continued",
                    execution: {
                      agentId: id,
                      runtimeId: "runtime-1",
                      runId: "continued-run",
                      turnId: "turn-2",
                    },
                  }
              : { status: "queued" },
          );
          return { deliveryStatus: "queued" };
        }
        prompts.push({ agentId: id, text, options });
        if (options?.messageId)
          executions.set(`${id}:${options.messageId}`, {
            agentId: id,
            runtimeId: "runtime-1",
            runId: "assigned-run",
            turnId: `turn-${prompts.filter((prompt) => prompt.agentId === id).length}`,
          });
        if (humanTakeover) {
          const native = agents.get(id)!;
          native.status = "running";
          native.activeTurn = { turnId: "human-turn", startedAt: "2026-11-05T00:00:00.000Z" };
        }
      },
      timeline: {
        refetch: async () => ({
          entries: histories.get(id) ?? [],
          epoch: "timeline-1",
          error: null,
          hasOlder: false,
        }),
      },
    };
  }
  const scopes = new Map<string, "active" | "revoked">();
  let nextScope = 0;
  let bindingError: string | null = null;
  const bindings: { scopeId: string; execution: unknown }[] = [];
  async function revokeScope(id: string) {
    scopes.set(id, "revoked");
    for (const message of peerMessages.filter(
      (message) => message.options.deliveryScopeId === id,
    )) {
      const key = message.agentId + ":" + message.options.messageId;
      if (receipts.get(key)?.status === "queued")
        receipts.set(key, { status: "revoked", retryable: false });
    }
    return { id, status: "revoked" };
  }
  const paseo = {
    deliveryScopes: {
      bindExecution: async (scopeId: string, execution: unknown) => {
        if (bindingError) throw new Error(bindingError);
        assert.equal(scopes.get(scopeId), "active");
        bindings.push({ scopeId, execution });
        return { id: scopeId, status: "active" };
      },
      create: async () => {
        const id = "scope-" + ++nextScope;
        scopes.set(id, "active");
        return { id, status: "active" };
      },
      get: async (id: string) => ({ id, status: scopes.get(id) ?? "not_found" }),
      revoke: revokeScope,
    },
    providers: {
      waitForReady: async () => ({ entries: structuredClone(catalog) }),
    },
    config: {
      get: async () => ({
        requestId: "config",
        config: { mcp: { injectIntoAgents: nativeTools } },
      }),
    },
    agents: {
      ref,
      create: async (options: PaseoAgentCreateOptions) => {
        if (creationError) throw new Error(creationError);
        creations.push(options);
        const id = options.agentId ?? `member-${creations.length}`;
        const [provider, ...model] = options.config.provider.split("/");
        agents.set(id, {
          ...snapshot(id),
          cwd: options.cwd,
          workspaceId: [...workspaces.values()].find((w) => w.directory === options.cwd)?.id ?? undefined,
          provider,
          model: model.join("/"),
          currentModeId: options.config.modeId ?? null,
          thinkingOptionId: options.config.thinkingOptionId ?? null,
          effectiveThinkingOptionId: options.config.thinkingOptionId ?? null,
          labels: options.labels ?? {},
        });
        return ref(id);
      },
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => { const w = workspaces.get(workspaceId); return w && !w.archivedAt ? { ...w, workspaceDirectory: w.directory } : null; },
        agents: {
          create: async (options: Omit<PaseoAgentCreateOptions, "cwd">) => {
            assert.ok(workspaces.has(workspaceId));
            return paseo.agents.create({
              ...options,
              cwd: workspaces.get(workspaceId)!.directory,
            });
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  const server = {
    registerSettings: (definition: any) => ({
      read: async () => ({
        status: "ready",
        revision: "1",
        values: definition.schema.parse(settings),
      }),
      subscribe: () => () => {},
    }),
    handle: (contract: any, handler: Function) => rpcs.set(contract.name, { contract, handler }),
    addHook: (name: string, handler: Function) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext;
  let cleanup = contribute(server);
  if (oldHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = oldHome;
  async function tools(id: string): Promise<AgentToolDefinition[]> {
    const agent = agents.get(id)!;
    const request = {
      agentId: id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      cwd: agent.cwd,
      reason: "create",
      purpose: "interactive",
      title: agent.title,
      labels: agent.labels,
      tools: [],
      env: {},
      mcpServers: {},
    };
    const handler = hooks.get("agent.open.before");
    assert.ok(handler, "team tools must be contributed to native sessions");
    return (
      (await handler({ request }, { paseo, signal: new AbortController().signal })) ?? request
    ).tools;
  }
  return {
    directory,
    workspace,
    workspaces,
    bindings,
    setBindingError(value: string | null) {
      bindingError = value;
    },
    setGuidanceResult(value: "refused" | "continued" | "queued", reason = "tool still running") {
      guidanceResult = value;
      guidanceReason = reason;
    },
    takeOverAfterSend() {
      humanTakeover = true;
    },
    catalog,
    setSettings(values: unknown) {
      settings = values;
    },
    agents,
    creations,
    prompts,
    receipts,
    peerMessages,
    peerErrors,
    user,
    paseo,
    hooks,
    stops,
    setExecution(value: typeof execution) {
      execution = value;
      const latest = histories.get("captain")!.at(-1);
      executionsByMessage.set(latest.item.messageId, value);
      const agent = agents.get("captain")!;
      agent.activeTurn = value
        ? { turnId: value.turnId!, startedAt: "2026-11-05T00:00:00.000Z" }
        : null;
    },
    forgetExecution(messageId: string) {
      executionsByMessage.delete(messageId);
    },
    setCapturedExecution(value: typeof execution) {
      execution = value;
    },
    omitLatestMessageIdentity(id: string) {
      const latest = histories.get(id)!.at(-1);
      delete latest.item.messageId;
      delete latest.item.clientMessageId;
    },
    setStopResult(status: string, reason?: string) {
      stopResult = { status, reason };
    },
    holdStop() {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      stopGate = { entered, wait };
      return {
        started,
        release: () => {
          stopGate = null;
          release();
        },
      };
    },
    failCreation(message: string) {
      creationError = message;
    },
    setExecutionControls(enabled: boolean) {
      executionControls = enabled;
    },
    setNativeTools(enabled: boolean) {
      nativeTools = enabled;
    },
    unavailable,
    tools,
    async call(id: string, name: string, input: unknown, schemaOwner = id) {
      const tool = (await tools(schemaOwner)).find((item) => item.name === name);
      assert.ok(tool, `${name} must be exposed to native sessions`);
      const agent = agents.get(id)!;
      const result = await tool.execute(tool.input.parse(input), {
        agent: {
          ...agent,
          workspaceId: agent.workspaceId ?? null,
          parentAgentId: null,
        },
        paseo,
        execution: id === "captain" ? execution && structuredClone(execution) : null,
        signal: new AbortController().signal,
      });
      if (result.isError) throw new Error(result.text);
      return result.structuredContent as any;
    },
    async rpc(name: string, input: unknown) {
      const rpc = rpcs.get(name);
      assert.ok(rpc, `${name} must be registered`);
      return rpc.contract.output.parse(
        await rpc.handler(rpc.contract.input.parse(input), { paseo })
      );
    },
    async restart() {
      cleanup();
      for (const id of scopes.keys()) await revokeScope(id);
      process.env.PASEO_HOME = directory;
      cleanup = contribute(server);
      if (oldHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldHome;
    },
    async close() {
      cleanup();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

type TestHost = Awaited<ReturnType<typeof host>>;
async function currentTeam(app: TestHost): Promise<Team> {
  return (await app.rpc("team.get", { agentId: "captain" })).team;
}

async function beginTask(app: TestHost, taskId: string) {
  const task = (await currentTeam(app)).tasks.find((task) => task.id === taskId)!;
  assert.ok(task.attempt, `${taskId} must be dispatched`);
  const member = task.attempt.agentId;
  assert.equal((await app.call(member, "team_claim", {})).id, taskId);
  const native = app.agents.get(member)!;
  const turnId = task.attempt.execution!.turnId;
  native.status = "running";
  native.activeTurn = { turnId: turnId!, startedAt: "2026-11-05T00:00:00.000Z" };
  await app.hooks.get("agent.turn.before")?.(
    { agent: native, turnId },
    { paseo: app.paseo, signal: new AbortController().signal },
  );
  await app.call(member, "team_update", {
    taskId,
    attemptId: task.attempt.id,
    status: "in_progress",
  });
  return task;
}

async function endTaskTurn(app: TestHost, task: Team["tasks"][number]) {
  const native = app.agents.get(task.attempt!.agentId)!;
  native.status = "idle";
  native.activeTurn = null;
  await app.hooks.get("agent.turn.after")?.(
    { agent: native, turnId: task.attempt!.execution!.turnId, outcome: { kind: "completed" } },
    { paseo: app.paseo, signal: new AbortController().signal },
  );
}

async function passTask(app: TestHost, taskId: string, work?: () => Promise<void>) {
  const task = await beginTask(app, taskId);
  await work?.();
  const target = (await currentTeam(app)).tasks.find((item) => item.id === task.reviewedTaskId);
  const result = await app.call(task.attempt!.agentId, "team_update", {
    taskId,
    attemptId: task.attempt!.id,
    status: "completed",
    result: "Contract satisfied",
    ...(task.kind === "work"
      ? {}
      : {
          contractVersion: task.contractVersion,
          acceptanceResults: task.acceptance!.map((criterion) => ({
            criterion,
            status: "passed",
            evidence: `Checked: ${criterion}`,
          })),
          commandsRun: (task.verify ?? []).map((command) => ({
            command,
            status: "passed",
            exitCode: 0,
            evidence: "All checks passed",
          })),
          changedPaths:
            task.kind === "implementation" || task.kind === "repair" ? ["docs/entry.md"] : [],
          scopeEvidence: "Compared workspace changes with allowed scope",
          findings: [],
          ...(["review", "requirements"].includes(task.kind) ? { verdict: "pass" } : {}),
          ...(target ? { reviewedAttemptId: target.attempt!.id } : {}),
        }),
  });
  await endTaskTurn(app, task);
  return result as Team["tasks"][number];
}

const reviewFinding = {
  id: "missing-entry",
  severity: "high",
  file: "docs/entry.md",
  problem: "The exported entrypoint is missing",
  requiredFix: "Document the exported entrypoint",
};

async function failReview(app: TestHost, taskId: string, verdict = "needs_revision") {
  const task = await beginTask(app, taskId);
  const source = (await currentTeam(app)).tasks.find((item) => item.id === task.reviewedTaskId)!;
  const input = {
    taskId,
    attemptId: task.attempt!.id,
    status: "failed",
    result: reviewFinding.problem,
    contractVersion: task.contractVersion,
    reviewedAttemptId: source.attempt!.id,
    verdict,
    findings: [reviewFinding],
  };
  await app.call(task.attempt!.agentId, "team_update", input);
  await endTaskTurn(app, task);
  return { task, input };
}

async function stageReviewLoop(app: TestHost, reviewPolicy?: object, extraMembers: object[] = []) {
  return app.call("captain", "team_plan", {
    ...plan,
    ...(reviewPolicy ? { reviewPolicy } : {}),
    members: [
      ...plan.members,
      { id: "reviewer", name: "Reviewer", role: "Review changes" },
      ...extraMembers,
    ],
    tasks: [
      implementationTask,
      {
        ...implementationTask,
        id: "review",
        kind: "review",
        memberId: "reviewer",
        reviewedTaskId: "overview",
        dependencies: ["overview"],
      },
      { ...plan.tasks[0], id: "integrate", dependencies: ["review"] },
    ],
  });
}

test("approval rejects Codex read-only policies with explicit or inherited full-access mode", async () => {
  for (const inherited of [false, true]) {
    const app = await host();
    try {
      app.catalog[0]!.modes!.push({ id: "full-access", label: "Full access" });
      app.catalog[0]!.modes!.push({ id: "auto", label: "Default Permissions" });
      if (inherited) app.agents.get("captain")!.currentModeId = "full-access";
      app.setSettings({
        toolPolicies: [{
          id: "read-only",
          name: "Read only",
          provider: "codex",
          options: { sandbox_mode: "read-only" },
        }],
      });
      const staged = await app.call("captain", "team_plan", {
        ...plan,
        members: [{
          ...plan.members[0],
          toolPolicyId: "read-only",
          ...(inherited ? {} : { config: { modeId: "full-access" } }),
        }],
      });
      await assert.rejects(
        app.rpc("team.approve", { agentId: "captain", version: staged.version }),
        /members.researcher.config.modeId:.*full-access.*read-only.*auto/
      );
      const inspected = await app.rpc("team.get", { agentId: "captain" });
      assert.match(inspected.configurationIssues[0], /full-access.*read-only.*auto/);
      assert.equal(inspected.team.status, "staged");
      assert.equal(app.creations.length, 0);
      assert.equal(app.prompts.length, 0);
    } finally {
      await app.close();
    }
  }
});

test("an explicit template plan policy is validated before the draft is saved", async () => {
  const app = await host();
  try {
    app.setSettings({
      profiles: [{
        id: "quality",
        name: "Quality team",
        mode: "seed",
        members: plan.members,
        tasks: plan.tasks,
        reviewPolicy: { maxRounds: 3 },
      }],
    });
    await assert.rejects(
      app.call("captain", "team_plan", {
        goal: plan.goal,
        profileId: "quality",
        reviewPolicy: { requiredReviewerMemberIds: ["unknown"] },
      }),
      /Required reviewer unknown is not a team member/
    );
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
    assert.equal(app.prompts.length, 0);
    const staged = await app.call("captain", "team_plan", {
      goal: plan.goal,
      profileId: "quality",
      reviewPolicy: { minRounds: 2, maxRounds: 4 },
    });
    assert.equal(staged.reviewPolicy.minRounds, 2);
    assert.equal(staged.reviewPolicy.maxRounds, 4);
    assert.equal(staged.profile.reviewPolicy.maxRounds, 3);
  } finally {
    await app.close();
  }
});

test("a returned template plan applies its revised review policy only after fresh approval", async () => {
  const app = await host();
  try {
    const template = {
      id: "quality",
      name: "Quality team",
      mode: "seed",
      members: [
        ...plan.members,
        { id: "reviewer", name: "Reviewer", role: "Review changes" },
        { id: "security", name: "Security", role: "Review security" },
      ],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          memberId: "reviewer",
          reviewedTaskId: "overview",
          dependencies: ["overview"],
        },
        { ...plan.tasks[0], id: "integrate", dependencies: ["review"] },
      ],
      reviewPolicy: { maxRounds: 3, maxRepairAttempts: 2 },
    };
    app.setSettings({ profiles: [template] });
    const staged = await app.call("captain", "team_plan", {
      goal: plan.goal,
      profileId: template.id,
    });
    assert.equal(staged.reviewPolicy.minRounds, 1);
    await app.rpc("team.return", {
      agentId: "captain",
      version: staged.version,
      requirements: "Require the security reviewer before integration",
    });
    app.setSettings({ profiles: [] });
    const revised = await app.call("captain", "team_plan", {
      goal: plan.goal,
      tasks: template.tasks,
      expectedVersion: staged.version,
      reviewPolicy: {
        minRounds: 2,
        maxRounds: 3,
        maxRepairAttempts: 2,
        requiredReviewerMemberIds: ["reviewer", "security"],
      },
    });
    assert.equal(revised.reviewPolicy.minRounds, 2);
    assert.deepEqual(revised.reviewPolicy.requiredReviewerMemberIds, ["reviewer", "security"]);
    assert.equal(revised.profile.reviewPolicy.minRounds, 1);
    assert.equal(revised.revisions[0].reviewPolicy.minRounds, 1);
    assert.equal(app.prompts.length, 0);
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /stale/
    );
    await app.restart();
    await app.rpc("team.approve", { agentId: "captain", version: revised.version });
    await passTask(app, "overview");
    await passTask(app, "review");
    const waiting = await currentTeam(app);
    assert.equal(waiting.tasks.find((task) => task.id === "integrate")!.status, "pending");
    const second = waiting.tasks.find((task) => task.kind === "review" && task.round === 2)!;
    assert.equal(second.memberId, "security");
    await passTask(app, second.id);
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).status, "completed");
  } finally {
    await app.close();
  }
});

test("generated repairs preserve approved models and capture their own assignment across a human turn", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const implementation = await passTask(app, "overview");
    const author = app.agents.get(implementation.attempt!.agentId)!;
    author.model = "changed-model";
    await failReview(app, "review");
    const blocked = await currentTeam(app);
    const repair = blocked.tasks.find((task) => task.kind === "repair")!;
    assert.equal(repair.status, "pending");
    assert.equal(repair.attempt, undefined);
    assert.equal(app.prompts.filter((prompt) => prompt.agentId === author.id).length, 1);
    author.model = "gpt-5";
    app.takeOverAfterSend();
    const resumed = await currentTeam(app);
    const assigned = resumed.tasks.find((task) => task.id === repair.id)!;
    assert.equal(assigned.attempt!.agentId, author.id);
    assert.notEqual(assigned.attempt!.id, implementation.attempt!.id);
    assert.notEqual(assigned.attempt!.assignmentMessageId, implementation.attempt!.assignmentMessageId);
    assert.equal(assigned.attempt!.execution!.runId, "assigned-run");
    assert.equal(assigned.attempt!.execution!.turnId, "turn-2");
    assert.equal(author.activeTurn!.turnId, "human-turn");
    await app.hooks.get("agent.turn.after")?.(
      {
        agent: author,
        turnId: "human-turn",
        outcome: { kind: "failed", error: { message: "The human turn failed" } },
      },
      { paseo: app.paseo, signal: new AbortController().signal }
    );
    assert.equal((await currentTeam(app)).tasks.find((task) => task.id === repair.id)!.status, "claimed");
    await passTask(app, repair.id);
    await passTask(app, resumed.tasks.find((task) => task.kind === "review" && task.round === 2)!.id);
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).status, "completed");
    assert.equal(app.creations.length, 2);
  } finally {
    await app.close();
  }
});

test("review revisions append one repair and independent recheck, preserve history and release only the latest gate", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await app.call("captain", "team_revise", {
      taskId: "overview",
      expectedContractVersion: 1,
      reason: "Clarify the public entrypoint",
      contract: {
        objective: "Explain the public entrypoint",
        acceptance: implementationTask.acceptance,
        inScope: implementationTask.inScope,
        outOfScope: implementationTask.outOfScope,
        verify: implementationTask.verify,
      },
    });
    await passTask(app, "overview");
    const { task: failedReview, input } = await failReview(app, "review");
    const afterFailure = await currentTeam(app);
    const repair = afterFailure.tasks.find((task) => task.kind === "repair");
    assert.ok(repair, "a failed review must open a repair");
    const recheck = afterFailure.tasks.find(
      (task) => task.kind === "review" && task.id !== "review",
    )!;
    assert.equal(repair.sourceTaskId, "overview");
    assert.deepEqual(repair.sourceFindingIds, ["missing-entry"]);
    assert.deepEqual(repair.sourceFindings, [reviewFinding]);
    assert.equal(repair.sourceGateTaskId, "review");
    assert.equal(repair.sourceContractVersion, 2);
    assert.equal(repair.contractVersion, 1);
    assert.equal(repair.sourceAttemptId, afterFailure.tasks[0].attempt!.id);
    assert.deepEqual(repair.authorAgentIds, [afterFailure.tasks[0].attempt!.agentId]);
    assert.deepEqual(repair.dependencies, ["overview"]);
    assert.deepEqual(repair.verify, ["npm test"]);
    assert.ok(repair.acceptance!.includes(reviewFinding.requiredFix));
    assert.equal(recheck.reviewedTaskId, repair.id);
    assert.equal(recheck.memberId, "reviewer");
    assert.equal(recheck.round, 2);
    assert.deepEqual(afterFailure.tasks.find((task) => task.id === "integrate")!.dependencies, [
      recheck.id,
    ]);
    await Promise.all(
      [1, 2, 3].map(() => app.call(failedReview.attempt!.agentId, "team_update", input)),
    );
    await app.restart();
    assert.equal((await currentTeam(app)).tasks.length, 5);
    await passTask(app, repair.id);
    assert.equal(
      (await currentTeam(app)).tasks.find((task) => task.id === "integrate")!.status,
      "pending",
    );
    await passTask(app, recheck.id);
    assert.equal(
      (await currentTeam(app)).tasks.find((task) => task.id === "review")!.status,
      "failed",
    );
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).status, "completed");
    assert.equal(app.creations.length, 2, "repair and review reuse native member sessions");
  } finally {
    await app.close();
  }
});

test("review rejection and loop ceilings escalate without stopping the team or unlocking integration", async () => {
  for (const scenario of [
    { policy: { maxRounds: 3, maxRepairAttempts: 2 }, verdict: "reject", code: "rejected" },
    {
      policy: { maxRounds: 1, maxRepairAttempts: 2 },
      verdict: "needs_revision",
      code: "max_rounds",
    },
    {
      policy: { maxRounds: 3, maxRepairAttempts: 1 },
      verdict: "needs_revision",
      code: "max_repairs",
    },
  ]) {
    const app = await host();
    try {
      await stageReviewLoop(app, scenario.policy);
      await app.rpc("team.approve", { agentId: "captain", version: 1 });
      await passTask(app, "overview");
      await failReview(app, "review", scenario.verdict);
      if (scenario.code === "max_repairs") {
        const first = await currentTeam(app);
        await passTask(app, first.tasks.find((task) => task.kind === "repair")!.id);
        await failReview(
          app,
          first.tasks.find((task) => task.kind === "review" && task.id !== "review")!.id,
        );
      }
      const team = await currentTeam(app);
      const escalation = team.tasks.find((task) => task.escalation)?.escalation;
      assert.equal(escalation?.code, scenario.code);
      assert.ok(escalation.reason.length > 0);
      assert.equal(team.status, "running");
      assert.equal(team.tasks.find((task) => task.id === "integrate")!.status, "pending");
      assert.equal(
        team.tasks.filter((task) => task.kind === "repair").length,
        scenario.code === "max_repairs" ? 1 : 0,
      );
    } finally {
      await app.close();
    }
  }
});

test("minimum review rounds and required logical reviewers keep integration waiting until every policy check passes", async () => {
  const app = await host();
  try {
    await stageReviewLoop(
      app,
      { minRounds: 3, maxRounds: 4, requiredReviewerMemberIds: ["reviewer", "security"] },
      [{ id: "security", name: "Security reviewer", role: "Security review" }],
    );
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await passTask(app, "review");
    let team = await currentTeam(app);
    assert.equal(team.tasks.find((task) => task.id === "integrate")!.status, "pending");
    const second = team.tasks.find((task) => task.kind === "review" && task.round === 2)!;
    assert.equal(second.memberId, "security");
    await passTask(app, second.id);
    team = await currentTeam(app);
    assert.equal(team.tasks.find((task) => task.id === "integrate")!.status, "pending");
    const third = team.tasks.find((task) => task.kind === "review" && task.round === 3)!;
    await passTask(app, third.id);
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).status, "completed");
    assert.equal(app.creations.length, 3);
  } finally {
    await app.close();
  }
});

test("failed verification opens repair and re-verification, then the pending review judges the repaired attempt", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      reviewPolicy: { minRounds: 2, maxRounds: 4 },
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Verify and review" }],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "verify",
          kind: "verification",
          memberId: "reviewer",
          dependencies: ["overview"],
        },
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          memberId: "reviewer",
          reviewedTaskId: "overview",
          dependencies: ["verify"],
        },
        { ...plan.tasks[0], id: "integrate", dependencies: ["review", "verify"] },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const verification = await beginTask(app, "verify");
    await app.call(verification.attempt!.agentId, "team_update", {
      taskId: verification.id,
      attemptId: verification.attempt!.id,
      contractVersion: 1,
      status: "failed",
      result: "Entrypoint check failed",
      commandsRun: [
        {
          command: "npm test",
          status: "failed",
          exitCode: 1,
          evidence: "expected an exported entrypoint",
        },
      ],
    });
    await endTaskTurn(app, verification);
    let team = await currentTeam(app);
    const repair = team.tasks.find((task) => task.kind === "repair");
    assert.ok(repair, "a verification failure must open a repair");
    assert.deepEqual(repair.dependencies, ["overview"]);
    assert.ok(repair.sourceFindingIds?.length);
    await passTask(app, repair.id);
    team = await currentTeam(app);
    const recheck = team.tasks.find(
      (task) => task.kind === "verification" && task.id !== "verify",
    )!;
    assert.equal(recheck.sourceTaskId, repair.id);
    assert.deepEqual(team.tasks.find((task) => task.id === "review")!.dependencies, [recheck.id]);
    assert.equal(team.tasks.find((task) => task.id === "review")!.reviewedTaskId, repair.id);
    await passTask(app, recheck.id);
    await passTask(app, "review");
    team = await currentTeam(app);
    assert.equal(
      team.tasks.find((task) => task.id === "integrate")!.status,
      "pending",
      "a verification round does not count as an independent review",
    );
    await passTask(
      app,
      team.tasks.find((task) => task.kind === "review" && task.id !== "review")!.id,
    );
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).status, "completed");
  } finally {
    await app.close();
  }
});

test("a review repair repeats completed verification before re-review and integration, including later repair rounds", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Verify and review" }],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "verify",
          kind: "verification",
          memberId: "reviewer",
          dependencies: ["overview"],
        },
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          memberId: "reviewer",
          reviewedTaskId: "overview",
          dependencies: ["verify"],
        },
        { ...plan.tasks[0], id: "integrate", dependencies: ["review", "verify"] },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await passTask(app, "verify");
    let reviewId = "review";
    for (const round of [2, 3]) {
      await failReview(app, reviewId);
      let team = await currentTeam(app);
      const repair = team.tasks.find((task) => task.kind === "repair" && task.round === round)!;
      const verification = team.tasks.find(
        (task) => task.kind === "verification" && task.round === round,
      );
      assert.ok(
        verification,
        "repair invalidates earlier verification and must open another verification",
      );
      const review = team.tasks.find((task) => task.kind === "review" && task.round === round)!;
      assert.ok(review.dependencies.includes(verification.id));
      assert.equal(verification.sourceTaskId, repair.id);
      assert.ok(verification.coverageOf!.includes("verify"));
      await passTask(app, repair.id);
      team = await currentTeam(app);
      assert.equal(team.tasks.find((task) => task.id === review.id)!.status, "pending");
      await passTask(app, verification.id);
      reviewId = review.id;
    }
    await passTask(app, reviewId);
    await passTask(app, "integrate");
    const team = await currentTeam(app);
    assert.equal(team.status, "completed");
    assert.equal(
      team.tasks.filter((task) => task.kind === "review" && task.status === "failed").length,
      2,
    );
    assert.equal(team.tasks.find((task) => task.id === "verify")!.status, "completed");
  } finally {
    await app.close();
  }
});

test("follow-up publication is atomic across write failure, duplicate reports and late native events", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const review = await beginTask(app, "review");
    const source = (await currentTeam(app)).tasks[0];
    const update = {
      taskId: review.id,
      attemptId: review.attempt!.id,
      contractVersion: 1,
      status: "failed",
      result: reviewFinding.problem,
      verdict: "needs_revision",
      reviewedAttemptId: source.attempt!.id,
      findings: [reviewFinding],
    };
    const promptCount = app.prompts.length;
    await chmod(store, 0o500);
    await assert.rejects(
      app.call(review.attempt!.agentId, "team_update", update),
      /EACCES|permission/i,
    );
    let team = await currentTeam(app);
    assert.equal(team.tasks.length, 3);
    assert.equal(team.tasks[1].status, "in_progress");
    assert.equal(team.tasks[1].findings, undefined);
    assert.deepEqual(team.tasks[2].dependencies, ["review"]);
    assert.equal(app.prompts.length, promptCount);
    await chmod(store, 0o700);
    await Promise.all(
      [1, 2, 3].map(() => app.call(review.attempt!.agentId, "team_update", update)),
    );
    await endTaskTurn(app, review);
    const beforeLate = await currentTeam(app);
    await app.hooks.get("agent.turn.after")?.(
      {
        agent: app.agents.get(review.attempt!.agentId),
        turnId: review.attempt!.execution!.turnId,
        outcome: { kind: "failed", error: { message: "late failure" } },
      },
      { paseo: app.paseo, signal: new AbortController().signal },
    );
    await app.restart();
    team = await currentTeam(app);
    assert.equal(team.tasks.length, 5);
    assert.deepEqual(team.tasks[1].findings, [reviewFinding]);
    assert.equal(team.version, beforeLate.version);
    const recovered = team.tasks.find((task) => task.kind === "repair")!;
    assert.notEqual(
      recovered.attempt!.id,
      beforeLate.tasks.find((task) => task.kind === "repair")!.attempt!.id,
    );
    assert.equal(
      recovered.attemptHistory!.at(-1)!.id,
      beforeLate.tasks.find((task) => task.kind === "repair")!.attempt!.id,
    );
    assert.equal(recovered.id, beforeLate.tasks.find((task) => task.kind === "repair")!.id);
  } finally {
    await chmod(store, 0o700).catch(() => {});
    await app.close();
  }
});

test("an archived captain cannot dispatch generated repairs until its native session is available", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    app.agents.get("captain")!.archivedAt = "2026-11-05T00:01:00.000Z";
    await failReview(app, "review");
    const team = await currentTeam(app);
    assert.equal(team.tasks.find((task) => task.kind === "repair")!.status, "pending");
    assert.equal(app.prompts.length, 2);
    app.agents.get("captain")!.archivedAt = null;
    assert.equal(
      (await currentTeam(app)).tasks.find((task) => task.kind === "repair")!.status,
      "claimed",
    );
  } finally {
    await app.close();
  }
});

test("requirements revisions open another requirements round and honor the minimum before releasing implementation", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      reviewPolicy: { minRounds: 3 },
      tasks: [
        { ...implementationTask, id: "requirements", kind: "requirements" },
        { ...implementationTask, dependencies: ["requirements"] },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const requirement = await beginTask(app, "requirements");
    await app.call(requirement.attempt!.agentId, "team_update", {
      taskId: requirement.id,
      attemptId: requirement.attempt!.id,
      contractVersion: 1,
      status: "failed",
      verdict: "needs_revision",
      result: "Clarify exported entrypoint",
      findings: [reviewFinding],
    });
    await endTaskTurn(app, requirement);
    let team = await currentTeam(app);
    const second = team.tasks.find((task) => task.kind === "requirements" && task.round === 2);
    assert.ok(second);
    assert.ok(!second.dependencies.includes("requirements"));
    assert.equal(team.tasks.find((task) => task.id === "overview")!.status, "pending");
    await passTask(app, second.id);
    team = await currentTeam(app);
    assert.equal(team.tasks.find((task) => task.id === "overview")!.status, "pending");
    await passTask(
      app,
      team.tasks.find((task) => task.kind === "requirements" && task.round === 3)!.id,
    );
    await passTask(app, "overview");
    assert.equal((await currentTeam(app)).status, "completed");
    assert.equal(
      (await currentTeam(app)).tasks.some((task) => task.kind === "repair"),
      false,
    );
  } finally {
    await app.close();
  }
});

test("repair attempts carry across verification and review gates instead of resetting at the next gate", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      reviewPolicy: { maxRounds: 5, maxRepairAttempts: 1 },
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Verify and review" }],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "verify",
          kind: "verification",
          memberId: "reviewer",
          dependencies: ["overview"],
        },
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          memberId: "reviewer",
          reviewedTaskId: "overview",
          dependencies: ["verify"],
        },
        { ...plan.tasks[0], id: "integrate", dependencies: ["review"] },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const verification = await beginTask(app, "verify");
    await app.call(verification.attempt!.agentId, "team_update", {
      taskId: verification.id,
      attemptId: verification.attempt!.id,
      contractVersion: 1,
      status: "failed",
      result: "Verification failed",
      findings: [reviewFinding],
    });
    await endTaskTurn(app, verification);
    let team = await currentTeam(app);
    await passTask(app, team.tasks.find((task) => task.kind === "repair")!.id);
    await passTask(
      app,
      team.tasks.find((task) => task.kind === "verification" && task.id !== "verify")!.id,
    );
    await failReview(app, "review");
    team = await currentTeam(app);
    assert.equal(team.tasks.filter((task) => task.kind === "repair").length, 1);
    assert.equal(team.tasks.find((task) => task.id === "review")!.escalation?.code, "max_repairs");
    assert.equal(team.tasks.find((task) => task.id === "integrate")!.status, "pending");
  } finally {
    await app.close();
  }
});

test("a required reviewer who authored the implementation escalates and cannot unlock downstream work", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app, { requiredReviewerMemberIds: ["researcher"] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await passTask(app, "review");
    const team = await currentTeam(app);
    assert.equal(
      team.tasks.find((task) => task.id === "review")!.escalation?.code,
      "missing_reviewer",
    );
    assert.equal(team.tasks.find((task) => task.id === "integrate")!.status, "pending");
    assert.equal(team.status, "running");
    assert.equal(team.tasks.length, 3);
  } finally {
    await app.close();
  }
});

test("findings outside the source contract escalate instead of generating an impossible repair contract", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const review = await beginTask(app, "review");
    await app.call(review.attempt!.agentId, "team_update", {
      taskId: review.id,
      attemptId: review.attempt!.id,
      contractVersion: 1,
      reviewedAttemptId: (await currentTeam(app)).tasks[0].attempt!.id,
      status: "failed",
      result: "Repair an excluded file",
      verdict: "needs_revision",
      findings: [{ ...reviewFinding, file: "docs/private/secret.md" }],
    });
    await endTaskTurn(app, review);
    const team = await currentTeam(app);
    assert.equal(team.tasks.length, 3);
    assert.equal(team.tasks[1].escalation?.code, "invalid_repair");
    assert.equal(team.tasks[2].status, "pending");
  } finally {
    await app.close();
  }
});

test("review policy rejects impossible round bounds and missing logical reviewers before any member starts", async () => {
  const app = await host();
  try {
    await assert.rejects(stageReviewLoop(app, { minRounds: 4, maxRounds: 3 }), /minRounds/);
    await assert.rejects(
      stageReviewLoop(app, { maxRounds: 1, requiredReviewerMemberIds: ["reviewer", "researcher"] }),
      /maxRounds/,
    );
    await assert.rejects(
      stageReviewLoop(app, { requiredReviewerMemberIds: ["missing"] }),
      /not a team member/,
    );
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("approval resolves heterogeneous member models once and continues the same native session", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [
        ...plan.members,
        {
          id: "writer",
          name: "Writer",
          role: "Write",
          config: { provider: "claude", model: "fast" },
        },
      ],
      tasks: [
        ...plan.tasks,
        {
          id: "write",
          title: "Write",
          description: "Write findings",
          memberId: "writer",
          dependencies: [],
        },
        {
          id: "follow",
          title: "Follow up",
          description: "Verify findings",
          memberId: "writer",
          dependencies: ["write"],
        },
      ],
    });
    assert.equal(app.creations.length, 0);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: staged.version,
    });
    assert.deepEqual(
      team.members.map((member: any) => member.resolvedConfig),
      [
        {
          provider: "codex/gpt-5",
          modeId: "default",
          thinkingOptionId: "high",
        },
        { provider: "claude/sonnet", modeId: "default" },
      ]
    );
    assert.deepEqual(
      app.creations.map((creation) => creation.config.provider),
      ["codex/gpt-5", "claude/sonnet"]
    );
    const member = team.members[1];
    const task = await app.call(member.agentId, "team_claim", {});
    await app.call(member.agentId, "team_update", {
      taskId: task.id,
      attemptId: task.attempt.id,
      status: "in_progress",
    });
    await app.call(member.agentId, "team_update", {
      taskId: task.id,
      attemptId: task.attempt.id,
      status: "completed",
      result: "Findings written",
    });
    app.agents.get("captain")!.model = "other-model";
    app.catalog[1]!.models![0]!.id = "new-default";
    await app.restart();
    const resumed = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(resumed.team.tasks[2].attempt.agentId, member.agentId);
    assert.equal(resumed.team.members[1].resolvedConfig.provider, "claude/sonnet");
    assert.equal(app.creations.length, 2);
    assert.equal(app.prompts.filter((prompt) => prompt.agentId === member.agentId).length, 3);
    assert.equal(resumed.team.tasks[2].attemptHistory.length, 1);
  } finally {
    await app.close();
  }
});

test("seed and captain templates expand once and retain their reviewed configuration across retries and reloads", async () => {
  for (const mode of ["seed", "captain"] as const) {
    const app = await host();
    try {
      app.setSettings({
        profiles: [
          {
            id: "research",
            name: "Research team",
            captainInstructions: "Check project setup, clarify the goal, then prepare the spec and tickets before planning execution.",
            mode,
            maxMembers: 2,
            members: plan.members,
            tasks: mode === "seed" ? plan.tasks : [],
          },
        ],
      });
      const staged = await app.call("captain", "team_plan", {
        goal: plan.goal,
        profileId: "research",
      });
      assert.equal(staged.members[0].role, "Read the project");
      assert.equal(staged.tasks.length, mode === "seed" ? 1 : 0);
      assert.equal(staged.profile.id, "research");
      assert.equal(staged.profile.captainInstructions, "Check project setup, clarify the goal, then prepare the spec and tickets before planning execution.");
      app.setSettings({ profiles: [] });
      await app.restart();
      const retried = await app.call("captain", "team_plan", {
        goal: "Retry",
        profileId: "research",
      });
      const { recovery, ...recoveredPlan } = retried;
      assert.deepEqual(recoveredPlan, staged);
      assert.equal(recovery.status, "ready");
      let complete = staged;
      if (mode === "captain") {
        await assert.rejects(
          app.rpc("team.approve", {
            agentId: "captain",
            version: staged.version,
          }),
          /tasks/i
        );
        complete = await app.call("captain", "team_plan", {
          goal: plan.goal,
          tasks: plan.tasks,
          expectedVersion: staged.version,
        });
      }
      const { team } = await app.rpc("team.approve", {
        agentId: "captain",
        version: complete.version,
      });
      assert.equal(team.profile.mode, mode);
      assert.equal(team.tasks.length, 1);
      assert.equal(app.creations.length, 1);
      assert.equal(
        (await app.rpc("team.get", { agentId: "captain" })).team.profile.name,
        "Research team"
      );
    } finally {
      await app.close();
    }
  }
});

test("approval reports member configuration errors in the plan and starts no partial team", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [
        ...plan.members,
        {
          id: "invalid",
          name: "Invalid",
          role: "Review",
          config: { provider: "claude", model: "missing" },
        },
      ],
    });
    const inspected = await app.rpc("team.get", { agentId: "captain" });
    assert.match(inspected.configurationIssues[0], /members.invalid.config.model/);
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /members.invalid.config.model/
    );
    assert.equal(app.creations.length, 0);
    assert.equal(app.prompts.length, 0);
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.status, "staged");
  } finally {
    await app.close();
  }
});

test("members select owner-configured native policies and approved policies remain frozen", async () => {
  const app = await host();
  try {
    app.setSettings({
      toolPolicies: [
        {
          id: "read-only",
          name: "Read only",
          provider: "codex",
          options: { sandbox_mode: "read-only", web_search: "disabled" },
        },
      ],
    });
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [{ ...plan.members[0], toolPolicyId: "read-only" }],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: staged.version,
    });
    assert.deepEqual(app.creations[0]?.config.options, {
      sandbox_mode: "read-only",
      web_search: "disabled",
    });
    app.setSettings({ toolPolicies: [] });
    await app.restart();
    const repeated = await app.rpc("team.approve", {
      agentId: "captain",
      version: team.version,
    });
    assert.deepEqual(repeated.team.members[0].resolvedConfig.options, {
      sandbox_mode: "read-only",
      web_search: "disabled",
    });
    assert.equal(app.creations.length, 1);
  } finally {
    await app.close();
  }
  for (const policy of [
    {
      id: "restricted",
      name: "Restricted",
      provider: "other-provider",
      options: { deny: ["shell"] },
    },
    {
      id: "restricted",
      name: "Restricted",
      provider: "codex",
      options: { disallowedTools: ["shell"] },
    },
  ]) {
    const app = await host();
    try {
      app.setSettings({ toolPolicies: [policy] });
      const staged = await app.call("captain", "team_plan", {
        ...plan,
        members: [{ ...plan.members[0], toolPolicyId: "restricted" }],
      });
      await assert.rejects(
        app.rpc("team.approve", {
          agentId: "captain",
          version: staged.version,
        }),
        /toolPolicyId.*unsupported/i
      );
      assert.equal(app.creations.length, 0);
    } finally {
      await app.close();
    }
  }
});

test("a native model change blocks later assignments and the panel names the changed configuration", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      tasks: [
        ...plan.tasks,
        {
          id: "later",
          title: "Later",
          description: "Follow up",
          dependencies: ["overview"],
        },
      ],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: staged.version,
    });
    const member = team.members[0];
    const task = team.tasks[0];
    app.agents.get(member.agentId)!.status = "running";
    await app.call(member.agentId, "team_update", {
      taskId: task.id,
      attemptId: task.attempt.id,
      status: "in_progress",
    });
    await app.call(member.agentId, "team_update", {
      taskId: task.id,
      attemptId: task.attempt.id,
      status: "completed",
      result: "Done",
    });
    app.agents.get(member.agentId)!.model = "different";
    app.agents.get(member.agentId)!.status = "idle";
    const inspected = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(inspected.team.tasks[1].status, "pending");
    assert.match(inspected.nativeMembers[0].error, /configuration.*changed/i);
    assert.equal(inspected.nativeMembers[0].model, "different");
    assert.equal(app.prompts.length, 1);
  } finally {
    await app.close();
  }
});

test("the captain and panel discover configured templates and the selected default supplies role planning", async () => {
  const app = await host();
  try {
    app.setSettings({
      defaultProfileId: "research",
      profiles: [
        {
          id: "research",
          name: "Research",
          mode: "captain",
          captainInstructions: "Read the configured workflow before creating the team plan.",
          members: plan.members,
        },
      ],
    });
    const available = await app.rpc("team.configuration", {});
    assert.equal(available.defaultProfileId, "research");
    assert.equal(available.profiles[0].members[0].role, "Read the project");
    assert.equal(available.profiles[0].captainInstructions, "Read the configured workflow before creating the team plan.");
    const advertised = await app.call("captain", "team_profiles", {});
    assert.equal(advertised.profiles[0].id, "research");
    assert.equal(advertised.profiles[0].captainInstructions, available.profiles[0].captainInstructions);
    const staged = await app.call("captain", "team_plan", {
      goal: "Use default roles",
    });
    assert.equal(staged.profile.id, "research");
    assert.equal(staged.profile.captainInstructions, available.profiles[0].captainInstructions);
    assert.equal(staged.tasks.length, 0);
  } finally {
    await app.close();
  }
});

test("template limits and task references reject a creation atomically without expanding a partial team", async () => {
  for (const profile of [
    {
      id: "invalid",
      name: "Invalid",
      mode: "seed",
      maxMembers: 1,
      members: [...plan.members, { id: "extra", name: "Extra", role: "Extra" }],
      tasks: plan.tasks,
    },
    {
      id: "invalid",
      name: "Invalid",
      mode: "seed",
      members: plan.members,
      tasks: [{ ...plan.tasks[0], memberId: "missing" }],
    },
    {
      id: "invalid",
      name: "Invalid",
      mode: "seed",
      members: plan.members,
      tasks: [{ ...plan.tasks[0], dependencies: ["overview"] }],
    },
    {
      id: "invalid",
      name: "Invalid",
      mode: "captain",
      members: plan.members,
      tasks: plan.tasks,
    },
  ]) {
    const app = await host();
    try {
      app.setSettings({ profiles: [profile] });
      await assert.rejects(
        app.call("captain", "team_plan", {
          goal: plan.goal,
          profileId: "invalid",
        }),
        /members|member|cycle|roles/i
      );
      assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
      assert.equal(app.creations.length, 0);
    } finally {
      await app.close();
    }
  }
});

test("an explicit invalid thinking setting cannot be silently replaced with a provider default", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [
        {
          ...plan.members[0],
          config: {
            provider: "claude",
            model: "sonnet",
            thinkingOptionId: "high",
          },
        },
      ],
    });
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /researcher.config.thinkingOptionId/
    );
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("only a captain template may stage roles without a task plan", async () => {
  const app = await host();
  try {
    await assert.rejects(
      app.call("captain", "team_plan", {
        goal: plan.goal,
        members: plan.members,
      }),
      /tasks/i
    );
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
  } finally {
    await app.close();
  }
});

test("provider-native policy validation rejects unknown OpenCode permissions before approval", async () => {
  const app = await host();
  try {
    app.catalog.push({
      provider: "opencode",
      status: "ready",
      enabled: true,
      defaultModeId: "default",
      modes: [{ id: "default", label: "Default" }],
      models: [{ provider: "opencode", id: "model", label: "Model", isDefault: true }],
    });
    app.setSettings({
      toolPolicies: [
        {
          id: "bad-permission",
          name: "Bad permission",
          provider: "opencode",
          options: { permission: { nonexistent: "deny" } },
        },
      ],
    });
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [
        {
          ...plan.members[0],
          config: { provider: "opencode" },
          toolPolicyId: "bad-permission",
        },
      ],
    });
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /Unsupported native policy options/i
    );
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("a native tool policy cannot remove the member's coordination tools", async () => {
  const app = await host();
  try {
    app.setSettings({
      toolPolicies: [
        {
          id: "no-mcp",
          name: "No MCP",
          provider: "claude",
          options: { disallowedTools: ["mcp__*"] },
        },
      ],
    });
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      members: [
        {
          ...plan.members[0],
          config: { provider: "claude" },
          toolPolicyId: "no-mcp",
        },
      ],
    });
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /coordination/i
    );
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("captain operations use the latest team after a discarded draft and preserve revised quality plans", async () => {
  const app = await host();
  try {
    const discarded = await app.call("captain", "team_plan", plan);
    await app.rpc("team.discard", { agentId: "captain", version: discarded.version });
    app.user("captain", "Create a new team: Document the startup flow");
    const next = await app.call("captain", "team_plan", {
      ...plan,
      tasks: [implementationTask],
    });
    await app.rpc("team.return", {
      agentId: "captain",
      version: next.version,
      requirements: "Include the startup example",
    });
    const revised = await app.call("captain", "team_plan", {
      ...plan,
      tasks: [implementationTask],
      expectedVersion: next.version,
    });
    assert.notEqual(revised.id, discarded.id);
    assert.equal(revised.id, next.id);
    assert.equal(revised.revisions[0].tasks[0].objective, implementationTask.objective);
    assert.equal(revised.tasks[0].contractVersion, 1);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: revised.version,
    });
    const task = team.tasks[0];
    const extended = await app.call("captain", "team_extend", {
      expectedVersion: team.version,
      tasks: [
        {
          ...plan.tasks[0],
          id: "followup",
          title: "Summarize the startup example",
          dependencies: [task.id],
        },
      ],
    });
    assert.equal(extended.id, next.id);
    assert.equal(extended.tasks.length, 2);
    const revision = {
      taskId: task.id,
      expectedContractVersion: 1,
      reason: "The startup example belongs in examples/",
      contract: {
        objective: implementationTask.objective,
        acceptance: implementationTask.acceptance,
        inScope: ["docs/", "examples/"],
        verify: implementationTask.verify,
      },
    };
    assert.equal((await app.call("captain", "team_revise", revision)).contractVersion, 2);
    app.setGuidanceResult("continued");
    const guided = await app.rpc("team.guide", {
      agentId: "captain",
      taskId: task.id,
      attemptId: task.attempt.id,
      text: "Include the documented startup example",
    });
    assert.equal(guided.team.id, next.id);
    assert.equal(guided.team.tasks[0].guidance.status, "continued");
    await app.restart();
    assert.equal((await app.call("captain", "team_status", {})).team.id, next.id);
    assert.equal((await app.call(task.attempt.agentId, "team_status", {})).team.id, next.id);
    const recovered = await app.call(task.attempt.agentId, "team_claim", {});
    assert.notEqual(recovered.attempt.id, task.attempt.id);
    assert.equal(recovered.attemptHistory.at(-1).id, task.attempt.id);
    assert.equal(recovered.contractVersion, 2);
    await assert.rejects(
      app.call(
        task.attempt.agentId,
        "team_revise",
        {
          ...revision,
          expectedContractVersion: 2,
        },
        "captain"
      ),
      /captain/i
    );
  } finally {
    await app.close();
  }
});

test("quality task plans require explicit contracts while work stays compatible", async () => {
  const app = await host();
  try {
    const implementation = {
      ...plan.tasks[0],
      kind: "implementation",
      objective: "Explain the entrypoint",
      acceptance: ["The entrypoint is documented"],
      inScope: ["docs/"],
      verify: ["npm test"],
    };
    for (const field of ["objective", "acceptance", "inScope", "verify"] as const) {
      const invalid = { ...implementation };
      delete (invalid as any)[field];
      await assert.rejects(
        app.call("captain", "team_plan", { ...plan, tasks: [invalid] }),
        new RegExp(field)
      );
    }
    const staged = await app.call("captain", "team_plan", {
      ...plan,
      tasks: [implementation],
    });
    assert.equal(staged.tasks[0].kind, "implementation");
    assert.deepEqual(staged.tasks[0].acceptance, ["The entrypoint is documented"]);
    await app.restart();
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].objective,
      "Explain the entrypoint"
    );
  } finally {
    await app.close();
  }
});

const implementationTask = {
  ...plan.tasks[0],
  kind: "implementation",
  objective: "Explain the entrypoint",
  acceptance: ["The entrypoint is documented"],
  inScope: ["docs/"],
  outOfScope: ["docs/private/"],
  verify: ["npm test"],
};
const completionEvidence = {
  contractVersion: 1,
  acceptanceResults: [
    {
      criterion: "The entrypoint is documented",
      status: "passed",
      evidence: "docs/entry.md explains the exported entrypoint",
    },
  ],
  commandsRun: [
    {
      command: "npm test",
      status: "passed",
      exitCode: 0,
      evidence: "1 test passed",
    },
  ],
  findings: [],
  changedPaths: ["docs/entry.md"],
  scopeEvidence: "Compared git diff and git status; the listed path is the task's declared change.",
};

test("quality completion requires complete passing evidence and audits declared paths", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [implementationTask],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const update = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(member, "team_update", { ...update, status: "in_progress" });
    await assert.rejects(
      app.call(member, "team_update", {
        ...update,
        contractVersion: 1,
        status: "completed",
        result: "Done",
      }),
      /evidence|acceptance/i
    );
    assert.match(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].qualityFailure.reason,
      /acceptanceResults/
    );
    const complete = {
      ...update,
      status: "completed",
      result: "Documented entrypoint",
      ...completionEvidence,
    };
    for (const field of [
      "acceptanceResults",
      "commandsRun",
      "findings",
      "changedPaths",
      "scopeEvidence",
    ] as const) {
      const invalid = { ...complete };
      delete (invalid as any)[field];
      await assert.rejects(app.call(member, "team_update", invalid), new RegExp(field));
    }
    for (const changedPath of [
      "src/main.ts",
      "docs/private/key.txt",
      "docs-old/file.md",
      "../escape",
      "/absolute",
      "docs/../secret",
      "docs/.env",
      ".git/config",
    ]) {
      await assert.rejects(
        app.call(member, "team_update", {
          ...complete,
          changedPaths: [changedPath],
        }),
        /scope|path/i
      );
    }
    for (const commandsRun of [
      [],
      [{ ...completionEvidence.commandsRun[0], command: "different command" }],
      [{ ...completionEvidence.commandsRun[0], exitCode: 1 }],
    ]) {
      await assert.rejects(
        app.call(member, "team_update", { ...complete, commandsRun }),
        /command|verify/i
      );
    }
    await assert.rejects(
      app.call(member, "team_update", {
        ...complete,
        acceptanceResults: [
          {
            ...completionEvidence.acceptanceResults[0],
            criterion: "Unrelated criterion",
          },
        ],
      }),
      /acceptance/i
    );
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].status,
      "in_progress"
    );
    const completed = await app.call(member, "team_update", complete);
    assert.equal(completed.status, "completed");
    assert.equal(completed.qualityFailure, undefined);
    assert.equal(completed.scopeAudit.source, "workspace_snapshot");
    assert.equal((await app.call(member, "team_update", complete)).status, "completed");
    await assert.rejects(
      app.call(member, "team_update", {
        ...complete,
        changedPaths: ["secrets/token"],
      }),
      /terminal|evidence/i
    );
    await app.restart();
    const persisted = (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0];
    assert.deepEqual(persisted.commandsRun, completionEvidence.commandsRun);
    assert.deepEqual(persisted.changedPaths, ["docs/entry.md"]);
  } finally {
    await app.close();
  }
});

test("requirements verdicts retain findings and never unlock dependencies without pass", async () => {
  for (const verdict of ["needs_revision", "reject"] as const) {
    const app = await host();
    try {
      await app.call("captain", "team_plan", {
        ...plan,
        tasks: [
          { ...implementationTask, kind: "requirements", id: "requirements" },
          { ...plan.tasks[0], dependencies: ["requirements"] },
        ],
      });
      const { team } = await app.rpc("team.approve", {
        agentId: "captain",
        version: 1,
      });
      const task = team.tasks[0];
      const member = task.attempt.agentId;
      const input = {
        taskId: task.id,
        attemptId: task.attempt.id,
        contractVersion: 1,
      };
      await app.call(member, "team_update", {
        ...input,
        status: "in_progress",
      });
      await assert.rejects(
        app.call(member, "team_update", {
          ...input,
          ...completionEvidence,
          status: "completed",
          result: "Ready",
        }),
        /verdict/
      );
      const findings = [
        {
          id: "REQ-1",
          severity: "high",
          problem: "Entrypoint is ambiguous",
          requiredFix: "Name the exported entrypoint",
        },
      ];
      await assert.rejects(
        app.call(member, "team_update", {
          ...input,
          ...completionEvidence,
          verdict,
          findings,
          status: "completed",
          result: "Needs clarification",
        }),
        /failed|verdict/
      );
      await assert.rejects(
        app.call(member, "team_update", {
          ...input,
          status: "failed",
          result: "Needs clarification",
          verdict,
        }),
        /finding/
      );
      const failed = await app.call(member, "team_update", {
        ...input,
        status: "failed",
        result: "Needs clarification",
        verdict,
        findings,
      });
      assert.equal(failed.status, "failed");
      assert.deepEqual(failed.findings, findings);
      const snapshot = await app.rpc("team.get", { agentId: "captain" });
      assert.equal(snapshot.team.tasks[1].status, "pending");
      assert.equal(snapshot.team.tasks[0].verdict, verdict);
    } finally {
      await app.close();
    }
  }
});

test("review approval uses the implementation's real author identity and exact target attempt", async () => {
  for (const selfReview of [true, false]) {
    const app = await host();
    try {
      const review = {
        ...implementationTask,
        id: "review",
        kind: "review",
        reviewedTaskId: "overview",
        memberId: selfReview ? "researcher" : "reviewer",
        dependencies: ["overview"],
      };
      await app.call("captain", "team_plan", {
        ...plan,
        members: [
          ...plan.members,
          { id: "reviewer", name: "Researcher", role: "Read the project" },
        ],
        tasks: [implementationTask, review],
      });
      const { team } = await app.rpc("team.approve", {
        agentId: "captain",
        version: 1,
      });
      const source = team.tasks[0];
      const author = source.attempt.agentId;
      const input = { taskId: source.id, attemptId: source.attempt.id };
      await app.call(author, "team_update", {
        ...input,
        status: "in_progress",
      });
      await app.call(author, "team_update", {
        ...input,
        ...completionEvidence,
        status: "completed",
        result: "Documented entrypoint",
      });
      const current = (await app.rpc("team.get", { agentId: "captain" })).team;
      const reviewTask = current.tasks[1];
      const reviewer = reviewTask.attempt.agentId;
      const reviewInput = {
        taskId: reviewTask.id,
        attemptId: reviewTask.attempt.id,
      };
      await app.call(reviewer, "team_update", {
        ...reviewInput,
        status: "in_progress",
      });
      const completion = {
        ...reviewInput,
        ...completionEvidence,
        status: "completed",
        verdict: "pass",
        result: "Reviewed implementation",
        changedPaths: [],
        reviewedAttemptId: source.attempt.id,
      };
      if (selfReview) {
        await assert.rejects(
          app.call(reviewer, "team_update", completion),
          /independent|author|own/i
        );
        assert.equal(
          (await app.rpc("team.get", { agentId: "captain" })).team.tasks[1].status,
          "in_progress"
        );
      } else {
        await assert.rejects(
          app.call(reviewer, "team_update", {
            ...completion,
            reviewedAttemptId: "outdated-attempt",
          }),
          /reviewed.*attempt|stale/i
        );
        const passed = await app.call(reviewer, "team_update", completion);
        assert.equal(passed.verdict, "pass");
        const final = (await app.rpc("team.get", { agentId: "captain" })).team;
        assert.deepEqual(final.tasks[0].authorAgentIds, [author]);
        assert.equal(final.tasks[0].frozenByReviews[0].reviewerAgentId, reviewer);
        assert.equal(final.tasks[0].frozenByReviews[0].taskId, "review");
        await assert.rejects(
          app.call("captain", "team_revise", {
            taskId: "overview",
            expectedContractVersion: 1,
            reason: "Expand scope after review",
            contract: {
              objective: implementationTask.objective,
              acceptance: implementationTask.acceptance,
              inScope: ["docs/", "examples/"],
              verify: implementationTask.verify,
            },
          }),
          /frozen/
        );
      }
    } finally {
      await app.close();
    }
  }
});

test("only the captain can revise a live contract with a reason and stale evidence cannot complete it", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [implementationTask],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const input = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    const contract = {
      objective: implementationTask.objective,
      acceptance: implementationTask.acceptance,
      inScope: ["docs/", "examples/"],
      outOfScope: implementationTask.outOfScope,
      verify: implementationTask.verify,
    };
    const revision = {
      taskId: task.id,
      expectedContractVersion: 1,
      reason: "The example belongs in examples/",
      contract,
    };
    await assert.rejects(app.call(member, "team_revise", revision, "captain"), /captain/);
    await assert.rejects(
      app.call("captain", "team_revise", { ...revision, reason: " " }),
      /reason/
    );
    const revised = await app.call("captain", "team_revise", revision);
    assert.equal(revised.contractVersion, 2);
    assert.deepEqual(revised.contractRevisions[0].before.inScope, ["docs/"]);
    assert.deepEqual(revised.contractRevisions[0].after.inScope, ["docs/", "examples/"]);
    assert.equal(revised.contractRevisions[0].reason, revision.reason);
    assert.equal(revised.contractRevisions[0].agentId, "captain");
    await assert.rejects(app.call("captain", "team_revise", revision), /stale|version/i);
    await assert.rejects(
      app.call(member, "team_update", {
        ...input,
        ...completionEvidence,
        contractVersion: 1,
        status: "completed",
        result: "Done",
      }),
      /contract.*version|stale/i
    );
    await app.call(member, "team_update", { ...input, status: "in_progress", contractVersion: 2 });
    const completed = await app.call(member, "team_update", {
      ...input,
      ...completionEvidence,
      contractVersion: 2,
      changedPaths: ["examples/start.ts"],
      status: "completed",
      result: "Documented with example",
    });
    assert.equal(completed.status, "completed");
    await assert.rejects(
      app.call("captain", "team_revise", {
        ...revision,
        expectedContractVersion: 2,
      }),
      /terminal/i
    );
    await app.restart();
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].contractRevisions.length,
      1
    );
  } finally {
    await app.close();
  }
});

test("ordinary plan edits cannot bypass quality contract revision history", async () => {
  const app = await host();
  try {
    const pending = {
      ...implementationTask,
      id: "document",
      dependencies: ["overview"],
    };
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [plan.tasks[0], pending],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await assert.rejects(
      app.call("captain", "team_extend", {
        expectedVersion: 1,
        edits: [{ ...pending, inScope: ["anywhere/"] }],
      }),
      /revise|contract/
    );
    await app.call("captain", "team_revise", {
      taskId: pending.id,
      expectedContractVersion: 1,
      reason: "The example is part of the documentation",
      contract: {
        objective: pending.objective,
        acceptance: pending.acceptance,
        inScope: ["docs/", "examples/"],
        outOfScope: pending.outOfScope,
        verify: pending.verify,
      },
    });
    const updated = await app.call("captain", "team_extend", {
      expectedVersion: 2,
      edits: [
        {
          ...pending,
          title: "Document the entrypoint and example",
          inScope: ["docs/", "examples/"],
        },
      ],
    });
    assert.equal(updated.tasks[1].contractVersion, 2);
    assert.equal(updated.tasks[1].contractRevisions.length, 1);
    assert.equal(updated.tasks[1].title, "Document the entrypoint and example");
  } finally {
    await app.close();
  }
});

test("review and repair contracts name a valid implementation through their dependency chain", async () => {
  const app = await host();
  try {
    const review = {
      ...implementationTask,
      id: "review",
      kind: "review",
      dependencies: ["overview"],
    };
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [implementationTask, review],
      }),
      /reviewedTaskId/
    );
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [implementationTask, { ...review, reviewedTaskId: "missing" }],
      }),
      /target|reviewed/i
    );
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [implementationTask, { ...review, reviewedTaskId: "overview", dependencies: [] }],
      }),
      /depend/
    );
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [plan.tasks[0], { ...review, reviewedTaskId: "overview" }],
      }),
      /implementation|target/
    );
    const repair = {
      ...implementationTask,
      id: "repair",
      kind: "repair",
      dependencies: ["overview"],
    };
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [implementationTask, repair],
      }),
      /sourceTaskId/
    );
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        tasks: [implementationTask, { ...repair, sourceTaskId: "overview" }],
      }),
      /sourceFindingIds/
    );
    const valid = await app.call("captain", "team_plan", {
      ...plan,
      tasks: [
        implementationTask,
        { ...repair, sourceTaskId: "overview", sourceFindingIds: ["DOC-1"] },
        { ...review, reviewedTaskId: "repair", dependencies: ["repair"] },
      ],
    });
    assert.equal(valid.tasks[2].reviewedTaskId, "repair");
  } finally {
    await app.close();
  }
});

test("a failed durable review write cannot publish pass, freeze contracts or unlock downstream work", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          reviewedTaskId: "overview",
          dependencies: ["overview"],
          memberId: "reviewer",
        },
        { ...plan.tasks[0], id: "integrate", dependencies: ["review"] },
      ],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const source = team.tasks[0];
    const author = source.attempt.agentId;
    const sourceInput = { taskId: source.id, attemptId: source.attempt.id };
    await app.call(author, "team_update", {
      ...sourceInput,
      status: "in_progress",
    });
    await app.call(author, "team_update", {
      ...sourceInput,
      ...completionEvidence,
      status: "completed",
      result: "Documented",
    });
    const review = (await app.rpc("team.get", { agentId: "captain" })).team.tasks[1];
    const reviewer = review.attempt.agentId;
    const input = { taskId: review.id, attemptId: review.attempt.id };
    await app.call(reviewer, "team_update", {
      ...input,
      status: "in_progress",
    });
    const completion = {
      ...input,
      ...completionEvidence,
      verdict: "pass",
      reviewedAttemptId: source.attempt.id,
      changedPaths: [],
      status: "completed",
      result: "Reviewed",
    };
    await chmod(store, 0o500);
    await assert.rejects(app.call(reviewer, "team_update", completion), /EACCES|permission/i);
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[0].frozenByReviews, undefined);
    assert.equal(current.tasks[1].status, "in_progress");
    assert.equal(current.tasks[1].verdict, undefined);
    assert.equal(current.tasks[2].status, "pending");
    await chmod(store, 0o700);
    assert.equal((await app.call(reviewer, "team_update", completion)).verdict, "pass");
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[2].status,
      "claimed"
    );
  } finally {
    await chmod(store, 0o700).catch(() => {});
    await app.close();
  }
});

test("failed verification preserves command evidence without releasing dependent work", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [
        { ...implementationTask, kind: "verification" },
        {
          ...implementationTask,
          kind: "integration",
          id: "integration",
          dependencies: ["overview"],
        },
      ],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const input = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    const commandsRun = [
      {
        command: "npm test",
        status: "failed",
        exitCode: 1,
        evidence: "entrypoint.test.ts:12: expected an exported entrypoint",
      },
    ];
    await assert.rejects(
      app.call(member, "team_update", {
        ...input,
        ...completionEvidence,
        commandsRun,
        status: "completed",
        result: "Tests failed",
      }),
      /failed verification/
    );
    await app.call(member, "team_update", {
      ...input,
      ...completionEvidence,
      commandsRun,
      status: "failed",
      result: "entrypoint.test.ts:12 fails",
    });
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[0].status, "failed");
    assert.deepEqual(current.tasks[0].commandsRun, commandsRun);
    assert.equal(current.tasks[1].status, "pending");
  } finally {
    await app.close();
  }
});

test("a repair retains its source authors for independent review", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "repairer", name: "Repairer", role: "Repair" }],
      tasks: [
        implementationTask,
        {
          ...implementationTask,
          id: "repair",
          kind: "repair",
          memberId: "repairer",
          dependencies: ["overview"],
          sourceTaskId: "overview",
          sourceFindingIds: ["DOC-1"],
        },
        {
          ...implementationTask,
          id: "review",
          kind: "review",
          dependencies: ["repair"],
          reviewedTaskId: "repair",
        },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    for (const taskId of ["overview", "repair"]) {
      const task = (await app.rpc("team.get", { agentId: "captain" })).team.tasks.find(
        (task: any) => task.id === taskId
      );
      const input = { taskId, attemptId: task.attempt.id };
      await app.call(task.attempt.agentId, "team_update", {
        ...input,
        status: "in_progress",
      });
      await app.call(task.attempt.agentId, "team_update", {
        ...input,
        ...completionEvidence,
        status: "completed",
        result: "Documented",
      });
    }
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.notEqual(current.tasks[0].attempt.agentId, current.tasks[1].attempt.agentId);
    const review = current.tasks[2];
    const input = { taskId: review.id, attemptId: review.attempt.id };
    await app.call(review.attempt.agentId, "team_update", {
      ...input,
      status: "in_progress",
    });
    await assert.rejects(
      app.call(review.attempt.agentId, "team_update", {
        ...input,
        ...completionEvidence,
        status: "completed",
        verdict: "pass",
        reviewedAttemptId: current.tasks[1].attempt.id,
        result: "Reviewed repair",
      }),
      /independent|author/
    );
  } finally {
    await app.close();
  }
});

test("captain stages a durable plan without creating members or requesting model work", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", plan);
    assert.equal(staged.status, "staged");
    assert.equal(staged.version, 1);
    assert.equal(staged.captainAgentId, "captain");
    assert.equal(staged.serverId, "daemon-1");
    assert.equal(staged.workspaceId, "workspace-1");
    assert.equal(app.creations.length, 0);
    assert.equal(app.prompts.length, 0);
    const reused = await app.call("captain", "team_plan", plan);
    assert.equal(reused.id, staged.id);
    await app.restart();
    const fetched = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(fetched.team.id, staged.id);
    assert.equal(fetched.team.tasks[0].status, "pending");
  } finally {
    await app.close();
  }
});

test("reviewed approval starts one native member once and preserves the captain's workspace and model", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", plan);
    await assert.rejects(
      app.call("captain", "team_approve", { version: staged.version }),
      /confirm|approval/i
    );
    const input = { agentId: "captain", version: staged.version };
    const [approved] = await Promise.all([
      app.rpc("team.approve", input),
      app.rpc("team.approve", input),
    ]);
    assert.equal(approved.team.status, "running");
    assert.equal(app.creations.length, 1);
    assert.equal(app.prompts.length, 1);
    const creation = app.creations[0]!;
    assert.equal(creation.cwd, app.workspace);
    assert.equal(creation.worktree, undefined);
    assert.equal(creation.parent, "captain");
    assert.deepEqual(creation.config, {
      provider: "codex/gpt-5",
      modeId: "default",
      thinkingOptionId: "high",
      systemPrompt: creation.config.systemPrompt,
    });
    assert.match(creation.config.systemPrompt!, /team_claim.*team_update/s);
    assert.match(app.prompts[0]!.text, /Describe the project/);
    assert.equal(approved.team.tasks[0].status, "claimed");
    assert.ok(approved.team.tasks[0].attempt.id);
    assert.equal(approved.team.members[0].agentId, app.prompts[0]!.agentId);
  } finally {
    await app.close();
  }
});

test("a member completes its claimed attempt explicitly; native turn completion and permission waiting keep it open", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.user("captain", "批准计划");
    const approved = await app.call("captain", "team_approve", { version: 1 });
    const memberId = approved.members[0].agentId;
    const task = await app.call(memberId, "team_claim", {});
    assert.equal(task.status, "claimed");
    const input = { taskId: task.id, attemptId: task.attempt.id };
    await assert.rejects(
      app.call(memberId, "team_update", {
        ...input,
        status: "completed",
        result: "Read README",
      }),
      /in_progress/
    );
    await app.call(memberId, "team_update", {
      ...input,
      status: "in_progress",
    });
    app.agents.get(memberId)!.status = "idle";
    const eventContext = {
      paseo: app.paseo,
      signal: new AbortController().signal,
    };
    await app.hooks.get("agent.turn.after")?.(
      {
        agent: app.agents.get(memberId),
        turnId: "task-turn",
        outcome: { kind: "completed" },
      },
      eventContext
    );
    app.agents.get(memberId)!.pendingPermissions = [
      { id: "permission", provider: "codex", name: "shell", kind: "tool" },
    ];
    let current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[0].status, "in_progress");
    assert.equal(current.nativeMembers[0].pendingPermissions, 1);
    app.agents.get(memberId)!.status = "closed";
    current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[0].status, "in_progress");
    assert.equal(current.team.tasks[0].attempt.id, task.attempt.id);
    assert.equal(current.nativeMembers[0].status, "closed");
    app.agents.get(memberId)!.status = "idle";
    await app.call(memberId, "team_update", {
      ...input,
      status: "completed",
      result: "The repository provides Paseo plugins; checked README.",
    });
    current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.status, "completed");
    assert.equal(
      current.team.tasks[0].result,
      "The repository provides Paseo plugins; checked README."
    );
    await assert.rejects(
      app.call(memberId, "team_update", { ...input, status: "in_progress" }),
      /terminal|completed/
    );
  } finally {
    await app.close();
  }
});

test("native member identity prevents subteams, captain approval, forged owners and stale task updates", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    assert.deepEqual((await app.tools(member)).map((tool) => tool.name).sort(), [
      "team_claim",
      "team_send",
      "team_status",
      "team_update",
    ]);
    await assert.rejects(app.call(member, "team_plan", plan, "captain"), /member|captain/);
    await assert.rejects(app.call(member, "team_approve", { version: 1 }, "captain"), /captain/);
    await assert.rejects(
      app.call(member, "team_plan", { ...plan, captainAgentId: "captain" }, "captain"),
      /captainAgentId/
    );
    const task = team.tasks[0];
    await assert.rejects(
      app.call("outsider", "team_update", {
        taskId: task.id,
        attemptId: task.attempt.id,
        status: "in_progress",
      }),
      /member/
    );
    await assert.rejects(
      app.call(member, "team_update", {
        taskId: task.id,
        attemptId: "old-attempt",
        status: "in_progress",
      }),
      /stale/
    );
    assert.equal((await app.call("outsider", "team_status", {})).team, null);
    assert.equal((await app.call("captain", "team_status", {})).team.tasks[0].status, "claimed");
  } finally {
    await app.close();
  }
});

test("plan edits validate references and cycles atomically, and approval is bound to the reviewed version", async () => {
  const app = await host();
  try {
    const original = await app.call("captain", "team_plan", plan);
    for (const invalid of [
      { ...plan, tasks: [{ ...plan.tasks[0], dependencies: ["missing"] }] },
      { ...plan, tasks: [{ ...plan.tasks[0], memberId: "missing" }] },
      { ...plan, members: [plan.members[0], plan.members[0]] },
      { ...plan, tasks: [plan.tasks[0], plan.tasks[0]] },
      {
        ...plan,
        tasks: [
          { ...plan.tasks[0], dependencies: ["second"] },
          { ...plan.tasks[0], id: "second", dependencies: ["overview"] },
        ],
      },
      {
        ...plan,
        members: Array.from({ length: 9 }, (_, index) => ({
          ...plan.members[0],
          id: `m${index}`,
        })),
      },
    ]) {
      await assert.rejects(app.call("captain", "team_plan", { ...invalid, expectedVersion: 1 }));
      assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).team, original);
    }
    const changed = await app.call("captain", "team_plan", {
      ...plan,
      goal: "Explain entry points",
      expectedVersion: 1,
    });
    assert.equal(changed.id, original.id);
    assert.equal(changed.version, 2);
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /stale/);
    await assert.rejects(
      app.call("captain", "team_plan", { ...plan, expectedVersion: 1 }),
      /stale/
    );
    assert.equal(app.creations.length, 0);
    app.user("captain", "Do not approve this plan");
    await assert.rejects(app.call("captain", "team_approve", { version: 2 }), /confirmation/);
    app.user("captain", "批准");
    assert.equal((await app.call("captain", "team_approve", { version: 2 })).approvedVersion, 2);
  } finally {
    await app.close();
  }
});

test("failed durable writes never approve or complete a task and do not start model work", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "followup", dependencies: ["overview"] }],
    });
    await chmod(store, 0o500);
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: 1 }),
      /EACCES|permission/i
    );
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.status, "staged");
    assert.equal(app.prompts.length, 0);
    await chmod(store, 0o700);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    const task = await app.call(member, "team_claim", {});
    const input = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    await chmod(store, 0o500);
    await assert.rejects(
      app.call(member, "team_update", {
        ...input,
        status: "completed",
        result: "Done",
      }),
      /EACCES|permission/i
    );
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].status,
      "in_progress"
    );
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[1].status,
      "pending"
    );
    assert.equal(app.prompts.length, 1);
  } finally {
    await chmod(store, 0o700).catch(() => {});
    await app.close();
  }
});

test("an explicit native run failure is visible and cannot unlock a dependent task", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "followup", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    const turnId = team.tasks[0].attempt.execution.turnId;
    const context = { paseo: app.paseo, signal: new AbortController().signal };
    app.agents.get(member)!.status = "running";
    app.agents.get(member)!.activeTurn = {
      turnId: turnId,
      startedAt: "2026-11-05T00:00:00.000Z",
    };
    await app.hooks.get("agent.turn.before")?.(
      { agent: app.agents.get(member), turnId: turnId },
      context
    );
    await app.hooks.get("agent.turn.after")?.(
      {
        agent: app.agents.get(member),
        turnId: turnId,
        outcome: {
          kind: "failed",
          error: { message: "Provider authentication expired" },
        },
      },
      context
    );
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[0].status, "failed");
    assert.equal(current.team.tasks[0].error, "Provider authentication expired");
    assert.equal(current.team.tasks[1].status, "pending");
    assert.equal(app.creations.length, 1);
    assert.equal(app.prompts.filter((prompt) => prompt.agentId === member).length, 1);
  } finally {
    await app.close();
  }
});

test("the captain extends the same completed team and edits only never-started tasks atomically", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    const input = { taskId: "overview", attemptId: team.tasks[0].attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    await app.call(member, "team_update", {
      ...input,
      status: "completed",
      result: "Project overview",
    });
    await assert.rejects(
      app.call(member, "team_extend", { expectedVersion: 1, tasks: [] }, "captain"),
      /captain/
    );
    const extended = await app.call("captain", "team_extend", {
      expectedVersion: 1,
      members: [{ id: "reviewer", name: "Reviewer", role: "Review follow-up" }],
      tasks: [
        { ...plan.tasks[0], id: "followup", dependencies: ["overview"] },
        {
          ...plan.tasks[0],
          id: "review",
          memberId: "reviewer",
          dependencies: ["followup"],
        },
      ],
    });
    assert.equal(extended.id, team.id);
    assert.equal(extended.status, "running");
    assert.equal(extended.version, 2);
    assert.equal(extended.members[0].agentId, member);
    assert.equal(extended.members[1].agentId, null);
    assert.equal(extended.tasks[0].attempt.id, input.attemptId);
    assert.equal(extended.tasks[0].result, "Project overview");
    assert.equal(extended.tasks[1].status, "claimed");
    assert.equal(app.creations.length, 1);
    assert.equal(app.prompts.length, 2);
    for (const invalid of [
      { tasks: [plan.tasks[0]] },
      { edits: [{ ...plan.tasks[0], id: "followup", memberId: "reviewer" }] },
      { edits: [{ ...plan.tasks[0], id: "review", dependencies: ["review"] }] },
      { tasks: [{ ...plan.tasks[0], id: "extra", dependencies: ["missing"] }] },
      {
        members: Array.from({ length: 7 }, (_, index) => ({
          ...plan.members[0],
          id: `extra-${index}`,
        })),
      },
    ]) {
      await assert.rejects(app.call("captain", "team_extend", { expectedVersion: 2, ...invalid }));
      assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).team, extended);
    }
    const edited = await app.call("captain", "team_extend", {
      expectedVersion: 2,
      edits: [
        {
          ...plan.tasks[0],
          id: "review",
          memberId: "reviewer",
          title: "Review the evidence",
          dependencies: ["followup"],
        },
      ],
    });
    assert.equal(edited.tasks[2].title, "Review the evidence");
    assert.equal(edited.tasks[2].status, "pending");
    await assert.rejects(
      app.call("captain", "team_extend", { expectedVersion: 2, tasks: [] }),
      /stale/
    );
  } finally {
    await app.close();
  }
});

test("native member launch errors are shown as failed task results and approval does not report success", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.failCreation("Provider unavailable");
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: 1 }),
      /Provider unavailable/
    );
    assert.equal(app.peerMessages.length, 1, "launch failure must notify without a status query");
    assert.equal(app.peerMessages[0].options.sourceNotification, "errored");
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[0].status, "failed");
    assert.equal(current.team.tasks[0].error, "Provider unavailable");
    assert.equal(app.prompts.length, 0);
  } finally {
    await app.close();
  }
});

test("the panel reports disabled native Paseo tools and approval cannot launch a member without task tools", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.setNativeTools(false);
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.nativeToolsEnabled, false);
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: 1 }),
      /Paseo tools/
    );
    assert.equal(app.creations.length, 0);
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.status, "staged");
  } finally {
    await app.close();
  }
});

test("guidance failures retain the task attempt and can be retried through the public RPC", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", plan);
    const approved = await app.rpc("team.approve", { agentId: "captain", version: staged.version });
    const attempt = approved.team.tasks[0].attempt;
    const guided = await app.rpc("team.guide", {
      agentId: "captain",
      taskId: "overview",
      attemptId: attempt.id,
      text: "Check the public API",
      messageId: "guide-1",
    });
    assert.equal(guided.team.tasks[0].attempt.id, attempt.id);
    assert.equal(guided.team.tasks[0].status, "claimed");
    assert.equal(guided.team.tasks[0].guidance.status, "refused");
    assert.match(guided.team.tasks[0].guidance.reason, /tool still running/);
    app.setGuidanceResult("continued");
    const retried = await app.rpc("team.guide", {
      agentId: "captain",
      taskId: "overview",
      attemptId: attempt.id,
      text: "Check the public API",
      messageId: "guide-1",
    });
    assert.equal(retried.team.tasks[0].attempt.id, attempt.id);
    assert.equal(retried.team.tasks[0].guidance.status, "continued");
    assert.equal(retried.team.tasks[0].attempt.execution.runId, "continued-run");
  } finally {
    await app.close();
  }
});

test("native team guidance checks membership and attempt identity and keeps a canceled turn's task open", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: staged.version });
    const attempt = team.tasks[0].attempt;
    const input = {
      taskId: "overview",
      attemptId: attempt.id,
      text: "Continue the same task",
      messageId: "guide-tool",
    };
    await assert.rejects(
      app.rpc("team.guide", { agentId: "outsider", ...input }),
      /your running team/
    );
    await assert.rejects(
      app.call("captain", "team_guide", { ...input, attemptId: "stale" }),
      /current task attempt/
    );
    app.setGuidanceResult("continued");
    const guided = await app.call("captain", "team_guide", input);
    const agent = app.agents.get(attempt.agentId)!;
    await app.hooks.get("agent.turn.after")!(
      { agent, turnId: "turn-1", outcome: { kind: "canceled" } },
      { paseo: app.paseo }
    );
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.tasks[0].attempt.id, attempt.id);
    assert.equal(snapshot.team.tasks[0].status, "claimed");
    assert.equal(snapshot.team.tasks[0].guidance.id, "guide-tool");
    assert.equal(guided.tasks[0].attempt.execution.runId, "continued-run");
  } finally {
    await app.close();
  }
});

test("dispatch captures its assignment message and human turn hooks cannot take over the attempt", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.takeOverAfterSend();
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const attempt = team.tasks[0].attempt;
    assert.equal(attempt.execution.runId, "assigned-run");
    const native = app.agents.get(attempt.agentId)!;
    const context = { paseo: app.paseo };
    await app.hooks.get("agent.turn.before")!({ agent: native, turnId: "human-turn" }, context);
    await app.hooks.get("agent.turn.after")!(
      {
        agent: native,
        turnId: "human-turn",
        outcome: { kind: "failed", error: { message: "human failed" } },
      },
      context
    );
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.tasks[0].status, "claimed");
    assert.equal(snapshot.team.tasks[0].attempt.execution.runId, "assigned-run");
    assert.notEqual(snapshot.team.tasks[0].attempt.turnId, "human-turn");
  } finally {
    await app.close();
  }
});

test("continued guidance ignores the old turn's late failure and releases dependencies when the replacement ends", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "followup", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const attempt = team.tasks[0].attempt;
    const native = app.agents.get(attempt.agentId)!;
    const context = { paseo: app.paseo };
    native.status = "running";
    native.activeTurn = { turnId: "turn-1", startedAt: "2026-11-05T00:00:00.000Z" };
    await app.hooks.get("agent.turn.before")!({ agent: native, turnId: "turn-1" }, context);
    await app.call(attempt.agentId, "team_update", {
      taskId: "overview",
      attemptId: attempt.id,
      status: "in_progress",
    });
    await app.hooks.get("agent.turn.after")!(
      { agent: native, turnId: "turn-1", outcome: { kind: "canceled" } },
      context
    );
    app.setGuidanceResult("continued");
    const guided = await app.rpc("team.guide", {
      agentId: "captain",
      taskId: "overview",
      attemptId: attempt.id,
      text: "Continue with the public API",
      messageId: "continue-then-complete",
    });
    assert.equal(guided.team.tasks[0].attempt.turnId, "turn-2");
    assert.equal(guided.team.tasks[0].attempt.turnEnded, false);
    native.activeTurn = { turnId: "turn-2", startedAt: "2026-11-05T00:01:00.000Z" };
    await app.hooks.get("agent.turn.after")!(
      {
        agent: native,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: "late failure" } },
      },
      context
    );
    await app.call(attempt.agentId, "team_update", {
      taskId: "overview",
      attemptId: attempt.id,
      status: "completed",
      result: "Documented the API",
    });
    assert.equal(app.prompts.length, 1);
    native.status = "idle";
    native.activeTurn = null;
    await app.hooks.get("agent.turn.after")!(
      { agent: native, turnId: "turn-2", outcome: { kind: "completed" } },
      context
    );
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.tasks[0].attempt.id, attempt.id);
    assert.equal(snapshot.team.tasks[0].status, "completed");
    assert.equal(snapshot.team.tasks[1].status, "claimed");
    assert.equal(snapshot.team.tasks[1].attempt.agentId, attempt.agentId);
    assert.equal(app.prompts.length, 2);
  } finally {
    await app.close();
  }
});

test("parallel approval atomically assigns dedicated ready work before shared work and leaves unused members unstarted", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [
        ...plan.members,
        { id: "writer", name: "Writer", role: "Write" },
        { id: "reviewer", name: "Reviewer", role: "Review" },
      ],
      tasks: [
        { ...plan.tasks[0], id: "shared", memberId: undefined },
        plan.tasks[0],
        {
          ...plan.tasks[0],
          id: "review",
          memberId: "reviewer",
          dependencies: ["overview", "shared"],
        },
      ],
    });
    await Promise.all(
      Array.from({ length: 4 }, () => app.rpc("team.approve", { agentId: "captain", version: 1 }))
    );
    const { team } = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(team.tasks[0].attempt.memberId, "writer");
    assert.equal(team.tasks[1].attempt.memberId, "researcher");
    assert.equal(team.tasks[2].status, "pending");
    assert.equal(team.members[2].agentId, null);
    assert.equal(app.creations.length, 2);
    assert.equal(app.prompts.length, 2);
    const claims = await Promise.all(
      Array.from({ length: 4 }, () => app.call(team.members[0].agentId, "team_claim", {}))
    );
    assert.equal(new Set(claims.map((task) => task.attempt.id)).size, 1);
  } finally {
    await app.close();
  }
});

test("a completed dependency unlocks work while its member waits for the native turn to finish before reusing its session", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "followup", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    const firstTurn = team.tasks[0].attempt.execution.turnId;
    const native = app.agents.get(member)!;
    const context = { paseo: app.paseo, signal: new AbortController().signal };
    native.status = "running";
    native.activeTurn = {
      turnId: firstTurn,
      startedAt: "2026-11-05T00:00:00.000Z",
    };
    await app.hooks.get("agent.turn.before")?.({ agent: native, turnId: firstTurn }, context);
    const input = { taskId: "overview", attemptId: team.tasks[0].attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    await app.call(member, "team_update", {
      ...input,
      status: "completed",
      result: "README summarized",
    });
    assert.equal(app.prompts.length, 1, "a tool report must not interrupt its own turn");
    const end = {
      agent: native,
      turnId: firstTurn,
      outcome: { kind: "completed" },
    };
    await app.hooks.get("agent.turn.after")?.(end, context);
    assert.equal(app.prompts.length, 1, "an early hook cannot override a still active native turn");
    native.status = "idle";
    native.activeTurn = null;
    await Promise.all(
      Array.from({ length: 3 }, () => app.hooks.get("agent.turn.after")?.(end, context))
    );
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[1].status, "claimed");
    const secondTurn = current.team.tasks[1].attempt.execution.turnId;
    assert.equal(current.team.tasks[1].attempt.agentId, member);
    assert.notEqual(current.team.tasks[1].attempt.id, input.attemptId);
    assert.equal(app.creations.length, 1);
    assert.equal(app.prompts.length, 2);
    native.status = "running";
    native.activeTurn = {
      turnId: secondTurn,
      startedAt: "2026-11-05T00:01:00.000Z",
    };
    await app.hooks.get("agent.turn.before")?.({ agent: native, turnId: secondTurn }, context);
    await app.hooks.get("agent.turn.before")?.({ agent: native, turnId: firstTurn }, context);
    await app.hooks.get("agent.turn.after")?.(
      {
        ...end,
        outcome: { kind: "failed", error: { message: "late old failure" } },
      },
      context
    );
    const final = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(final.team.tasks[1].status, "claimed");
    assert.equal(final.team.tasks[1].attempt.turnId, secondTurn);
  } finally {
    await app.close();
  }
});

test("one unavailable member does not prevent another member from completing and continuing ready work", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "writer", name: "Writer", role: "Write" }],
      tasks: [
        ...plan.tasks,
        { ...plan.tasks[0], id: "write", memberId: "writer" },
        { ...plan.tasks[0], id: "followup", dependencies: ["overview"] },
      ],
    });
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    app.unavailable.add(team.members[1].agentId);
    const input = { taskId: "overview", attemptId: team.tasks[0].attempt.id };
    await app.call(team.members[0].agentId, "team_update", {
      ...input,
      status: "in_progress",
    });
    await app.call(team.members[0].agentId, "team_update", {
      ...input,
      status: "completed",
      result: "Read complete",
    });
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[2].status, "claimed");
    assert.equal(current.team.tasks[1].status, "claimed");
    assert.equal(current.nativeMembers[1].status, "unavailable");
    assert.equal(app.prompts.length, 3);
  } finally {
    await app.close();
  }
});

test("a claim write failure leaves ready work unclaimed and starts no model turn", async () => {
  const app = await host();
  const directory = join(app.directory, "agent-teams");
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", {
      agentId: "captain",
      version: 1,
    });
    const member = team.members[0].agentId;
    const input = { taskId: "overview", attemptId: team.tasks[0].attempt.id };
    await app.call(member, "team_update", { ...input, status: "in_progress" });
    await app.call(member, "team_update", {
      ...input,
      status: "completed",
      result: "Overview complete",
    });
    app.agents.get(member)!.status = "closed";
    await app.call("captain", "team_extend", {
      expectedVersion: 1,
      tasks: [{ ...plan.tasks[0], id: "followup", dependencies: ["overview"] }],
    });
    await chmod(directory, 0o500);
    app.agents.get(member)!.status = "idle";
    await assert.rejects(app.rpc("team.get", { agentId: "captain" }), /EACCES|permission/i);
    assert.equal(app.prompts.length, 1);
    app.agents.get(member)!.status = "closed";
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.tasks[1].status, "pending");
    assert.equal(current.team.tasks[1].attempt, undefined);
    await chmod(directory, 0o700);
    app.agents.get(member)!.status = "idle";
    const resumed = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(resumed.team.tasks[1].status, "claimed");
    assert.equal(app.prompts.length, 2);
  } finally {
    await chmod(directory, 0o700).catch(() => {});
    await app.close();
  }
});

test("returning a plan waits for human revision requirements and resubmits the same draft before approval", async () => {
  const app = await host();
  try {
    const original = await app.call("captain", "team_plan", plan);
    const returned = await app.rpc("team.return", {
      agentId: "captain",
      version: 1,
    });
    assert.equal(returned.team.status, "revision_requested");
    await assert.rejects(
      app.call("captain", "team_plan", {
        ...plan,
        goal: "Revised",
        expectedVersion: 1,
      }),
      /requirements/i
    );
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: 1 }),
      /revision|review/i
    );
    app.user("captain", "修改要求：只分析启动入口");
    const revised = await app.call("captain", "team_plan", {
      ...plan,
      goal: "Explain startup entry points",
      expectedVersion: 1,
    });
    assert.equal(revised.id, original.id);
    assert.equal(revised.status, "staged");
    assert.equal(revised.version, 2);
    assert.equal(revised.revisions[0].requirements, "只分析启动入口");
    assert.equal(app.creations.length, 0);
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /stale/i);
    await app.rpc("team.approve", { agentId: "captain", version: 2 });
    await app.rpc("team.approve", { agentId: "captain", version: 2 });
    assert.equal(app.creations.length, 1);
  } finally {
    await app.close();
  }
});

test("discarded plans survive restart and late tools, while a later explicit new-team request starts a new draft", async () => {
  const app = await host();
  try {
    const original = await app.call("captain", "team_plan", plan);
    const discarded = await app.rpc("team.discard", {
      agentId: "captain",
      version: 1,
    });
    assert.equal(discarded.team.status, "discarded");
    await app.restart();
    assert.equal((await app.call("captain", "team_plan", plan)).status, "discarded");
    app.user("captain", "How is the project going?");
    assert.equal((await app.call("captain", "team_plan", plan)).id, original.id);
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /discarded/i);
    assert.equal(app.creations.length, 0);
    app.user("captain", "重新创建团队：说明启动入口");
    const next = await app.call("captain", "team_plan", {
      ...plan,
      goal: "Explain startup",
    });
    assert.notEqual(next.id, original.id);
    assert.equal(next.status, "staged");
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.id, next.id);
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /stale/i);
    await app.rpc("team.approve", { agentId: "captain", version: 2 });
    assert.equal(app.creations.length, 1);
  } finally {
    await app.close();
  }
});

test("only a host-attributed human immediate-execution request can automatically approve its plan", async () => {
  const app = await host();
  try {
    app.user("captain", "立即执行团队任务：说明项目");
    const team = await app.call("captain", "team_plan", plan);
    assert.equal(team.status, "running");
    assert.equal(team.approval.purpose, "immediate");
    assert.equal(team.approval.source.kind, "user");
    assert.equal(team.approval.source.text, "立即执行团队任务：说明项目");
    assert.equal(team.approval.source.messageId, "message-1");
    assert.equal(app.creations.length, 1);
  } finally {
    await app.close();
  }
});

test("return persists before stopping and retries the captured planning execution without canceling a later human turn", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const old = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "run-1",
      turnId: "planning",
    };
    app.setExecution(old);
    app.setStopResult("refused", "A tool is still running");
    const gate = app.holdStop();
    const returning = app.rpc("team.return", {
      agentId: "captain",
      version: 1,
    });
    const rejected = assert.rejects(returning, /tool is still running/i);
    await gate.started;
    const pending = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(pending.team.status, "revision_requested");
    assert.equal(pending.team.planningStop.status, "pending");
    app.setExecution({ ...old, runId: "run-2", turnId: "new-human-turn" });
    gate.release();
    await rejected;
    app.user("captain", "修改要求：说明启动入口");
    await assert.rejects(
      app.call("captain", "team_plan", { ...plan, expectedVersion: 1 }),
      /stop/i
    );
    await app.restart();
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.planningStop.reason,
      "A tool is still running"
    );
    app.setStopResult("stopped");
    await app.rpc("team.retry-plan-stop", { agentId: "captain", version: 1 });
    assert.deepEqual(app.stops, [old, old]);
    const revised = await app.call("captain", "team_plan", {
      ...plan,
      expectedVersion: 1,
    });
    assert.equal(revised.status, "staged");
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("model parameters, plugin prompts, unknown origins and same-turn confirmations cannot authorize a plan", async () => {
  const app = await host();
  try {
    app.user("captain", "立即执行团队任务：说明项目", {
      kind: "plugin",
      pluginId: "agent-teams",
    });
    const staged = await app.call("captain", "team_plan", plan);
    assert.equal(staged.status, "staged");
    await assert.rejects(app.call("captain", "team_plan", { ...plan, approve: true }), /approve/);
    await assert.rejects(
      app.call("captain", "team_approve", {
        version: 1,
        authorization: "human",
      }),
      /authorization/
    );
    for (const origin of [{ kind: "plugin" as const, pluginId: "other" }, null]) {
      app.user("captain", "批准计划", origin);
      await assert.rejects(app.call("captain", "team_approve", { version: 1 }), /confirmation/i);
      app.user("captain", "放弃计划", origin);
      await assert.rejects(app.call("captain", "team_discard", { version: 1 }), /user request/i);
    }
    app.user("captain", "批准计划");
    app.agents.get("captain")!.activeTurn = {
      turnId: staged.proposal.turnId,
      startedAt: "2026-11-05T00:00:00.000Z",
    };
    await assert.rejects(app.call("captain", "team_approve", { version: 1 }), /confirmation/i);
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("failed draft writes neither publish a return or discard nor stop the captain", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    const original = await app.call("captain", "team_plan", plan);
    app.setExecution({
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "run-1",
      turnId: "planning",
    });
    await chmod(store, 0o500);
    for (const operation of ["team.return", "team.discard"]) {
      await assert.rejects(
        app.rpc(operation, { agentId: "captain", version: 1 }),
        /EACCES|permission/i
      );
      assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).team, original);
    }
    assert.deepEqual(app.stops, []);
  } finally {
    await chmod(store, 0o700).catch(() => {});
    await app.close();
  }
});

test("a natural-language return asks for the user's requirements before accepting a reply as the revision", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.user("captain", "退回计划");
    assert.equal(
      (await app.call("captain", "team_return", { version: 1 })).status,
      "revision_requested"
    );
    await assert.rejects(
      app.call("captain", "team_plan", { ...plan, expectedVersion: 1 }),
      /requirements/i
    );
    app.user("captain", "只分析启动入口");
    const revised = await app.call("captain", "team_plan", {
      ...plan,
      goal: "Explain startup entry points",
      expectedVersion: 1,
    });
    assert.equal(revised.revisions[0].requirements, "只分析启动入口");
    app.user("captain", "放弃计划");
    assert.equal((await app.call("captain", "team_discard", { version: 2 })).status, "discarded");
    await app.hooks.get("agent.turn.after")?.(
      {
        agent: app.agents.get("captain"),
        turnId: "late-planning",
        outcome: { kind: "completed" },
      },
      { paseo: app.paseo }
    );
    assert.equal((await app.call("captain", "team_status", {})).team.status, "discarded");
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

for (const status of ["unknown", "refused", "timed_out", "superseded"]) {
  test(`discard keeps planning blocked when native stop is ${status}`, async () => {
    const app = await host();
    try {
      await app.call("captain", "team_plan", plan);
      app.setExecution({
        agentId: "captain",
        runtimeId: "runtime-1",
        runId: "run-1",
        turnId: "planning",
      });
      app.setStopResult(status, `Stop ${status}`);
      await assert.rejects(
        app.rpc("team.discard", { agentId: "captain", version: 1 }),
        new RegExp(status)
      );
      await app.restart();
      app.user("captain", "重新创建团队：说明启动入口");
      assert.equal((await app.call("captain", "team_plan", plan)).status, "discarded");
      const current = await app.rpc("team.get", { agentId: "captain" });
      assert.equal(current.team.planningStop.status, "failed");
      assert.equal(current.team.planningStop.reason, `Stop ${status}`);
      assert.equal(app.creations.length, 0);
    } finally {
      await app.close();
    }
  });
}

test("invalid returned revisions preserve the last valid draft and its human requirements", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const returned = await app.rpc("team.return", {
      agentId: "captain",
      version: 1,
      requirements: "Explain startup",
    });
    for (const invalid of [
      { ...plan, tasks: [{ ...plan.tasks[0], memberId: "missing" }] },
      { ...plan, tasks: [{ ...plan.tasks[0], dependencies: ["missing"] }] },
      { ...plan, tasks: [{ ...plan.tasks[0], dependencies: ["overview"] }] },
      {
        ...plan,
        members: Array.from({ length: 9 }, (_, index) => ({
          ...plan.members[0],
          id: `m${index}`,
        })),
      },
    ]) {
      await assert.rejects(app.call("captain", "team_plan", { ...invalid, expectedVersion: 1 }));
      assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).team, returned.team);
    }
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

test("a return tool releases its invocation before waiting for the native stop to drain it", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.user("captain", "退回计划");
    const execution = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "run-1",
      turnId: "return-request",
    };
    app.setExecution(execution);
    const gate = app.holdStop();
    const returned = await app.call("captain", "team_return", { version: 1 });
    assert.equal(returned.planningStop.status, "pending");
    assert.equal(returned.planningStop.messageId, "message-1");
    await gate.started;
    const pending = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(pending.team.planningStop.status, "pending");
    gate.release();
    const stopped = await app.rpc("team.retry-plan-stop", {
      agentId: "captain",
      version: 1,
    });
    assert.equal(stopped.team.planningStop.status, "stopped");
    assert.deepEqual(app.stops, [execution]);
  } finally {
    await app.close();
  }
});

test("a host without execution controls keeps the returned draft blocked with an update instruction", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.setExecutionControls(false);
    await assert.rejects(
      app.rpc("team.return", { agentId: "captain", version: 1 }),
      /Update the Paseo host/i
    );
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.status, "revision_requested");
    assert.equal(current.team.planningStop.status, "failed");
    assert.match(current.team.planningStop.reason, /Update the Paseo host/i);
    assert.equal(app.creations.length, 0);
  } finally {
    await app.close();
  }
});

for (const action of ["return", "discard"]) {
  for (const input of ["without a message ID", "before a later human input"]) {
    test(`panel ${action} stops the saved plan version's execution ${input}`, async () => {
      const app = await host();
      try {
        const planning = { agentId: "captain", runtimeId: "runtime-1", runId: "planning-run", turnId: "planning-turn" };
        app.setExecution(planning);
        if (input === "without a message ID") app.omitLatestMessageIdentity("captain");
        const original = await app.call("captain", "team_plan", plan);
        if (input === "before a later human input") {
          app.user("captain", "Explain another part of the project");
          app.setExecution({ ...planning, runId: "human-run", turnId: "human-turn" });
        }
        app.setStopResult("refused", "Planning tools are still running");
        await assert.rejects(app.rpc(`team.${action}`, { agentId: "captain", version: 1 }), /Planning tools/);
        app.setStopResult("stopped");
        const { team } = await app.rpc("team.retry-plan-stop", { agentId: "captain", version: 1 });
        assert.equal(team.id, original.id);
        assert.equal(team.status, action === "return" ? "revision_requested" : "discarded");
        assert.equal(team.planningStop.status, "stopped");
        assert.deepEqual(app.stops, [planning, planning]);
        assert.equal(app.creations.length, 0);
      } finally { await app.close(); }
    });
  }
}

test("a human turn replacing planning during capture is never stopped by the older return request", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const planning = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "run-1",
      turnId: "planning",
    };
    const human = { ...planning, runId: "run-2", turnId: "new-human-turn" };
    app.setExecution(planning);
    app.setCapturedExecution(human);
    const returned = await app.rpc("team.return", {
      agentId: "captain",
      version: 1,
    });
    assert.equal(returned.team.planningStop.messageId, "message-0");
    assert.equal(returned.team.planningStop.status, "stopped");
    assert.deepEqual(app.stops, [planning]);
  } finally {
    await app.close();
  }
});

test("an unknown planning message remains blocked across restart and never falls back to a later human execution", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    app.setExecution({
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "run-1",
      turnId: "planning",
    });
    app.forgetExecution("message-0");
    await assert.rejects(app.rpc("team.discard", { agentId: "captain", version: 1 }), /unknown/i);
    app.user("captain", "重新创建团队：说明启动入口");
    app.setExecution({
      agentId: "captain",
      runtimeId: "runtime-2",
      runId: "run-2",
      turnId: "planning",
    });
    await app.restart();
    await assert.rejects(
      app.rpc("team.retry-plan-stop", { agentId: "captain", version: 1 }),
      /unknown/i
    );
    const current = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(current.team.planningStop.messageId, "message-0");
    assert.equal(current.team.planningStop.status, "failed");
    assert.equal((await app.call("captain", "team_plan", plan)).status, "discarded");
    assert.deepEqual(app.stops, []);
  } finally {
    await app.close();
  }
});

test("guidance cannot continue a member after its approved native model changes", async () => {
  const app = await host();
  try {
    const staged = await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: staged.version });
    const task = team.tasks[0];
    const input = {
      agentId: "captain",
      taskId: task.id,
      attemptId: task.attempt.id,
      messageId: "approved-model-guidance",
      text: "Check the entrypoint",
    };
    app.setGuidanceResult("continued");
    app.agents.get(task.attempt.agentId)!.model = "different";
    await assert.rejects(app.rpc("team.guide", input), /configuration.*changed/i);
    const blocked = (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0];
    assert.deepEqual(blocked.attempt, task.attempt);
    assert.equal(blocked.guidance, undefined);
    app.agents.get(task.attempt.agentId)!.model = "gpt-5";
    const resumed = await app.rpc("team.guide", input);
    assert.equal(resumed.team.tasks[0].guidance.status, "continued");
    assert.equal(resumed.team.tasks[0].attempt.id, task.attempt.id);
  } finally {
    await app.close();
  }
});

test("captain templates defer immediate execution until tasks exist and preserve the original human authorization", async () => {
  const app = await host();
  try {
    app.setSettings({
      profiles: [{ id: "roles", name: "Roles", mode: "captain", members: plan.members }],
    });
    app.user("captain", "Plan and execute now: Explain the entrypoint");
    const roles = await app.call("captain", "team_plan", { goal: plan.goal, profileId: "roles" });
    assert.equal(roles.status, "staged");
    assert.equal(roles.tasks.length, 0);
    assert.equal(app.creations.length, 0);
    await app.restart();
    const running = await app.call("captain", "team_plan", {
      goal: plan.goal,
      tasks: plan.tasks,
      expectedVersion: roles.version,
    });
    assert.equal(running.status, "running");
    assert.equal(running.approval.purpose, "immediate");
    assert.equal(running.approval.source.messageId, roles.executionAuthorization.messageId);
    assert.equal(app.creations.length, 1);
  } finally {
    await app.close();
  }
});

test("a later input or returned draft cannot reuse a captain template's immediate authorization", async () => {
  for (const change of ["later-input", "returned"] as const) {
    const app = await host();
    try {
      app.setSettings({
        profiles: [{ id: "roles", name: "Roles", mode: "captain", members: plan.members }],
      });
      app.user("captain", "Plan and execute now: Explain the entrypoint");
      const roles = await app.call("captain", "team_plan", { goal: plan.goal, profileId: "roles" });
      if (change === "later-input") app.user("captain", "Add a task to read the entrypoint");
      else
        await app.rpc("team.return", {
          agentId: "captain",
          version: roles.version,
          requirements: "Read the entrypoint first",
        });
      const revised = await app.call("captain", "team_plan", {
        goal: plan.goal,
        tasks: plan.tasks,
        expectedVersion: roles.version,
      });
      assert.equal(revised.status, "staged");
      assert.equal(revised.executionAuthorization, undefined);
      assert.equal(app.creations.length, 0);
      await assert.rejects(
        app.call("captain", "team_approve", { version: revised.version }),
        /later user confirmation/
      );
    } finally {
      await app.close();
    }
  }
});

test("seed templates preserve quality contracts and cannot bypass planning or completion gates", async () => {
  const app = await host();
  try {
    const template = {
      id: "quality",
      name: "Quality",
      mode: "seed",
      members: plan.members,
      tasks: [implementationTask],
    };
    app.setSettings({
      profiles: [{ ...template, tasks: [{ ...implementationTask, verify: [] }] }],
    });
    await assert.rejects(
      app.call("captain", "team_plan", { goal: plan.goal, profileId: "quality" }),
      /verify/
    );
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
    app.setSettings({ profiles: [template] });
    const staged = await app.call("captain", "team_plan", {
      goal: plan.goal,
      profileId: "quality",
    });
    assert.deepEqual(staged.tasks[0].verify, ["npm test"]);
    assert.deepEqual(staged.tasks[0].inScope, ["docs/"]);
    await app.restart();
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: staged.version });
    const task = team.tasks[0];
    const update = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(task.attempt.agentId, "team_update", { ...update, status: "in_progress" });
    await assert.rejects(
      app.call(task.attempt.agentId, "team_update", {
        ...update,
        status: "completed",
        result: "Done",
      }),
      /contractVersion|acceptanceResults/
    );
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0].status,
      "in_progress"
    );
  } finally {
    await app.close();
  }
});

async function qualityFlow(app: Awaited<ReturnType<typeof host>>, extra: any[] = []) {
  await app.call("captain", "team_plan", {
    ...plan,
    members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }, { id: "integrator", name: "Integrator", role: "Integrate" }],
    tasks: [implementationTask, {
      ...implementationTask, id: "review", kind: "review", memberId: "reviewer",
      reviewedTaskId: "overview", dependencies: ["overview"]
    }, ...extra]
  });
  await app.rpc("team.approve", { agentId: "captain", version: 1 });
}
async function beginQuality(app: Awaited<ReturnType<typeof host>>, id: string) {
  const task = (await app.rpc("team.get", { agentId: "captain" })).team.tasks.find((item: any) => item.id === id);
  assert.ok(task.attempt, `${id} must be assigned`);
  await app.call(task.attempt.agentId, "team_update", { taskId: id, attemptId: task.attempt.id, status: "in_progress" });
  return task;
}
async function finishQuality(app: Awaited<ReturnType<typeof host>>, task: any, extra = {}) {
  return app.call(task.attempt.agentId, "team_update", {
    ...completionEvidence, taskId: task.id, attemptId: task.attempt.id,
    status: "completed", result: `${task.id} completed`, ...extra
  });
}
const integrationTask = {
  ...implementationTask, id: "integrate", kind: "integration", memberId: "integrator", dependencies: ["review"]
};

test("delivery refuses changed uncommitted content while HEAD and completed history stay unchanged", async () => {
  const app = await host();
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", app.workspace, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", "docs/entry.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    await qualityFlow(app, [integrationTask]);
    const source = await beginQuality(app, "overview");
    await writeFile(join(app.workspace, "docs/entry.md"), "Uncommitted implementation\n");
    await finishQuality(app, source);
    const review = await beginQuality(app, "review");
    await finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] });
    await writeFile(join(app.workspace, "docs/entry.md"), "Changed after review\n");
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(current.tasks[1].status, "completed");
    assert.equal(current.tasks[1].artifactFreshness.status, "stale");
    assert.ok(current.tasks[1].artifactFreshness.changedPaths.includes("docs/entry.md"));
    const integration = await beginQuality(app, "integrate");
    await assert.rejects(finishQuality(app, integration, { changedPaths: [] }), /current|stale|changed/i);
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.delivery.status, "blocked");
  } finally { await app.close(); }
});

test("an integration cannot omit a required verification gate from its dependency list", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [{ ...implementationTask, id: "verify", kind: "verification", memberId: "integrator", dependencies: ["overview"] }, integrationTask]);
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    const verification = await beginQuality(app, "verify");
    await app.call(verification.attempt.agentId, "team_update", {
      taskId: "verify", attemptId: verification.attempt.id, status: "failed", contractVersion: 1,
      result: "Tests failed", commandsRun: [{ command: "npm test", status: "failed", exitCode: 1, evidence: "Regression" }]
    });
    const review = await beginQuality(app, "review");
    await finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] });
    const integration = await beginQuality(app, "integrate");
    await assert.rejects(finishQuality(app, integration, { changedPaths: [] }), /verify.*failed/i);
  } finally { await app.close(); }
});

test("an explicit repair and replacement gates complete integration after content changes", async () => {
  const app = await host();
  try {
    const verify = { ...implementationTask, id: "verify", kind: "verification", memberId: "integrator", dependencies: ["overview"] };
    const review = { ...implementationTask, id: "review", kind: "review", memberId: "reviewer", reviewedTaskId: "overview", dependencies: ["verify"] };
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }, { id: "integrator", name: "Integrator", role: "Verify and integrate" }], tasks: [implementationTask, verify, review] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    const verification = await beginQuality(app, "verify");
    await finishQuality(app, verification, { changedPaths: [] });
    const firstReview = await beginQuality(app, "review");
    await app.call(firstReview.attempt.agentId, "team_update", {
      taskId: "review", attemptId: firstReview.attempt.id, status: "completed", result: "Entrypoint accepted with an optional example",
      ...completionEvidence, changedPaths: [], contractVersion: 1, reviewedAttemptId: source.attempt.id, verdict: "pass",
      findings: [{ id: "EXAMPLE", severity: "low", problem: "Example missing", requiredFix: "Add an example" }]
    });
    const repair = { ...implementationTask, id: "repair", kind: "repair", sourceTaskId: "overview", sourceFindingIds: ["EXAMPLE"], dependencies: ["overview"] };
    const replacement = { ...verify, id: "verify-current", sourceTaskId: "repair", coverageOf: ["verify"], dependencies: ["repair"] };
    const rereview = { ...review, id: "review-current", reviewedTaskId: "repair", dependencies: ["verify-current"] };
    await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [repair, replacement, rereview, { ...integrationTask, dependencies: ["verify-current", "review-current"] }] });
    const fix = await beginQuality(app, "repair");
    await writeFile(join(app.workspace, "docs/entry.md"), "Entrypoint documentation with an example\n");
    await finishQuality(app, fix);
    let state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(state.tasks.find((t: any) => t.id === "verify").status, "completed");
    assert.equal(state.tasks.find((t: any) => t.id === "verify").artifactFreshness.status, "stale");
    const currentVerify = await beginQuality(app, "verify-current");
    await finishQuality(app, currentVerify, { changedPaths: [] });
    const currentReview = await beginQuality(app, "review-current");
    await finishQuality(app, currentReview, { verdict: "pass", reviewedAttemptId: fix.attempt.id, changedPaths: [] });
    const integrate = await beginQuality(app, "integrate");
    assert.equal((await finishQuality(app, integrate, { changedPaths: [] })).status, "completed");
    state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(state.delivery.status, "passed");
    assert.equal(state.tasks.find((t: any) => t.id === "review").status, "completed");
    assert.equal(state.delivery.tasks.find((t: any) => t.taskId === "verify").evidenceTaskId, "verify-current");
    assert.equal(state.delivery.tasks.find((t: any) => t.taskId === "review").evidenceTaskId, "review-current");
    assert.equal(state.status, "completed");
  } finally { await app.close(); }
});

test("directory evidence tracks additions and deletions but excludes unrelated concurrent workspace changes", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [integrationTask]);
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    const review = await beginQuality(app, "review");
    await finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] });
    await writeFile(join(app.workspace, "unrelated.txt"), "Another member's work\n");
    let state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(state.tasks[1].artifactFreshness.status, "current");
    assert.equal(state.tasks[1].artifactSnapshot.source, "filesystem");
    const integration = await beginQuality(app, "integrate");
    await finishQuality(app, integration, { changedPaths: [] });
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.delivery.status, "passed");
    await writeFile(join(app.workspace, "docs/new.md"), "New unreviewed content\n");
    state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.deepEqual(state.tasks[1].artifactFreshness.changedPaths, ["docs/new.md"]);
    assert.equal(state.delivery.status, "blocked");
    await rm(join(app.workspace, "docs/new.md"));
    await rm(join(app.workspace, "docs/entry.md"));
    state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.deepEqual(state.tasks[1].artifactFreshness.changedPaths, ["docs/entry.md"]);
    assert.equal(state.delivery.status, "blocked");
  } finally { await app.close(); }
});

test("quality evidence reports ignored, unreadable and symlink scope gaps without reading outside the workspace", async () => {
  for (const gap of ["ignored", "unreadable", "symlink"] as const) {
    const app = await host();
    try {
      if (gap === "ignored") {
        execFileSync("git", ["-C", app.workspace, "init", "--quiet"]);
        await writeFile(join(app.workspace, ".gitignore"), "docs/hidden.txt\n");
        await writeFile(join(app.workspace, "docs/hidden.txt"), "ignored\n");
      } else if (gap === "unreadable") await chmod(join(app.workspace, "docs/entry.md"), 0);
      else {
        await writeFile(join(app.directory, "outside.txt"), "outside workspace\n");
        await symlink(app.directory, join(app.workspace, "docs/escape"));
      }
      await qualityFlow(app);
      const task = await beginQuality(app, "overview");
      await assert.rejects(finishQuality(app, task), /Incomplete content coverage/);
      const current = (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0];
      assert.equal(current.status, "in_progress");
      assert.match(current.qualityFailure.reason, /ignored|read|Symlink/i);
      assert.ok(!current.artifactBaseline.entries.some((entry: any) => entry.path.includes("outside.txt")));
      assert.equal(current.artifactSnapshot, undefined);
    } finally { await chmod(join(app.workspace, "docs/entry.md"), 0o600).catch(() => {}); await app.close(); }
  }
});

test("completion rejects undeclared actual changes and ambiguous ownership within shared scopes", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [{ ...implementationTask, id: "parallel", memberId: "integrator" }]);
    const task = await beginQuality(app, "overview");
    await writeFile(join(app.workspace, "docs/new.md"), "Unreported change\n");
    await assert.rejects(finishQuality(app, task), /undeclared.*docs\/new.md/i);
    await assert.rejects(finishQuality(app, task, { changedPaths: ["docs/new.md"] }), /ownership.*ambiguous/i);
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[0].status, "in_progress");
    assert.equal(current.tasks[0].scopeAudit, undefined);
  } finally { await app.close(); }
});

test("review cannot submit passing evidence after relevant content changes during its attempt", async () => {
  const app = await host();
  try {
    await qualityFlow(app);
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    const review = await beginQuality(app, "review");
    await writeFile(join(app.workspace, "docs/entry.md"), "Changed during review\n");
    await assert.rejects(finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] }), /Content changed/);
    const state = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(state.tasks[0].frozenByReviews, undefined);
    assert.equal(state.tasks[1].artifactSnapshot, undefined);
    assert.equal(state.tasks[1].verdict, undefined);
  } finally { await app.close(); }
});

test("scope audit blocks unattributed outside changes and preserves another task's declared scope", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [{ ...implementationTask, id: "other", memberId: "integrator", inScope: ["other/"], outOfScope: [] }]);
    const source = await beginQuality(app, "overview");
    await writeFile(join(app.workspace, "outside.txt"), "Unattributed write\n");
    await assert.rejects(finishQuality(app, source), /unattributed.*outside.txt/i);
    await rm(join(app.workspace, "outside.txt"));
    await mkdir(join(app.workspace, "other"));
    await writeFile(join(app.workspace, "other/member.txt"), "Another member's change\n");
    const completed = await finishQuality(app, source);
    assert.deepEqual(completed.scopeAudit.otherTaskPaths, ["other/member.txt"]);
    assert.deepEqual(completed.scopeAudit.paths, []);
  } finally { await app.close(); }
});

test("a review cannot freeze a completed implementation whose content changed before review began", async () => {
  const app = await host();
  try {
    await qualityFlow(app);
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    await writeFile(join(app.workspace, "docs/entry.md"), "No longer the completed implementation\n");
    const review = await beginQuality(app, "review");
    await assert.rejects(finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] }), /target.*current|implementation.*changed/i);
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[0].frozenByReviews, undefined);
    assert.equal(current.tasks[1].verdict, undefined);
  } finally { await app.close(); }
});

test("a replacement verification must cover the old gate's exact criteria and commands", async () => {
  const app = await host();
  try {
    const verify = { ...implementationTask, id: "verify", kind: "verification", memberId: "integrator", dependencies: ["overview"], acceptance: [...implementationTask.acceptance, "Example is runnable"] };
    await qualityFlow(app, [verify]);
    const source = await beginQuality(app, "overview");
    await finishQuality(app, source);
    const verification = await beginQuality(app, "verify");
    await finishQuality(app, verification, { changedPaths: [], acceptanceResults: [...completionEvidence.acceptanceResults, { criterion: "Example is runnable", status: "passed", evidence: "Example ran" }] });
    const firstReview = await beginQuality(app, "review");
    await app.call(firstReview.attempt.agentId, "team_update", { taskId: "review", attemptId: firstReview.attempt.id, ...completionEvidence, changedPaths: [], contractVersion: 1, reviewedAttemptId: source.attempt.id, verdict: "pass", status: "completed", result: "Entrypoint accepted with an optional example", findings: [{ id: "EXAMPLE", severity: "low", problem: "Missing example", requiredFix: "Add an example" }] });
    await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [
      { ...implementationTask, id: "repair", kind: "repair", sourceTaskId: "overview", sourceFindingIds: ["EXAMPLE"], dependencies: ["overview"] },
      { ...implementationTask, id: "verify-current", kind: "verification", sourceTaskId: "repair", coverageOf: ["verify"], memberId: "integrator", dependencies: ["repair"] },
      { ...implementationTask, id: "review-current", kind: "review", reviewedTaskId: "repair", memberId: "reviewer", dependencies: ["verify-current"] },
      { ...integrationTask, dependencies: ["review-current", "verify-current"] },
    ] });
    const fix = await beginQuality(app, "repair");
    await writeFile(join(app.workspace, "docs/entry.md"), "Fixed content\n");
    await finishQuality(app, fix);
    await finishQuality(app, await beginQuality(app, "verify-current"), { changedPaths: [] });
    await finishQuality(app, await beginQuality(app, "review-current"), { changedPaths: [], verdict: "pass", reviewedAttemptId: fix.attempt.id });
    const integration = await beginQuality(app, "integrate");
    await assert.rejects(finishQuality(app, integration, { changedPaths: [] }), /verify.*stale/i);
  } finally { await app.close(); }
});

test("failed requirements are superseded only by a completed covering requirements task", async () => {
  const app = await host();
  try {
    const requirements = { ...implementationTask, id: "requirements", kind: "requirements" };
    await app.call("captain", "team_plan", { ...plan, tasks: [requirements] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = await beginQuality(app, "requirements");
    await app.call(task.attempt.agentId, "team_update", { taskId: task.id, attemptId: task.attempt.id, status: "failed", result: "Clarify the entrypoint", contractVersion: 1, verdict: "needs_revision", findings: [{ id: "REQ", severity: "high", problem: "Ambiguous entrypoint", requiredFix: "Name the entrypoint" }] });
    const generated = (await currentTeam(app)).tasks.find((item) => item.sourceGateTaskId === task.id)!;
    assert.ok(generated.coverageOf!.includes(task.id));
    const waiting = await currentTeam(app);
    assert.equal(waiting.delivery?.status, "blocked");
    await passTask(app, generated.id);
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[0].status, "failed");
    assert.equal(current.delivery.issues.length, 0);
    assert.equal(current.delivery.tasks[0].evidenceTaskId, generated.id);
  } finally { await app.close(); }
});

test("snapshot size gaps cannot be reported as complete content coverage", async () => {
  const app = await host();
  try {
    await writeFile(join(app.workspace, "docs/large.bin"), "");
    await truncate(join(app.workspace, "docs/large.bin"), 16 * 1024 * 1024 + 1);
    await qualityFlow(app);
    const task = await beginQuality(app, "overview");
    await assert.rejects(finishQuality(app, task), /large.bin.*16 MiB/);
    const current = (await app.rpc("team.get", { agentId: "captain" })).team.tasks[0];
    assert.equal(current.artifactSnapshot, undefined);
    assert.equal(current.scopeAudit, undefined);
    assert.ok(current.artifactBaseline.gaps.some((gap: any) => gap.path === "docs/large.bin"));
  } finally { await app.close(); }
});

test("independent reviewers can evaluate the same content concurrently", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [{ ...implementationTask, id: "parallel-review", kind: "review", memberId: "integrator", reviewedTaskId: "overview", dependencies: ["overview"] }]);
    const source = await beginQuality(app, "overview");
    await writeFile(join(app.workspace, "docs/entry.md"), "Implementation\n");
    await finishQuality(app, source);
    const first = await beginQuality(app, "review");
    const second = await beginQuality(app, "parallel-review");
    for (const review of [first, second]) {
      const result = await finishQuality(app, review, { verdict: "pass", reviewedAttemptId: source.attempt.id, changedPaths: [] });
      assert.equal(result.verdict, "pass");
    }
    const current = (await app.rpc("team.get", { agentId: "captain" })).team;
    assert.equal(current.tasks[1].artifactFreshness.status, "current");
    assert.equal(current.tasks[2].artifactFreshness.status, "current");
    assert.equal(current.tasks[0].frozenByReviews.length, 2);
  } finally { await app.close(); }
});


test("automatic repair rounds replace stale filesystem evidence before independent review and integration", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }, { id: "integrator", name: "Integrator", role: "Verify and integrate" }],
      tasks: [implementationTask,
        { ...implementationTask, id: "verify", kind: "verification", memberId: "integrator", sourceTaskId: "overview", dependencies: ["overview"] },
        { ...implementationTask, id: "review", kind: "review", memberId: "reviewer", reviewedTaskId: "overview", dependencies: ["verify"] },
        { ...integrationTask, dependencies: ["verify", "review"] }],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview", () => writeFile(join(app.workspace, "docs/entry.md"), "Initial implementation\n"));
    await passTask(app, "verify");
    let reviewId = "review";
    const historicalVerifications = ["verify"];
    const historicalReviews: string[] = [];
    let latestRepair = "";
    let latestVerification = "";
    for (const round of [2, 3]) {
      await failReview(app, reviewId);
      historicalReviews.push(reviewId);
      let state = await currentTeam(app);
      const failed = state.tasks.find((task) => task.id === reviewId)!;
      const reports = state.messages.filter((message) => message.sourceAttemptId === failed.attempt!.id);
      assert.equal(reports.length, 1);
      assert.equal(reports[0].sourceNotification, "errored");
      assert.equal(reports[0].recipientAgentId, "captain");
      assert.equal(app.peerMessages.filter((message) => message.options.messageId === reports[0].id).length, 1);
      const followUps = state.tasks.filter((task) => failed.followUpTaskIds!.includes(task.id));
      const repair = followUps.find((task) => task.kind === "repair")!;
      const verify = followUps.find((task) => task.kind === "verification")!;
      const review = followUps.find((task) => task.kind === "review")!;
      assert.equal(followUps.length, 3);
      assert.ok(verify.coverageOf!.includes(historicalVerifications.at(-1)!));
      assert.equal(review.reviewedTaskId, repair.id);
      assert.notEqual(review.memberId, repair.memberId);
      assert.deepEqual(state.tasks.find((task) => task.id === "integrate")!.dependencies, [verify.id, review.id]);
      await passTask(app, repair.id, () => writeFile(join(app.workspace, "docs/entry.md"), "Repaired implementation round " + round + "\n"));
      state = await currentTeam(app);
      assert.equal(state.tasks.find((task) => task.id === historicalVerifications.at(-1))!.artifactFreshness?.status, "stale");
      assert.equal(state.delivery?.status, "blocked");
      assert.equal(state.tasks.find((task) => task.id === "integrate")!.status, "pending");
      await passTask(app, verify.id);
      historicalVerifications.push(verify.id);
      reviewId = review.id;
      latestRepair = repair.id;
      latestVerification = verify.id;
    }
    await passTask(app, reviewId);
    const ready = await currentTeam(app);
    assert.equal(ready.tasks.find((task) => task.id === "integrate")!.status, "claimed");
    await passTask(app, "integrate");
    let delivered = await currentTeam(app);
    assert.equal(delivered.status, "completed");
    assert.equal(delivered.delivery?.status, "passed");
    assert.deepEqual(delivered.delivery?.issues, []);
    for (const id of historicalReviews) {
      assert.equal(delivered.tasks.find((task) => task.id === id)!.status, "failed");
      assert.equal(delivered.delivery!.tasks.find((task) => task.taskId === id)!.evidenceTaskId, reviewId);
    }
    for (const id of historicalVerifications) {
      assert.equal(delivered.tasks.find((task) => task.id === id)!.status, "completed");
      assert.equal(delivered.delivery!.tasks.find((task) => task.taskId === id)!.evidenceTaskId, latestVerification);
    }
    assert.equal(delivered.delivery!.tasks.find((task) => task.taskId === "overview")!.evidenceTaskId, latestRepair);
    assert.equal(delivered.messages.length, delivered.tasks.length);
    assert.equal(new Set(app.peerMessages.map((message) => message.options.messageId)).size, delivered.tasks.length);
    await writeFile(join(app.workspace, "docs/entry.md"), "Changed after integrated delivery\n");
    delivered = await currentTeam(app);
    assert.equal(delivered.tasks.find((task) => task.id === "integrate")!.status, "completed");
    assert.equal(delivered.delivery?.status, "blocked");
  } finally { await app.close(); }
});

for (const recovery of ["cold recovery", "an unconfirmed reassignment across reload"]) {
  test(`generated repair preserves its quality contract through ${recovery} and delivers current evidence`, async () => {
    const app = await host();
    try {
      await app.call("captain", "team_plan", {
        ...plan,
        members: [...plan.members,
          { id: "fixer", name: "Fixer", role: "Take over repairs" },
          { id: "reviewer", name: "Reviewer", role: "Review" },
          { id: "integrator", name: "Integrator", role: "Verify and integrate" }],
        tasks: [implementationTask,
          { ...implementationTask, id: "verify", kind: "verification", memberId: "integrator", sourceTaskId: "overview", dependencies: ["overview"] },
          { ...implementationTask, id: "review", kind: "review", memberId: "reviewer", reviewedTaskId: "overview", dependencies: ["verify"] },
          { ...integrationTask, dependencies: ["verify", "review"] }],
      });
      await app.rpc("team.approve", { agentId: "captain", version: 1 });
      await passTask(app, "overview", () => writeFile(join(app.workspace, "docs/entry.md"), "Initial implementation\n"));
      await passTask(app, "verify");
      await failReview(app, "review");
      const initial = await currentTeam(app);
      const failed = initial.tasks.find((task) => task.id === "review")!;
      const followUps = initial.tasks.filter((task) => failed.followUpTaskIds!.includes(task.id));
      const repair = followUps.find((task) => task.kind === "repair")!;
      const verification = followUps.find((task) => task.kind === "verification")!;
      const review = followUps.find((task) => task.kind === "review")!;
      const old = await beginTask(app, repair.id);
      await writeFile(join(app.workspace, "docs/entry.md"), "Unfinished repair\n");
      const promptCount = app.prompts.length;
      app.setStopResult("timed_out", "Repair tools are still running");
      let handoffId: string;
      if (recovery === "cold recovery") {
        await app.restart();
        const pending = await currentTeam(app);
        handoffId = pending.tasks.find((task) => task.id === repair.id)!.handoffId!;
      } else {
        handoffId = "repair-reassignment";
        await app.rpc("team.reassign", { agentId: "captain", taskId: repair.id, memberId: "fixer", reason: "Finish the repair", requestId: handoffId });
        await app.restart();
      }
      let pending = await currentTeam(app);
      assert.equal(pending.recovery?.status, "pending");
      assert.equal(pending.tasks.find((task) => task.id === repair.id)!.attempt!.id, old.attempt!.id);
      assert.equal(pending.handoffs!.filter((handoff) => handoff.taskIds.includes(repair.id)).length, 1);
      assert.equal(pending.handoffs!.find((handoff) => handoff.id === handoffId)!.status, "pending");
      assert.equal(pending.tasks.find((task) => task.id === "integrate")!.status, "pending");
      assert.equal((await app.paseo.deliveryScopes.get(old.attempt!.deliveryScopeId!)).status, "revoked");
      await Promise.all([currentTeam(app), currentTeam(app)]);
      assert.equal(app.prompts.length, promptCount);
      await assert.rejects(app.call(old.attempt!.agentId, "team_update", {
        taskId: repair.id, attemptId: old.attempt!.id, status: "completed", result: "Late repair",
        ...completionEvidence,
      }), /revoked|stale|reconciling/);
      app.setStopResult("stopped");
      app.agents.get(old.attempt!.agentId)!.status = "idle";
      app.agents.get(old.attempt!.agentId)!.activeTurn = null;
      pending = await currentTeam(app);
      const replacement = pending.tasks.find((task) => task.id === repair.id)!;
      assert.equal(pending.recovery?.status, "ready");
      assert.equal(pending.handoffs!.find((handoff) => handoff.id === handoffId)!.status, "completed");
      assert.notEqual(replacement.attempt!.id, old.attempt!.id);
      assert.equal(replacement.attempt!.memberId, recovery === "cold recovery" ? "researcher" : "fixer");
      assert.equal(replacement.attemptHistory!.length, 1);
      assert.equal(replacement.attemptHistory![0].id, old.attempt!.id);
      for (const field of ["contractVersion", "objective", "acceptance", "inScope", "outOfScope", "verify", "sourceTaskId", "sourceFindingIds", "loopRootTaskId", "sourceGateTaskId", "sourceAttemptId", "sourceContractVersion", "sourceFindings", "repairAttempts"] as const)
        assert.deepEqual(replacement[field], repair[field], `Repair retains ${field}`);
      assert.deepEqual(pending.reviewPolicy, initial.reviewPolicy);
      assert.deepEqual(pending.tasks.find((task) => task.id === "review")!.findings, [reviewFinding]);
      await Promise.all([currentTeam(app), currentTeam(app)]);
      assert.equal(app.prompts.length, promptCount + 1);
      await assert.rejects(app.call(old.attempt!.agentId, "team_update", {
        taskId: repair.id, attemptId: old.attempt!.id, status: "completed", result: "Late repair", ...completionEvidence,
      }), /revoked|stale/);
      await passTask(app, repair.id, () => writeFile(join(app.workspace, "docs/entry.md"), "Repaired after confirmed handoff\n"));
      const repaired = await currentTeam(app);
      assert.equal(repaired.tasks.find((task) => task.id === "verify")!.artifactFreshness!.status, "stale");
      assert.equal(repaired.delivery!.status, "blocked");
      await passTask(app, verification.id);
      assert.ok(verification.coverageOf!.includes("verify"));
      const firstReview = await beginTask(app, review.id);
      await assert.rejects(finishQuality(app, firstReview, {
        verdict: "pass", reviewedAttemptId: old.attempt!.id, changedPaths: [],
      }), /reviewedAttemptId.*stale/);
      await endTaskTurn(app, firstReview);
      const authorMembers = new Set(["researcher", replacement.attempt!.memberId]);
      for (const memberId of authorMembers) {
        await app.rpc("team.reassign", { agentId: "captain", taskId: review.id, memberId, reason: "Check author independence", requestId: `review-author-${memberId}` });
        const authorReview = await beginTask(app, review.id);
        await assert.rejects(finishQuality(app, authorReview, {
          verdict: "pass", reviewedAttemptId: replacement.attempt!.id, changedPaths: [],
        }), /independent reviewer/);
        await endTaskTurn(app, authorReview);
      }
      await app.rpc("team.reassign", { agentId: "captain", taskId: review.id, memberId: "reviewer", reason: "Independent review", requestId: "independent-review" });
      await passTask(app, review.id);
      await passTask(app, "integrate");
      let delivered = await currentTeam(app);
      assert.equal(delivered.status, "completed");
      assert.equal(delivered.delivery!.status, "passed");
      for (const id of ["overview", "verify"]) assert.equal(delivered.tasks.find((task) => task.id === id)!.status, "completed");
      assert.equal(delivered.tasks.find((task) => task.id === "review")!.status, "failed");
      for (const [taskId, evidenceTaskId] of [["overview", repair.id], ["verify", verification.id], ["review", review.id]])
        assert.equal(delivered.delivery!.tasks.find((task) => task.taskId === taskId)!.evidenceTaskId, evidenceTaskId);
      assert.equal(delivered.tasks.find((task) => task.id === review.id)!.reviewedAttemptId, replacement.attempt!.id);
      await app.restart();
      delivered = await currentTeam(app);
      assert.equal(delivered.delivery!.status, "passed");
      assert.equal(delivered.tasks.find((task) => task.id === repair.id)!.attempt!.id, replacement.attempt!.id);
      await writeFile(join(app.workspace, "docs/entry.md"), "Changed after delivery\n");
      assert.equal((await currentTeam(app)).delivery!.status, "blocked");
    } finally { await app.close(); }
  });
}

test("members send persisted direct messages with native peer provenance and delivery state", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const sent = await app.call(member, "team_send", {
      recipient: "captain",
      text: "Found the entrypoint",
      sourceAttemptId: task.attempt.id,
      messageId: "member-report",
    });
    assert.deepEqual(
      sent.messages.map((message: any) => ({
        id: message.id,
        senderAgentId: message.senderAgentId,
        recipientAgentId: message.recipientAgentId,
        sourceAttemptId: message.sourceAttemptId,
        status: message.status,
      })),
      [
        {
          id: "member-report",
          senderAgentId: member,
          recipientAgentId: "captain",
          sourceAttemptId: task.attempt.id,
          status: "queued",
        },
      ],
    );
    assert.deepEqual(
      (await app.tools(member)).map((tool) => tool.name),
      ["team_claim", "team_update", "team_send", "team_status"],
    );
    await app.restart();
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.messages[0].id, "member-report");
  } finally {
    await app.close();
  }
});

test("completed task reports wake the captain once and keep source ownership", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const update = { taskId: task.id, attemptId: task.attempt.id };
    await app.call(member, "team_update", { ...update, status: "in_progress" });
    await app.call(member, "team_update", {
      ...update,
      status: "completed",
      result: "The entrypoint is index.ts",
    });
    await app.call(member, "team_update", {
      ...update,
      status: "completed",
      result: "The entrypoint is index.ts",
    });
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.messages.length, 1);
    assert.equal(snapshot.team.messages[0].sourceAttemptId, task.attempt.id);
    assert.match(snapshot.team.messages[0].text, /completed.*entrypoint/s);
    assert.equal(app.peerMessages.length, 1);
    assert.equal(app.peerMessages[0].agentId, "captain");
    assert.equal(snapshot.team.messages[0].senderKind, "system");
    assert.equal(app.peerMessages[0].options.sourceAgentId, member);
    await assert.rejects(
      app.call(member, "team_send", {
        recipient: "captain",
        text: "stale report",
        sourceAttemptId: "old-attempt",
      }),
      /source attempt/,
    );
  } finally {
    await app.close();
  }
});

test("broadcasts keep independent confirmed deliveries and failures, and bind task targets", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "writer", name: "Writer", role: "Write" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "write", memberId: "writer" }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.setGuidanceResult("continued");
    app.agents.get(team.members[1].agentId)!.archivedAt = "2026-11-05T00:00:00.000Z";
    const sent = await app.call("captain", "team_send", {
      recipient: "broadcast",
      text: "Review the API boundary",
      messageId: "broadcast-1",
    });
    assert.deepEqual(
      sent.messages.map((message: any) => [message.id, message.status]),
      [
        ["broadcast-1:researcher", "delivered"],
        ["broadcast-1:writer", "failed"],
      ],
    );
    assert.equal(
      app.peerMessages[0].options.expectedExecution.runId,
      team.tasks[0].attempt.execution.runId,
    );
    await assert.rejects(
      app.call("captain", "team_send", {
        recipient: "researcher",
        text: "Old task",
        targetTaskId: "overview",
        targetAttemptId: "retired",
      }),
      /target attempt/,
    );
    await assert.rejects(
      app.call(team.members[0].agentId, "team_send", {
        recipient: "broadcast",
        text: "member broadcast",
        sourceAttemptId: team.tasks[0].attempt.id,
      }),
      /Only the captain/,
    );
    await assert.rejects(
      app.call("outsider", "team_send", { recipient: "captain", text: "intrude" }, "captain"),
      /approved team/,
    );
  } finally {
    await app.close();
  }
});

test("an explicit coordination message opens an unused member without claiming its blocked task", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }],
      tasks: [
        ...plan.tasks,
        { ...plan.tasks[0], id: "review", memberId: "reviewer", dependencies: ["overview"] },
      ],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const sent = await app.call("captain", "team_send", {
      recipient: "reviewer",
      text: "Coordinate review format",
      messageId: "coordination",
    });
    assert.equal(app.creations.length, 2);
    assert.equal(sent.tasks[1].status, "pending");
    assert.equal(sent.tasks[1].attempt, undefined);
    assert.equal(sent.messages[0].sourceAttemptId, undefined);
    assert.equal(sent.messages[0].targetAttemptId, undefined);
    assert.equal(sent.messages[0].execution, undefined);
    assert.equal(app.peerMessages[0].agentId, sent.members[1].agentId);
  } finally {
    await app.close();
  }
});

test("captain retries a member message without changing its sender or message identity", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const member = team.tasks[0].attempt.agentId;
    await app.call(member, "team_send", {
      recipient: "captain",
      text: "Question",
      sourceAttemptId: team.tasks[0].attempt.id,
      messageId: "question",
    });
    app.receipts.set("captain:question", {
      status: "failed",
      retryable: true,
      reason: "Stop refused",
    });
    const retried = await app.rpc("team.retry-message", {
      agentId: "captain",
      messageId: "question",
    });
    assert.equal(retried.team.messages[0].senderAgentId, member);
    assert.equal(retried.team.messages[0].id, "question");
    assert.equal(app.peerMessages.length, 2);
    assert.deepEqual(
      app.peerMessages.map((message) => message.options.sourceAgentId),
      [member, member],
    );
  } finally {
    await app.close();
  }
});

test("unknown delivery is reconciled after reload without blind replay or replacing its identity", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const member = team.members[0].agentId;
    app.peerErrors.set("uncertain", "Provider disconnected after admission");
    const input = {
      recipient: "captain",
      text: "Question",
      sourceAttemptId: team.tasks[0].attempt.id,
      messageId: "uncertain",
    };
    const sent = await app.call(member, "team_send", input);
    assert.equal(sent.messages[0].status, "unknown");
    await app.restart();
    await app.call(member, "team_send", input);
    assert.equal(app.peerMessages.length, 1);
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.messages[0].status,
      "unknown",
    );
    app.receipts.set("captain:uncertain", { status: "delivered" });
    assert.equal(
      (await app.rpc("team.get", { agentId: "captain" })).team.messages[0].status,
      "delivered",
    );
    assert.equal(app.peerMessages.length, 1);
  } finally {
    await app.close();
  }
});

test("a failed durable message write sends no native message", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await chmod(store, 0o500);
    await assert.rejects(
      app.call("captain", "team_send", {
        recipient: "researcher",
        text: "Unstored",
        messageId: "unstored",
      }),
      /EACCES|permission denied/i,
    );
    assert.equal(app.peerMessages.length, 0);
    await chmod(store, 0o700);
    assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).team.messages, []);
    assert.equal(team.tasks[0].status, "claimed");
  } finally {
    await chmod(store, 0o700).catch(() => {});
    await app.close();
  }
});

test("duplicate native failures persist one task result notification and wake the captain", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = team.tasks[0];
    const member = task.attempt.agentId;
    const event = {
      agent: app.agents.get(member),
      turnId: task.attempt.execution.turnId,
      outcome: { kind: "failed", error: { message: "Provider could not continue" } },
    };
    await app.hooks.get("agent.turn.after")!(event, { paseo: app.paseo });
    await app.hooks.get("agent.turn.after")!(event, { paseo: app.paseo });
    const snapshot = await app.rpc("team.get", { agentId: "captain" });
    assert.equal(snapshot.team.tasks[0].status, "failed");
    assert.equal(snapshot.team.messages.length, 1);
    assert.equal(snapshot.team.messages[0].senderKind, "system");
    assert.equal(snapshot.team.messages[0].sourceAttemptId, task.attempt.id);
    assert.equal(app.peerMessages.length, 1);
    assert.equal(app.peerMessages[0].agentId, "captain");
    assert.equal(app.peerMessages[0].options.sourceNotification, "errored");
  } finally {
    await app.close();
  }
});

test("a queued coordination message holds its recipient's next task until native delivery is reconciled", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "review", memberId: "reviewer", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const sent = await app.call("captain", "team_send", { recipient: "reviewer", text: "Agree on review format", messageId: "before-review" });
    const first = team.tasks[0];
    const input = { taskId: first.id, attemptId: first.attempt.id };
    await app.call(first.attempt.agentId, "team_update", { ...input, status: "in_progress" });
    await app.call(first.attempt.agentId, "team_update", { ...input, status: "completed", result: "Overview ready" });
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.tasks[1].status, "pending");
    assert.equal(app.prompts.length, 1);
    app.receipts.set(`${sent.members[1].agentId}:before-review`, { status: "delivered" });
    await app.rpc("team.get", { agentId: "captain" });
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.tasks[1].status, "claimed");
  } finally { await app.close(); }
});

test("a continuation that finishes before its receipt arrives still releases the member's next task", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, tasks: [...plan.tasks, { ...plan.tasks[0], id: "next", dependencies: ["overview"] }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = team.tasks[0]; const member = task.attempt.agentId;
    const native = app.agents.get(member)!;
    await app.call(member, "team_update", { taskId: task.id, attemptId: task.attempt.id, status: "in_progress" });
    app.setGuidanceResult("queued");
    await app.call("captain", "team_send", { recipient: "researcher", text: "Continue", targetTaskId: task.id, targetAttemptId: task.attempt.id, messageId: "fast-continuation" });
    app.receipts.set(`${member}:fast-continuation`, { status: "queued" });
    native.status = "running";
    native.activeTurn = { turnId: "turn-2", startedAt: "2026-11-05T00:00:00.000Z" };
    await app.call(member, "team_update", { taskId: task.id, attemptId: task.attempt.id, status: "completed", result: "Done" });
    native.status = "idle"; native.activeTurn = null;
    await app.hooks.get("agent.turn.after")!({ agent: native, turnId: "turn-2", outcome: { kind: "completed" } }, { paseo: app.paseo });
    app.receipts.set(`${member}:fast-continuation`, { status: "delivered", guidanceStatus: "continued", execution: { ...task.attempt.execution, runId: "continued-run", turnId: "turn-2" } });
    app.takeOverAfterSend();
    await app.rpc("team.get", { agentId: "captain" });
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team.tasks[1].status, "claimed");
  } finally { await app.close(); }
});

test("message wakeups preserve approved heterogeneous models and native policies after settings change", async () => {
  const app = await host();
  try {
    app.setSettings({ toolPolicies: [{
      id: "review-only", name: "Review only", provider: "claude",
      options: { disallowedTools: ["Write", "Edit"] },
    }] });
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, {
        id: "reviewer", name: "Reviewer", role: "Review",
        config: { provider: "claude", model: "fast" }, toolPolicyId: "review-only",
      }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "review", memberId: "reviewer", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const approved = team.members[1].resolvedConfig;
    assert.equal(app.creations.length, 1);
    app.setSettings({ toolPolicies: [] });
    app.catalog[1]!.models![0]!.id = "new-default";
    app.agents.get("captain")!.model = "new-captain-model";
    await app.restart();
    const sent = await app.call("captain", "team_send", {
      recipient: "reviewer", text: "Agree on review criteria", messageId: "review-criteria",
    });
    const { systemPrompt, ...created } = app.creations[1].config;
    assert.deepEqual(created, approved);
    assert.deepEqual(created.options, { disallowedTools: ["Write", "Edit"] });
    assert.match(systemPrompt!, /team_send/);
    assert.equal(sent.tasks[1].status, "pending");
    assert.equal(sent.tasks[1].attempt, undefined);
    assert.equal(sent.messages[0].status, "queued");
    assert.equal(app.peerMessages[0].agentId, sent.members[1].agentId);
    assert.equal(app.peerMessages[0].options.expectedExecution, undefined);
  } finally { await app.close(); }
});

test("idle wakeups and active task messages reject native configuration drift until restored", async () => {
  for (const busy of [false, true]) {
    for (const field of ["model", "currentModeId", "effectiveThinkingOptionId"] as const) {
      const app = await host();
      try {
        await app.call("captain", "team_plan", plan);
        const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
        const task = team.tasks[0];
        const native = app.agents.get(task.attempt.agentId)!;
        if (busy) {
          native.status = "running";
          native.activeTurn = { turnId: task.attempt.execution.turnId, startedAt: "2026-11-05T00:00:00.000Z" };
        } else {
          await app.call(native.id, "team_update", { taskId: task.id, attemptId: task.attempt.id, status: "in_progress" });
          await app.call(native.id, "team_update", { taskId: task.id, attemptId: task.attempt.id, status: "completed", result: "Done" });
        }
        const original = native[field];
        native[field] = "changed";
        app.setGuidanceResult("continued");
        const before = app.peerMessages.length;
        const input = {
          recipient: "researcher", text: "Review the result", messageId: "frozen-config",
          ...(busy ? { targetTaskId: task.id, targetAttemptId: task.attempt.id } : {}),
        };
        const blocked = await app.call("captain", "team_send", input);
        const message = blocked.messages.find((message: any) => message.id === input.messageId);
        assert.equal(message.status, "failed");
        assert.equal(message.retryable, true);
        assert.match(message.reason, /configuration.*changed/i);
        assert.equal(app.peerMessages.length, before);
        assert.deepEqual(blocked.tasks[0].attempt.execution, task.attempt.execution);
        Object.assign(native, { [field]: original });
        const retried = await app.rpc("team.retry-message", { agentId: "captain", messageId: input.messageId });
        assert.equal(app.peerMessages.length, before + 1);
        const accepted = retried.team.messages.find((message: any) => message.id === input.messageId);
        assert.equal(accepted.status, busy ? "delivered" : "queued");
        assert.equal(accepted.id, message.id);
        assert.deepEqual(app.peerMessages.at(-1)!.options.expectedExecution, busy ? task.attempt.execution : undefined);
      } finally { await app.close(); }
    }
  }
});

test("continued delivery receipts update only their recipient's captured task attempt", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "writer", name: "Writer", role: "Write" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "write", memberId: "writer" }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const target = team.tasks[1];
    app.setGuidanceResult("continued");
    const sent = await app.call("captain", "team_send", {
      recipient: "writer", text: "Check the exported API", messageId: "writer-guidance",
      targetTaskId: target.id, targetAttemptId: target.attempt.id,
    });
    assert.equal(sent.messages[0].status, "delivered");
    assert.deepEqual(sent.tasks[0].attempt, team.tasks[0].attempt);
    assert.equal(sent.tasks[1].attempt.id, target.attempt.id);
    assert.equal(sent.tasks[1].attempt.execution.agentId, target.attempt.agentId);
    assert.equal(sent.tasks[1].attempt.execution.runId, "continued-run");
    assert.equal(sent.tasks[1].attempt.execution.turnId, "turn-2");
  } finally { await app.close(); }
});

test("a coordination turn completing releases ready work after receipt reconciliation without a status query", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "review", memberId: "reviewer", dependencies: ["overview"] }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const sent = await app.call("captain", "team_send", {
      recipient: "reviewer", text: "Coordinate the review", messageId: "coordination-turn",
    });
    const reviewer = app.agents.get(sent.members[1].agentId)!;
    reviewer.status = "running";
    reviewer.activeTurn = { turnId: "coordination-turn", startedAt: "2026-11-05T00:00:00.000Z" };
    const source = team.tasks[0];
    const input = { taskId: source.id, attemptId: source.attempt.id };
    await app.call(source.attempt.agentId, "team_update", { ...input, status: "in_progress" });
    await app.call(source.attempt.agentId, "team_update", { ...input, status: "completed", result: "Overview ready" });
    assert.equal(app.prompts.length, 1);
    reviewer.status = "idle";
    reviewer.activeTurn = null;
    const event = { agent: reviewer, turnId: "coordination-turn", outcome: { kind: "completed" } };
    await app.hooks.get("agent.turn.after")!(event, { paseo: app.paseo });
    assert.equal(app.prompts.length, 1, "queued coordination still blocks assignment");
    app.receipts.set(`${reviewer.id}:coordination-turn`, { status: "delivered" });
    await app.hooks.get("agent.turn.after")!(event, { paseo: app.paseo });
    assert.equal(app.prompts.length, 2);
    assert.equal(app.prompts[1].agentId, reviewer.id);
    assert.match(app.prompts[1].text, /Task ID: review/);
    const stored = JSON.parse(await readFile(join(app.directory, "agent-teams", "teams.json"), "utf8"));
    assert.equal(stored.teams[0].tasks[1].status, "claimed");
  } finally { await app.close(); }
});

test("team Stop persists cancellation before stopping and Resume never revives cancelled tasks", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const approved = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    const task = approved.tasks[0];
    const gate = app.holdStop();
    const stopping = app.rpc("team.stop", { agentId: "captain", reason: "Pause for review" });
    await gate.started;
    const during = await currentTeam(app);
    assert.equal(during.status, "stopped");
    assert.equal(during.tasks[0].status, "cancelled");
    assert.equal(during.stop!.members.find((member: any) => member.agentId === task.attempt.agentId)!.status, "pending");
    await assert.rejects(app.call(task.attempt.agentId, "team_update", {
      taskId: task.id, attemptId: task.attempt.id, status: "in_progress",
    }), /terminal|stopped|running/);
    gate.release();
    const stopped = (await stopping).team;
    assert.ok(stopped.stop.members.every((member: any) => member.status === "stopped"));
    const resumed = (await app.rpc("team.resume", { agentId: "captain", reason: "Review complete" })).team;
    assert.equal(resumed.status, "running");
    assert.equal(resumed.tasks[0].status, "cancelled");
    assert.equal(app.prompts.length, 1);
    const duplicate = (await app.rpc("team.resume", { agentId: "captain", reason: "Review complete" })).team;
    assert.equal(duplicate.resumes.length, 1);
    await app.call("captain", "team_extend", {
      expectedVersion: resumed.version,
      tasks: [{ ...plan.tasks[0], id: "after-cancelled", dependencies: ["overview"] }],
    });
    const dependent = (await currentTeam(app)).tasks.find((task) => task.id === "after-cancelled")!;
    assert.equal(dependent.status, "pending");
    assert.equal(dependent.attempt, undefined);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});

test("Resume keeps unconfirmed members unavailable and requires a later human reason", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.setStopResult("timed_out", "Tools have not confirmed termination");
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Review" })).team;
    assert.equal(stopped.stop.members.find((member: any) => member.memberId === "researcher").status, "timed_out");
    await assert.rejects(app.call("captain", "team_resume", { reason: "Continue" }), /explicit user/);
    app.user("captain", "Resume team: Continue", { kind: "plugin", pluginId: "agent-teams" });
    await assert.rejects(app.call("captain", "team_resume", { reason: "Continue" }), /explicit user/);
    app.user("captain", "Resume team: Continue");
    await app.call("captain", "team_resume", { reason: "Continue" });
    const extended = await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "followup" }] });
    assert.equal(extended.tasks.find((task: any) => task.id === "followup").status, "pending");
    assert.equal(app.prompts.length, 1);
    await assert.rejects(app.call("captain", "team_send", { recipient: "researcher", text: "new work" }), /stop confirmation/);
    app.setStopResult("stopped");
    await app.rpc("team.retry-stop", { agentId: "captain" });
    const ready = await currentTeam(app);
    assert.equal(ready.tasks.find((task) => task.id === "followup")?.status, "claimed");
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});

test("failed Stop persistence sends no revocation or native stop", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const before = await currentTeam(app);
    await chmod(join(app.directory, "agent-teams"), 0o500);
    await assert.rejects(app.rpc("team.stop", { agentId: "captain", reason: "Review" }));
    assert.equal(app.stops.length, 0);
    assert.equal((await app.paseo.deliveryScopes.get(before.deliveryScopeId!)).status, "active");
    assert.equal((await currentTeam(app)).status, "running");
  } finally {
    await chmod(join(app.directory, "agent-teams"), 0o700);
    await app.close();
  }
});

test("new tasks and status queries leave a stopped team stopped and repeated Stop reuses its record", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Review" })).team;
    const duplicate = (await app.rpc("team.stop", { agentId: "captain", reason: "Review" })).team;
    assert.equal(duplicate.stop.id, stopped.stop.id);
    const extended = await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "followup" }] });
    assert.equal(extended.status, "stopped");
    assert.equal((await currentTeam(app)).status, "stopped");
    assert.equal(app.prompts.length, 1);
    await assert.rejects(app.call("captain", "team_send", { recipient: "researcher", text: "continue" }), /approved team/);
    await app.rpc("team.resume", { agentId: "captain", reason: "Ready" });
    assert.equal((await currentTeam(app)).tasks.find((task) => task.id === "followup")?.status, "claimed");
    assert.notEqual(app.prompts[0].options.deliveryScopeId, app.prompts[1].options.deliveryScopeId);
  } finally { await app.close(); }
});

test("missing revocation support prevents approval and an unconfirmed revocation prevents Resume", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const supported = app.paseo.deliveryScopes;
    (app.paseo as any).deliveryScopes = undefined;
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /revocable delivery scopes/);
    assert.equal((await currentTeam(app)).status, "staged");
    (app.paseo as any).deliveryScopes = supported;
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    supported.revoke = async () => { throw new Error("Connection lost before revocation acknowledgement"); };
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Review" })).team;
    assert.equal(stopped.stop.revocation, "unknown");
    assert.equal(app.stops.length, 0);
    await assert.rejects(app.rpc("team.resume", { agentId: "captain", reason: "Continue" }), /Confirm delivery revocation/);
  } finally { await app.close(); }
});

test("Stop retains the first planning execution without a message ID and preserves a newer human run", async () => {
  const app = await host();
  try {
    const planning = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "planning-run",
      turnId: "planning-turn",
    };
    app.setExecution(planning);
    app.omitLatestMessageIdentity("captain");
    const staged = await app.call("captain", "team_plan", plan);
    assert.equal(staged.proposal.messageId, undefined);
    app.user("captain", "Unrelated human work");
    const human = { ...planning, runId: "human-run", turnId: "human-turn" };
    app.setExecution(human);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const stopped = (await app.rpc("team.stop", {
      agentId: "captain",
      reason: "Review the team",
    })).team;
    const captain = stopped.stop.members.find((member: { memberId: string }) => member.memberId === "captain");
    assert.equal(captain.status, "stopped");
    assert.deepEqual(captain.executions, [planning]);
    assert.ok(app.stops.some((captured) => JSON.stringify(captured) === JSON.stringify(planning)));
    assert.ok(!app.stops.some((captured) => JSON.stringify(captured) === JSON.stringify(human)));
  } finally {
    await app.close();
  }
});

test("Stop retains planning executions across draft revisions without duplicate ownership", async () => {
  const app = await host();
  try {
    const original = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "initial-plan",
      turnId: "initial-turn",
    };
    app.setExecution(original);
    app.omitLatestMessageIdentity("captain");
    await app.call("captain", "team_plan", plan);
    app.user("captain", "Refine the plan");
    const revision = { ...original, runId: "revision-run", turnId: "revision-turn" };
    app.setExecution(revision);
    app.omitLatestMessageIdentity("captain");
    await app.call("captain", "team_plan", { ...plan, expectedVersion: 1 });
    await app.call("captain", "team_plan", { ...plan, expectedVersion: 2 });
    app.user("captain", "Unrelated human work");
    const human = { ...original, runId: "human-run", turnId: "human-turn" };
    app.setExecution(human);
    await app.rpc("team.approve", { agentId: "captain", version: 3 });
    const stopped = (await app.rpc("team.stop", {
      agentId: "captain",
      reason: "Review the revised plan",
    })).team;
    const captain = stopped.stop.members.find((member: { memberId: string }) => member.memberId === "captain");
    assert.deepEqual(captain.executions, [original, revision]);
    assert.ok(app.stops.some((captured) => JSON.stringify(captured) === JSON.stringify(original)));
    assert.ok(app.stops.some((captured) => JSON.stringify(captured) === JSON.stringify(revision)));
    assert.ok(!app.stops.some((captured) => JSON.stringify(captured) === JSON.stringify(human)));
  } finally {
    await app.close();
  }
});

test("a first plan cancelled during native context loading cannot create a team", async () => {
  const app = await host();
  try {
    const tool = (await app.tools("captain")).find((tool) => tool.name === "team_plan")!;
    const controller = new AbortController();
    const originalRef = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = originalRef(id);
      const refresh = handle.refresh;
      handle.refresh = async () => {
        const native = await refresh();
        controller.abort();
        return native;
      };
      return handle;
    };
    await assert.rejects(
      async () => tool.execute(tool.input.parse(plan), {
        agent: { ...app.agents.get("captain")!, workspaceId: "workspace-1", parentAgentId: null },
        paseo: app.paseo,
        execution: { agentId: "captain", runtimeId: "runtime-1", runId: "planning", turnId: "planning-turn" },
        signal: controller.signal,
      }),
      /execution was cancelled/,
    );
    app.paseo.agents.ref = originalRef;
    assert.equal((await app.rpc("team.get", { agentId: "captain" })).team, null);
  } finally {
    await app.close();
  }
});

test("Stop captures the captain's follow-up team execution and preserves a newer human run", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Add a follow-up task");
    const followup = { agentId: "captain", runtimeId: "runtime-1", runId: "followup-run", turnId: "followup-turn" };
    app.setExecution(followup);
    await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "followup" }] });
    app.user("captain", "Unrelated human task");
    const human = { ...followup, runId: "human-run", turnId: "human-turn" };
    app.setExecution(human);
    await app.rpc("team.stop", { agentId: "captain", reason: "Review team" });
    assert.ok(app.stops.some((execution: any) => execution.runId === "followup-run"));
    assert.ok(!app.stops.some((execution: any) => execution.runId === "human-run"));
  } finally { await app.close(); }
});

test("Stop can finish after a guidance was refused and late completion hooks cannot notify", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = team.tasks[0];
    await app.rpc("team.guide", { agentId: "captain", taskId: task.id, attemptId: task.attempt.id, text: "Correction" });
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Review" })).team;
    assert.ok(stopped.stop.members.every((member: any) => member.status === "stopped"));
    assert.equal(stopped.messages[0].status, "revoked");
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get(task.attempt.agentId), turnId: task.attempt.execution.turnId,
      outcome: { kind: "failed", error: { message: "Late provider failure" } } }, { paseo: app.paseo });
    const after = await currentTeam(app);
    assert.equal(after.status, "stopped");
    assert.equal(after.messages.length, 1);
    assert.equal(after.tasks[0].status, "cancelled");
  } finally { await app.close(); }
});

test("an aborted captain tool cannot record ownership of a newer human run", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const tool = (await app.tools("captain")).find((tool) => tool.name === "team_extend")!;
    const controller = new AbortController();
    controller.abort();
    const execution = { agentId: "captain", runtimeId: "runtime-1", runId: "original", turnId: "original-turn" };
    app.setExecution({ ...execution, runId: "new-human", turnId: "new-human-turn" });
    await assert.rejects(async () => await tool.execute(tool.input.parse({ expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "late" }] }), {
      agent: { ...app.agents.get("captain")!, workspaceId: "workspace-1", parentAgentId: null },
      paseo: app.paseo, execution, signal: controller.signal,
    }), /execution was cancelled/);
    const team = await currentTeam(app);
    assert.equal(team.tasks.length, 1);
    assert.equal(team.captainExecutions?.length ?? 0, 0);
  } finally { await app.close(); }
});

test("archive preserves completed team history and repeated reads never start work", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const before = await currentTeam(app);
    const { team } = await app.rpc("team.archive", { agentId: "captain" });
    assert.equal(team.status, "archived");
    assert.equal(team.archive.previousStatus, before.status);
    assert.deepEqual(team.tasks, before.tasks);
    assert.deepEqual(team.members, before.members);
    assert.deepEqual(team.messages.map((message: any) => [message.id, message.text]), before.messages.map((message) => [message.id, message.text]));
    assert.equal(team.stop.revocation, "revoked");
    assert.ok(team.stop.members.every((member: any) => member.status === "stopped"));
    const sends = app.prompts.length + app.peerMessages.length;
    const stops = app.stops.length;
    assert.deepEqual((await app.rpc("team.archive", { agentId: "captain" })).team, team);
    await app.restart();
    assert.deepEqual(await currentTeam(app), team);
    const memberHistory = (await app.rpc("team.get", { agentId: team.members[0].agentId })).team;
    assert.equal(memberHistory.id, team.id);
    assert.equal(memberHistory.members[0].agentId, before.members[0].agentId);
    await app.call("captain", "team_status", {});
    assert.equal(app.prompts.length + app.peerMessages.length, sends);
    assert.equal(app.stops.length, stops);
  } finally {
    await app.close();
  }
});

test("archive rejects unfinished tasks, live member turns and queued member work", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = await beginTask(app, "overview");
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending tasks/i);
    await assert.rejects(app.rpc("team.archive", { agentId: task.attempt!.agentId }), /captain/);
    await app.call(task.attempt!.agentId, "team_update", {
      taskId: task.id, attemptId: task.attempt!.id, status: "completed", result: "Repository explained",
    });
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending team work/);
    assert.equal(app.stops.length, 0);
    await endTaskTurn(app, task);
    await app.rpc("team.send", { agentId: "captain", recipient: "researcher", text: "Review the summary", messageId: "pending-coordination" });
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending team work/);
    assert.equal((await currentTeam(app)).archive, undefined);
    const scope = await app.paseo.deliveryScopes.get(team.deliveryScopeId);
    assert.equal(scope.status, "active");
  } finally {
    await app.close();
  }
});

test("archived cleanup failure stays visible across reload and retries the saved executions", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const revoke = app.paseo.deliveryScopes.revoke;
    app.paseo.deliveryScopes.revoke = async () => { throw new Error("Revocation acknowledgement lost"); };
    const first = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.equal(first.status, "archived");
    assert.equal(first.stop.revocation, "unknown");
    assert.match(first.stop.error, /acknowledgement lost/);
    assert.equal(app.stops.length, 0);
    await app.restart();
    assert.deepEqual(await currentTeam(app), first);
    app.paseo.deliveryScopes.revoke = revoke;
    for (const status of ["unknown", "refused", "timed_out", "superseded"]) {
      app.setStopResult(status, `Execution ${status}`);
      const retry = (await app.rpc("team.retry-archive", { agentId: "captain" })).team;
      assert.equal(retry.stop.id, first.stop.id);
      assert.equal(retry.stop.revocation, "revoked");
      assert.equal(retry.stop.members.find((member: any) => member.memberId === "researcher").status, status);
      assert.deepEqual(retry.tasks, first.tasks);
      await assert.rejects(app.rpc("team.resume", { agentId: "captain", reason: "More work" }), /not stopped/);
    }
    app.setStopResult("stopped");
    const done = (await app.rpc("team.retry-archive", { agentId: "captain" })).team;
    assert.ok(done.stop.members.every((member: any) => member.status === "stopped"));
    assert.deepEqual(done.archive, first.archive);
    assert.deepEqual(done.tasks, first.tasks);
  } finally { await app.close(); }
});

test("an in-flight mailbox response cannot change archived history or restart work", async () => {
  const app = await host();
  let release!: () => void;
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = original(id);
      const send = handle.sendWithReceipt;
      handle.sendWithReceipt = async (text, options) => {
        const response = await send(text, options);
        entered();
        await gate;
        return response;
      };
      return handle;
    };
    const sending = app.rpc("team.send", { agentId: "captain", recipient: "researcher", text: "Queued update", messageId: "in-flight" });
    await started;
    app.paseo.deliveryScopes.revoke = async () => { throw new Error("Disconnected"); };
    await app.rpc("team.stop", { agentId: "captain", reason: "Cancel work" });
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    const sends = app.prompts.length + app.peerMessages.length;
    release();
    await sending;
    assert.deepEqual(await currentTeam(app), archived);
    assert.equal(app.prompts.length + app.peerMessages.length, sends);
    await assert.rejects(app.rpc("team.retry-message", { agentId: "captain", messageId: "in-flight" }), /not accepting messages/);
  } finally {
    release?.();
    await app.close();
  }
});

test("archive keeps failed and cancelled history and includes detached members without stopping later human runs", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, tasks: [plan.tasks[0], { ...plan.tasks[0], id: "failed-work" }, { ...plan.tasks[0], id: "cancelled-work" }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const failed = await beginTask(app, "failed-work");
    await app.call(failed.attempt!.agentId, "team_update", { taskId: failed.id, attemptId: failed.attempt!.id, status: "failed", result: "Source unavailable" });
    await endTaskTurn(app, failed);
    const active = (await currentTeam(app)).tasks.find((task) => task.id === "cancelled-work")!;
    await app.rpc("team.stop", { agentId: "captain", reason: "End remaining work" });
    const member = app.agents.get(active.attempt!.agentId)!;
    member.labels = {};
    member.status = "running";
    member.activeTurn = { turnId: "new-human-turn", startedAt: "2026-11-05T00:00:00.000Z" };
    app.agents.get("captain")!.archivedAt = "2026-11-05T00:00:00.000Z";
    const before = await currentTeam(app);
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.deepEqual(archived.tasks.map((task: any) => [task.status, task.result]), before.tasks.map((task) => [task.status, task.result]));
    assert.deepEqual(archived.tasks.map((task: any) => task.status), ["completed", "failed", "cancelled"]);
    assert.ok(archived.stop.members.some((entry: any) => entry.agentId === member.id));
    assert.ok(app.stops.every((execution: any) => execution.turnId !== "new-human-turn"));
    assert.equal(member.activeTurn.turnId, "new-human-turn");
    await app.hooks.get("agent.turn.after")!({ agent: member, turnId: active.attempt!.execution!.turnId, outcome: { kind: "failed", error: { message: "Late failure" } } }, { paseo: app.paseo });
    assert.deepEqual((await currentTeam(app)).tasks, archived.tasks);
    const snapshot = await app.rpc("team.get", { agentId: member.id });
    assert.equal(snapshot.team.id, archived.id);
    assert.equal(snapshot.nativeMembers[0].agentId, member.id);
    await assert.rejects(app.call(member.id, "team_update", { taskId: active.id, attemptId: active.attempt!.id, status: "completed", result: "Late result" }), /terminal/);
  } finally { await app.close(); }
});

test("archive waits for delivered member coordination to finish", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await app.rpc("team.send", { agentId: "captain", recipient: "researcher", text: "Check the saved summary", messageId: "coordination" });
    const team = await currentTeam(app);
    const memberId = team.members[0].agentId!;
    const execution = { agentId: memberId, runtimeId: "runtime-1", runId: "coordination-run", turnId: "coordination-turn" };
    app.receipts.set(`${memberId}:coordination`, { status: "delivered", execution });
    const native = app.agents.get(memberId)!;
    native.status = "running";
    native.activeTurn = { turnId: execution.turnId, startedAt: "2026-11-05T00:00:00.000Z" };
    await currentTeam(app);
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending team work/);
    assert.equal(app.stops.length, 0);
    native.status = "idle";
    native.activeTurn = null;
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.equal(archived.status, "archived");
    assert.ok(app.stops.some((stopped) => JSON.stringify(stopped) === JSON.stringify(execution)));
  } finally { await app.close(); }
});

test("archive persistence failure leaves the active team and its deliveries intact", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const before = await currentTeam(app);
    await chmod(join(app.directory, "agent-teams"), 0o500);
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /EACCES|permission/i);
    assert.equal(app.stops.length, 0);
    assert.equal((await app.paseo.deliveryScopes.get(before.deliveryScopeId!)).status, "active");
    assert.deepEqual(await currentTeam(app), before);
  } finally {
    await chmod(join(app.directory, "agent-teams"), 0o700);
    await app.close();
  }
});

test("captain archive returns saved history before confirming its own execution stop", { timeout: 3000 }, async () => {
  const app = await host();
  let gate: ReturnType<TestHost["holdStop"]> | undefined;
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "archive-run", turnId: "archive-turn" });
    gate = app.holdStop();
    const saved = await app.call("captain", "team_archive", {});
    assert.equal(saved.status, "archived");
    assert.equal(saved.archive.source, "captain");
    assert.equal(saved.stop.source.kind, "captain");
    await gate.started;
    app.setCapturedExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "human-run", turnId: "human-turn" });
    assert.equal((await currentTeam(app)).status, "archived");
    gate.release();
    const completed = (await app.rpc("team.retry-archive", { agentId: "captain" })).team;
    assert.ok(completed.stop.members.every((member: any) => member.status === "stopped"));
    assert.ok(app.stops.some((execution: any) => execution.runId === "archive-run"));
    assert.ok(app.stops.every((execution: any) => execution.runId !== "human-run"));
  } finally {
    gate?.release();
    await app.close();
  }
});

test("archived quality results retain the delivery audit when workspace files change", async () => {
  const app = await host();
  try {
    await qualityFlow(app, [integrationTask]);
    await passTask(app, "overview", () => writeFile(join(app.workspace, "docs/entry.md"), "Delivered implementation\n"));
    await passTask(app, "review");
    await passTask(app, "integrate");
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.equal(archived.delivery.status, "passed");
    await writeFile(join(app.workspace, "docs/entry.md"), "Later unrelated work\n");
    await app.restart();
    assert.deepEqual(await currentTeam(app), archived);
  } finally { await app.close(); }
});

test("archive cleans every saved member after native parent archive and preserves a detached member's new human run", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "checker", name: "Checker", role: "Check references" }],
      tasks: [plan.tasks[0], { ...plan.tasks[0], id: "check", memberId: "checker" }],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await passTask(app, "check");
    const before = await currentTeam(app);
    app.agents.get("captain")!.archivedAt = "2026-11-05T00:00:00.000Z";
    const detached = app.agents.get(before.members[0].agentId!)!;
    detached.labels = {};
    detached.status = "running";
    detached.activeTurn = { turnId: "human-detached-turn", startedAt: "2026-11-05T00:00:00.000Z" };
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    for (const member of before.members) {
      assert.ok(app.stops.some((execution: any) => execution.agentId === member.agentId));
      assert.equal(archived.stop.members.find((entry: any) => entry.agentId === member.agentId).status, "stopped");
      assert.ok(app.agents.has(member.agentId!));
    }
    assert.ok(app.stops.every((execution: any) => execution.turnId !== "human-detached-turn"));
    assert.equal(detached.activeTurn.turnId, "human-detached-turn");
  } finally { await app.close(); }
});

test("archive cannot discard a failed assignment whose native execution is still running", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const create = app.paseo.agents.create;
    app.paseo.agents.create = async (options) => {
      const handle = await create(options);
      handle.captureExecution = async () => {
        const member = app.agents.get(handle.id)!;
        member.status = "running";
        member.activeTurn = { turnId: "unconfirmed-assignment", startedAt: "2026-11-05T00:00:00.000Z" };
        throw new Error("Capture acknowledgement lost after assignment started");
      };
      return handle;
    };
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /Capture acknowledgement lost/);
    const team = await currentTeam(app);
    assert.equal(team.tasks[0].status, "failed");
    assert.equal(team.tasks[0].attempt!.execution, undefined);
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending team work/);
    assert.equal(app.stops.length, 0);
    assert.equal((await currentTeam(app)).archive, undefined);
  } finally { await app.close(); }
});

test("reassignment persists a revoked attempt before stopping and leaves unrelated work running", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }, { id: "other", name: "Other", role: "Independent" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "independent", memberId: "other" }],
    });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    const independent = team.tasks[1].attempt;
    const gate = app.holdStop();
    const moving = app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "New reviewer", requestId: "handoff-1" });
    const entered = await Promise.race([gate.started.then(() => true), moving.then(() => false)]);
    assert.equal(entered, true);
    const pending = await currentTeam(app);
    assert.equal(pending.handoffs?.[0].status, "pending");
    assert.ok(pending.tasks[0].attempt?.revokedAt);
    assert.equal(app.prompts.length, 2);
    assert.equal((await app.paseo.deliveryScopes.get(old.deliveryScopeId)).status, "revoked");
    assert.equal((await app.paseo.deliveryScopes.get(independent.deliveryScopeId)).status, "active");
    await assert.rejects(app.call(old.agentId, "team_update", { taskId: "overview", attemptId: old.id, status: "in_progress" }), /revoked|stale/);
    gate.release();
    const result = (await moving).team;
    assert.equal(result.handoffs[0].status, "completed");
    assert.equal(result.tasks[0].attempt.memberId, "replacement");
    assert.notEqual(result.tasks[0].attempt.id, old.id);
    assert.equal(result.tasks[0].attemptHistory[0].id, old.id);
    assert.equal(app.prompts.length, 3);
    assert.deepEqual(app.stops, [old.execution]);
  } finally { await app.close(); }
});

test("an unconfirmed handoff survives restart and Resume, then retries its original identity once", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.setStopResult("timed_out", "The tool is still running");
    const input = { agentId: "captain", taskId: "overview", memberId: "replacement", requestId: "retry-handoff", reason: "Retry work" };
    const waiting = (await app.rpc("team.reassign", input)).team;
    assert.equal(waiting.handoffs[0].members[0].status, "timed_out");
    await app.restart();
    assert.equal((await app.rpc("team.reassign", input)).team.handoffs.length, 1);
    await app.rpc("team.stop", { agentId: "captain", reason: "Pause" });
    await app.rpc("team.resume", { agentId: "captain", reason: "Continue" });
    assert.equal((await currentTeam(app)).tasks[0].attempt?.id, team.tasks[0].attempt.id);
    assert.equal(app.prompts.length, 1);
    app.setStopResult("stopped");
    await app.rpc("team.retry-stop", { agentId: "captain" });
    const [first, second] = await Promise.all([
      app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "retry-handoff" }),
      app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "retry-handoff" }),
    ]);
    assert.equal(first.team.tasks[0].attempt.id, second.team.tasks[0].attempt.id);
    assert.equal(first.team.tasks[0].attempt.memberId, "replacement");
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});

test("member removal stops coordination deliveries and returns unfinished work to the shared queue", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }], tasks: [...plan.tasks, { ...plan.tasks[0], id: "later", dependencies: ["overview"] }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    await app.call("captain", "team_send", { recipient: "researcher", text: "Coordination", messageId: "old-coordination" });
    const removed = (await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Change team", requestId: "remove-1" })).team;
    assert.ok(removed.members[0].removedAt);
    assert.equal(removed.members[0].agentId, old.agentId);
    assert.equal(removed.messages[0].status, "revoked");
    assert.equal(removed.tasks[0].attempt.memberId, "replacement");
    assert.equal(removed.tasks[1].memberId, undefined);
    assert.equal(removed.tasks[1].status, "pending");
    await assert.rejects(app.call("captain", "team_send", { recipient: "researcher", text: "Late coordination" }), /removed|handoff/);
    await assert.rejects(app.call(old.agentId, "team_send", { recipient: "captain", text: "Late report", sourceAttemptId: old.id }), /removed|handoff|source/);
    assert.ok(app.agents.has(old.agentId));
  } finally { await app.close(); }
});

test("captain takeover needs the user's request, owns one ready task, and can update through its real identity", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, tasks: [...plan.tasks, { ...plan.tasks[0], id: "later", dependencies: ["overview"] }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const input = { taskId: "overview", memberId: "captain", reason: "User takeover", requestId: "captain-takeover" };
    await assert.rejects(app.call("captain", "team_reassign", input), /explicit user/);
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-run", turnId: "takeover-turn" });
    const taken = await app.call("captain", "team_reassign", input);
    const attempt = taken.tasks[0].attempt;
    assert.equal(attempt.memberId, "captain");
    assert.equal(taken.tasks[0].status, "in_progress");
    assert.equal((await app.call("captain", "team_claim", {})).attempt.id, attempt.id);
    await assert.rejects(app.call(team.tasks[0].attempt.agentId, "team_reassign", input, "captain"), /captain/);
    await assert.rejects(app.call(team.tasks[0].attempt.agentId, "team_update", { taskId: "overview", attemptId: attempt.id, status: "failed", result: "Forgery" }), /stale|belong/);
    app.user("captain", "Captain take over: later");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "second-request", turnId: "second-request-turn" });
    await assert.rejects(app.call("captain", "team_reassign", { ...input, taskId: "later", requestId: "takeover-later" }), /busy|dependencies/);
    const completed = await app.call("captain", "team_update", { taskId: "overview", attemptId: attempt.id, status: "completed", result: "Captain result" });
    assert.equal(completed.status, "completed");
    await assert.rejects(app.rpc("team.reassign", { agentId: "captain", ...input, memberId: "researcher", requestId: "repeat-completed" }), /completed/);
  } finally { await app.close(); }
});

test("an unfinished captain takeover returns to the member pool after its captured turn stops", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Captain take over: overview");
    const execution = { agentId: "captain", runtimeId: "runtime-1", runId: "takeover-run", turnId: "takeover-turn" };
    app.setExecution(execution);
    const taken = await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "User takeover", requestId: "takeover" });
    app.setExecution({ ...execution, runId: "human-run", turnId: "human-turn" });
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get("captain"), turnId: "takeover-turn", outcome: { kind: "completed" } }, { paseo: app.paseo });
    const released = await currentTeam(app);
    assert.equal(released.tasks[0].attempt?.memberId, "researcher");
    assert.equal(released.tasks[0].attemptHistory?.at(-1)?.id, taken.tasks[0].attempt.id);
    assert.ok(app.stops.some((captured: any) => captured.runId === "takeover-run"));
    assert.ok(!app.stops.some((captured: any) => captured.runId === "human-run"));
    await assert.rejects(app.call("captain", "team_update", { taskId: "overview", attemptId: taken.tasks[0].attempt.id, status: "completed", result: "Late captain result" }), /stale/);
  } finally { await app.close(); }
});

test("failed and cancelled tasks retry explicitly and reject stale updates or reports", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const first = team.tasks[0].attempt;
    await app.call(first.agentId, "team_update", { taskId: "overview", attemptId: first.id, status: "failed", result: "First attempt failed" });
    await assert.rejects(app.call(first.agentId, "team_update", { taskId: "overview", attemptId: first.id, status: "in_progress" }), /terminal/);
    const retry = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "researcher", reason: "Try again", requestId: "retry-failed" })).team;
    assert.equal(retry.tasks[0].status, "claimed");
    assert.equal(retry.tasks[0].attemptHistory[0].result, "First attempt failed");
    assert.equal(retry.messages.find((message: any) => message.id === "result:" + first.id).status, "revoked");
    await assert.rejects(app.call(first.agentId, "team_send", { recipient: "captain", text: "Old failure", sourceAttemptId: first.id }), /source attempt/);
    await app.rpc("team.stop", { agentId: "captain", reason: "Pause" });
    await app.rpc("team.resume", { agentId: "captain", reason: "Continue" });
    assert.equal((await currentTeam(app)).tasks[0].status, "cancelled");
    const next = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "researcher", reason: "Resume task", requestId: "retry-cancelled" })).team;
    assert.equal(next.tasks[0].status, "claimed");
    assert.equal(next.tasks[0].attemptHistory.length, 2);
    assert.notEqual(next.tasks[0].attempt.id, retry.tasks[0].attempt.id);
  } finally { await app.close(); }
});

test("a revoked tool execution cannot relabel its late report as task-free coordination", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    const send = (await app.tools(old.agentId)).find((tool) => tool.name === "team_send")!;
    await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "Change owner", requestId: "handoff" });
    await assert.rejects(async () => send.execute(send.input.parse({ recipient: "captain", text: "Late coordination" }), {
      agent: { ...app.agents.get(old.agentId)!, workspaceId: "workspace-1", parentAgentId: null },
      paseo: app.paseo, execution: old.execution, signal: new AbortController().signal,
    }), /revoked/);
  } finally { await app.close(); }
});

test("reassignment revokes queued deliveries before replacing work without stopping a newer human run", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    app.setGuidanceResult("queued");
    await app.call("captain", "team_send", { recipient: "researcher", text: "Old instructions", targetTaskId: "overview", targetAttemptId: old.id, messageId: "old-target" });
    await app.call(old.agentId, "team_send", { recipient: "captain", text: "Old progress", sourceAttemptId: old.id, messageId: "old-source" });
    const human = { ...old.execution, runId: "human-run", turnId: "human-turn" };
    app.agents.get(old.agentId)!.status = "running";
    app.agents.get(old.agentId)!.activeTurn = { turnId: human.turnId, startedAt: "2026-11-05T00:00:00Z" };
    const nativeRef = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = nativeRef(id);
      const capture = handle.captureExecution;
      handle.captureExecution = async (options) => options?.messageId ? capture(options) : human;
      return handle;
    };
    const result = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "New owner", requestId: "handoff" })).team;
    assert.equal(result.tasks[0].attempt.memberId, "replacement");
    assert.ok(result.messages.every((message: any) => message.status === "revoked"));
    assert.ok(!app.stops.some((execution: any) => execution.runId === "human-run"));
    assert.equal(app.agents.get(old.agentId)!.activeTurn?.turnId, "human-turn");
    await assert.rejects(app.rpc("team.retry-message", { agentId: "captain", messageId: "old-target" }), /target attempt/);
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get(old.agentId), turnId: old.execution.turnId, outcome: { kind: "failed", error: { message: "Late error" } } }, { paseo: app.paseo });
    assert.equal((await currentTeam(app)).tasks[0].attempt?.id, result.tasks[0].attempt.id);
  } finally { await app.close(); }
});

test("a busy replacement or failed durable handoff leaves the original attempt valid", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Other" }], tasks: [...plan.tasks, { ...plan.tasks[0], id: "other", memberId: "replacement" }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    const input = { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "New owner", requestId: "handoff" };
    await assert.rejects(app.rpc("team.reassign", input), /busy/);
    await chmod(join(app.directory, "agent-teams"), 0o500);
    await assert.rejects(app.rpc("team.reassign", { ...input, memberId: "researcher" }));
    assert.equal(app.stops.length, 0);
    assert.equal((await app.paseo.deliveryScopes.get(old.deliveryScopeId)).status, "active");
    assert.equal((await currentTeam(app)).tasks[0].attempt?.revokedAt, undefined);
  } finally { await chmod(join(app.directory, "agent-teams"), 0o700); await app.close(); }
});

test("a captain handing off its own execution releases the tool before waiting for termination", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-run", turnId: "takeover-turn" });
    await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "Take over", requestId: "takeover" });
    const gate = app.holdStop();
    let returned = false;
    const tool = app.call("captain", "team_reassign", { taskId: "overview", memberId: "researcher", reason: "Return to member", requestId: "return-to-member" }).then((team) => { returned = true; return team; });
    await gate.started;
    assert.equal(returned, true, "the invocation must finish before native draining waits for it");
    gate.release();
    const result = await tool;
    assert.equal(result.handoffs.at(-1).status, "pending");
    await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "return-to-member" });
    assert.equal((await currentTeam(app)).tasks[0].attempt?.memberId, "researcher");
  } finally { await app.close(); }
});

test("a takeover whose stop outlives the captain turn can still finish its original handoff into the queue", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-run", turnId: "takeover-turn" });
    app.setStopResult("refused", "Tool still running");
    const waiting = await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "Take over", requestId: "takeover" });
    assert.equal(waiting.handoffs[0].status, "pending");
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get("captain"), turnId: "takeover-turn", outcome: { kind: "completed" } }, { paseo: app.paseo });
    app.setStopResult("stopped");
    const retried = (await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "takeover" })).team;
    assert.equal(retried.handoffs.length, 1);
    assert.equal(retried.handoffs[0].status, "completed");
    assert.equal(retried.tasks[0].attempt.memberId, "researcher");
  } finally { await app.close(); }
});

test("a message already preparing native delivery cannot escape a concurrent handoff", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = team.tasks[0].attempt;
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      const send = handle.sendWithReceipt;
      handle.sendWithReceipt = async (text, options) => { enter(); await gate; return send(text, options); };
      return handle;
    };
    const sending = app.call("captain", "team_send", { recipient: "researcher", targetTaskId: "overview", targetAttemptId: old.id, messageId: "inflight", text: "Old instructions" });
    await entered;
    const handed = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "New owner", requestId: "handoff" })).team;
    release();
    await sending;
    assert.equal((await currentTeam(app)).messages.find((message) => message.id === "inflight")?.status, "revoked");
    assert.equal(app.peerMessages.length, 0);
    assert.equal(handed.tasks[0].attempt.memberId, "replacement");
  } finally { await app.close(); }
});

test("failed delivery revocation keeps the handoff retryable without invoking native stops", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const revoke = app.paseo.deliveryScopes.revoke;
    app.paseo.deliveryScopes.revoke = async () => { throw new Error("Revocation connection lost"); };
    const waiting = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "researcher", reason: "Retry", requestId: "handoff" })).team;
    assert.equal(waiting.handoffs[0].revocation, "unknown");
    assert.match(waiting.handoffs[0].error, /connection lost/);
    assert.equal(app.stops.length, 0);
    assert.equal(app.prompts.length, 1);
    app.paseo.deliveryScopes.revoke = revoke;
    const retried = (await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "handoff" })).team;
    assert.equal(retried.handoffs.length, 1);
    assert.equal(retried.handoffs[0].status, "completed");
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});

test("a revocation still in progress cannot authorize replacement work", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.paseo.deliveryScopes.revoke = async (id) => ({ id, status: "revoking" });
    const waiting = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "researcher", reason: "Retry", requestId: "handoff" })).team;
    assert.equal(waiting.handoffs[0].status, "pending");
    assert.equal(waiting.handoffs[0].revocation, "unknown");
    assert.equal(app.stops.length, 0);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});

test("a captain can take another ready task after completing its previous takeover turn", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, tasks: [...plan.tasks, { ...plan.tasks[0], id: "later", dependencies: ["overview"] }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-1", turnId: "takeover-turn-1" });
    const first = await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "Take over", requestId: "first" });
    await app.call("captain", "team_update", { taskId: "overview", attemptId: first.tasks[0].attempt.id, status: "completed", result: "Done" });
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get("captain"), turnId: "takeover-turn-1", outcome: { kind: "completed" } }, { paseo: app.paseo });
    app.user("captain", "Captain take over: later");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-2", turnId: "takeover-turn-2" });
    const second = await app.call("captain", "team_reassign", { taskId: "later", memberId: "captain", reason: "Take over next", requestId: "second" });
    assert.equal(second.tasks[1].attempt.memberId, "captain");
    assert.equal(second.tasks[0].attempt.turnEnded, true);
  } finally { await app.close(); }
});

test("captain takeover updates and turn completion select the current team after an earlier discarded draft", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.discard", { agentId: "captain", version: 1 });
    app.user("captain", "Create a new team: Document the startup flow");
    const staged = await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: staged.version });
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover", turnId: "takeover-turn" });
    const taken = await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "Take over", requestId: "takeover" });
    await app.call("captain", "team_update", { taskId: "overview", attemptId: taken.tasks[0].attempt.id, status: "completed", result: "Done" });
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get("captain"), turnId: "takeover-turn", outcome: { kind: "completed" } }, { paseo: app.paseo });
    assert.equal((await currentTeam(app)).tasks[0].attempt?.turnEnded, true);
  } finally { await app.close(); }
});

test("a later automatic captain run cannot reuse a previous human takeover request", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Captain take over: overview");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover", turnId: "takeover-turn" });
    const input = { taskId: "overview", memberId: "captain", reason: "Take over", requestId: "takeover" };
    await app.call("captain", "team_reassign", input);
    await app.hooks.get("agent.turn.after")!({ agent: app.agents.get("captain"), turnId: "takeover-turn", outcome: { kind: "completed" } }, { paseo: app.paseo });
    app.setCapturedExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "automatic-run", turnId: "automatic-turn" });
    await assert.rejects(app.call("captain", "team_reassign", { ...input, requestId: "automatic-takeover" }), /user|request/);
    assert.equal((await currentTeam(app)).tasks[0].attempt?.memberId, "researcher");
  } finally { await app.close(); }
});

test("removing a completed member retains its result and can retry stop confirmation on a completed team", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const { team } = await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const attempt = team.tasks[0].attempt;
    await app.call(attempt.agentId, "team_update", { taskId: "overview", attemptId: attempt.id, status: "in_progress" });
    await app.call(attempt.agentId, "team_update", { taskId: "overview", attemptId: attempt.id, status: "completed", result: "Completed result" });
    app.setStopResult("unknown", "Tool termination not confirmed");
    const waiting = (await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Team complete", requestId: "remove-completed" })).team;
    assert.equal(waiting.status, "completed");
    assert.equal(waiting.handoffs[0].status, "pending");
    app.setStopResult("stopped");
    const removed = (await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "remove-completed" })).team;
    assert.ok(removed.members[0].removedAt);
    assert.equal(removed.tasks[0].result, "Completed result");
    assert.equal(removed.tasks[0].attempt.id, attempt.id);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});

test("archive waits for member handoff and cleans historical work without stopping a removed member's new human run", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }],
    });
    const approved = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    const original = approved.tasks[0].attempt;
    const reassigned = (await app.rpc("team.reassign", {
      agentId: "captain", taskId: "overview", memberId: "replacement",
      reason: "Change owner", requestId: "archive-reassignment",
    })).team;
    const replacement = reassigned.tasks[0].attempt;
    await passTask(app, "overview");
    const sent = (await app.rpc("team.send", {
      agentId: "captain", recipient: "researcher", text: "Retain the research notes",
      messageId: "archive-coordination",
    })).team;
    const coordination = sent.messages.find((message: any) => message.id === "archive-coordination");
    const coordinationExecution = {
      agentId: original.agentId, runtimeId: "runtime-1", runId: "coordination-run", turnId: "coordination-turn",
    };
    app.receipts.set(`${original.agentId}:archive-coordination`, { status: "delivered", execution: coordinationExecution });
    app.setStopResult("unknown", "Coordination termination not confirmed");
    const pending = (await app.rpc("team.remove-member", {
      agentId: "captain", memberId: "researcher", reason: "Research complete", requestId: "archive-removal",
    })).team;
    assert.equal(pending.status, "completed");
    assert.equal(pending.handoffs.at(-1).status, "pending");
    const pendingStops = app.stops.length;
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending handoffs/);
    assert.equal(app.stops.length, pendingStops);
    assert.equal((await currentTeam(app)).archive, undefined);
    await app.restart();
    await assert.rejects(app.rpc("team.archive", { agentId: "captain" }), /pending handoffs/);

    app.setStopResult("stopped");
    await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "archive-removal" });
    app.receipts.set(`${original.agentId}:archive-coordination`, { status: "not_found" });
    const before = await currentTeam(app);
    assert.ok(before.members[0].removedAt);
    assert.deepEqual(before.handoffs!.at(-1)!.members[0].executions, [coordinationExecution]);
    assert.equal(before.messages.find((message) => message.id === "archive-coordination")!.execution, undefined);
    const human = { ...original.execution, runId: "new-human-run", turnId: "new-human-turn" };
    const native = app.agents.get(original.agentId)!;
    native.status = "running";
    native.activeTurn = { turnId: human.turnId, startedAt: "2026-11-05T00:00:00.000Z" };
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      const capture = handle.captureExecution;
      handle.captureExecution = async (options) =>
        id === original.agentId && !options?.messageId ? human : capture(options);
      return handle;
    };
    const stopCount = app.stops.length;
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.equal(archived.status, "archived");
    assert.equal(archived.archive.previousStatus, "completed");
    assert.deepEqual(archived.tasks, before.tasks);
    assert.deepEqual(archived.handoffs, before.handoffs);
    assert.deepEqual(archived.members, before.members);
    for (const scopeId of [original.deliveryScopeId, replacement.deliveryScopeId, coordination.deliveryScopeId]) {
      assert.ok(archived.stop.scopeIds.includes(scopeId), `Cleanup retains scope ${scopeId}`);
      assert.equal((await app.paseo.deliveryScopes.get(scopeId)).status, "revoked");
    }
    const removed = archived.stop.members.find((member: any) => member.agentId === original.agentId);
    assert.deepEqual(new Set(removed.messageIds), new Set([original.assignmentMessageId, "archive-coordination"]));
    assert.deepEqual(removed.executions, [original.execution, coordinationExecution]);
    assert.equal(app.stops.length, stopCount, "Archive reuses the saved stop confirmations");
    assert.deepEqual(new Set(removed.confirmedExecutions.map((execution: unknown) => JSON.stringify(execution))),
      new Set([original.execution, coordinationExecution].map((execution) => JSON.stringify(execution))));
    assert.ok(archived.stop.members.every((member: any) => member.status === "stopped"));
    assert.equal(native.activeTurn.turnId, "new-human-turn");
  } finally { await app.close(); }
});

test("cold recovery revokes the old attempt and waits for its tools before dispatching once", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = await beginTask(app, "overview");
    app.setStopResult("unknown", "The old runtime cannot confirm its tools stopped.");
    await app.restart();
    let team = await currentTeam(app);
    assert.equal(team.tasks[0].attempt?.id, old.attempt!.id);
    assert.ok(team.tasks[0].attempt?.revokedAt);
    assert.equal(team.recovery?.status, "pending");
    assert.equal(app.prompts.length, 1);
    const handoffId = team.tasks[0].handoffId;
    await Promise.all([currentTeam(app), currentTeam(app)]);
    assert.equal((await currentTeam(app)).tasks[0].handoffId, handoffId);
    app.setStopResult("stopped");
    const native = app.agents.get(old.attempt!.agentId)!;
    native.status = "idle";
    native.activeTurn = null;
    team = await currentTeam(app);
    assert.equal(team.recovery?.status, "ready");
    assert.notEqual(team.tasks[0].attempt?.id, old.attempt!.id);
    assert.equal(team.tasks[0].memberId, "researcher");
    assert.equal(team.tasks[0].attemptHistory?.[0].id, old.attempt!.id);
    await Promise.all([currentTeam(app), currentTeam(app)]);
    assert.equal(app.prompts.length, 2);
  } finally {
    await app.close();
  }
});

test("a captain plan requires durable execution binding before accepting team work", async () => {
  const app = await host();
  try {
    const execution = {
      agentId: "captain",
      runtimeId: "captain-runtime",
      runId: "planning",
      turnId: "planning-turn",
    };
    app.setExecution(execution);
    app.setBindingError("Execution ownership could not be persisted.");
    await assert.rejects(
      app.call("captain", "team_plan", plan),
      /ownership could not be persisted/,
    );
    assert.equal(await currentTeam(app), null);
    app.setBindingError(null);
    const staged = await app.call("captain", "team_plan", plan);
    assert.equal(app.bindings.length, 1);
    assert.deepEqual(app.bindings[0], { scopeId: staged.deliveryScopeId, execution });
    assert.deepEqual(staged.captainExecutions, [execution]);
  } finally {
    await app.close();
  }
});

test("cold recovery waits for the captain and retries through duplicate or out-of-order native events", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = await beginTask(app, "overview");
    app.unavailable.add("captain");
    await app.restart();
    const pending = await currentTeam(app);
    assert.equal(pending.recovery?.status, "pending");
    assert.match(pending.recovery!.reason!, /captain session is unavailable/);
    assert.equal(app.prompts.length, 1);
    app.unavailable.delete("captain");
    const native = app.agents.get(old.attempt!.agentId)!;
    native.status = "idle";
    native.activeTurn = null;
    const event = {
      agent: native,
      turnId: old.attempt!.execution!.turnId,
      outcome: { kind: "cancelled", reason: "interrupted" },
    };
    await Promise.all(
      [1, 2, 3].map(() => app.hooks.get("agent.turn.after")!(event, { paseo: app.paseo })),
    );
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery?.status, "ready");
    assert.notEqual(recovered.tasks[0].attempt?.id, old.attempt!.id);
    assert.equal(recovered.tasks[0].status, "claimed");
    assert.equal(app.prompts.length, 2);
  } finally {
    await app.close();
  }
});

test("a failed cold-recovery write cannot revoke or publish replacement work", async () => {
  const app = await host();
  const store = join(app.directory, "agent-teams");
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = await currentTeam(app);
    await app.restart();
    await chmod(store, 0o500);
    await assert.rejects(currentTeam(app), /EACCES|permission/i);
    assert.equal(app.stops.length, 0);
    assert.equal(app.prompts.length, 1);
    await chmod(store, 0o700);
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery?.status, "ready");
    assert.equal(recovered.tasks[0].attemptHistory![0].id, old.tasks[0].attempt!.id);
    assert.equal(app.prompts.length, 2);
  } finally {
    await chmod(store, 0o700);
    await app.close();
  }
});

test("a staged captain execution is reconciled after reload before approval creates member work", async () => {
  const app = await host();
  try {
    const execution = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "planning",
      turnId: "planning-turn",
    };
    app.setExecution(execution);
    const staged = await app.call("captain", "team_plan", plan);
    await app.restart();
    app.setStopResult("unknown", "Planning tools are still running");
    const pending = await currentTeam(app);
    assert.equal(pending.recovery?.status, "pending");
    await assert.rejects(
      app.rpc("team.approve", { agentId: "captain", version: staged.version }),
      /reconciling/,
    );
    assert.equal(app.creations.length, 0);
    app.setStopResult("stopped");
    app.setExecution(null);
    const approved = (
      await app.rpc("team.approve", { agentId: "captain", version: staged.version })
    ).team;
    assert.equal(approved.tasks[0].status, "claimed");
    assert.notEqual(approved.deliveryScopeId, staged.deliveryScopeId);
    assert.equal(app.prompts.length, 1);
  } finally {
    await app.close();
  }
});

test("Stop during cold recovery keeps the cancelled attempt off after Resume", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const old = (await currentTeam(app)).tasks[0].attempt!;
    app.setStopResult("unknown", "Tool still running");
    await app.restart();
    assert.equal((await currentTeam(app)).recovery?.status, "pending");
    await app.rpc("team.stop", { agentId: "captain", reason: "Cancel the work" });
    app.setStopResult("stopped");
    await app.rpc("team.retry-stop", { agentId: "captain" });
    await app.rpc("team.resume", { agentId: "captain", reason: "Allow new work" });
    const resumed = await currentTeam(app);
    assert.equal(resumed.tasks[0].status, "cancelled");
    assert.equal(resumed.tasks[0].attempt?.id, old.id);
    assert.equal(app.prompts.length, 1);
  } finally {
    await app.close();
  }
});

test("explicit Resume binds the new Captain execution before saving running state", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await app.rpc("team.stop", { agentId: "captain", reason: "Pause" });
    const execution = {
      agentId: "captain",
      runtimeId: "runtime-1",
      runId: "resume-run",
      turnId: "resume-turn",
    };
    app.user("captain", "Resume team: New work");
    app.setExecution(execution);
    app.setBindingError("Execution recovery write failed");
    await assert.rejects(
      app.call("captain", "team_resume", { reason: "New work" }),
      /recovery write failed/,
    );
    assert.equal((await currentTeam(app)).status, "stopped");
    app.setBindingError(null);
    const resumed = await app.call("captain", "team_resume", { reason: "New work" });
    assert.equal(resumed.status, "running");
    assert.deepEqual(app.bindings.at(-1), { scopeId: resumed.deliveryScopeId, execution });
    assert.deepEqual(resumed.captainExecutions.at(-1), execution);
  } finally {
    await app.close();
  }
});

test("a reconnected plugin reconciles expired delivery ownership without requiring hook replay", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    await app.paseo.deliveryScopes.revoke(old.deliveryScopeId);
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery?.status, "ready");
    assert.notEqual(recovered.deliveryScopeId, old.deliveryScopeId);
    assert.notEqual(recovered.tasks[0].attempt?.id, old.tasks[0].attempt.id);
    assert.equal(app.prompts.length, 2);
  } finally {
    await app.close();
  }
});

test("recovery returns work from an unavailable member to the shared queue", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "backup", name: "Backup", role: "Take available work" }],
    });
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    app.agents.get(old.tasks[0].attempt.agentId)!.archivedAt = "2026-11-05T00:00:00.000Z";
    await app.restart();
    const recovered = await currentTeam(app);
    assert.equal(recovered.tasks[0].memberId, undefined);
    assert.equal(recovered.tasks[0].attempt?.memberId, "backup");
    assert.equal(recovered.tasks[0].attemptHistory![0].agentId, old.tasks[0].attempt.agentId);
    assert.equal(app.prompts.length, 2);
  } finally {
    await app.close();
  }
});

test("plugin shutdown during member creation cannot dispatch an admitted assignment afterward", async () => {
  const app = await host();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create = app.paseo.agents.create;
  app.paseo.agents.create = async (options) => {
    enter();
    await gate;
    return create(options);
  };
  try {
    await app.call("captain", "team_plan", plan);
    const approving = app.rpc("team.approve", { agentId: "captain", version: 1 });
    await entered;
    await app.restart();
    release();
    const admitted = (await approving).team;
    assert.equal(app.prompts.length, 0);
    assert.equal(
      (await app.paseo.deliveryScopes.get(admitted.tasks[0].attempt.deliveryScopeId)).status,
      "revoked",
    );
    const pending = await currentTeam(app);
    assert.equal(pending.recovery?.status, "pending");
    assert.equal(app.prompts.length, 0);
  } finally {
    release();
    await app.close();
  }
});

test("recovery retains the member who claimed shared work when an earlier member becomes free", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan,
      members: [...plan.members, { id: "backup", name: "Backup", role: "Shared work" }],
      tasks: [plan.tasks[0], { ...plan.tasks[0], id: "shared", memberId: undefined }],
    });
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    assert.equal(old.tasks[1].attempt.memberId, "backup");
    await passTask(app, "overview");
    await app.restart();
    const recovered = await currentTeam(app);
    assert.equal(recovered.tasks[1].attempt?.memberId, "backup");
    assert.equal(recovered.tasks[1].attempt?.agentId, old.tasks[1].attempt.agentId);
  } finally { await app.close(); }
});

test("durable stop confirmation survives a daemon losing the old execution identities", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team;
    const attempt = old.tasks[0].attempt;
    app.receipts.set(attempt.agentId + ":" + attempt.assignmentMessageId, { status: "delivered", execution: attempt.execution });
    await app.rpc("team.stop", { agentId: "captain", reason: "Pause" });
    await app.rpc("team.resume", { agentId: "captain", reason: "Allow new work" });
    const count = app.stops.length;
    app.setStopResult("unknown", "The execution belongs to the previous daemon.");
    await app.restart();
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery?.status, "ready");
    assert.equal(recovered.tasks[0].status, "cancelled");
    assert.equal(app.stops.length, count);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});
test("cold recovery confirms the persisted assignment execution when delivered receipts omit it", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team.tasks[0].attempt;
    app.receipts.set(`${old.agentId}:${old.assignmentMessageId}`, { status: "delivered" });
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      const capture = handle.captureExecution;
      handle.captureExecution = async (options) =>
        id === old.agentId && options?.messageId === old.assignmentMessageId ? null : capture(options);
      return handle;
    };
    await app.restart();
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery?.status, "ready");
    assert.equal(recovered.tasks[0].attemptHistory![0].id, old.id);
    assert.notEqual(recovered.tasks[0].attempt!.id, old.id);
    assert.ok(app.stops.length > 0);
    assert.ok(app.stops.every((execution) => JSON.stringify(execution) === JSON.stringify(old.execution)));
    assert.equal(app.prompts.length, 2);
    await Promise.all([currentTeam(app), currentTeam(app)]);
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});


test("recovery resolves historical assignment receipts while preserving a later human execution", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    const old = (await app.rpc("team.approve", { agentId: "captain", version: 1 })).team.tasks[0].attempt;
    await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "Finish work", requestId: "recorded-history" });
    await passTask(app, "overview");
    const completed = await currentTeam(app);
    app.receipts.set(`${old.agentId}:${old.assignmentMessageId}`, { status: "delivered" });
    const human = { ...old.execution, runId: "later-human-run", turnId: "later-human-turn" };
    const native = app.agents.get(old.agentId)!;
    native.status = "running";
    native.activeTurn = { turnId: human.turnId, startedAt: "2026-11-05T00:00:00.000Z" };
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      const capture = handle.captureExecution;
      handle.captureExecution = async (options) => {
        if (id !== old.agentId) return capture(options);
        return options?.messageId === old.assignmentMessageId ? null : human;
      };
      return handle;
    };
    const stopCount = app.stops.length;
    await app.restart();
    const recovered = await currentTeam(app);
    assert.equal(recovered.recovery!.status, "ready");
    assert.equal(recovered.tasks[0].status, "completed");
    assert.equal(recovered.tasks[0].attempt!.id, completed.tasks[0].attempt!.id);
    assert.equal(recovered.tasks[0].attemptHistory![0].id, old.id);
    assert.equal(native.activeTurn.turnId, human.turnId);
    assert.ok(app.stops.slice(stopCount).every((execution: any) => execution.runId !== human.runId));
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});

test("guidance stop timeouts leave an active task unfinished with its current attempt", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = await beginTask(app, "overview");
    app.setGuidanceResult("refused", "Native stop timed out while tools remained active");
    const { team } = await app.rpc("team.guide", { agentId: "captain", taskId: task.id,
      attemptId: task.attempt!.id, messageId: "timed-out-guidance", text: "Check the entrypoint" });
    assert.equal(team.tasks[0].status, "in_progress");
    assert.equal(team.tasks[0].attempt.id, task.attempt!.id);
    assert.equal(team.tasks[0].guidance.status, "refused");
    assert.match(team.tasks[0].guidance.reason, /timed out/);
    assert.equal(team.tasks[0].result, undefined);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});

test("returning a revised plan stops that version's admitted execution", async () => {
  const app = await host();
  try {
    const first = { agentId: "captain", runtimeId: "runtime-1", runId: "first-plan", turnId: "first-plan-turn" };
    app.setExecution(first);
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.return", { agentId: "captain", version: 1, requirements: "Explain startup" });
    app.user("captain", "Revise plan: Explain startup");
    const revised = { ...first, runId: "revised-plan", turnId: "revised-plan-turn" };
    app.setExecution(revised);
    await app.call("captain", "team_plan", { ...plan, expectedVersion: 1 });
    app.user("captain", "Explain another topic");
    app.setExecution({ ...first, runId: "later-human", turnId: "later-human-turn" });
    await app.rpc("team.return", { agentId: "captain", version: 2 });
    assert.deepEqual(app.stops, [first, revised]);
    assert.equal((await currentTeam(app)).version, 2);
  } finally { await app.close(); }
});

test("handoff waits for a peer continuation's actual execution instead of its expected execution", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Take over" }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = await beginTask(app, "overview");
    app.setGuidanceResult("queued");
    await app.rpc("team.guide", { agentId: "captain", taskId: task.id, attemptId: task.attempt!.id,
      messageId: "unknown-continuation", text: "Use the new requirements" });
    app.receipts.set(`${task.attempt!.agentId}:unknown-continuation`, { status: "delivered" });
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      const capture = handle.captureExecution;
      handle.captureExecution = async (options) => {
        if (options?.messageId === "unknown-continuation") throw new Error("The continuation execution is unknown");
        return capture(options);
      };
      return handle;
    };
    const { team } = await app.rpc("team.reassign", { agentId: "captain", taskId: task.id,
      memberId: "replacement", reason: "Transfer work", requestId: "unknown-peer-handoff" });
    assert.equal(team.handoffs[0].status, "pending");
    assert.match(team.handoffs[0].members[0].reason, /continuation execution is unknown/);
    assert.equal(team.tasks[0].attempt.id, task.attempt!.id);
    assert.equal(app.prompts.length, 1);
    const continued = { ...task.attempt!.execution!, runId: "actual-continuation", turnId: "actual-continuation-turn" };
    app.receipts.set(`${task.attempt!.agentId}:unknown-continuation`, { status: "delivered", execution: continued });
    const retried = (await app.rpc("team.retry-handoff", { agentId: "captain", handoffId: "unknown-peer-handoff" })).team;
    assert.equal(retried.handoffs[0].status, "completed");
    assert.notEqual(retried.tasks[0].attempt.id, task.attempt!.id);
    assert.ok(app.stops.some((execution) => JSON.stringify(execution) === JSON.stringify(continued)));
    assert.equal(app.prompts.length, 2);
  } finally { await app.close(); }
});

for (const action of ["return", "discard"]) {
  test(`the ${action} tool stops its admitted execution without a message ID`, async () => {
    const app = await host();
    try {
      const planning = { agentId: "captain", runtimeId: "runtime-1", runId: "planning", turnId: "planning-turn" };
      app.setExecution(planning);
      await app.call("captain", "team_plan", plan);
      app.user("captain", action === "return" ? "Return plan" : "Discard plan");
      const requesting = { ...planning, runId: `${action}-request`, turnId: `${action}-turn` };
      app.setExecution(requesting);
      app.omitLatestMessageIdentity("captain");
      const result = await app.call("captain", `team_${action}`, { version: 1 });
      assert.equal(result.planningStop.status, "pending");
      const stopped = (await app.rpc("team.retry-plan-stop", { agentId: "captain", version: 1 })).team;
      assert.equal(stopped.planningStop.status, "stopped");
      assert.deepEqual(app.stops, [requesting]);
      assert.equal(app.creations.length, 0);
    } finally { await app.close(); }
  });
}

for (const memberId of ["captain", "broadcast"]) {
  for (const entry of ["plan", "template", "extension", "configuration"]) {
    test(`reserved member ID ${memberId} is rejected through ${entry}`, async () => {
      const app = await host();
      try {
        const member = { id: memberId, name: "Worker", role: "Support" };
        if (entry === "template" || entry === "configuration") {
          app.setSettings({ profiles: [{ id: "reserved", name: "Reserved", mode: "seed", members: [member], tasks: [{ ...plan.tasks[0], memberId }] }] });
          const operation = entry === "configuration"
            ? app.rpc("team.configuration", {})
            : app.call("captain", "team_plan", { goal: plan.goal, profileId: "reserved" });
          await assert.rejects(operation, /reserved/i);
        } else if (entry === "extension") {
          await app.call("captain", "team_plan", plan);
          await app.rpc("team.approve", { agentId: "captain", version: 1 });
          const before = await currentTeam(app);
          await assert.rejects(app.call("captain", "team_extend", { expectedVersion: before.version, members: [member] }), /reserved/i);
          assert.deepEqual((await currentTeam(app)).members, before.members);
        } else {
          await assert.rejects(app.call("captain", "team_plan", { ...plan, members: [member], tasks: [{ ...plan.tasks[0], memberId }] }), /reserved/i);
        }
      } finally { await app.close(); }
    });
  }
}

test("recovery stops a legacy reserved member by its actual agent identity", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const original = await beginTask(app, "overview");
    const statePath = join(app.directory, "agent-teams", "teams.json");
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    saved.teams[0].members[0].id = "captain";
    saved.teams[0].tasks[0].memberId = "captain";
    saved.teams[0].tasks[0].attempt.memberId = "captain";
    await writeFile(statePath, JSON.stringify(saved));
    app.setStopResult("refused", "The worker tool is still running");
    await app.restart();
    const recovered = await currentTeam(app);
    assert.deepEqual(new Set(app.stops.map((execution) => JSON.stringify(execution))),
      new Set([JSON.stringify(original.attempt!.execution)]));
    assert.equal(recovered.recovery?.status, "pending");
    assert.equal(recovered.tasks[0].attempt!.id, original.attempt!.id);
    assert.equal(app.prompts.length, 1);
  } finally { await app.close(); }
});

for (const author of ["removed", "captain"]) {
  test(`automatic repair replaces a ${author} author and keeps independent review`, async () => {
    const app = await host();
    try {
      await stageReviewLoop(app, undefined, [{ id: "replacement", name: "Replacement", role: "Implement changes" }]);
      await app.rpc("team.approve", { agentId: "captain", version: 1 });
      if (author === "captain") {
        app.user("captain", "Captain take over: overview");
        app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "takeover-run", turnId: "takeover-turn" });
        await app.call("captain", "team_reassign", { taskId: "overview", memberId: "captain", reason: "User takeover", requestId: "take-over-quality" });
      }
      const source = await passTask(app, "overview");
      app.setExecution(null);
      if (author === "removed")
        await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Rotate author", requestId: "remove-author" });
      await failReview(app, "review");
      const team = await currentTeam(app);
      const repair = team.tasks.find((task) => task.kind === "repair")!;
      assert.equal(repair.memberId, author === "removed" ? "replacement" : "researcher");
      assert.equal(repair.status, "claimed");
      assert.deepEqual(repair.authorAgentIds, [source.attempt!.agentId]);
      assert.equal(repair.sourceAttemptId, source.attempt!.id);
      await passTask(app, repair.id);
      const recheck = (await currentTeam(app)).tasks.find((task) => task.kind === "review" && task.round === 2)!;
      assert.equal(recheck.attempt!.memberId, "reviewer");
      await passTask(app, recheck.id);
      assert.equal((await currentTeam(app)).tasks.find((task) => task.id === recheck.id)!.status, "completed");
    } finally { await app.close(); }
  });
}

test("removing a member releases capacity while retaining its identity and history", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, ...Array.from({ length: 7 }, (_, i) => ({ id: `spare${i}`, name: `Spare ${i}`, role: "Support" }))] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Replace role", requestId: "remove-author" });
    const before = await currentTeam(app);
    const extended = await app.call("captain", "team_extend", { expectedVersion: before.version, members: [{ id: "replacement", name: "Replacement", role: "Support" }] });
    assert.equal(extended.members.filter((member: Team["members"][number]) => !member.removedAt).length, 8);
    assert.deepEqual(extended.members.find((member: Team["members"][number]) => member.id === "researcher"), before.members[0]);
    assert.deepEqual(extended.tasks[0], before.tasks[0]);
    await assert.rejects(app.call("captain", "team_extend", { expectedVersion: extended.version, members: [{ id: "overflow", name: "Overflow", role: "Support" }] }), /between 1 and 8/);
    await app.rpc("team.remove-member", { agentId: "captain", memberId: "spare0", reason: "Release role", requestId: "remove-spare" });
    const available = await currentTeam(app);
    await assert.rejects(app.call("captain", "team_extend", { expectedVersion: available.version, members: [{ id: "researcher", name: "New researcher", role: "Support" }] }), /unique/);
  } finally { await app.close(); }
});

test("an archived team needs completed cleanup and a later human request before a new draft", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const original = await passTask(app, "overview");
    app.user("captain", "Create a new team: Too early");
    app.setStopResult("unknown", "The old tool is still running");
    const archived = (await app.rpc("team.archive", { agentId: "captain" })).team;
    app.user("captain", "Create a new team: Investigate another goal");
    await assert.rejects(app.call("captain", "team_plan", { ...plan, goal: "Investigate another goal" }), /cleanup/i);
    app.setStopResult("stopped");
    const cleaned = (await app.rpc("team.retry-archive", { agentId: "captain" })).team;
    const next = await app.call("captain", "team_plan", { ...plan, goal: "Investigate another goal" });
    assert.notEqual(next.id, archived.id);
    assert.equal(next.status, "staged");
    assert.equal(next.version, archived.version + 1);
    const snapshot = await app.rpc("team.get", { agentId: "captain", teamId: archived.id });
    assert.deepEqual(snapshot.team, cleaned);
    assert.deepEqual((await app.call("captain", "team_status", { teamId: archived.id })).team, cleaned);
    assert.deepEqual((await app.rpc("team.get", { agentId: original.attempt!.agentId })).team, cleaned);
    assert.deepEqual((await app.rpc("team.get", { agentId: "captain" })).history, [{ id: archived.id, goal: archived.goal, status: "archived" }]);
    await assert.rejects(app.call(original.attempt!.agentId, "team_update", { taskId: original.id, attemptId: original.attempt!.id, status: "failed", result: "Late old result" }), /terminal|stale|stopped/);
    await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: archived.version }), /stale|version/i);
    assert.equal((await currentTeam(app)).id, next.id);
  } finally { await app.close(); }
});

test("a captain execution from an archived team cannot revise the new team's plan", async () => {
  const app = await host();
  try {
    const oldExecution = { agentId: "captain", runtimeId: "runtime-1", runId: "old-planning", turnId: "old-planning-turn" };
    app.setExecution(oldExecution);
    await app.call("captain", "team_plan", plan);
    app.setExecution(null);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    app.user("captain", "Create a new team: Old authorization");
    const old = (await app.rpc("team.archive", { agentId: "captain" })).team;
    assert.equal((await app.call("captain", "team_plan", plan)).id, old.id);
    app.user("captain", "Create a new team: New goal");
    const next = await app.call("captain", "team_plan", { ...plan, goal: "New goal" });
    app.setCapturedExecution(oldExecution);
    await assert.rejects(app.call("captain", "team_plan", { ...plan, expectedVersion: next.version, goal: "Late mutation" }), /revoked/i);
    assert.equal((await currentTeam(app)).goal, "New goal");
  } finally { await app.close(); }
});

for (const action of ["stop", "reassign"]) {
  test(`${action} keeps an admitted assignment unresolved when its execution evidence is missing`, async () => {
    const app = await host();
    try {
      await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "replacement", name: "Replacement", role: "Support" }] });
      await app.rpc("team.approve", { agentId: "captain", version: 1 });
      const original = await beginTask(app, "overview");
      const statePath = join(app.directory, "agent-teams", "teams.json");
      const saved = JSON.parse(await readFile(statePath, "utf8"));
      delete saved.teams[0].tasks[0].attempt.execution;
      await writeFile(statePath, JSON.stringify(saved));
      const ref = app.paseo.agents.ref;
      app.paseo.agents.ref = (id) => {
        const handle = ref(id);
        return { ...handle, captureExecution: async (options) =>
          options?.messageId === original.attempt!.assignmentMessageId ? null : handle.captureExecution(options) };
      };
      const team = action === "stop"
        ? (await app.rpc("team.stop", { agentId: "captain", reason: "Stop uncertain work" })).team
        : (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "replacement", reason: "Replace uncertain work", requestId: "uncertain-handoff" })).team;
      const member = action === "stop" ? team.stop.members.find((member: Team["members"][number]) => member.agentId === original.attempt!.agentId) : team.handoffs[0].members[0];
      assert.equal(member.status, "unknown");
      assert.match(member.reason, /execution.*confirm/i);
      assert.equal(app.prompts.length, 1);
    } finally { await app.close(); }
  });
}

test("automatic repair escalates when the only active member must remain the independent reviewer", async () => {
  const app = await host();
  try {
    await stageReviewLoop(app);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const source = await passTask(app, "overview");
    await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Rotate author", requestId: "remove-only-author" });
    await failReview(app, "review");
    const team = await currentTeam(app);
    const review = team.tasks.find((task) => task.id === "review")!;
    assert.equal(review.escalation?.code, "missing_implementer");
    assert.match(review.escalation!.reason, /independent review/);
    assert.equal(team.tasks.filter((task) => task.kind === "repair").length, 0);
    assert.equal(team.tasks[0].attempt!.agentId, source.attempt!.agentId);
    assert.equal(team.status, "running");
  } finally { await app.close(); }
});

test("Stop retries preserve individual execution confirmations across reload", async () => {
  const app = await host();
  try {
    const earlier = { agentId: "captain", runtimeId: "runtime-1", runId: "earlier-captain", turnId: "earlier-turn" };
    const later = { ...earlier, runId: "later-captain", turnId: "later-turn" };
    app.setExecution(earlier);
    await app.call("captain", "team_plan", plan);
    app.setExecution(null);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.user("captain", "Check progress");
    app.setExecution(later);
    await app.call("captain", "team_extend", { expectedVersion: 1 });
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      return { ...handle, stopExecution: async (execution) => {
        await handle.stopExecution(execution);
        return execution.runId === later.runId ? { status: "refused", reason: "A tool is still running" } : { status: "stopped" };
      } };
    };
    const pending = (await app.rpc("team.stop", { agentId: "captain", reason: "Pause work" })).team;
    assert.equal(pending.stop.members[0].status, "refused");
    assert.deepEqual(pending.stop.members[0].confirmedExecutions, [earlier]);
    app.setExecution(null);
    await app.restart();
    app.paseo.agents.ref = ref;
    const count = app.stops.length;
    const stopped = (await app.rpc("team.retry-stop", { agentId: "captain" })).team;
    assert.deepEqual(app.stops.slice(count), [later]);
    assert.equal(stopped.stop.members[0].status, "stopped");
    assert.deepEqual(new Set(stopped.stop.members[0].confirmedExecutions.map((execution: unknown) => JSON.stringify(execution))),
      new Set([earlier, later].map((execution) => JSON.stringify(execution))));
  } finally { await app.close(); }
});


test("legacy archived teams use native message time to require a later new-team request", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const old = (await app.rpc("team.archive", { agentId: "captain" })).team;
    const statePath = join(app.directory, "agent-teams", "teams.json");
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.teams[0].stop.source.epoch;
    delete saved.teams[0].stop.source.userSeq;
    saved.teams[0].archive.at = "2026-11-05T00:01:00.000Z";
    await writeFile(statePath, JSON.stringify(saved));
    app.user("captain", "Create a new team: Earlier request");
    assert.equal((await app.call("captain", "team_plan", plan)).id, old.id);
    app.user("captain", "Create a new team: Later request", { kind: "human" }, "2026-11-05T00:02:00.000Z");
    const next = await app.call("captain", "team_plan", { ...plan, goal: "Later request" });
    assert.notEqual(next.id, old.id);
    assert.equal(next.status, "staged");
  } finally { await app.close(); }
});

test("removing a legacy captain-named member leaves the real captain's takeover untouched", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "replacement", name: "Replacement", role: "Support" }],
      tasks: [...plan.tasks, { ...plan.tasks[0], id: "captain-task", memberId: "replacement" }],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const worker = await beginTask(app, "overview");
    app.user("captain", "Captain take over: captain-task");
    app.setExecution({ agentId: "captain", runtimeId: "runtime-1", runId: "captain-run", turnId: "captain-turn" });
    await app.call("captain", "team_reassign", { taskId: "captain-task", memberId: "captain", reason: "Take over", requestId: "takeover" });
    const before = await currentTeam(app);
    const statePath = join(app.directory, "agent-teams", "teams.json");
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    saved.teams[0].members[0].id = "captain";
    saved.teams[0].tasks[0].memberId = "captain";
    saved.teams[0].tasks[0].attempt.memberId = "captain";
    await writeFile(statePath, JSON.stringify(saved));
    app.setStopResult("refused", "Worker tools are still running");
    const count = app.stops.length;
    const removed = (await app.rpc("team.remove-member", { agentId: "captain", memberId: "captain", reason: "Replace worker", requestId: "remove-legacy" })).team;
    assert.deepEqual(removed.handoffs.at(-1).taskIds, ["overview"]);
    assert.deepEqual(app.stops.slice(count), [worker.attempt!.execution]);
    assert.equal(removed.handoffs.at(-1).status, "pending");
    assert.deepEqual(removed.tasks[1], before.tasks[1]);
  } finally { await app.close(); }
});

test("repair re-verification returns to active members when its previous verifier was removed", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", {
      ...plan,
      members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }, { id: "replacement", name: "Replacement", role: "Implement" }],
      tasks: [implementationTask,
        { ...implementationTask, id: "verify", kind: "verification", memberId: "researcher", dependencies: ["overview"] },
        { ...implementationTask, id: "review", kind: "review", memberId: "reviewer", reviewedTaskId: "overview", dependencies: ["verify"] }],
    });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    await passTask(app, "verify");
    await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", reason: "Rotate author", requestId: "remove-verifier" });
    await failReview(app, "review");
    const generated = await currentTeam(app);
    const repair = generated.tasks.find((task) => task.kind === "repair")!;
    const verification = generated.tasks.find((task) => task.kind === "verification" && task.round === 2)!;
    assert.equal(verification.memberId, undefined);
    await passTask(app, repair.id);
    await passTask(app, verification.id);
    const review = (await currentTeam(app)).tasks.find((task) => task.kind === "review" && task.round === 2)!;
    await passTask(app, review.id);
    assert.equal((await currentTeam(app)).status, "completed");
  } finally { await app.close(); }
});

test("a later Stop reuses a confirmed proposal after the host forgets its message", async () => {
  const app = await host();
  try {
    const proposal = { agentId: "captain", runtimeId: "runtime-1", runId: "proposal-run", turnId: "proposal-turn" };
    app.setExecution(proposal);
    await app.call("captain", "team_plan", plan);
    app.setExecution(null);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const first = (await app.rpc("team.stop", { agentId: "captain", reason: "Pause" })).team;
    assert.equal(first.stop.members[0].status, "stopped");
    assert.deepEqual(first.stop.members[0].confirmedExecutions, [proposal]);
    await app.rpc("team.resume", { agentId: "captain", reason: "New work" });
    app.forgetExecution("message-0");
    await app.restart();
    const count = app.stops.length;
    const second = (await app.rpc("team.stop", { agentId: "captain", reason: "Stop again" })).team;
    assert.equal(second.stop.members[0].status, "stopped");
    assert.deepEqual(second.stop.members[0].confirmedExecutions, [proposal]);
    assert.equal(second.stop.members[0].reason, undefined);
    assert.equal(app.stops.length, count, "Known stop confirmations survive the host's message retention");
  } finally { await app.close(); }
});

test("a saved proposal still requires its own stop confirmation when message capture expires", async () => {
  const app = await host();
  try {
    const proposal = { agentId: "captain", runtimeId: "runtime-1", runId: "unconfirmed-proposal", turnId: "proposal-turn" };
    app.setExecution(proposal);
    await app.call("captain", "team_plan", plan);
    app.setExecution(null);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    app.forgetExecution("message-0");
    app.setStopResult("refused", "The proposal's tool is still running");
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Pause" })).team;
    assert.equal(stopped.stop.members[0].status, "refused");
    assert.equal(stopped.stop.members[0].reason, "The proposal's tool is still running");
    assert.deepEqual(stopped.stop.members[0].executions, [proposal]);
    assert.equal(stopped.stop.members[0].confirmedExecutions, undefined);
    assert.deepEqual(app.stops.filter((execution: any) => execution.agentId === "captain"), [proposal]);
  } finally { await app.close(); }
});

test("an old member stop confirmation cannot cover a new assignment with missing evidence", async () => {
  const app = await host();
  try {
    await app.call("captain", "team_plan", plan);
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const original = await beginTask(app, "overview");
    const first = (await app.rpc("team.stop", { agentId: "captain", reason: "Pause" })).team;
    const oldMember = first.stop.members.find((member: Team["members"][number]) => member.agentId === original.attempt!.agentId);
    assert.deepEqual(oldMember.confirmedExecutions, [original.attempt!.execution]);
    await endTaskTurn(app, original);
    await app.rpc("team.resume", { agentId: "captain", reason: "Retry work" });
    const reassigned = (await app.rpc("team.reassign", { agentId: "captain", taskId: "overview", memberId: "researcher", reason: "Retry", requestId: "retry-missing-evidence" })).team;
    const current = reassigned.tasks[0].attempt;
    assert.notEqual(current.assignmentMessageId, original.attempt!.assignmentMessageId);
    const statePath = join(app.directory, "agent-teams", "teams.json");
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.teams[0].tasks[0].attempt.execution;
    await writeFile(statePath, JSON.stringify(saved));
    const ref = app.paseo.agents.ref;
    app.paseo.agents.ref = (id) => {
      const handle = ref(id);
      return { ...handle, captureExecution: async (options) =>
        options?.messageId === current.assignmentMessageId ? null : handle.captureExecution(options) };
    };
    const stopped = (await app.rpc("team.stop", { agentId: "captain", reason: "Stop retry" })).team;
    const member = stopped.stop.members.find((member: Team["members"][number]) => member.agentId === original.attempt!.agentId);
    assert.equal(member.status, "unknown");
    assert.match(member.reason, /execution.*confirm/i);
    assert.deepEqual(member.confirmedExecutions, [original.attempt!.execution]);
  } finally { await app.close(); }
});

async function taskWorktree(app: TestHost, id: string) {
  if (!app.workspaces.has("ticket-a")) {
    execFileSync("git", ["init", app.workspace]);
    execFileSync("git", ["-C", app.workspace, "add", "docs"]);
    execFileSync("git", ["-C", app.workspace, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Initial"]);
  }
  const directory = join(app.directory, id);
  execFileSync("git", ["-C", app.workspace, "worktree", "add", "-b", id, directory]);
  app.workspaces.set(id, { id, directory, status: "active", archivedAt: null });
  return directory;
}

test("tasks use native worktree sessions and a fresh context for each assignment", async () => {
  const app = await host();
  try {
    const first = await taskWorktree(app, "ticket-a");
    const second = await taskWorktree(app, "ticket-b");
    await app.call("captain", "team_plan", { ...plan, tasks: [
      { ...plan.tasks[0], workspaceId: "ticket-a" },
      { ...plan.tasks[0], id: "next", workspaceId: "ticket-b", dependencies: ["overview"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const task = await passTask(app, "overview");
    const team = await currentTeam(app);
    const next = team.tasks.find((t) => t.id === "next")!;
    assert.equal(app.agents.get(task.attempt!.agentId)!.cwd, first);
    assert.equal(app.agents.get(next.attempt!.agentId)!.cwd, second);
    assert.notEqual(next.attempt!.agentId, task.attempt!.agentId);
    assert.equal(next.attempt!.workspaceId, "ticket-b");
    assert.equal(next.attempt!.cwd, second);
    await app.call(next.attempt!.agentId, "team_send", { recipient: "captain", text: "Working in ticket-b", sourceAttemptId: next.attempt!.id });
    assert.equal((await currentTeam(app)).messages.at(-1)!.status, "queued");
    assert.equal(app.peerMessages.at(-1)!.text, "Working in ticket-b");
    await assert.rejects(app.call(task.attempt!.agentId, "team_claim", {}), /No assigned task/);
    await passTask(app, "next");
    assert.equal((await currentTeam(app)).status, "completed");
  } finally { await app.close(); }
});

test("quality evidence follows the task worktree and integration rejects unmerged content", async () => {
  const app = await host();
  try {
    const directory = await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }], tasks: [
      { ...implementationTask, workspaceId: "ticket-a" },
      { ...implementationTask, id: "review", kind: "review", reviewedTaskId: "overview", memberId: "reviewer", dependencies: ["overview"] },
      { ...implementationTask, id: "integrate", kind: "integration", dependencies: ["review"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview", () => writeFile(join(directory, "docs/entry.md"), "Worktree implementation\n"));
    const team = await currentTeam(app);
    assert.equal(team.tasks[0]!.scopeAudit!.paths[0], "docs/entry.md");
    assert.equal(team.tasks[1]!.attempt!.workspaceId, "ticket-a");
    await passTask(app, "review");
    await assert.rejects(passTask(app, "integrate"), /Current delivery evidence is incomplete/);
    assert.equal((await currentTeam(app)).tasks.find((t) => t.id === "integrate")!.status, "in_progress");
  } finally { await app.close(); }
});

test("worktree recovery retains changes, creates a fresh attempt, and Stop covers previous sessions", async () => {
  const app = await host();
  try {
    const directory = await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, tasks: [{ ...plan.tasks[0], workspaceId: "ticket-a" }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const previous = await beginTask(app, "overview");
    await writeFile(join(directory, "unfinished.txt"), "Keep this work\n");
    app.agents.get(previous.attempt!.agentId)!.status = "idle";
    app.agents.get(previous.attempt!.agentId)!.activeTurn = null;
    await app.restart();
    const team = await currentTeam(app);
    const attempt = team.tasks[0]!.attempt!;
    assert.notEqual(attempt.agentId, previous.attempt!.agentId);
    assert.equal(attempt.workspaceId, "ticket-a");
    assert.equal(attempt.cwd, directory);
    assert.equal(team.tasks[0]!.attemptHistory!.at(-1)!.cwd, directory);
    assert.equal(await readFile(join(directory, "unfinished.txt"), "utf8"), "Keep this work\n");
    await assert.rejects(app.call(previous.attempt!.agentId, "team_update", { taskId: "overview", attemptId: previous.attempt!.id, status: "completed", result: "Late" }), /stale/);
    const stopped = await app.rpc("team.stop", { agentId: "captain", reason: "Stop all work" });
    assert.ok(stopped.team.stop.members.some((member: any) => member.agentId === previous.attempt!.agentId));
    assert.ok(stopped.team.stop.members.some((member: any) => member.agentId === attempt.agentId));
    assert.equal(stopped.team.stop.revocation, "revoked");
    assert.equal(await readFile(join(directory, "unfinished.txt"), "utf8"), "Keep this work\n");
  } finally { await app.close(); }
});

test("worktree approval rejects unavailable workspaces and other Git repositories", async () => {
  for (const kind of ["missing", "unrelated"]) {
    const app = await host();
    try {
      await taskWorktree(app, "ticket-a");
      if (kind === "unrelated") {
        const directory = join(app.directory, "unrelated");
        execFileSync("git", ["init", directory]);
        app.workspaces.set(kind, { id: kind, directory, status: "active", archivedAt: null });
      }
      await app.call("captain", "team_plan", { ...plan, tasks: [{ ...plan.tasks[0], workspaceId: kind }] });
      await assert.rejects(app.rpc("team.approve", { agentId: "captain", version: 1 }), /unavailable|captain's Git repository/);
      assert.equal(app.creations.length, 0);
      assert.equal((await currentTeam(app)).status, "staged");
    } finally { await app.close(); }
  }
});

test("parallel worktrees can change the same path without shared ownership ambiguity", async () => {
  const app = await host();
  try {
    const first = await taskWorktree(app, "ticket-a");
    const second = await taskWorktree(app, "ticket-b");
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "second", name: "Second", role: "Implement" }], tasks: [
      { ...implementationTask, workspaceId: "ticket-a" },
      { ...implementationTask, id: "second", workspaceId: "ticket-b", memberId: "second" },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await beginTask(app, "second");
    await writeFile(join(second, "docs/entry.md"), "Second implementation\n");
    await passTask(app, "overview", () => writeFile(join(first, "docs/entry.md"), "First implementation\n"));
    assert.deepEqual((await currentTeam(app)).tasks[0]!.scopeAudit!.paths, ["docs/entry.md"]);
    assert.equal(await readFile(join(app.workspace, "docs/entry.md"), "utf8"), "Entrypoint documentation\n");
  } finally { await app.close(); }
});

test("independent review and final integration verify the merged worktree content", async () => {
  const app = await host();
  try {
    const directory = await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "reviewer", name: "Reviewer", role: "Review" }], tasks: [
      { ...implementationTask, workspaceId: "ticket-a" },
      { ...implementationTask, id: "review", kind: "review", reviewedTaskId: "overview", memberId: "reviewer", dependencies: ["overview"] },
      { ...plan.tasks[0], id: "merge", dependencies: ["review"] },
      { ...implementationTask, id: "integrate", kind: "integration", dependencies: ["merge"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview", () => writeFile(join(directory, "docs/entry.md"), "Merged implementation\n"));
    await passTask(app, "review");
    await passTask(app, "merge", async () => {
      execFileSync("git", ["-C", directory, "add", "docs/entry.md"]);
      execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Implementation"]);
      execFileSync("git", ["-C", app.workspace, "merge", "--ff-only", "ticket-a"]);
    });
    await passTask(app, "integrate");
    assert.equal((await currentTeam(app)).delivery!.status, "passed");
    await writeFile(join(app.workspace, "docs/entry.md"), "Later regression\n");
    assert.equal((await currentTeam(app)).delivery!.status, "blocked");
  } finally { await app.close(); }
});

test("a new worktree session does not make the implementation member an independent reviewer", async () => {
  const app = await host();
  try {
    await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, tasks: [
      { ...implementationTask, workspaceId: "ticket-a" },
      { ...implementationTask, id: "review", kind: "review", reviewedTaskId: "overview", dependencies: ["overview"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const author = await passTask(app, "overview");
    assert.notEqual((await currentTeam(app)).tasks[1]!.attempt!.agentId, author.attempt!.agentId);
    await assert.rejects(passTask(app, "review"), /independent reviewer/);
  } finally { await app.close(); }
});

test("removing a worktree member revokes notifications from all of its earlier sessions", async () => {
  const app = await host();
  try {
    await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, tasks: [
      { ...plan.tasks[0], workspaceId: "ticket-a" },
      { ...plan.tasks[0], id: "next", workspaceId: "ticket-a", dependencies: ["overview"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const first = await passTask(app, "overview");
    const removed = await app.rpc("team.remove-member", { agentId: "captain", memberId: "researcher", requestId: "remove-worktree-member", reason: "Remove member" });
    const notification = removed.team.messages.find((m: any) => m.id === "result:" + first.attempt!.id);
    assert.equal(notification.status, "revoked");
    assert.ok(removed.team.handoffs.at(-1).members.some((m: any) => m.agentId === first.attempt!.agentId));
    assert.equal(removed.team.tasks[0].status, "completed");
  } finally { await app.close(); }
});

test("Stop retains a member's earlier coordination-only session after worktree assignment", async () => {
  const app = await host();
  try {
    await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, members: [...plan.members, { id: "later", name: "Later", role: "Implement later" }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview");
    const sent = await app.call("captain", "team_send", { recipient: "later", messageId: "early-coordination", text: "Prepare for work" });
    const oldAgentId = sent.members.find((m: any) => m.id === "later").agentId;
    app.receipts.set(`${oldAgentId}:early-coordination`, { status: "delivered" });
    await currentTeam(app);
    await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "later", memberId: "later", workspaceId: "ticket-a" }] });
    assert.notEqual((await currentTeam(app)).members.find((m) => m.id === "later")!.agentId, oldAgentId);
    const stopped = await app.rpc("team.stop", { agentId: "captain", reason: "Stop coordination too" });
    assert.ok(stopped.team.stop.members.some((m: any) => m.agentId === oldAgentId));
  } finally { await app.close(); }
});

test("verification cannot pass against an unmerged source in another workspace", async () => {
  const app = await host();
  try {
    const directory = await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, tasks: [
      { ...implementationTask, workspaceId: "ticket-a" },
      { ...implementationTask, id: "verify", kind: "verification", sourceTaskId: "overview", workspaceId: "workspace-1", dependencies: ["overview"] },
    ] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    await passTask(app, "overview", () => writeFile(join(directory, "docs/entry.md"), "Only in source worktree\n"));
    await assert.rejects(passTask(app, "verify"), /source content|target content/);
  } finally { await app.close(); }
});

test("an archived finished worktree session does not block the member's next isolated task", async () => {
  const app = await host();
  try {
    await taskWorktree(app, "ticket-a");
    await app.call("captain", "team_plan", { ...plan, tasks: [{ ...plan.tasks[0], workspaceId: "ticket-a" }] });
    await app.rpc("team.approve", { agentId: "captain", version: 1 });
    const first = await passTask(app, "overview");
    app.agents.get(first.attempt!.agentId)!.archivedAt = "2026-11-05T00:00:00Z";
    app.agents.get(first.attempt!.agentId)!.status = "closed";
    const team = await app.call("captain", "team_extend", { expectedVersion: 1, tasks: [{ ...plan.tasks[0], id: "next", workspaceId: "ticket-a" }] });
    assert.equal(team.tasks[1].status, "claimed");
    assert.notEqual(team.tasks[1].attempt.agentId, first.attempt!.agentId);
  } finally { await app.close(); }
});
