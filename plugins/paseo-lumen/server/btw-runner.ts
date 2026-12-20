import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  BTW_SETTINGS_DEFAULTS,
  type BtwCacheState,
  type BtwHistoryEntry,
  type BtwMode,
  type BtwModeOption,
  type BtwModelOption,
  type BtwSettingsValues,
  type BtwSnapshot,
  type BtwThinkingOption,
  type BtwTurn,
} from "../shared/btw-contracts";
import type {
  PromptAssistCandidate,
  PromptAssistKind,
  PromptAssistTone,
} from "../shared/prompt-assist-contracts";
import { resolveBtwThinkingOption } from "../shared/btw-thinking";
import { BtwAnswerAccumulator } from "./btw-answer";
import {
  buildBtwSystemPrompt,
  buildFollowUpBtwPrompt,
  buildInitialBtwPrompt,
  classifyBtwModePolicy,
  extractMainSessionContext,
  normalizeBtwMode,
  summarizeToolCallForContext,
  type TimelineEntryLike,
} from "./btw-context";
import {
  appendTurn,
  buildBtwThreadSlotKey,
  clearAllIdleTimers,
  countRunningTurns,
  emitSnapshot,
  findReusableThreadBySlot,
  findReusableWarmThread,
  getAgentState,
  getOrCreateAgentState,
  listActiveTempAgentIds,
  nextTurnId,
  registerBtwThread,
  removeBtwThread,
  snapshotForAgent,
  takeAllBtwThreads,
  type BtwThreadRuntime,
} from "./btw-store";
import { buildPromptAssistTurn, parsePromptAssistResponse } from "./prompt-assist";

type PaseoApi = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

const TURN_TIMEOUT_MS = 3 * 60_000;
const MAX_CONCURRENT_TURNS = 4;
const PROVIDER_CACHE_TTL_MS = 5 * 60_000;

interface CachedProviderMeta {
  fetchedAt: number;
  modes: BtwModeOption[];
  models: Array<{
    id: string;
    label: string;
    isDefault?: boolean;
    thinkingOptions?: BtwThinkingOption[] | null;
    defaultThinkingOptionId?: string | null;
  }>;
}

let settings: BtwSettingsValues = { ...BTW_SETTINGS_DEFAULTS };
let boundPaseo: PaseoApi | null = null;
let orphanReapStarted = false;
const providerMetaCache = new Map<string, CachedProviderMeta>();

interface ActiveAssistRun {
  requestId: string;
  canceled: boolean;
  threadTempId: string | null;
}

const activeAssistRuns = new Map<string, ActiveAssistRun>();
let assistCounter = 0;

function nextAssistRequestId(): string {
  assistCounter += 1;
  return `assist-${Date.now()}-${assistCounter}`;
}

export function updateBtwSettings(next: BtwSettingsValues): void {
  settings = { ...BTW_SETTINGS_DEFAULTS, ...next };
}

export function getBtwSettings(): BtwSettingsValues {
  return settings;
}

export function getBoundPaseo(): PaseoApi | null {
  return boundPaseo;
}

async function getProviderMeta(paseo: PaseoApi, provider: string): Promise<CachedProviderMeta> {
  const cached = providerMetaCache.get(provider);
  if (cached && Date.now() - cached.fetchedAt < PROVIDER_CACHE_TTL_MS) {
    return cached;
  }
  const [modesRes, modelsRes] = await Promise.all([
    paseo.providers.listModes(provider).catch(() => ({ modes: [] })),
    paseo.providers.listModels(provider).catch(() => ({ models: [] })),
  ]);
  const meta: CachedProviderMeta = {
    fetchedAt: Date.now(),
    modes: (modesRes.modes ?? []).map((m) => {
      const extra = m as unknown as Record<string, unknown>;
      return {
        id: m.id,
        label: m.label,
        ...(m.description ? { description: m.description } : {}),
        ...(typeof extra.colorTier === "string" ? { colorTier: extra.colorTier } : {}),
      };
    }),
    models: (modelsRes.models ?? []).map((m) => {
      const extra = m as unknown as Record<string, unknown>;
      const rawThinking = Array.isArray(m.thinkingOptions) ? m.thinkingOptions : [];
      return {
        id: m.id,
        label: m.label,
        ...(typeof extra.isDefault === "boolean" ? { isDefault: extra.isDefault } : {}),
        thinkingOptions: rawThinking.map((opt) => {
          const optExtra = opt as unknown as Record<string, unknown>;
          return {
            id: opt.id,
            label: opt.label,
            ...(typeof optExtra.description === "string" && optExtra.description
              ? { description: optExtra.description }
              : {}),
          };
        }),
        defaultThinkingOptionId:
          typeof extra.defaultThinkingOptionId === "string"
            ? extra.defaultThinkingOptionId
            : null,
      };
    }),
  };
  providerMetaCache.set(provider, meta);
  return meta;
}

