import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import {
  btwAskRpc,
  btwCancelRpc,
  btwClearRpc,
  btwListModelsRpc,
  btwSubscribe,
  type BtwHistoryEntry,
  type BtwMode,
  type BtwModeOption,
  type BtwModelOption,
  type BtwSnapshot,
} from "../shared/btw-contracts";
import { parseBtwSlashArgs } from "./btw-args";
import { LumenBtwOverlay } from "./btw-overlay";
import { hideActivePromptAssistOverlay } from "./prompt-assist-controller";
import {
  buildSelectionExplainPrompt,
  findVisibleAgentIdInDom,
  getSelectedChatText,
  installLumenSelectionBar,
  pinSelectionToMemory,
} from "./btw-selection";

interface AgentMeta {
  agentId: string;
  workspaceId: string;
  title: string;
  provider: string | null;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
}

interface AgentSessionEntry {
  meta: AgentMeta;
  snapshot: BtwSnapshot | null;
  /** Client-cached completed Q&A history so continuity survives even plugin server reloads. */
  localHistory: BtwHistoryEntry[];
  sub: PluginSubscriptionHandle | null;
  pill: PluginButtonRegistration | null;
}

let lastObservedAgentId: string | null = null;
let activeQuoteRequester:
  | ((input: { agentId?: string | null; quote: string; mode?: BtwMode }) => void)
  | null = null;
let activeOverlayHider: (() => void) | null = null;

/** Called from timeline renderers so keyboard toggle knows the active agent immediately. */
export function reportObservedAgentId(agentId: string): void {
  if (agentId) lastObservedAgentId = agentId;
}

/** Returns the most recently observed agent ID from Lumen timeline renderers. */
export function getLastObservedAgentId(): string | null {
  return lastObservedAgentId;
}

/** Minimizes any open /btw overlay while preserving its warm side-thread cache. */
export function hideActiveBtwOverlay(): void {
  activeOverlayHider?.();
}

/** Opens `/btw` with a quoted text snippet or error block from anywhere in Lumen. */
export function requestBtwWithQuote(input: {
  agentId?: string | null;
  quote: string;
  mode?: BtwMode;
}): void {
  activeQuoteRequester?.(input);
}

