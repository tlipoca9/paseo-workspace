import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PluginHookContext,
  PluginHookPayload,
  PluginServerPaseoApi,
} from "@getpaseo/plugin/server";
import {
  SUBAGENT_GUARD_DEFAULTS,
  evaluateAgentCreate,
} from "../../subagent-guard/server/policy.ts";
import {
  BOARD_SETTINGS_DEFAULTS,
  BOARD_TOPIC_ID_KEY,
  type BoardSettings,
  type BoardState,
  type BoardTopic,
  type SubagentModelProfile,
} from "../shared/contracts.ts";
import { createInitialBoardState } from "./board-store.ts";
import type {
  ProviderAgentMode,
  ProviderAllowlistSpec,
  ProviderModelService,
} from "./provider-models.ts";
import {
  MAX_ANCESTOR_HOPS,
  PARENT_AGENT_ID_LABEL,
  SubagentRoutingError,
  classifyModeTier,
  createSubagentRoutingHook,
  mapCrossProviderMode,
  resolveSubagentRewrite,
} from "./subagent-routing.ts";

type CreateRequest = PluginHookPayload<"agent.create.before">["request"];

interface FakeAgentRecord {
  id: string;
  workspaceId: string;
  provider: string;
  model: string | null;
  currentModeId: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
  availableModes?: ProviderAgentMode[];
}

const CLAUDE_MODES: ProviderAgentMode[] = [
  { id: "plan", label: "Plan", colorTier: "planning" },
  { id: "default", label: "Default", colorTier: "safe" },
  { id: "acceptEdits", label: "Accept Edits", colorTier: "moderate" },
  { id: "bypassPermissions", label: "Bypass Permissions", colorTier: "dangerous" },
];

const CODEX_MODES: ProviderAgentMode[] = [
  { id: "read-only", label: "Read Only", colorTier: "planning" },
  { id: "auto", label: "Auto", colorTier: "moderate" },
  { id: "full-access", label: "Full Access", colorTier: "dangerous" },
];

const ANTIGRAVITY_MODES: ProviderAgentMode[] = [
  { id: "plan", label: "Plan" },
  { id: "default", label: "Default" },
  { id: "accept-edits", label: "Accept Edits" },
  { id: "auto", label: "Auto" },
  { id: "full-access", label: "Full Access", colorTier: "dangerous" },
];

const COPILOT_ACP_MODES: ProviderAgentMode[] = [
  { id: "https://agentclientprotocol.com/protocol/session-modes#plan", label: "Plan" },
  { id: "https://agentclientprotocol.com/protocol/session-modes#agent", label: "Agent" },
];

function makeTopic(overrides: Partial<BoardTopic> = {}): BoardTopic {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: overrides.id ?? "topic_alpha",
    title: overrides.title ?? "支付重构",
    columnId: overrides.columnId ?? "active",
    order: overrides.order ?? 0,
    note: overrides.note ?? "",
    dueDate: overrides.dueDate ?? null,
    defaultProjectPath: overrides.defaultProjectPath ?? "/repo/pay",
    workspaceIds: overrides.workspaceIds ?? ["ws_worker"],
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    workerModel: overrides.workerModel ?? null,
    subagentModel: overrides.subagentModel ?? null,
    dispatch: overrides.dispatch ?? null,
    armedWorkspaceIds: overrides.armedWorkspaceIds ?? [],
  };
}

function makeBoardState(topics: BoardTopic[] = []): BoardState {
  const state = createInitialBoardState("2026-01-01T00:00:00.000Z");
  state.topics = topics;
  return state;
}

function makeRequest(overrides: Partial<CreateRequest> = {}): CreateRequest {
  return {
    config: {
      provider: "claude",
      cwd: "/repo/pay",
      model: "claude-opus-4-5",
      modeId: "acceptEdits",
      ...(overrides.config ?? {}),
    },
    env: overrides.env,
    metadata: overrides.metadata ?? {},
    workspaceId: overrides.workspaceId === undefined ? "ws_worker" : overrides.workspaceId,
    labels: overrides.labels === undefined
      ? { [PARENT_AGENT_ID_LABEL]: "agent_parent" }
      : overrides.labels,
    ...(overrides.providerExplicit !== undefined
      ? { providerExplicit: overrides.providerExplicit }
      : {}),
  };
}

function makeHarness(options: {
  topics?: BoardTopic[];
  settings?: Partial<BoardSettings>;
  agents?: Record<string, FakeAgentRecord>;
  cachedAgentIds?: string[];
  allowlists?: Record<string, ProviderAllowlistSpec>;
  modes?: Record<string, ProviderAgentMode[]>;
}) {
  const state = makeBoardState(options.topics ?? []);
  const settings: BoardSettings = { ...BOARD_SETTINGS_DEFAULTS, ...(options.settings ?? {}) };
  const agents = options.agents ?? {};
  const cachedIds = new Set(options.cachedAgentIds ?? Object.keys(agents));
  const lookedUpIds: string[] = [];
  const allowlistCalls: string[] = [];
  const listModesCalls: string[] = [];

  const paseo = {
    agents: {
      ref(id: string) {
        return {
          current() {
            lookedUpIds.push(id);
            return cachedIds.has(id) ? (agents[id] ?? null) : null;
          },
          async refresh() {
            const agent = agents[id];
            return agent ? { agent } : null;
          },
        };
      },
    },
  } as unknown as PluginServerPaseoApi;

  const modelService: Pick<ProviderModelService, "getProviderAllowlist" | "listModes"> = {
    async getProviderAllowlist(provider) {
      allowlistCalls.push(provider);
      return options.allowlists?.[provider] ?? { enabled: false, shownModels: [] };
    },
    async listModes(provider) {
      listModesCalls.push(provider);
      return options.modes?.[provider] ?? [];
    },
  };

  const hook = createSubagentRoutingHook({
    store: { getState: () => structuredClone(state) },
    getSettings: () => settings,
    getModelService: () => modelService,
  });

  const context = { paseo } as unknown as PluginHookContext;
  return { hook, context, lookedUpIds, allowlistCalls, listModesCalls };
}