function resolveModeForProvider(input: {
  requestedMode: string;
  mainProvider: string;
  mainModeId?: string | null;
  targetProvider: string;
  meta: CachedProviderMeta;
}): {
  effectiveMode: string;
  providerModeId?: string;
  label: string;
} {
  const requested = normalizeBtwMode(input.requestedMode);
  const { meta } = input;

  if (requested === "chat-only") {
    const askMode = meta.modes.find((m) => /^ask$/i.test(m.id) || /^ask$/i.test(m.label));
    return {
      effectiveMode: "chat-only",
      providerModeId: askMode?.id,
      label: "Chat only",
    };
  }

  // Empty string -> follow main agent's active mode when on the same provider,
  // otherwise pick a sensible default native mode (`auto`, `agent`, `default`, `plan`).
  let candidate = requested;
  if (!candidate && input.mainProvider === input.targetProvider && input.mainModeId) {
    candidate = input.mainModeId;
  }

  if (candidate) {
    const exact = meta.modes.find((m) => m.id.toLowerCase() === candidate.toLowerCase());
    if (exact) {
      return {
        effectiveMode: exact.id,
        providerModeId: exact.id,
        label: exact.label,
      };
    }
    // Cross-provider fallback mapping (e.g. Antigravity `plan` -> Codex `auto`, or `auto` -> Cursor `agent`).
    if (candidate.toLowerCase() === "plan") {
      const readLike = meta.modes.find((m) => /plan|read|ask/i.test(m.id));
      if (readLike) {
        return { effectiveMode: readLike.id, providerModeId: readLike.id, label: readLike.label };
      }
      return { effectiveMode: "plan", label: "Plan" };
    }
    if (candidate.toLowerCase() === "full-access") {
      const full = meta.modes.find((m) => /full|agent|bypass/i.test(m.id));
      if (full) {
        return { effectiveMode: full.id, providerModeId: full.id, label: full.label };
      }
    }
  }

  // Fallback to a natural execution-capable mode offered by this provider
  const preferred = ["auto", "agent", "default", "plan", "full-access"];
  for (const id of preferred) {
    const match = meta.modes.find((m) => m.id.toLowerCase() === id);
    if (match) {
      return { effectiveMode: match.id, providerModeId: match.id, label: match.label };
    }
  }
  const first = meta.modes[0];
  if (first) {
    return { effectiveMode: first.id, providerModeId: first.id, label: first.label };
  }
  return {
    effectiveMode: candidate || "auto",
    label: candidate || "Auto",
  };
}

function parseProviderTarget(target?: string): { provider: string; model: string } | null {
  const trimmed = target?.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { provider: trimmed, model: "" };
  return {
    provider: trimmed.slice(0, slash),
    model: trimmed.slice(slash + 1),
  };
}

async function archiveQuietly(paseo: PaseoApi, agentId: string): Promise<void> {
  try {
    await paseo.agents.ref(agentId).archive();
  } catch {
    // Already archived or daemon restarting
  }
}

function teardownThreadRuntime(
  paseo: PaseoApi,
  thread: BtwThreadRuntime,
  archive: boolean,
): void {
  if (thread.idleTimer) {
    clearTimeout(thread.idleTimer);
    thread.idleTimer = null;
  }
  try {
    thread.unsubscribeTimeline?.();
  } catch {
    // ignore
  }
  thread.unsubscribeTimeline = null;
  thread.busy = false;
  if (archive) {
    void archiveQuietly(paseo, thread.tempAgentId);
  }
}

function disposeOneThread(
  paseo: PaseoApi,
  mainAgentId: string,
  tempAgentId: string,
  archive: boolean,
): void {
  const removed = removeBtwThread(mainAgentId, tempAgentId);
  if (removed) {
    teardownThreadRuntime(paseo, removed, archive);
  }
}

function disposeBusyThreads(paseo: PaseoApi, mainAgentId: string, archive: boolean): void {
  const state = getAgentState(mainAgentId);
  if (!state) return;
  const busyIds = state.threads.filter((t) => t.busy).map((t) => t.tempAgentId);
  for (const tempId of busyIds) {
    disposeOneThread(paseo, mainAgentId, tempId, archive);
  }
}

function disposeAllThreads(paseo: PaseoApi, mainAgentId: string, archive: boolean): void {
  const removed = takeAllBtwThreads(mainAgentId);
  for (const thread of removed) {
    teardownThreadRuntime(paseo, thread, archive);
  }
}

function evictThreads(paseo: PaseoApi, threads: readonly BtwThreadRuntime[]): void {
  for (const thread of threads) {
    teardownThreadRuntime(paseo, thread, true);
  }
}

function scheduleIdleArchive(paseo: PaseoApi, thread: BtwThreadRuntime): void {
  if (thread.idleTimer) clearTimeout(thread.idleTimer);
  const delayMs = Math.max(1, settings.idleArchiveMinutes) * 60_000;
  thread.idleTimer = setTimeout(() => {
    thread.idleTimer = null;
    if (!thread.busy) {
      disposeOneThread(paseo, thread.mainAgentId, thread.tempAgentId, true);
      emitSnapshot(thread.mainAgentId);
    }
  }, delayMs);
}

/** Sweeps orphaned background Lumen /btw agents from prior daemon sessions once. */
export function reapOrphansOnce(paseo: PaseoApi): void {
  boundPaseo = paseo;
  if (orphanReapStarted) return;
  orphanReapStarted = true;
  void (async () => {
    try {
      const known = new Set(listActiveTempAgentIds());
      const listing = await paseo.agents.list({ includeBackground: true } as Parameters<
        PaseoApi["agents"]["list"]
      >[0]);
      for (const entry of listing.entries ?? []) {
        const labels = entry.agent.labels as Record<string, string> | undefined;
        if (labels?.lumenBtw === "ephemeral" && !known.has(entry.agent.id)) {
          await archiveQuietly(paseo, entry.agent.id);
        }
      }
    } catch {
      // Best-effort cleanup only
    }
  })();
}

function formatProviderLabel(provider: string): string {
  switch (provider.toLowerCase()) {
    case "antigravity":
      return "Antigravity";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "claude":
      return "Claude";
    case "pi":
      return "Pi";
    case "opencode":
      return "OpenCode";
    default:
      return provider ? provider[0]!.toUpperCase() + provider.slice(1) : provider;
  }
}

