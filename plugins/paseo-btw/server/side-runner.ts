import type { PluginServerPaseoApi as Paseo } from "@getpaseo/plugin/server";
import { createProviderModelCache } from "@paseo-ws/kit/server";
import { defaults, type Catalog, type Control, type Settings, type SidePrompt, type Turn } from "../shared/contracts.ts";
import { Answer, buildPrompt, extractContext, parseAssist } from "./btw-context.ts";
import { BtwStore } from "./btw-store.ts";

type Handle = ReturnType<Paseo["agents"]["ref"]>;
type Model = NonNullable<Awaited<ReturnType<Paseo["providers"]["listModels"]>>["models"]>[number];
type Thread = { handle: Handle; key: string; lastSeq: number };
type Job = {
  agentId: string;
  slot: string;
  turn: Turn;
  thread?: Thread;
  unsubscribe?: () => void;
  emitTimer?: NodeJS.Timeout;
  timeout?: NodeJS.Timeout;
};

function slotOf(agentId: string, channel: Control["channel"]) {
  return channel + ":" + agentId;
}

function thinking(model: Model | undefined, requested: string, main?: string | null) {
  const options = model?.thinkingOptions ?? [];
  const ids = requested === "follow" ? [main, model?.defaultThinkingOptionId] : [requested];
  for (const id of [...ids, "false", "off", "none", "minimal", "low"]) {
    const match = options.find(option => option.id === id);
    if (match) return match;
  }
  return options[0];
}

function resolveMode(provider: string, requested: string, modes: readonly { id: string }[]) {
  const mode = requested === "inspect" ? "plan" : requested === "fast" ? "chat-only" : requested;
  if (!mode) return { mode: "default", modeId: undefined };
  if (modes.some(item => item.id === mode)) return { mode, modeId: mode };
  if (/^(ask|chat-only)$/.test(mode)) {
    const chat = modes.find(item => /^(ask|chat-only)$/.test(item.id));
    if (chat) return { mode, modeId: chat.id };
  }
  if (/^(plan|read-?only)$/.test(mode)) {
    const restricted = ["ask", "read-only", "readonly", "plan"].find(id => modes.some(item => item.id === id));
    // Codex also supports a per-session read-only sandbox independently of mode selection.
    if (restricted || provider === "codex") return { mode, modeId: restricted };
  }
  if (mode === "auto" && modes.some(item => item.id === "agent")) return { mode: "agent", modeId: "agent" };
  throw new Error(`Cannot confirm ${mode} mode for ${provider}. Choose another model or mode.`);
}

function systemPrompt(mode: string) {
  const base = "You are in a separate side session. Use main session excerpts only as context.";
  if (/^(ask|chat-only)$/.test(mode)) return base + " Text only. Never use tools or execute commands.";
  if (/^(plan|read-?only)$/.test(mode)) return base + " Inspect only. Never edit or mutate state.";
  return base + " Answer only the current side question. Do not continue the main task.";
}

async function archive(handle: Handle) {
  try { await handle.archive(); }
  catch (error) { console.warn("Could not archive side session", handle.id, error); }
}

export class SidePromptRunner {
  readonly store = new BtwStore();
  settings: Settings = defaults;
  private readonly paseo: Paseo;
  private readonly models;
  private readonly active = new Map<string, Job>();
  private readonly idle = new Map<string, Thread & { timer: NodeJS.Timeout }>();
  private readonly ready: Promise<void>;
  private closed = false;

  constructor(paseo: Paseo, settingsReady: Promise<void> = Promise.resolve()) {
    this.paseo = paseo;
    this.models = createProviderModelCache<Model>(paseo.providers);
    // Finish listing before creating agents, so the sweep cannot claim a new session.
    this.ready = Promise.all([settingsReady, this.reapOrphans()]).then(() => {});
  }