describe("classifyModeTier", () => {
  it("classifies standard colorTier values, Antigravity unlabeled modes, and Copilot ACP URIs", () => {
    assert.equal(classifyModeTier({ id: "plan", colorTier: "planning" }), "planning");
    assert.equal(classifyModeTier({ id: "default", colorTier: "safe" }), "safe");
    assert.equal(classifyModeTier({ id: "acceptEdits", colorTier: "moderate" }), "moderate");
    assert.equal(classifyModeTier({ id: "bypassPermissions", colorTier: "dangerous" }), "dangerous");

    // Antigravity omits colorTier on non-dangerous modes
    assert.equal(classifyModeTier({ id: "plan" }), "planning");
    assert.equal(classifyModeTier({ id: "read-only" }), "planning");
    assert.equal(classifyModeTier({ id: "readonly" }), "planning");
    assert.equal(classifyModeTier({ id: "default" }), "safe");
    assert.equal(classifyModeTier({ id: "ask" }), "safe");
    assert.equal(classifyModeTier({ id: "accept-edits" }), "moderate");
    assert.equal(classifyModeTier({ id: "acceptedits" }), "moderate");
    assert.equal(classifyModeTier({ id: "auto" }), "moderate");
    assert.equal(classifyModeTier({ id: "auto-review" }), "moderate");
    assert.equal(classifyModeTier({ id: "build" }), "moderate");
    assert.equal(classifyModeTier({ id: "write" }), "moderate");
    assert.equal(classifyModeTier({ id: "full-access", colorTier: "dangerous" }), "dangerous");

    // Copilot ACP URI modes
    assert.equal(
      classifyModeTier({ id: "https://agentclientprotocol.com/protocol/session-modes#plan" }),
      "planning",
    );
    assert.equal(
      classifyModeTier({ id: "https://agentclientprotocol.com/protocol/session-modes#agent" }),
      "moderate",
    );

    // Unknown IDs and unrecognized non-standard colorTier fail closed (null)
    assert.equal(classifyModeTier({ id: "full-access" }), null);
    assert.equal(classifyModeTier({ id: "custom-mode" }), null);
    assert.equal(classifyModeTier({ id: "plan", colorTier: "#ff0000" }), null);
    assert.equal(classifyModeTier({ id: "default", colorTier: "experimental" }), null);
    assert.equal(classifyModeTier(null), null);
  });
});

describe("mapCrossProviderMode", () => {
  it("treats unset parentModeId (null) as constrained moderate, never dangerous", () => {
    const mapped = mapCrossProviderMode({
      parentModeId: null,
      parentModes: CLAUDE_MODES,
      targetProvider: "codex",
      targetModes: CODEX_MODES,
    });
    assert.equal(mapped.parentTier, "moderate");
    assert.equal(mapped.targetTier, "moderate");
    assert.equal(mapped.modeId, "auto");

    // Fails closed if target only offers dangerous mode
    assert.throws(
      () =>
        mapCrossProviderMode({
          parentModeId: null,
          parentModes: CLAUDE_MODES,
          targetProvider: "codex",
          targetModes: [{ id: "full-access", label: "Full Access", colorTier: "dangerous" }],
        }),
      (err: unknown) =>
        err instanceof SubagentRoutingError && err.code === "unsafe_cross_provider_mode",
    );
  });

  it("maps dangerous parent to dangerous target or omits modeId when target has no dangerous mode", () => {
    const withDangerous = mapCrossProviderMode({
      parentModeId: "bypassPermissions",
      parentModes: CLAUDE_MODES,
      targetProvider: "codex",
      targetModes: CODEX_MODES,
    });
    assert.equal(withDangerous.modeId, "full-access");
    assert.equal(withDangerous.targetTier, "dangerous");

    const withoutDangerous = mapCrossProviderMode({
      parentModeId: "bypassPermissions",
      parentModes: CLAUDE_MODES,
      targetProvider: "copilot",
      targetModes: COPILOT_ACP_MODES,
    });
    assert.equal(withoutDangerous.modeId, undefined);
    assert.equal(withoutDangerous.targetTier, null);
  });

  it("maps constrained parent to same or strictly narrower rank and fails closed when no safe mode exists", () => {
    // Claude safe (2) -> Codex has planning (1) and moderate (3): must narrow to planning (1), never widen to moderate (3)
    const narrowed = mapCrossProviderMode({
      parentModeId: "default",
      parentModes: CLAUDE_MODES,
      targetProvider: "codex",
      targetModes: CODEX_MODES,
    });
    assert.equal(narrowed.parentTier, "safe");
    assert.equal(narrowed.targetTier, "planning");
    assert.equal(narrowed.modeId, "read-only");

    // Claude plan (1) -> target only has moderate (3) & dangerous (4): fail closed
    assert.throws(
      () =>
        mapCrossProviderMode({
          parentModeId: "plan",
          parentModes: CLAUDE_MODES,
          targetProvider: "codex",
          targetModes: [
            { id: "auto", label: "Auto", colorTier: "moderate" },
            { id: "full-access", label: "Full Access", colorTier: "dangerous" },
          ],
        }),
      (err: unknown) =>
        err instanceof SubagentRoutingError && err.code === "unsafe_cross_provider_mode",
    );

    // Unknown parent mode fails closed
    assert.throws(
      () =>
        mapCrossProviderMode({
          parentModeId: "mystery-mode",
          parentModes: [{ id: "mystery-mode", label: "Mystery" }],
          targetProvider: "codex",
          targetModes: CODEX_MODES,
        }),
      (err: unknown) =>
        err instanceof SubagentRoutingError && err.code === "unsafe_cross_provider_mode",
    );
  });
});