export async function listAvailableBtwCatalog(paseo: PaseoApi): Promise<{
  models: BtwModelOption[];
  providerModes: Record<string, BtwModeOption[]>;
}> {
  boundPaseo = paseo;
  const available = await paseo.providers.listAvailable().catch(() => ({ providers: [] }));
  const enabled = (available.providers ?? []).filter((p) => p.available);
  const models: BtwModelOption[] = [];
  const providerModes: Record<string, BtwModeOption[]> = {};

  await Promise.all(
    enabled.map(async (prov) => {
      try {
        const meta = await getProviderMeta(paseo, prov.provider);
        const providerLabel = formatProviderLabel(prov.provider);
        providerModes[prov.provider] = meta.modes;
        for (const model of meta.models) {
          models.push({
            provider: prov.provider,
            providerLabel,
            modelId: model.id,
            modelLabel: model.label || model.id,
            ...(model.isDefault !== undefined ? { isDefault: model.isDefault } : {}),
            ...(model.thinkingOptions ? { thinkingOptions: model.thinkingOptions } : {}),
            ...(model.defaultThinkingOptionId !== undefined
              ? { defaultThinkingOptionId: model.defaultThinkingOptionId }
              : {}),
          });
        }
      } catch {
        // skip unavailable provider
      }
    }),
  );

  const order = (p: string) =>
    p === "antigravity" ? 0 : p === "codex" ? 1 : p === "cursor" ? 2 : p === "claude" ? 3 : 4;
  models.sort((a, b) => {
    const diff = order(a.provider) - order(b.provider);
    if (diff !== 0) return diff;
    return a.provider.localeCompare(b.provider);
  });
  return { models, providerModes };
}

export function startBtwQuestion(input: {
  paseo: PaseoApi;
  agentId: string;
  question: string;
  mode?: BtwMode;
  target?: string;
  thinkingOptionId?: string;
  history?: readonly BtwHistoryEntry[];
}): { turnId: string; snapshot: BtwSnapshot } {
  const { paseo, agentId, question } = input;
  boundPaseo = paseo;
  reapOrphansOnce(paseo);

  if (countRunningTurns() >= MAX_CONCURRENT_TURNS) {
    throw new Error("Too many /btw questions are running right now. Please wait a moment.");
  }

  const requestedMode = normalizeBtwMode(input.mode ?? settings.defaultMode ?? "");
  const requestedThinking = (input.thinkingOptionId ?? settings.defaultThinking ?? "").trim();

  const prevState = getAgentState(agentId);
  if (prevState) {
    const prevRunning = prevState.turns.filter(
      (t) => t.status === "running" || t.status === "pending",
    );
    if (prevRunning.length > 0) {
      const now = Date.now();
      for (const prev of prevRunning) {
        prev.status = "canceled";
        prev.activity = null;
        prev.finishedAt = now;
        prev.elapsedMs = now - prev.startedAt;
      }
      disposeBusyThreads(paseo, agentId, true);
    }
  }

  const parsedTarget =
    parseProviderTarget(input.target) ?? parseProviderTarget(settings.defaultTarget);
  const turn: BtwTurn = {
    id: nextTurnId(),
    agentId,
    mode: requestedMode,
    modeLabel: null,
    question: question.trim(),
    answer: "",
    activity: null,
    status: "pending",
    error: null,
    provider: parsedTarget?.provider ?? null,
    model: parsedTarget?.model || null,
    thinkingOptionId: null,
    thinkingLabel: null,
    cacheState: null,
    startedAt: Date.now(),
    finishedAt: null,
    elapsedMs: null,
  };
  appendTurn(agentId, turn);

  void executeTurn({
    paseo,
    agentId,
    turn,
    requestedMode,
    requestedThinking,
    parsedTarget,
    clientHistory: input.history,
  }).catch((error) => {
    turn.status = "error";
    turn.error = error instanceof Error ? error.message : String(error);
    turn.activity = null;
    turn.finishedAt = Date.now();
    turn.elapsedMs = turn.finishedAt - turn.startedAt;
    emitSnapshot(agentId);
  });

  return { turnId: turn.id, snapshot: snapshotForAgent(agentId, requestedMode) };
}

export async function cancelBtwTurn(paseo: PaseoApi, agentId: string): Promise<BtwSnapshot> {
  boundPaseo = paseo;
  const state = getAgentState(agentId);
  if (!state) return snapshotForAgent(agentId, settings.defaultMode);

  const running = [...state.turns]
    .reverse()
    .find((t) => t.status === "running" || t.status === "pending");
  if (running) {
    running.status = "canceled";
    running.activity = null;
    running.finishedAt = Date.now();
    running.elapsedMs = running.finishedAt - running.startedAt;
  }
  disposeBusyThreads(paseo, agentId, true);
  emitSnapshot(agentId);
  return snapshotForAgent(agentId, settings.defaultMode);
}

export async function clearBtwSession(paseo: PaseoApi, agentId: string): Promise<BtwSnapshot> {
  boundPaseo = paseo;
  disposeAllThreads(paseo, agentId, true);
  const state = getAgentState(agentId);
  if (state) {
    state.turns = [];
  }
  emitSnapshot(agentId);
  return snapshotForAgent(agentId, settings.defaultMode);
}

export function shutdownBtwRunner(): void {
  clearAllIdleTimers();
  const paseo = boundPaseo;
  if (!paseo) return;
  for (const tempId of listActiveTempAgentIds()) {
    void archiveQuietly(paseo, tempId);
  }
}