  private async reapOrphans() {
    const ids = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const page = await this.paseo.agents.list({
          includeBackground: true, page: { limit: 100, cursor },
          filter: { includeBackground: true, labels: { paseoBtw: "ephemeral" } },
        });
        for (const { agent } of page.entries) {
          if (agent.background && agent.labels?.paseoBtw === "ephemeral") ids.add(agent.id);
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor && !this.closed);
      for (const id of ids) {
        if (this.closed) break;
        await archive(this.paseo.agents.ref(id));
      }
    } catch (error) { console.warn("Could not list orphaned side sessions", error); }
  }

  async catalog(): Promise<Catalog> {
    const { providers } = await this.paseo.providers.listAvailable();
    return Promise.all(providers.filter(p => p.available).map(async ({ provider }) => {
      const [models, { modes }] = await Promise.all([
        this.models.get(provider), this.paseo.providers.listModes(provider).catch(() => ({ modes: [] })),
      ]);
      return {
        provider, modes: modes ?? [], models: models.filter(model => model.isSelectable !== false).map(model => ({
          id: model.id, label: model.label, thinkingOptions: model.thinkingOptions ?? [], isDefault: !!model.isDefault,
        })),
      };
    }));
  }

  start(input: SidePrompt) {
    if (this.closed) throw new Error("Side session runner is closed");
    const { agentId } = input;
    const slot = slotOf(agentId, input.kind === "ask" ? "ask" : "assist");
    const previous = this.active.get(slot);
    if (previous) this.finish(previous, "canceled");
    if (this.active.size >= 4) throw new Error("Four side requests are already running");
    const turn = this.store.begin(input);
    const job: Job = { agentId, slot, turn };
    this.active.set(slot, job);
    job.timeout = setTimeout(() => this.finish(job, "error", "Side session timed out"), 180_000);
    job.timeout.unref();
    void this.execute(job, input).catch(error => this.finish(job, "error", String(error)));
    return turn.id;
  }

  control({ agentId, channel, action, turnId }: Control) {
    const slot = slotOf(agentId, channel);
    const job = this.active.get(slot);
    if (turnId && job?.turn.id !== turnId) return false;
    if (job) this.finish(job, "canceled");
    if (action === "clear") {
      this.dropIdle(slot);
      this.store.clear(agentId, channel);
    }
    return !!job || action === "clear";
  }

  dispose() {
    this.closed = true;
    for (const job of this.active.values()) this.finish(job, "canceled");
    for (const slot of this.idle.keys()) this.dropIdle(slot);
  }

  private dropIdle(slot: string) {
    const thread = this.idle.get(slot);
    if (!thread) return;
    this.idle.delete(slot);
    clearTimeout(thread.timer);
    void archive(thread.handle);
  }

  private finish(job: Job, status: Turn["status"], error?: string) {
    const { slot, thread } = job;
    if (this.active.get(slot) !== job) return;
    this.active.delete(slot);
    clearTimeout(job.timeout);
    clearTimeout(job.emitTimer);
    try { job.unsubscribe?.(); }
    catch (reason) { console.warn("Could not unsubscribe from side session", reason); }
    if (thread && status === "done") {
      const timer = setTimeout(() => this.dropIdle(slot), this.settings.idleArchiveMinutes * 60_000);
      this.idle.set(slot, { ...thread, timer: timer.unref() });
      if (this.idle.size > 16) this.dropIdle(this.idle.keys().next().value!);
    } else if (thread) void archive(thread.handle);
    this.store.update(job.agentId, { ...job.turn, status, error, activity: "" });
  }

  private async execute(job: Job, input: SidePrompt) {
    const { agentId, slot } = job;
    const current = () => this.active.get(slot) === job;
    await this.ready;
    if (!current()) return;
    const mainHandle = this.paseo.agents.ref(agentId);
    const main = (await mainHandle.refresh())?.agent;
    if (!main?.workspaceId) throw new Error("Main agent or workspace is unavailable");
    if (!current()) return;
    const { defaultTarget, defaultThinking, defaultMode, contextTurns } = this.settings;
    const target = input.target ?? defaultTarget;
    const [override, ...suffix] = target.split("/");
    const provider = override || main.provider;
    const model = override ? suffix.join("/") : main.model;
    const [models, { modes }, page] = await Promise.all([
      this.models.get(provider),
      this.paseo.providers.listModes(provider).catch(() => ({ modes: [] })),
      mainHandle.timeline.refetch({ direction: "tail", limit: 80, wholeTurns: true }),
    ]);
    if (!current()) return;
    const definition = model ? models.find(item => item.id === model) : models.find(item => item.isDefault) ?? models[0];
    const chosen = thinking(definition, input.thinkingOptionId ?? defaultThinking,
      main.thinkingOptionId ?? main.runtimeInfo?.thinkingOptionId);
    const follow = provider === main.provider ? main.currentModeId ?? main.runtimeInfo?.modeId : "";
    const assistMode = modes?.some(m => /^(ask|chat-only)$/.test(m.id)) ? "chat-only" : "read-only";
    const requested = input.kind === "ask" ? (input.mode ?? defaultMode) || follow || "" : assistMode;
    const { mode, modeId } = resolveMode(provider, requested, modes ?? []);
    const textOnly = input.kind !== "ask" || /^(ask|chat-only)$/.test(mode);
    const modelPath = model ? `${provider}/${model}` : provider;
    const key = JSON.stringify([main.workspaceId, modelPath, chosen?.id, mode, modeId]);
    const cached = this.idle.get(slot);
    if (cached && cached.key === key) {
      this.idle.delete(slot);
      clearTimeout(cached.timer);
      job.thread = cached;
      const snapshot = await cached.handle.refresh();
      if (!current()) return;
      if (!snapshot?.agent || snapshot.agent.archivedAt || snapshot.agent.status === "closed") {
        job.thread = undefined;
        void archive(cached.handle);
      }
    }
    if (!job.thread) {
      this.dropIdle(slot);
      const readOnly = textOnly || /^(plan|read-?only)$/.test(mode);
      const handle = await this.paseo.workspaces.ref(main.workspaceId).agents.create({
        config: {
          provider: modelPath, modeId, thinkingOptionId: chosen?.id,
          systemPrompt: systemPrompt(textOnly ? "chat-only" : mode),
          ...(provider === "codex" && readOnly && { options: { sandbox_mode: "read-only" } }),
          ...(textOnly && { mcpServers: {} }),
        },
        background: true, title: `[btw] ${input.kind}`,
        labels: { paseoBtw: "ephemeral", mainAgent: agentId },
      });
      if (!current()) return archive(handle);
      job.thread = { handle, key, lastSeq: -1 };
    }

    const warm = job.thread === cached;
    const context = extractContext(page.entries, contextTurns, job.thread.lastSeq);
    job.thread.lastSeq = context.lastSeq;
    const history = warm ? [] : this.store.snapshot(agentId).turns;
    const prompt = buildPrompt(input, context.text, history);
    job.turn = { ...job.turn, model: modelPath, mode: modeId ?? mode, thinking: chosen?.label,
      cache: warm ? "warm" : "cold", activity: "Thinking…" };
    this.store.update(agentId, job.turn);
    const answer = new Answer();
    const { handle } = job.thread;
    const sub = handle.timeline.subscribe(event => {
      if (!current() || !("event" in event)) return;
      const update = event.event;
      if (update.type === "permission_requested") {
        const allow = /^(auto|full-access|agent|auto-review)$/.test(mode);
        void handle.respondToPermission({
          requestId: update.request.id,
          response: allow ? { behavior: "allow" } : { behavior: "deny", message: "Background approval unavailable in this mode" },
        }).catch(error => this.finish(job, "error", String(error)));
      }
      if (update.type !== "timeline") return;
      const item = update.item;
      if (textOnly && item.type === "tool_call") {
        this.finish(job, "error", "The provider attempted a tool call during a text-only request.");
        return;
      }
      if (item.type === "assistant_message") answer.append(item.text, item.messageId);
      else if (item.type === "tool_call" || item.type === "reasoning") answer.separate();
      else return;
      if (input.kind !== "ask") return;
      const activity = item.type === "tool_call" ? item.name : item.type === "reasoning" ? "Thinking…" : "";
      job.turn = { ...job.turn, activity };
      job.emitTimer ??= setTimeout(() => {
        job.emitTimer = undefined;
        job.turn = { ...job.turn, answer: answer.text() };
        this.store.update(agentId, job.turn);
      }, 45);
    });
    job.unsubscribe = sub;
    await sub.ready;
    if (!current()) return;
    const result = await handle.run(prompt, { timeoutMs: 180_000 });
    if (!current()) return;
    if (result.status !== "idle") throw new Error(result.error ?? `Side session ended: ${result.status}`);
    const text = answer.text(result.lastMessage);
    if (!text) throw new Error("The side session returned no answer");
    job.turn = input.kind === "ask" ? { ...job.turn, answer: text }
      : { ...job.turn, candidates: parseAssist(text, input.kind) };
    this.finish(job, "done");
  }
}