describe("createSubagentRoutingHook", () => {
  it("returns undefined immediately for root agents without touching store or paseo", async () => {
    let storeTouched = false;
    const hook = createSubagentRoutingHook({
      store: {
        getState() {
          storeTouched = true;
          return makeBoardState();
        },
      },
      getSettings: () => BOARD_SETTINGS_DEFAULTS,
      getModelService: () => {
        throw new Error("should not be called");
      },
    });

    const result = await hook(
      { request: makeRequest({ labels: {} }) },
      { paseo: {} as PluginServerPaseoApi } as PluginHookContext,
    );
    assert.equal(result, undefined);
    assert.equal(storeTouched, false);
  });

  it("propagates Topic metadata to child and resolves grandchildren in 1 hop", async () => {
    const topicPolicy: SubagentModelProfile = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: "low",
      mode: "default",
    };
    const topic = makeTopic({ id: "topic_1", subagentModel: topicPolicy });
    const harness = makeHarness({
      topics: [topic],
      agents: {
        agent_root: {
          id: "agent_root",
          workspaceId: "ws_worker",
          provider: "claude",
          model: "claude-opus-4-5",
          currentModeId: "acceptEdits",
        },
        agent_child: {
          id: "agent_child",
          workspaceId: "ws_other",
          provider: "claude",
          model: "claude-sonnet-4-5",
          currentModeId: "acceptEdits",
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_root" },
          metadata: { [BOARD_TOPIC_ID_KEY]: "topic_1" },
        },
      },
      allowlists: {
        claude: { enabled: true, shownModels: ["claude-sonnet-4-5"] },
      },
    });

    // Child spawned by root: resolves via workspaceId and stamps metadata
    const childResult = await harness.hook(
      {
        request: makeRequest({
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_root" },
          metadata: { existing: true },
        }),
      },
      harness.context,
    );
    assert.equal(childResult?.metadata?.[BOARD_TOPIC_ID_KEY], "topic_1");
    assert.equal(childResult?.metadata?.existing, true);
    assert.equal(childResult?.config.model, "claude-sonnet-4-5");
    assert.equal(childResult?.config.thinkingOptionId, "low");

    // Grandchild spawned by child: resolves in 1 hop from child's metadata without touching agent_root
    harness.lookedUpIds.length = 0;
    const grandResult = await harness.hook(
      {
        request: makeRequest({
          workspaceId: "ws_unrelated",
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_child" },
          config: { provider: "claude", cwd: "/repo/pay", model: "claude-sonnet-4-5", modeId: "acceptEdits" },
        }),
      },
      harness.context,
    );
    assert.deepEqual(harness.lookedUpIds, ["agent_child"]);
    assert.equal(grandResult?.metadata?.[BOARD_TOPIC_ID_KEY], "topic_1");
  });

  it("guards against ancestor cycles and exceeds-max-hops chains, falling back to request.workspaceId", async () => {
    const topic = makeTopic({
      id: "topic_fallback",
      workspaceIds: ["ws_req_fallback"],
      subagentModel: {
        provider: "claude",
        model: "claude-haiku-4-5",
        thinkingOptionId: null,
        mode: "default",
      },
    });
    const cycleAgents: Record<string, FakeAgentRecord> = {
      a1: {
        id: "a1",
        workspaceId: "ws_none",
        provider: "claude",
        model: "claude-opus-4-5",
        currentModeId: "acceptEdits",
        labels: { [PARENT_AGENT_ID_LABEL]: "a2" },
      },
      a2: {
        id: "a2",
        workspaceId: "ws_none",
        provider: "claude",
        model: "claude-opus-4-5",
        currentModeId: "acceptEdits",
        labels: { [PARENT_AGENT_ID_LABEL]: "a1" },
      },
    };
    const cycleHarness = makeHarness({
      topics: [topic],
      agents: cycleAgents,
      allowlists: { claude: { enabled: true, shownModels: ["claude-haiku-4-5"] } },
    });
    const cycleResult = await cycleHarness.hook(
      {
        request: makeRequest({
          workspaceId: "ws_req_fallback",
          labels: { [PARENT_AGENT_ID_LABEL]: "a1" },
        }),
      },
      cycleHarness.context,
    );
    assert.deepEqual(cycleHarness.lookedUpIds, ["a1", "a2"]);
    assert.equal(cycleResult?.metadata?.[BOARD_TOPIC_ID_KEY], "topic_fallback");
    assert.equal(cycleResult?.config.model, "claude-haiku-4-5");

    // Deep chain > MAX_ANCESTOR_HOPS stops at MAX_ANCESTOR_HOPS
    const deepAgents: Record<string, FakeAgentRecord> = {};
    for (let i = 0; i < MAX_ANCESTOR_HOPS + 4; i++) {
      deepAgents[`n${i}`] = {
        id: `n${i}`,
        workspaceId: "ws_none",
        provider: "claude",
        model: "claude-opus-4-5",
        currentModeId: "acceptEdits",
        labels: i < MAX_ANCESTOR_HOPS + 3 ? { [PARENT_AGENT_ID_LABEL]: `n${i + 1}` } : {},
      };
    }
    const deepHarness = makeHarness({
      topics: [topic],
      agents: deepAgents,
      cachedAgentIds: [], // Also verifies refresh() fallback when current() returns null
    });
    await deepHarness.hook(
      {
        request: makeRequest({
          workspaceId: "ws_other",
          labels: { [PARENT_AGENT_ID_LABEL]: "n0" },
        }),
      },
      deepHarness.context,
    );
    assert.equal(deepHarness.lookedUpIds.length, MAX_ANCESTOR_HOPS);
  });

  it("prioritizes Topic policy over global default, ignores archived Topic, and handles no-policy metadata stamping", async () => {
    const activeTopic = makeTopic({
      id: "topic_active",
      workspaceIds: ["ws_active"],
      subagentModel: { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: null, mode: "default" },
    });
    const archivedTopic = makeTopic({
      id: "topic_archived",
      workspaceIds: ["ws_archived"],
      archived: true,
      subagentModel: { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: null, mode: "default" },
    });
    const noPolicyTopic = makeTopic({
      id: "topic_plain",
      workspaceIds: ["ws_plain"],
      subagentModel: null,
    });
    const globalPolicy: SubagentModelProfile = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: "medium",
      mode: "default",
    };

    const harness = makeHarness({
      topics: [activeTopic, archivedTopic, noPolicyTopic],
      settings: { defaultSubagentModel: globalPolicy },
      agents: {
        p_active: { id: "p_active", workspaceId: "ws_active", provider: "claude", model: "claude-opus-4-5", currentModeId: "acceptEdits" },
        p_archived: {
          id: "p_archived",
          workspaceId: "ws_archived",
          provider: "claude",
          model: "claude-opus-4-5",
          currentModeId: "acceptEdits",
          metadata: { [BOARD_TOPIC_ID_KEY]: "topic_archived" },
        },
        p_plain: { id: "p_plain", workspaceId: "ws_plain", provider: "claude", model: "claude-opus-4-5", currentModeId: "acceptEdits" },
      },
      allowlists: { claude: { enabled: true, shownModels: ["claude-haiku-4-5", "claude-sonnet-4-5"] } },
    });

    // Topic policy wins over global
    const activeRes = await harness.hook(
      { request: makeRequest({ workspaceId: "ws_active", labels: { [PARENT_AGENT_ID_LABEL]: "p_active" } }) },
      harness.context,
    );
    assert.equal(activeRes?.config.model, "claude-haiku-4-5");

    // Archived Topic ignored -> falls back to global policy and does not stamp archived topicId
    const archivedRes = await harness.hook(
      { request: makeRequest({ workspaceId: "ws_archived", labels: { [PARENT_AGENT_ID_LABEL]: "p_archived" } }) },
      harness.context,
    );
    assert.equal(archivedRes?.config.model, "claude-sonnet-4-5");
    assert.equal(archivedRes?.metadata?.[BOARD_TOPIC_ID_KEY], undefined);

    // No policy at all -> still stamps Topic metadata, or returns undefined if already stamped
    const plainHarness = makeHarness({
      topics: [noPolicyTopic],
      settings: { defaultSubagentModel: null },
      agents: {
        p_plain: { id: "p_plain", workspaceId: "ws_plain", provider: "claude", model: "claude-opus-4-5", currentModeId: "acceptEdits" },
      },
    });
    const stamped = await plainHarness.hook(
      { request: makeRequest({ workspaceId: "ws_plain", labels: { [PARENT_AGENT_ID_LABEL]: "p_plain" } }) },
      plainHarness.context,
    );
    assert.equal(stamped?.metadata?.[BOARD_TOPIC_ID_KEY], "topic_plain");
    assert.equal(stamped?.config.model, "claude-opus-4-5");

    const alreadyStamped = await plainHarness.hook(
      {
        request: makeRequest({
          workspaceId: "ws_plain",
          labels: { [PARENT_AGENT_ID_LABEL]: "p_plain" },
          metadata: { [BOARD_TOPIC_ID_KEY]: "topic_plain" },
        }),
      },
      plainHarness.context,
    );
    assert.equal(alreadyStamped, undefined);
  });

  it("enforces default vs force mode semantics cleanly", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_parent",
      workspaceId: "ws_worker",
      provider: "claude",
      model: "claude-opus-4-5",
      currentModeId: "acceptEdits",
    };

    // default mode respects explicit Worker override, still stamps Topic metadata
    const defaultTopic = makeTopic({
      subagentModel: { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: null, mode: "default" },
    });
    const defaultHarness = makeHarness({
      topics: [defaultTopic],
      agents: { agent_parent: parent },
      allowlists: { claude: { enabled: true, shownModels: ["claude-haiku-4-5"] } },
    });
    const respected = await defaultHarness.hook(
      {
        request: makeRequest({
          config: { provider: "claude", cwd: "/repo/pay", model: "claude-sonnet-4-5", modeId: "acceptEdits" },
        }),
      },
      defaultHarness.context,
    );
    assert.equal(respected?.config.model, "claude-sonnet-4-5");
    assert.equal(respected?.metadata?.[BOARD_TOPIC_ID_KEY], defaultTopic.id);
    assert.equal(defaultHarness.allowlistCalls.length, 0);

    // default mode overrides when parent.model is null and provider matches
    const nullModelHarness = makeHarness({
      topics: [defaultTopic],
      agents: { agent_parent: { ...parent, model: null } },
      allowlists: { claude: { enabled: true, shownModels: ["claude-haiku-4-5"] } },
    });
    const nullModelRes = await nullModelHarness.hook(
      {
        request: makeRequest({
          config: { provider: "claude", cwd: "/repo/pay", model: "claude-sonnet-4-5", modeId: "acceptEdits" },
        }),
      },
      nullModelHarness.context,
    );
    assert.equal(nullModelRes?.config.model, "claude-haiku-4-5");

    // force mode overrides explicit Worker choice
    const forceTopic = makeTopic({
      subagentModel: { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: "low", mode: "force" },
    });
    const forceHarness = makeHarness({
      topics: [forceTopic],
      agents: { agent_parent: parent },
      allowlists: { claude: { enabled: true, shownModels: ["claude-haiku-4-5"] } },
    });
    const forced = await forceHarness.hook(
      {
        request: makeRequest({
          config: { provider: "claude", cwd: "/repo/pay", model: "claude-sonnet-4-5", modeId: "acceptEdits" },
          providerExplicit: true,
        }),
      },
      forceHarness.context,
    );
    assert.equal(forced?.config.model, "claude-haiku-4-5");
    assert.equal(forced?.config.thinkingOptionId, "low");
  });

  it("uses providerExplicit in default mode to distinguish explicit same-as-parent from omitted provider", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_antigravity",
      workspaceId: "ws_worker",
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "full-access",
    };
    const defaultPolicy: SubagentModelProfile = {
      provider: "codex",
      model: "gpt-6.3-astra",
      thinkingOptionId: "high",
      mode: "default",
    };
    const topic = makeTopic({ id: "topic_ag", subagentModel: defaultPolicy });
    const harness = makeHarness({
      topics: [topic],
      agents: { agent_antigravity: parent },
      allowlists: { codex: { enabled: true, shownModels: ["gpt-6.3-astra"] } },
      modes: { antigravity: ANTIGRAVITY_MODES, codex: CODEX_MODES },
    });

    // Explicit same-as-parent request must be preserved in default mode (stamps topic metadata only)
    const explicitSame = await harness.hook(
      {
        request: makeRequest({
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_antigravity" },
          config: {
            provider: "antigravity",
            cwd: "/repo/pay",
            model: "gemini-4-neon",
            modeId: "full-access",
            thinkingOptionId: "high",
          },
          providerExplicit: true,
        }),
      },
      harness.context,
    );
    assert.equal(explicitSame?.config.provider, "antigravity");
    assert.equal(explicitSame?.config.model, "gemini-4-neon");
    assert.equal(explicitSame?.config.thinkingOptionId, "high");
    assert.equal(explicitSame?.metadata?.[BOARD_TOPIC_ID_KEY], topic.id);
    assert.equal(harness.allowlistCalls.length, 0);
    assert.equal(harness.listModesCalls.length, 0);

    // Omitted provider (providerExplicit: false) rewrites to defaultSubagentModel
    const inherited = await harness.hook(
      {
        request: makeRequest({
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_antigravity" },
          config: {
            provider: "antigravity",
            cwd: "/repo/pay",
            model: "gemini-4-neon",
            modeId: "full-access",
          },
          providerExplicit: false,
        }),
      },
      harness.context,
    );
    assert.equal(inherited?.config.provider, "codex");
    assert.equal(inherited?.config.model, "gpt-6.3-astra");
    assert.equal(inherited?.config.thinkingOptionId, "high");
    assert.equal(inherited?.config.modeId, "full-access");
    assert.equal(inherited?.metadata?.[BOARD_TOPIC_ID_KEY], topic.id);

    // Cross-provider rewrite fails closed when parent snapshot cannot be loaded (unknown ceiling)
    const missingParentHarness = makeHarness({
      topics: [topic],
      agents: {},
      allowlists: { codex: { enabled: true, shownModels: ["gpt-6.3-astra"] } },
      modes: { antigravity: ANTIGRAVITY_MODES, codex: CODEX_MODES },
    });
    await assert.rejects(
      missingParentHarness.hook(
        {
          request: makeRequest({
            workspaceId: "ws_worker",
            labels: { [PARENT_AGENT_ID_LABEL]: "agent_missing" },
            config: {
              provider: "antigravity",
              cwd: "/repo/pay",
              model: "gemini-4-neon",
              modeId: "plan",
            },
            providerExplicit: false,
          }),
        },
        missingParentHarness.context,
      ),
      (err: unknown) =>
        err instanceof SubagentRoutingError && err.code === "unsafe_cross_provider_mode",
    );
    assert.equal(missingParentHarness.listModesCalls.length, 0);

    // Same-provider rewrite still succeeds when parent snapshot is missing because mode/options stay intact
    const sameProviderMissingParent = makeHarness({
      topics: [
        makeTopic({
          id: "topic_same_missing",
          subagentModel: {
            provider: "antigravity",
            model: "gemini-4-flash",
            thinkingOptionId: null,
            mode: "default",
          },
        }),
      ],
      agents: {},
      allowlists: { antigravity: { enabled: true, shownModels: ["gemini-4-flash"] } },
    });
    const sameRes = await sameProviderMissingParent.hook(
      {
        request: makeRequest({
          workspaceId: "ws_worker",
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_missing" },
          config: {
            provider: "antigravity",
            cwd: "/repo/pay",
            model: "gemini-4-neon",
            modeId: "plan",
          },
          providerExplicit: false,
        }),
      },
      sameProviderMissingParent.context,
    );
    assert.equal(sameRes?.config.provider, "antigravity");
    assert.equal(sameRes?.config.model, "gemini-4-flash");
    assert.equal(sameRes?.config.modeId, "plan");

    // force mode still overrides explicit same-as-parent request
    const forceHarness = makeHarness({
      topics: [makeTopic({ id: "topic_ag_force", subagentModel: { ...defaultPolicy, mode: "force" } })],
      agents: { agent_antigravity: parent },
      allowlists: { codex: { enabled: true, shownModels: ["gpt-6.3-astra"] } },
      modes: { antigravity: ANTIGRAVITY_MODES, codex: CODEX_MODES },
    });
    const forcedSame = await forceHarness.hook(
      {
        request: makeRequest({
          labels: { [PARENT_AGENT_ID_LABEL]: "agent_antigravity" },
          config: {
            provider: "antigravity",
            cwd: "/repo/pay",
            model: "gemini-4-neon",
            modeId: "full-access",
            thinkingOptionId: "high",
          },
          providerExplicit: true,
        }),
      },
      forceHarness.context,
    );
    assert.equal(forcedSame?.config.provider, "codex");
    assert.equal(forcedSame?.config.model, "gpt-6.3-astra");
    assert.equal(forcedSame?.config.thinkingOptionId, "high");
  });

  it("fails closed with actionable SubagentRoutingError on provider_disabled, empty_allowlist, and not_in_allowlist", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_parent",
      workspaceId: "ws_worker",
      provider: "claude",
      model: "claude-opus-4-5",
      currentModeId: "acceptEdits",
    };

    // provider_disabled (Topic source)
    const disabledHarness = makeHarness({
      topics: [
        makeTopic({
          title: "计费改造",
          subagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
        }),
      ],
      agents: { agent_parent: parent },
      allowlists: { codex: { enabled: false, shownModels: ["gpt-5.4-mini"] } },
    });
    await assert.rejects(
      disabledHarness.hook({ request: makeRequest() }, disabledHarness.context),
      (err: unknown) =>
        err instanceof SubagentRoutingError &&
        err.code === "provider_disabled" &&
        err.message.includes("主题「计费改造」") &&
        err.message.includes("codex/gpt-5.4-mini"),
    );

    // empty_allowlist (Global settings source)
    const emptyHarness = makeHarness({
      settings: {
        defaultSubagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
      },
      agents: { agent_parent: parent },
      allowlists: { codex: { enabled: true, shownModels: [] } },
    });
    await assert.rejects(
      emptyHarness.hook({ request: makeRequest() }, emptyHarness.context),
      (err: unknown) =>
        err instanceof SubagentRoutingError &&
        err.code === "empty_allowlist" &&
        err.message.includes("Board & Bot 全局设置") &&
        err.message.includes("codex/gpt-5.4-mini"),
    );

    // not_in_allowlist
    const notAllowedHarness = makeHarness({
      settings: {
        defaultSubagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
      },
      agents: { agent_parent: parent },
      allowlists: { codex: { enabled: true, shownModels: ["gpt-5.4"] } },
    });
    await assert.rejects(
      notAllowedHarness.hook({ request: makeRequest() }, notAllowedHarness.context),
      (err: unknown) =>
        err instanceof SubagentRoutingError &&
        err.code === "not_in_allowlist" &&
        err.message.includes("gpt-5.4"),
    );

    // Inherited parent model is allowed even if allowlist is empty
    const inheritedHarness = makeHarness({
      topics: [
        makeTopic({
          subagentModel: { provider: "claude", model: "claude-opus-4-5", thinkingOptionId: "high", mode: "default" },
        }),
      ],
      agents: { agent_parent: parent },
      allowlists: { claude: { enabled: true, shownModels: [] } },
    });
    const inheritedRes = await inheritedHarness.hook({ request: makeRequest() }, inheritedHarness.context);
    assert.equal(inheritedRes?.config.model, "claude-opus-4-5");
    assert.equal(inheritedRes?.config.thinkingOptionId, "high");
    assert.equal(inheritedHarness.allowlistCalls.length, 0);

    // Unknown parent model (null) must NOT bypass allowlist on same-provider rewrite (default or force)
    for (const mode of ["default", "force"] as const) {
      const unknownParentModelHarness = makeHarness({
        topics: [
          makeTopic({
            subagentModel: { provider: "claude", model: "claude-haiku-4-5", thinkingOptionId: null, mode },
          }),
        ],
        agents: { agent_parent: { ...parent, model: null } },
        allowlists: { claude: { enabled: true, shownModels: [] } },
      });
      await assert.rejects(
        unknownParentModelHarness.hook(
          { request: makeRequest({ providerExplicit: mode === "force" }) },
          unknownParentModelHarness.context,
        ),
        (err: unknown) => err instanceof SubagentRoutingError && err.code === "empty_allowlist",
      );
      assert.equal(unknownParentModelHarness.allowlistCalls.length, 1);
    }
  });

  it("caps cross-provider mode when request.config.modeId is narrower or parent.currentModeId is null", () => {
    // Dangerous parent explicitly requesting plan mode -> must stay planning, not escalate to full-access
    const narrowed = resolveSubagentRewrite({
      request: makeRequest({
        config: {
          provider: "claude",
          cwd: "/repo/pay",
          model: "claude-opus-4-5",
          modeId: "plan",
          providerOptions: { effort: "max" },
          thinkingOptionId: "high",
        },
      }),
      matchedTopic: makeTopic({
        subagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
      }),
      globalPolicy: null,
      parent: { provider: "claude", model: "claude-opus-4-5", currentModeId: "bypassPermissions" },
      targetAllowlist: { enabled: true, shownModels: ["gpt-5.4-mini"] },
      sourceModes: CLAUDE_MODES,
      parentModes: CLAUDE_MODES,
      targetModes: CODEX_MODES,
    });
    assert.equal(narrowed?.config.provider, "codex");
    assert.equal(narrowed?.config.modeId, "read-only");
    assert.equal(narrowed?.config.providerOptions, undefined);
    assert.equal(narrowed?.config.thinkingOptionId, undefined);

    // Unset parent.currentModeId (null -> moderate) must cap even if request.config.modeId was dangerous
    const capped = resolveSubagentRewrite({
      request: makeRequest({
        config: {
          provider: "claude",
          cwd: "/repo/pay",
          model: "claude-opus-4-5",
          modeId: "bypassPermissions",
        },
      }),
      matchedTopic: makeTopic({
        subagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
      }),
      globalPolicy: null,
      parent: { provider: "claude", model: "claude-opus-4-5", currentModeId: null },
      targetAllowlist: { enabled: true, shownModels: ["gpt-5.4-mini"] },
      sourceModes: CLAUDE_MODES,
      parentModes: CLAUDE_MODES,
      targetModes: CODEX_MODES,
    });
    assert.equal(capped?.config.modeId, "auto");
  });
});