export function createLumenBtwController(client: PluginClientContext): () => void {
  const sessions = new Map<string, AgentSessionEntry>();
  let openAgentId: string | null = null;
  /** `null` = not explicitly overridden yet (follows settings/main); `""` = explicit Follow main. */
  let explicitMode: BtwMode | null = null;
  /** `null` = not explicitly overridden yet (follows settings/fast); `""` = explicit Fast; `"follow"` = Follow main; or option id. */
  let explicitThinking: string | null = null;
  let currentTargetOverride = "";
  let pendingQuote = "";
  let cachedModels: BtwModelOption[] = [];
  let cachedProviderModes: Record<string, BtwModeOption[]> = {};
  let catalogLoading = false;
  let disposed = false;

  const overlay = new LumenBtwOverlay({
    onSubmit(question, _mode, targetOverride) {
      if (!openAgentId) return;
      void askForAgent(
        openAgentId,
        question,
        explicitMode ?? undefined,
        targetOverride,
        explicitThinking ?? undefined,
      );
    },
    onCancel() {
      if (!openAgentId) return;
      void client.rpc(btwCancelRpc, { agentId: openAgentId }).catch(() => {});
    },
    onClear() {
      if (!openAgentId) return;
      const id = openAgentId;
      pendingQuote = "";
      const entry = sessions.get(id);
      if (entry) entry.localHistory = [];
      void client
        .rpc(btwClearRpc, { agentId: id })
        .then((snap) => handleSnapshot(id, snap))
        .catch(() => {});
    },
    onClearQuote() {
      pendingQuote = "";
      renderOverlay();
    },
    onMinimize() {
      const prevId = openAgentId;
      openAgentId = null;
      overlay.update({ visible: false });
      if (prevId) {
        syncPill(prevId);
        const composer = client.composers({ agentId: prevId })[0];
        void composer?.focus().catch(() => {});
      }
    },
    onClose() {
      const id = openAgentId;
      openAgentId = null;
      overlay.update({ visible: false });
      if (id) {
        // Hide the overlay without destroying the server-side warm thread cache;
        // explicit Clear (⌫) resets the thread and clears history.
        syncPill(id);
        const composer = client.composers({ agentId: id })[0];
        void composer?.focus().catch(() => {});
      }
    },
    onInsert(text) {
      if (!openAgentId) return;
      const targetId = openAgentId;
      const composer = client.composers({ agentId: targetId })[0];
      if (!composer) return;
      composer.insertText(text);
      openAgentId = null;
      overlay.update({ visible: false });
      syncPill(targetId);
      void composer.focus().catch(() => {});
    },
    onModeChange(mode) {
      explicitMode = mode;
      renderOverlay();
    },
    onTargetChange(target) {
      const prevProvider = currentTargetOverride.split("/")[0] || "";
      const slash = target.indexOf("/");
      const nextProvider = slash > 0 ? target.slice(0, slash) : target;
      const nextModel = slash > 0 ? target.slice(slash + 1) : "";
      currentTargetOverride = target;
      const entryMeta = sessions.get(openAgentId ?? "")?.meta;
      const resolvedProvider = nextProvider || entryMeta?.provider || "";
      const resolvedModel = nextModel || entryMeta?.model || "";
      // When switching to a different provider, keep `"chat-only"` or reset to Follow/default if
      // the previous mode isn't offered by the newly chosen provider.
      if (prevProvider !== nextProvider && explicitMode && explicitMode !== "chat-only") {
        const modes = cachedProviderModes[resolvedProvider] ?? [];
        if (modes.length > 0 && !modes.some((m) => m.id === explicitMode)) {
          explicitMode = "";
        }
      }
      // If an explicit thinking level isn't supported by the newly selected model, fall back to Fast.
      if (explicitThinking && explicitThinking !== "follow") {
        const modelOpt = cachedModels.find(
          (m) => m.provider === resolvedProvider && m.modelId === resolvedModel,
        );
        const options = modelOpt?.thinkingOptions ?? [];
        if (
          options.length === 0 ||
          !options.some((opt) => opt.id.toLowerCase() === explicitThinking!.toLowerCase())
        ) {
          explicitThinking = "";
        }
      }
      renderOverlay();
    },
    onThinkingChange(thinkingOptionId) {
      explicitThinking = thinkingOptionId;
      renderOverlay();
    },
    onRequestCatalog() {
      void loadCatalog();
    },
  });

  async function loadCatalog(): Promise<void> {
    if (catalogLoading || disposed) return;
    catalogLoading = true;
    renderOverlay();
    try {
      const res = await client.rpc(btwListModelsRpc, {});
      if (disposed) return;
      cachedModels = res.models ?? [];
      if (res.providerModes) {
        cachedProviderModes = res.providerModes;
      }
    } catch {
      // Keep previous catalog if host is reconnecting
    } finally {
      catalogLoading = false;
      renderOverlay();
    }
  }

  function ensureSession(meta: AgentMeta): AgentSessionEntry {
    let entry = sessions.get(meta.agentId);
    if (!entry) {
      entry = {
        meta,
        snapshot: null,
        localHistory: [],
        sub: null,
        pill: null,
      };
      sessions.set(meta.agentId, entry);
    } else {
      entry.meta = {
        ...entry.meta,
        ...meta,
        modeId: meta.modeId ?? entry.meta.modeId,
        thinkingOptionId: meta.thinkingOptionId ?? entry.meta.thinkingOptionId,
      };
    }
    if (!entry.sub) {
      const agentId = meta.agentId;
      entry.sub = client.subscribe(
        btwSubscribe,
        { agentId },
        (snapshot) => {
          if (disposed) return;
          handleSnapshot(agentId, snapshot);
        },
        {
          onClosed() {
            const existing = sessions.get(agentId);
            if (existing) existing.sub = null;
          },
        },
      );
    }
    return entry;
  }

  function teardownSession(agentId: string): void {
    const entry = sessions.get(agentId);
    if (!entry) return;
    try {
      entry.sub?.();
    } catch {
      // ignore
    }
    entry.sub = null;
    try {
      entry.pill?.remove();
    } catch {
      // ignore
    }
    entry.pill = null;
    sessions.delete(agentId);
  }

  function syncPill(agentId: string): void {
    const entry = sessions.get(agentId);
    if (!entry) return;
    const turns = entry.snapshot?.turns ?? [];
    const shouldShowPill = turns.length > 0 && Boolean(entry.meta.workspaceId);

    if (!shouldShowPill) {
      if (entry.pill) {
        entry.pill.remove();
        entry.pill = null;
      }
      return;
    }

    const running = turns.some((t) => t.status === "pending" || t.status === "running");
    const label = running ? "顺便问 · 思考中…" : `顺便问 · ${turns.length}`;

    if (!entry.pill) {
      entry.pill = client.addComposerPill({
        id: "lumen-btw",
        workspaceId: entry.meta.workspaceId,
        agentId,
        button: {
          title: "顺便问一句",
          label,
          icon: "Sparkles",
          behavior: {
            kind: "action",
            onPress: () => {
              if (openAgentId === agentId) {
                openAgentId = null;
                overlay.update({ visible: false });
                syncPill(agentId);
              } else {
                openForAgent(entry.meta, { focus: true });
              }
            },
          },
        },
      });
    } else {
      entry.pill.update({ label });
    }
  }

  function handleSnapshot(agentId: string, snapshot: BtwSnapshot): void {
    const entry = sessions.get(agentId);
    if (!entry) return;
    entry.snapshot = snapshot;
    const completed: BtwHistoryEntry[] = [];
    for (const t of snapshot.turns) {
      if (t.status === "done" && t.question.trim() && t.answer.trim()) {
        completed.push({ question: t.question, answer: t.answer });
      }
    }
    if (completed.length > 0) {
      entry.localHistory = completed.slice(-12);
    }
    syncPill(agentId);
    if (openAgentId === agentId) {
      renderOverlay();
    }
  }

  function renderOverlay(): void {
    if (!openAgentId) {
      overlay.update({ visible: false });
      return;
    }
    const entry = sessions.get(openAgentId);
    if (!entry) {
      overlay.update({ visible: false });
      return;
    }
    const effectiveMode: BtwMode =
      explicitMode !== null ? explicitMode : (entry.snapshot?.activeMode ?? "");
    const effectiveThinking =
      explicitThinking !== null ? explicitThinking : (entry.snapshot?.activeThinkingOptionId ?? "");
    overlay.update({
      visible: true,
      agentLabel: entry.meta.title,
      mainProvider: entry.meta.provider,
      mainModel: entry.meta.model,
      mainModeId: entry.meta.modeId,
      mainThinkingOptionId: entry.meta.thinkingOptionId,
      mode: effectiveMode,
      targetOverride: currentTargetOverride,
      thinkingOptionId: effectiveThinking,
      quotedText: pendingQuote,
      models: cachedModels,
      providerModes: cachedProviderModes,
      catalogLoading,
      snapshot: entry.snapshot,
    });
  }

  function openForAgent(
    meta: AgentMeta,
    opts?: { focus?: boolean; modeOverride?: BtwMode; quote?: string },
  ): void {
    hideActivePromptAssistOverlay();
    lastObservedAgentId = meta.agentId;
    ensureSession(meta);
    if (opts?.modeOverride !== undefined) {
      explicitMode = opts.modeOverride;
    }
    if (opts?.quote !== undefined) {
      pendingQuote = opts.quote;
    }
    const prevOpen = openAgentId;
    openAgentId = meta.agentId;
    if (prevOpen && prevOpen !== meta.agentId) {
      syncPill(prevOpen);
    }
    syncPill(meta.agentId);
    renderOverlay();
    if (cachedModels.length === 0 || Object.keys(cachedProviderModes).length === 0) {
      void loadCatalog();
    }
    if (opts?.focus) {
      overlay.focusInput();
    }
  }

  async function askForAgent(
    agentId: string,
    question: string,
    mode: BtwMode | undefined,
    targetOverride: string,
    thinkingOptionId?: string,
  ): Promise<void> {
    const clean = question.trim();
    if (!clean) return;
    const entry = sessions.get(agentId);
    const history = entry?.localHistory ?? [];
    try {
      const res = await client.rpc(btwAskRpc, {
        agentId,
        question: clean,
        ...(mode !== undefined ? { mode } : {}),
        ...(targetOverride ? { target: targetOverride } : {}),
        ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
        ...(history.length > 0 ? { history } : {}),
      });
      handleSnapshot(agentId, res.snapshot);
    } catch (error) {
      if (entry && openAgentId === agentId) {
        const message = error instanceof Error ? error.message : String(error);
        const existingTurns = entry.snapshot?.turns ?? [];
        const fallbackMode: BtwMode = mode ?? entry.snapshot?.activeMode ?? "";
        handleSnapshot(agentId, {
          agentId,
          activeProvider: entry.meta.provider,
          activeModel: entry.meta.model,
          activeMode: fallbackMode,
          activeModeLabel: entry.snapshot?.activeModeLabel ?? null,
          hasThread: false,
          turns: [
            ...existingTurns,
            {
              id: `local-err-${Date.now()}`,
              agentId,
              mode: fallbackMode,
              modeLabel: null,
              question: clean,
              answer: "",
              activity: null,
              status: "error",
              error: message,
              provider: entry.meta.provider,
              model: entry.meta.model,
              startedAt: Date.now(),
              finishedAt: Date.now(),
              elapsedMs: 0,
            },
          ],
        });
      }
    }
  }

  async function openByAgentId(
    candidateId: string | null,
    opts?: {
      focus?: boolean;
      modeOverride?: BtwMode;
      quote?: string;
      autoSubmitQuestion?: string;
    },
  ): Promise<void> {
    const targetId = candidateId ?? findVisibleAgentIdInDom() ?? lastObservedAgentId;
    if (!targetId) return;

    const submitAutoQuestion = () => {
      const q = opts?.autoSubmitQuestion?.trim();
      if (!q) return;
      const mode = opts?.modeOverride ?? explicitMode ?? undefined;
      void askForAgent(
        targetId,
        q,
        mode,
        currentTargetOverride,
        explicitThinking ?? undefined,
      );
    };

    const existing = sessions.get(targetId);
    if (existing) {
      openForAgent(existing.meta, opts);
      submitAutoQuestion();
      // Quietly refresh main agent mode/model in background so Follow-main label stays up-to-date.
      void client.paseo.agents
        .ref(targetId)
        .refresh()
        .then((refreshed) => {
          const ag = refreshed?.agent;
          if (!ag || disposed) return;
          const agAny = ag as unknown as Record<string, unknown>;
          const agRuntime = agAny.runtimeInfo as Record<string, unknown> | undefined;
          existing.meta = {
            ...existing.meta,
            provider: ag.provider ?? existing.meta.provider,
            model: ag.model ?? existing.meta.model,
            modeId: ag.currentModeId ?? ag.runtimeInfo?.modeId ?? existing.meta.modeId,
            thinkingOptionId:
              (typeof agAny.thinkingOptionId === "string" ? agAny.thinkingOptionId : null) ??
              (typeof agRuntime?.thinkingOptionId === "string"
                ? agRuntime.thinkingOptionId
                : null) ??
              existing.meta.thinkingOptionId,
          };
          if (openAgentId === targetId) renderOverlay();
        })
        .catch(() => {});
      return;
    }

    try {
      const refreshed = await client.paseo.agents.ref(targetId).refresh();
      const agent = refreshed?.agent;
      if (!agent || !agent.workspaceId) return;
      const agentAny = agent as unknown as Record<string, unknown>;
      const runtimeInfo = agentAny.runtimeInfo as Record<string, unknown> | undefined;
      openForAgent(
        {
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title || "Agent",
          provider: agent.provider ?? null,
          model: agent.model ?? null,
          modeId: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null,
          thinkingOptionId:
            (typeof agentAny.thinkingOptionId === "string" ? agentAny.thinkingOptionId : null) ??
            (typeof runtimeInfo?.thinkingOptionId === "string"
              ? runtimeInfo.thinkingOptionId
              : null),
        },
        opts,
      );
      submitAutoQuestion();
    } catch {
      // ignore if agent no longer exists
    }
  }

  async function toggleForObservedAgent(): Promise<void> {
    const selected = getSelectedChatText();
    if (selected) {
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // ignore
      }
      await openByAgentId(selected.agentId, { focus: true, quote: selected.text });
      return;
    }

    const visibleId = findVisibleAgentIdInDom();
    if (openAgentId && (!visibleId || visibleId === openAgentId)) {
      const id = openAgentId;
      openAgentId = null;
      overlay.update({ visible: false });
      syncPill(id);
      return;
    }

    await openByAgentId(visibleId ?? lastObservedAgentId, { focus: true });
  }

  let tabSyncRaf: number | null = null;
  const checkActiveTabAlignment = () => {
    if (!openAgentId || disposed || typeof document === "undefined") return;
    if (tabSyncRaf !== null) return;
    tabSyncRaf = requestAnimationFrame(() => {
      tabSyncRaf = null;
      if (!openAgentId || disposed) return;
      const nodes = document.querySelectorAll<HTMLElement>("[data-lumen-agent-id]");
      if (nodes.length === 0) return;
      let openAgentVisible = false;
      let anotherAgentVisible = false;
      for (const node of nodes) {
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const id = node.getAttribute("data-lumen-agent-id");
        if (id === openAgentId) openAgentVisible = true;
        else if (id) anotherAgentVisible = true;
      }
      if (!openAgentVisible && anotherAgentVisible) {
        const prev = openAgentId;
        openAgentId = null;
        overlay.update({ visible: false });
        syncPill(prev);
      }
    });
  };

  activeQuoteRequester = ({ agentId, quote, mode }) => {
    void openByAgentId(agentId ?? null, {
      focus: true,
      modeOverride: mode,
      quote,
    });
  };

  activeOverlayHider = () => {
    if (!openAgentId) return;
    const prevId = openAgentId;
    openAgentId = null;
    overlay.update({ visible: false });
    syncPill(prevId);
  };

  const removeSelectionBar = installLumenSelectionBar({
    onAsk({ text, agentId }) {
      void openByAgentId(agentId, { focus: true, quote: text });
    },
    onExplain({ text, agentId }) {
      void openByAgentId(agentId, {
        focus: false,
        quote: "",
        autoSubmitQuestion: buildSelectionExplainPrompt(text),
      });
    },
    async onRemember({ text, agentId }) {
      const resolvedAgentId = agentId ?? findVisibleAgentIdInDom() ?? lastObservedAgentId;
      const workspaceId = resolvedAgentId
        ? sessions.get(resolvedAgentId)?.meta.workspaceId
        : undefined;
      return pinSelectionToMemory({
        agentId: resolvedAgentId,
        content: text,
        relevance: "high",
        workspaceId,
      });
    },
  });

  const removeSlash = client.addSlashCommand({
    name: "btw",
    context: "agent",
    description: "在不打断主对话的情况下顺便问一句",
    argumentHint: "[-f|-r|-x] <问题>",
    async onSubmit(ctx) {
      const parsed = parseBtwSlashArgs(ctx.args);
      const agentAny = ctx.agent as unknown as Record<string, unknown>;
      const runtimeInfo = agentAny.runtimeInfo as Record<string, unknown> | undefined;
      const meta: AgentMeta = {
        agentId: ctx.agent.id,
        workspaceId: ctx.workspace.id,
        title: ctx.agent.title || "Agent",
        provider: ctx.agent.provider ?? null,
        model: ctx.agent.model ?? null,
        modeId:
          (typeof agentAny.currentModeId === "string" ? agentAny.currentModeId : null) ??
          (typeof runtimeInfo?.modeId === "string" ? runtimeInfo.modeId : null),
        thinkingOptionId:
          (typeof agentAny.thinkingOptionId === "string" ? agentAny.thinkingOptionId : null) ??
          (typeof runtimeInfo?.thinkingOptionId === "string" ? runtimeInfo.thinkingOptionId : null),
      };
      openForAgent(meta, {
        focus: !parsed.question,
        modeOverride: parsed.modeOverride,
      });
      if (parsed.question) {
        const mode = parsed.modeOverride ?? explicitMode ?? undefined;
        await askForAgent(
          meta.agentId,
          parsed.question,
          mode,
          currentTargetOverride,
          explicitThinking ?? undefined,
        );
      }
    },
  });

  const removeCommandCenter = client.addCommandCenterItem({
    id: "lumen-btw-ask",
    context: "agent",
    title: "顺便问一句 (/btw)",
    icon: "Sparkles",
    keywords: ["btw", "side", "question", "quick", "lumen", "顺便问"],
    onSelect(ctx) {
      const agentAny = ctx.agent as unknown as Record<string, unknown>;
      const runtimeInfo = agentAny.runtimeInfo as Record<string, unknown> | undefined;
      openForAgent(
        {
          agentId: ctx.agent.id,
          workspaceId: ctx.workspace.id,
          title: ctx.agent.title || "Agent",
          provider: ctx.agent.provider ?? null,
          model: ctx.agent.model ?? null,
          modeId:
            (typeof agentAny.currentModeId === "string" ? agentAny.currentModeId : null) ??
            (typeof runtimeInfo?.modeId === "string" ? runtimeInfo.modeId : null),
          thinkingOptionId:
            (typeof agentAny.thinkingOptionId === "string" ? agentAny.thinkingOptionId : null) ??
            (typeof runtimeInfo?.thinkingOptionId === "string"
              ? runtimeInfo.thinkingOptionId
              : null),
        },
        { focus: true },
      );
    },
  });

  const handleShortcut = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
      e.preventDefault();
      void toggleForObservedAgent();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", handleShortcut);
    window.addEventListener("click", checkActiveTabAlignment, true);
    window.addEventListener("focus", checkActiveTabAlignment);
  }

  return () => {
    disposed = true;
    activeQuoteRequester = null;
    activeOverlayHider = null;
    if (tabSyncRaf !== null) {
      cancelAnimationFrame(tabSyncRaf);
      tabSyncRaf = null;
    }
    removeSelectionBar();
    removeSlash();
    removeCommandCenter();
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", handleShortcut);
      window.removeEventListener("click", checkActiveTabAlignment, true);
      window.removeEventListener("focus", checkActiveTabAlignment);
    }
    for (const agentId of [...sessions.keys()]) {
      teardownSession(agentId);
    }
    overlay.destroy();
  };
}