async function fetchMainTimelineEntries(
  paseo: PaseoApi,
  mainAgentId: string,
): Promise<TimelineEntryLike[]> {
  try {
    const page = await paseo.agents
      .ref(mainAgentId)
      .timeline.refetch({ direction: "tail", limit: 80, wholeTurns: true });
    return (page.entries ?? []) as unknown as TimelineEntryLike[];
  } catch {
    return [];
  }
}

function extractPermissionCommand(request: Record<string, unknown>): string {
  const input = request.input as Record<string, unknown> | undefined;
  const raw =
    input?.CommandLine ??
    input?.command ??
    input?.cmd ??
    request.command ??
    request.description ??
    "";
  return typeof raw === "string" ? raw.trim() : "";
}

function isSafeReadOnlyCommand(cmd: string): boolean {
  if (!cmd) return false;
  // Disallow redirections, command substitution, or mutating chains.
  if (/[><`]|&&\s*(rm|mv|cp|git\s+(commit|push|reset|checkout|clean|rebase|add))/i.test(cmd)) {
    return false;
  }
  const stripped = cmd.replace(/^\s*cd\s+[^&;]+&&\s*/i, "").trim();
  return /^(git\s+(status|diff|log|show|branch|rev-parse|blame)|ls|rg|grep|find|cat|head|tail|wc|pwd|which|node\s+-v|npm\s+-v)\b/i.test(
    stripped,
  );
}

function isReadOnlyPermission(request: Record<string, unknown>): boolean {
  const toolName = String(request.toolName ?? request.name ?? request.title ?? "").toLowerCase();
  if (!toolName) return false;
  if (/^(read|read_file|view_file|grep|glob|find|search|ls|list_dir|find_by_name)/.test(toolName)) {
    return true;
  }
  if (/^(bash|shell|run_command|exec)/.test(toolName)) {
    return isSafeReadOnlyCommand(extractPermissionCommand(request));
  }
  return false;
}

function isEditPermission(request: Record<string, unknown>): boolean {
  const toolName = String(request.toolName ?? request.name ?? request.title ?? "").toLowerCase();
  return /^(edit|edit_file|write|write_file|replace_file_content|multi_replace)/.test(toolName);
}

function shouldAllowPermissionForMode(
  mode: string,
  request: Record<string, unknown>,
): { allow: boolean; denyReason?: string } {
  const policy = classifyBtwModePolicy(mode);
  if (policy === "chat-only") {
    return {
      allow: false,
      denyReason:
        "Chat-only /btw mode forbids tools. Answer from context or tell the user to switch Mode to Plan or Auto.",
    };
  }
  if (policy === "read-only") {
    if (isReadOnlyPermission(request)) return { allow: true };
    return {
      allow: false,
      denyReason:
        "Plan / read-only /btw mode forbids edits and mutating commands. Switch Mode to Auto or Full access to execute.",
    };
  }

  const lower = mode.toLowerCase();
  if (
    lower === "full-access" ||
    lower === "auto" ||
    lower === "agent" ||
    lower === "auto-review"
  ) {
    return { allow: true };
  }
  if (lower === "accept-edits") {
    if (isReadOnlyPermission(request) || isEditPermission(request)) return { allow: true };
    return {
      allow: false,
      denyReason:
        "Accept-edits mode does not auto-approve shell commands in background /btw. Switch Mode to Auto or Full access.",
    };
  }
  // `default` mode: allow read/inspection automatically; prompt user to switch to Auto/Full access for writes.
  if (isReadOnlyPermission(request)) return { allow: true };
  return {
    allow: false,
    denyReason:
      "Default mode cannot prompt interactively in background /btw. Switch Mode to Auto or Full access to run commands or edits.",
  };
}

function collectPriorBtwHistory(
  turns: readonly BtwTurn[],
  currentTurnId: string,
  clientHistory?: readonly BtwHistoryEntry[],
): BtwHistoryEntry[] {
  const fromServer: BtwHistoryEntry[] = [];
  for (const t of turns) {
    if (t.id === currentTurnId) continue;
    if (t.status === "done" && t.question.trim() && t.answer.trim()) {
      fromServer.push({ question: t.question, answer: t.answer });
    }
  }
  if (fromServer.length > 0) return fromServer;
  return (clientHistory ?? []).filter((h) => h.question.trim() && h.answer.trim());
}

async function streamTurn(input: {
  paseo: PaseoApi;
  handle: AgentHandle;
  thread: BtwThreadRuntime;
  turn: BtwTurn;
  startRun: () => Promise<Awaited<ReturnType<AgentHandle["waitForFinish"]>>>;
}): Promise<BtwTurn["status"]> {
  const { handle, thread, turn, startRun } = input;
  const accumulator = new BtwAnswerAccumulator();
  let lastEmitAt = 0;
  let pendingEmitTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleEmit = (immediate = false) => {
    const now = Date.now();
    if (immediate || now - lastEmitAt >= 40) {
      if (pendingEmitTimer) {
        clearTimeout(pendingEmitTimer);
        pendingEmitTimer = null;
      }
      lastEmitAt = now;
      emitSnapshot(turn.agentId);
      return;
    }
    if (!pendingEmitTimer) {
      pendingEmitTimer = setTimeout(() => {
        pendingEmitTimer = null;
        lastEmitAt = Date.now();
        emitSnapshot(turn.agentId);
      }, 45);
    }
  };

  const sub = handle.timeline.subscribe((ev) => {
    if (turn.status !== "running") return;
    if (!("event" in ev) || !ev.event) return;
    const event = ev.event as Record<string, unknown>;

    if (event.type === "timeline") {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item) return;

      if (item.type === "assistant_message" && typeof item.text === "string") {
        const msgId = typeof item.messageId === "string" ? item.messageId : undefined;
        if (accumulator.appendAssistantText(item.text, msgId)) {
          turn.answer = accumulator.getText();
          turn.activity = null;
          scheduleEmit();
        }
        return;
      }

      if (item.type === "reasoning") {
        accumulator.markReasoning();
        if (!turn.answer) {
          turn.activity = "Thinking…";
          scheduleEmit();
        }
        return;
      }

      if (item.type === "tool_call") {
        accumulator.markToolCall();
        const summary = summarizeToolCallForContext(item);
        turn.activity = summary.replace(/^\[Tool\s+([^\]]+)\]\s*/, "$1 · ");
        scheduleEmit(true);
        return;
      }
    }

    if (event.type === "permission_requested") {
      const req = (event.request ?? {}) as Record<string, unknown>;
      const requestId = typeof req.id === "string" ? req.id : undefined;
      if (!requestId) return;
      const decision = shouldAllowPermissionForMode(thread.mode, req);
      if (decision.allow) {
        void handle.respondToPermission({ requestId, response: { behavior: "allow" } }).catch(() => {});
      } else {
        void handle
          .respondToPermission({
            requestId,
            response: {
              behavior: "deny",
              message: decision.denyReason ?? "Permission denied in current /btw mode.",
            },
          })
          .catch(() => {});
      }
    }
  });

  thread.unsubscribeTimeline = () => {
    sub();
  };

  const isRunningStatus = (): boolean => turn.status === "running";
  const isCanceledStatus = (): boolean => turn.status === "canceled";

  try {
    await sub.ready.catch(() => {});
    if (!isRunningStatus()) return turn.status;
    const result = await startRun();
    if (isCanceledStatus()) return "canceled";

    if (result.status === "idle") {
      turn.answer = accumulator.finalize(result.lastMessage);
      turn.status = "done";
      turn.activity = null;
    } else if (result.status === "timeout") {
      turn.status = "error";
      turn.error = "Timed out waiting for response";
      turn.activity = null;
    } else if (result.status === "permission") {
      turn.status = "error";
      turn.error =
        "Tool permission required — switch /btw Mode to Auto or Full access to execute commands.";
      turn.activity = null;
    } else {
      turn.status = "error";
      turn.error = result.error ?? `Ended with status: ${result.status}`;
      turn.activity = null;
    }
  } finally {
    if (pendingEmitTimer) clearTimeout(pendingEmitTimer);
    try {
      sub();
    } catch {
      // ignore
    }
    thread.unsubscribeTimeline = null;
    turn.finishedAt = Date.now();
    turn.elapsedMs = turn.finishedAt - turn.startedAt;
    scheduleEmit(true);
  }
  return turn.status;
}

async function executeTurn(input: {
  paseo: PaseoApi;
  agentId: string;
  turn: BtwTurn;
  requestedMode: string;
  requestedThinking: string;
  parsedTarget: { provider: string; model: string } | null;
  clientHistory?: readonly BtwHistoryEntry[];
}): Promise<void> {
  const {
    paseo,
    agentId,
    turn,
    requestedMode,
    requestedThinking,
    parsedTarget,
    clientHistory,
  } = input;
  const state = getOrCreateAgentState(agentId, requestedMode);
  turn.status = "running";
  turn.activity = "Reading context…";
  emitSnapshot(agentId);

  const mainRef = await paseo.agents.ref(agentId).refresh();
  if (!mainRef?.agent) {
    throw new Error("Main agent session is no longer available.");
  }
  const main = mainRef.agent;
  if (!main.workspaceId) {
    throw new Error("Main agent has no workspace.");
  }

  const provider = parsedTarget?.provider ?? main.provider;
  const model = parsedTarget ? parsedTarget.model : (main.model ?? "");
  const meta = await getProviderMeta(paseo, provider);
  const mainModeId = main.currentModeId ?? main.runtimeInfo?.modeId ?? null;
  const mainAny = main as unknown as Record<string, unknown>;
  const mainRuntime = mainAny.runtimeInfo as Record<string, unknown> | undefined;
  const mainThinkingOptionId =
    (typeof mainAny.thinkingOptionId === "string" ? mainAny.thinkingOptionId : null) ??
    (typeof mainRuntime?.thinkingOptionId === "string" ? mainRuntime.thinkingOptionId : null);

  const resolvedMode = resolveModeForProvider({
    requestedMode,
    mainProvider: main.provider,
    mainModeId,
    targetProvider: provider,
    meta,
  });

  const modelDef =
    (model ? meta.models.find((m) => m.id === model) : undefined) ??
    meta.models.find((m) => m.isDefault) ??
    meta.models[0];
  const resolvedThinking = resolveBtwThinkingOption({
    requestedThinking,
    mainThinkingOptionId,
    options: modelDef?.thinkingOptions,
    defaultThinkingOptionId: modelDef?.defaultThinkingOptionId,
  });
  const resolvedThinkingId = resolvedThinking.thinkingOptionId ?? null;

  turn.provider = provider;
  turn.model = model || null;
  turn.mode = resolvedMode.effectiveMode;
  turn.modeLabel = resolvedMode.label;
  turn.thinkingOptionId = resolvedThinkingId;
  turn.thinkingLabel = resolvedThinking.label;
  state.activeProvider = provider;
  state.activeModel = model || null;
  state.activeMode = resolvedMode.effectiveMode;
  state.activeModeLabel = resolvedMode.label;
  state.activeThinkingOptionId = resolvedThinkingId;
  state.activeThinkingLabel = resolvedThinking.label;

  const policy = classifyBtwModePolicy(resolvedMode.effectiveMode);
  const slotKey = buildBtwThreadSlotKey({
    provider,
    model,
    thinkingOptionId: resolvedThinkingId,
    modePolicy: policy,
  });
  const existing = findReusableThreadBySlot(agentId, slotKey);
  const entries = await fetchMainTimelineEntries(paseo, agentId);

  if (existing) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    existing.busy = true;
    existing.lastUsedAt = Date.now();
    existing.mode = resolvedMode.effectiveMode;
    existing.modeLabel = resolvedMode.label;
    turn.cacheState = "warm";
    const delta = extractMainSessionContext({
      entries,
      afterSeq: existing.lastSyncedSeq,
      maxTurns: 4,
    });
    existing.lastSyncedSeq = Math.max(existing.lastSyncedSeq, delta.lastSeq);
    const followUpPrompt = buildFollowUpBtwPrompt({
      deltaContext: delta.contextText,
      liveActivity: main.status === "running" ? delta.liveActivity : null,
      question: turn.question,
      mode: resolvedMode.effectiveMode,
    });
    turn.activity = "Thinking…";
    emitSnapshot(agentId);

    const handle = paseo.agents.ref(existing.tempAgentId);
    let reuseFailedCleanly = false;
    let finalStatus: BtwTurn["status"] = "done";
    try {
      finalStatus = await streamTurn({
        paseo,
        handle,
        thread: existing,
        turn,
        startRun: () => handle.run(followUpPrompt, { timeoutMs: TURN_TIMEOUT_MS }),
      });
    } catch {
      disposeOneThread(paseo, agentId, existing.tempAgentId, true);
      if (turn.answer.trim().length === 0 && String(turn.status) !== "canceled") {
        // Live background agent disappeared/errored before replying: fall through and
        // seamlessly spin up a fresh agent seeded with full /btw history.
        reuseFailedCleanly = true;
        turn.status = "running";
        turn.error = null;
      } else {
        throw new Error("Lost connection to /btw background session.");
      }
    } finally {
      existing.busy = false;
      existing.lastUsedAt = Date.now();
    }

    if (!reuseFailedCleanly) {
      if (finalStatus === "error" || finalStatus === "canceled") {
        disposeOneThread(paseo, agentId, existing.tempAgentId, true);
      } else {
        scheduleIdleArchive(paseo, existing);
      }
      return;
    }
  }

  const extracted = extractMainSessionContext({
    entries,
    mainAgent: {
      id: main.id,
      title: main.title,
      provider: main.provider,
      model: main.model,
      cwd: main.cwd,
      status: main.status,
    },
    maxTurns: settings.contextTurns,
  });

  const priorBtwTurns = collectPriorBtwHistory(state.turns, turn.id, clientHistory);
  const thinkingOptionId = resolvedThinking.thinkingOptionId;
  const systemPrompt = buildBtwSystemPrompt(resolvedMode.effectiveMode);
  const initialPrompt = buildInitialBtwPrompt({
    contextText: extracted.contextText,
    liveActivity: main.status === "running" ? extracted.liveActivity : null,
    priorBtwTurns,
    question: turn.question,
    mode: resolvedMode.effectiveMode,
  });

  turn.cacheState = "cold";
  turn.activity = priorBtwTurns.length > 0 ? "Resuming side thread…" : "Starting side session…";
  emitSnapshot(agentId);

  const handle = await paseo.workspaces.ref(main.workspaceId).agents.create({
    config: {
      provider: model ? `${provider}/${model}` : provider,
      ...(resolvedMode.providerModeId ? { modeId: resolvedMode.providerModeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(provider === "codex" && policy !== "execute"
        ? { options: { sandbox_mode: "read-only" } }
        : {}),
      systemPrompt,
      ...(policy === "chat-only" ? { mcpServers: {} } : {}),
    },
    title: `[lumen-btw] ${turn.question.slice(0, 48)}`,
    background: true,
    labels: {
      lumenBtw: "ephemeral",
      lumenMainAgent: agentId,
    },
  });

  const thread: BtwThreadRuntime = {
    slotKey,
    tempAgentId: handle.id,
    mainAgentId: agentId,
    provider,
    model,
    mode: resolvedMode.effectiveMode,
    modePolicy: policy,
    modeLabel: resolvedMode.label,
    thinkingOptionId: resolvedThinkingId,
    thinkingLabel: resolvedThinking.label,
    busy: true,
    lastSyncedSeq: extracted.lastSeq,
    lastUsedAt: Date.now(),
    idleTimer: null,
    unsubscribeTimeline: null,
  };
  const evicted = registerBtwThread(agentId, thread);
  evictThreads(paseo, evicted);
  turn.activity = "Thinking…";
  emitSnapshot(agentId);

  let finalStatus: BtwTurn["status"];
  try {
    finalStatus = await streamTurn({
      paseo,
      handle,
      thread,
      turn,
      startRun: () => handle.run(initialPrompt, { timeoutMs: TURN_TIMEOUT_MS }),
    });
  } catch (error) {
    disposeOneThread(paseo, agentId, thread.tempAgentId, true);
    throw error;
  } finally {
    thread.busy = false;
    thread.lastUsedAt = Date.now();
  }

  if (finalStatus === "error" || finalStatus === "canceled") {
    disposeOneThread(paseo, agentId, thread.tempAgentId, true);
  } else {
    scheduleIdleArchive(paseo, thread);
  }
}

async function runTextOnlySidePrompt(input: {
  handle: AgentHandle;
  thread: BtwThreadRuntime;
  prompt: string;
  isCanceled: () => boolean;
}): Promise<string> {
  const { handle, thread, prompt, isCanceled } = input;
  const accumulator = new BtwAnswerAccumulator();

  const sub = handle.timeline.subscribe((ev) => {
    if (isCanceled()) return;
    if (!("event" in ev) || !ev.event) return;
    const event = ev.event as Record<string, unknown>;
    if (event.type === "timeline") {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item) return;
      if (item.type === "assistant_message" && typeof item.text === "string") {
        const msgId = typeof item.messageId === "string" ? item.messageId : undefined;
        accumulator.appendAssistantText(item.text, msgId);
        return;
      }
      if (item.type === "reasoning") {
        accumulator.markReasoning();
        return;
      }
      if (item.type === "tool_call") {
        accumulator.markToolCall();
        return;
      }
    }
    if (event.type === "permission_requested") {
      const req = (event.request ?? {}) as Record<string, unknown>;
      const requestId = typeof req.id === "string" ? req.id : undefined;
      if (!requestId) return;
      void handle
        .respondToPermission({
          requestId,
          response: {
            behavior: "deny",
            message: "Prompt Assist runs in text-only mode and forbids tool calls.",
          },
        })
        .catch(() => {});
    }
  });

  thread.unsubscribeTimeline = () => {
    sub();
  };

  try {
    await sub.ready.catch(() => {});
    if (isCanceled()) {
      throw new Error("Prompt Assist canceled.");
    }
    const result = await handle.run(prompt, { timeoutMs: TURN_TIMEOUT_MS });
    if (isCanceled()) {
      throw new Error("Prompt Assist canceled.");
    }
    if (result.status === "idle") {
      return accumulator.finalize(result.lastMessage);
    }
    if (result.status === "timeout") {
      throw new Error("Timed out waiting for Prompt Assist response.");
    }
    throw new Error(result.error ?? `Prompt Assist ended with status: ${result.status}`);
  } finally {
    try {
      sub();
    } catch {
      // ignore
    }
    thread.unsubscribeTimeline = null;
  }
}

export async function cancelPromptAssist(paseo: PaseoApi, agentId: string): Promise<boolean> {
  boundPaseo = paseo;
  const active = activeAssistRuns.get(agentId);
  if (!active) return false;
  active.canceled = true;
  activeAssistRuns.delete(agentId);
  if (active.threadTempId) {
    disposeOneThread(paseo, agentId, active.threadTempId, true);
  }
  return true;
}

export interface PromptAssistRunResult {
  requestId: string;
  kind: PromptAssistKind;
  tone: PromptAssistTone;
  candidates: PromptAssistCandidate[];
  refinedPrompt: string | null;
  changeSummary: string | null;
  cacheState: BtwCacheState;
  provider: string | null;
  model: string | null;
  thinkingLabel: string | null;
  elapsedMs: number;
}

export async function runPromptAssist(input: {
  paseo: PaseoApi;
  agentId: string;
  draft: string;
  kind?: PromptAssistKind;
  tone?: PromptAssistTone;
  target?: string;
  thinkingOptionId?: string;
}): Promise<PromptAssistRunResult> {
  const { paseo, agentId } = input;
  boundPaseo = paseo;
  reapOrphansOnce(paseo);

  const startedAt = Date.now();
  const cleanDraft = input.draft.trim();
  const kind: PromptAssistKind = input.kind ?? (cleanDraft.length > 0 ? "optimize" : "suggest");
  const tone: PromptAssistTone = input.tone ?? "balanced";

  const prev = activeAssistRuns.get(agentId);
  if (prev) {
    prev.canceled = true;
    if (prev.threadTempId) {
      disposeOneThread(paseo, agentId, prev.threadTempId, true);
    }
  }
  const activeRun: ActiveAssistRun = {
    requestId: nextAssistRequestId(),
    canceled: false,
    threadTempId: null,
  };
  activeAssistRuns.set(agentId, activeRun);

  try {
    const mainRef = await paseo.agents.ref(agentId).refresh();
    if (!mainRef?.agent) {
      throw new Error("Main agent session is no longer available.");
    }
    const main = mainRef.agent;
    if (!main.workspaceId) {
      throw new Error("Main agent has no workspace.");
    }

    const parsedTarget =
      parseProviderTarget(input.target) ?? parseProviderTarget(settings.defaultTarget);
    const provider = parsedTarget?.provider ?? main.provider;
    const model = parsedTarget ? parsedTarget.model : (main.model ?? "");
    const meta = await getProviderMeta(paseo, provider);

    const mainAny = main as unknown as Record<string, unknown>;
    const mainRuntime = mainAny.runtimeInfo as Record<string, unknown> | undefined;
    const mainThinkingOptionId =
      (typeof mainAny.thinkingOptionId === "string" ? mainAny.thinkingOptionId : null) ??
      (typeof mainRuntime?.thinkingOptionId === "string" ? mainRuntime.thinkingOptionId : null);

    const requestedThinking = (input.thinkingOptionId ?? settings.defaultThinking ?? "").trim();
    const modelDef =
      (model ? meta.models.find((m) => m.id === model) : undefined) ??
      meta.models.find((m) => m.isDefault) ??
      meta.models[0];
    const resolvedThinking = resolveBtwThinkingOption({
      requestedThinking,
      mainThinkingOptionId,
      options: modelDef?.thinkingOptions,
      defaultThinkingOptionId: modelDef?.defaultThinkingOptionId,
    });
    const resolvedThinkingId = resolvedThinking.thinkingOptionId ?? null;

    const entries = await fetchMainTimelineEntries(paseo, agentId);
    const existing = findReusableWarmThread(agentId, {
      provider,
      model,
      thinkingOptionId: resolvedThinkingId,
    });

    if (existing) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.busy = true;
      existing.lastUsedAt = Date.now();
      activeRun.threadTempId = existing.tempAgentId;

      const delta = extractMainSessionContext({
        entries,
        afterSeq: existing.lastSyncedSeq,
        maxTurns: 4,
      });
      existing.lastSyncedSeq = Math.max(existing.lastSyncedSeq, delta.lastSeq);
      const prompt = buildPromptAssistTurn({
        kind,
        tone,
        draft: cleanDraft,
        isWarmReuse: true,
        contextText: delta.contextText,
        liveActivity: main.status === "running" ? delta.liveActivity : null,
      });

      const handle = paseo.agents.ref(existing.tempAgentId);
      let reuseFailedCleanly = false;
      let rawText = "";
      try {
        rawText = await runTextOnlySidePrompt({
          handle,
          thread: existing,
          prompt,
          isCanceled: () => activeRun.canceled,
        });
      } catch (err) {
        disposeOneThread(paseo, agentId, existing.tempAgentId, true);
        if (activeRun.canceled) throw err;
        reuseFailedCleanly = true;
      } finally {
        existing.busy = false;
        existing.lastUsedAt = Date.now();
        if (activeRun.threadTempId === existing.tempAgentId) {
          activeRun.threadTempId = null;
        }
      }

      if (!reuseFailedCleanly) {
        scheduleIdleArchive(paseo, existing);
        const parsed = parsePromptAssistResponse(rawText, kind);
        return {
          requestId: activeRun.requestId,
          kind,
          tone,
          candidates: parsed.candidates,
          refinedPrompt: parsed.refinedPrompt,
          changeSummary: parsed.changeSummary,
          cacheState: "warm",
          provider,
          model: model || null,
          thinkingLabel: resolvedThinking.label ?? null,
          elapsedMs: Date.now() - startedAt,
        };
      }
    }

    // Cold-start a lightweight chat-only warm thread registered into the shared 2-slot pool.
    const resolvedMode = resolveModeForProvider({
      requestedMode: "chat-only",
      mainProvider: main.provider,
      mainModeId: main.currentModeId ?? main.runtimeInfo?.modeId ?? null,
      targetProvider: provider,
      meta,
    });
    const extracted = extractMainSessionContext({
      entries,
      mainAgent: {
        id: main.id,
        title: main.title,
        provider: main.provider,
        model: main.model,
        cwd: main.cwd,
        status: main.status,
      },
      maxTurns: settings.contextTurns,
    });
    const prompt = buildPromptAssistTurn({
      kind,
      tone,
      draft: cleanDraft,
      isWarmReuse: false,
      contextText: extracted.contextText,
      liveActivity: main.status === "running" ? extracted.liveActivity : null,
    });

    const handle = await paseo.workspaces.ref(main.workspaceId).agents.create({
      config: {
        provider: model ? `${provider}/${model}` : provider,
        ...(resolvedMode.providerModeId ? { modeId: resolvedMode.providerModeId } : {}),
        ...(resolvedThinking.thinkingOptionId
          ? { thinkingOptionId: resolvedThinking.thinkingOptionId }
          : {}),
        ...(provider === "codex" ? { options: { sandbox_mode: "read-only" } } : {}),
        systemPrompt: buildBtwSystemPrompt("chat-only"),
        mcpServers: {},
      },
      title: `[lumen-btw] prompt-assist (${kind})`,
      background: true,
      labels: {
        lumenBtw: "ephemeral",
        lumenMainAgent: agentId,
      },
    });

    const slotKey = buildBtwThreadSlotKey({
      provider,
      model,
      thinkingOptionId: resolvedThinkingId,
      modePolicy: "chat-only",
    });
    const thread: BtwThreadRuntime = {
      slotKey,
      tempAgentId: handle.id,
      mainAgentId: agentId,
      provider,
      model,
      mode: "chat-only",
      modePolicy: "chat-only",
      modeLabel: resolvedMode.label,
      thinkingOptionId: resolvedThinkingId,
      thinkingLabel: resolvedThinking.label,
      busy: true,
      lastSyncedSeq: extracted.lastSeq,
      lastUsedAt: Date.now(),
      idleTimer: null,
      unsubscribeTimeline: null,
    };
    const evicted = registerBtwThread(agentId, thread);
    evictThreads(paseo, evicted);
    activeRun.threadTempId = thread.tempAgentId;

    let rawText = "";
    try {
      rawText = await runTextOnlySidePrompt({
        handle,
        thread,
        prompt,
        isCanceled: () => activeRun.canceled,
      });
    } catch (err) {
      disposeOneThread(paseo, agentId, thread.tempAgentId, true);
      throw err;
    } finally {
      thread.busy = false;
      thread.lastUsedAt = Date.now();
      if (activeRun.threadTempId === thread.tempAgentId) {
        activeRun.threadTempId = null;
      }
    }

    scheduleIdleArchive(paseo, thread);
    const parsed = parsePromptAssistResponse(rawText, kind);
    return {
      requestId: activeRun.requestId,
      kind,
      tone,
      candidates: parsed.candidates,
      refinedPrompt: parsed.refinedPrompt,
      changeSummary: parsed.changeSummary,
      cacheState: "cold",
      provider,
      model: model || null,
      thinkingLabel: resolvedThinking.label ?? null,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (activeAssistRuns.get(agentId) === activeRun) {
      activeAssistRuns.delete(agentId);
    }
  }
}