describe("paseo-board -> subagent-guard sequential pipeline", () => {
  it("claude -> codex: strips Claude options, maps mode, and passes subagent-guard with defaultSubagentThinking", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_claude",
      workspaceId: "ws_worker",
      provider: "claude",
      model: "claude-opus-4-5",
      currentModeId: "acceptEdits",
    };
    const codexAllowlist: ProviderAllowlistSpec = { enabled: true, shownModels: ["gpt-5.4-mini"] };
    const harness = makeHarness({
      topics: [
        makeTopic({
          subagentModel: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
        }),
      ],
      agents: { agent_claude: parent },
      allowlists: { codex: codexAllowlist },
      modes: { claude: CLAUDE_MODES, codex: CODEX_MODES },
    });

    const incoming = makeRequest({
      labels: { [PARENT_AGENT_ID_LABEL]: "agent_claude" },
      config: {
        provider: "claude",
        cwd: "/repo/pay",
        model: "claude-opus-4-5",
        modeId: "acceptEdits",
        thinkingOptionId: "max",
        providerOptions: { disallowedTools: ["Agent", "Task"], claudeOnlyFlag: true },
      },
    });

    // Stage 1: paseo-board
    const afterBoard = await harness.hook({ request: incoming }, harness.context);
    assert.ok(afterBoard);
    assert.equal(afterBoard.config.provider, "codex");
    assert.equal(afterBoard.config.model, "gpt-5.4-mini");
    assert.equal(afterBoard.config.modeId, "auto");
    assert.equal(afterBoard.config.providerOptions, undefined);
    assert.equal(afterBoard.config.thinkingOptionId, undefined);

    // Stage 2: subagent-guard
    const nextRequest: CreateRequest = {
      ...incoming,
      config: afterBoard.config,
      metadata: afterBoard.metadata ?? incoming.metadata,
    };
    const afterGuard = evaluateAgentCreate(
      nextRequest,
      SUBAGENT_GUARD_DEFAULTS,
      { parent: { provider: parent.provider, model: parent.model }, targetProvider: codexAllowlist },
      "medium",
    );
    assert.ok(afterGuard);
    assert.equal(afterGuard.config.provider, "codex");
    assert.equal(afterGuard.config.model, "gpt-5.4-mini");
    assert.equal(afterGuard.config.modeId, "auto");
    assert.equal(afterGuard.config.thinkingOptionId, "medium");
  });

  it("codex -> claude: strips Codex options, maps mode, and preserves subagent-guard disallowedTools", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_codex",
      workspaceId: "ws_worker",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "full-access",
    };
    const claudeAllowlist: ProviderAllowlistSpec = { enabled: true, shownModels: ["claude-sonnet-4-5"] };
    const harness = makeHarness({
      topics: [
        makeTopic({
          subagentModel: { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: "low", mode: "default" },
        }),
      ],
      agents: { agent_codex: parent },
      allowlists: { claude: claudeAllowlist },
      modes: { codex: CODEX_MODES, claude: CLAUDE_MODES },
    });

    const incoming = makeRequest({
      labels: { [PARENT_AGENT_ID_LABEL]: "agent_codex" },
      config: {
        provider: "codex",
        cwd: "/repo/pay",
        model: "gpt-5.4",
        modeId: "full-access",
        providerOptions: { codexSandbox: "danger-full-access" },
      },
    });

    const afterBoard = await harness.hook({ request: incoming }, harness.context);
    assert.ok(afterBoard);
    assert.equal(afterBoard.config.provider, "claude");
    assert.equal(afterBoard.config.model, "claude-sonnet-4-5");
    assert.equal(afterBoard.config.modeId, "bypassPermissions");
    assert.equal(afterBoard.config.thinkingOptionId, "low");
    assert.equal(afterBoard.config.providerOptions, undefined);

    const nextRequest: CreateRequest = {
      ...incoming,
      config: afterBoard.config,
      metadata: afterBoard.metadata ?? incoming.metadata,
    };
    const afterGuard = evaluateAgentCreate(
      nextRequest,
      SUBAGENT_GUARD_DEFAULTS,
      { parent: { provider: parent.provider, model: parent.model }, targetProvider: claudeAllowlist },
      "medium",
    );
    assert.ok(afterGuard);
    assert.equal(afterGuard.config.thinkingOptionId, "low");
    assert.deepEqual(
      (afterGuard.config.providerOptions as Record<string, unknown>)?.disallowedTools,
      ["Agent", "Task"],
    );
  });

  it("same-provider override preserves modeId & providerOptions and adds subagent-guard disallowedTools", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_claude",
      workspaceId: "ws_worker",
      provider: "claude",
      model: "claude-opus-4-5",
      currentModeId: "plan",
    };
    const claudeAllowlist: ProviderAllowlistSpec = { enabled: true, shownModels: ["claude-sonnet-4-5"] };
    const harness = makeHarness({
      topics: [
        makeTopic({
          subagentModel: { provider: "claude", model: "claude-sonnet-4-5", thinkingOptionId: null, mode: "default" },
        }),
      ],
      agents: { agent_claude: parent },
      allowlists: { claude: claudeAllowlist },
    });

    const incoming = makeRequest({
      labels: { [PARENT_AGENT_ID_LABEL]: "agent_claude" },
      config: {
        provider: "claude",
        cwd: "/repo/pay",
        model: "claude-opus-4-5",
        modeId: "plan",
        thinkingOptionId: "high",
        providerOptions: { customClaudeOpt: "keep-me" },
      },
    });

    const afterBoard = await harness.hook({ request: incoming }, harness.context);
    assert.ok(afterBoard);
    assert.equal(afterBoard.config.model, "claude-sonnet-4-5");
    assert.equal(afterBoard.config.modeId, "plan");
    assert.equal(afterBoard.config.thinkingOptionId, "high");
    assert.equal((afterBoard.config.providerOptions as Record<string, unknown>)?.customClaudeOpt, "keep-me");

    const nextRequest: CreateRequest = {
      ...incoming,
      config: afterBoard.config,
      metadata: afterBoard.metadata ?? incoming.metadata,
    };
    const afterGuard = evaluateAgentCreate(
      nextRequest,
      SUBAGENT_GUARD_DEFAULTS,
      { parent: { provider: parent.provider, model: parent.model }, targetProvider: claudeAllowlist },
      "medium",
    );
    assert.ok(afterGuard);
    assert.equal((afterGuard.config.providerOptions as Record<string, unknown>)?.customClaudeOpt, "keep-me");
    assert.deepEqual(
      (afterGuard.config.providerOptions as Record<string, unknown>)?.disallowedTools,
      ["Agent", "Task"],
    );
  });

  it("Copilot ACP #plan URI mode and Antigravity unlabeled modes pass paseo-board -> subagent-guard cleanly", async () => {
    const parent: FakeAgentRecord = {
      id: "agent_antigravity",
      workspaceId: "ws_worker",
      provider: "antigravity",
      model: "gemini-3-pro",
      currentModeId: "plan",
    };
    const copilotAllowlist: ProviderAllowlistSpec = { enabled: true, shownModels: ["gpt-5.4-mini"] };
    const harness = makeHarness({
      topics: [
        makeTopic({
          subagentModel: { provider: "copilot", model: "gpt-5.4-mini", thinkingOptionId: null, mode: "default" },
        }),
      ],
      agents: { agent_antigravity: parent },
      allowlists: { copilot: copilotAllowlist },
      modes: { antigravity: ANTIGRAVITY_MODES, copilot: COPILOT_ACP_MODES },
    });

    const incoming = makeRequest({
      labels: { [PARENT_AGENT_ID_LABEL]: "agent_antigravity" },
      config: {
        provider: "antigravity",
        cwd: "/repo/pay",
        model: "gemini-3-pro",
        modeId: "plan",
      },
    });

    const afterBoard = await harness.hook({ request: incoming }, harness.context);
    assert.ok(afterBoard);
    assert.equal(afterBoard.config.provider, "copilot");
    assert.equal(afterBoard.config.model, "gpt-5.4-mini");
    assert.equal(
      afterBoard.config.modeId,
      "https://agentclientprotocol.com/protocol/session-modes#plan",
    );

    const nextRequest: CreateRequest = {
      ...incoming,
      config: afterBoard.config,
      metadata: afterBoard.metadata ?? incoming.metadata,
    };
    const afterGuard = evaluateAgentCreate(
      nextRequest,
      SUBAGENT_GUARD_DEFAULTS,
      { parent: { provider: parent.provider, model: parent.model }, targetProvider: copilotAllowlist },
      "medium",
    );
    assert.ok(afterGuard);
    assert.equal(
      afterGuard.config.modeId,
      "https://agentclientprotocol.com/protocol/session-modes#plan",
    );
    assert.equal(afterGuard.config.thinkingOptionId, "medium");
  });
});
