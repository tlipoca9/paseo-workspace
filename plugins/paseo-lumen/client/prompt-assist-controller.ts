import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginComposer,
} from "@getpaseo/plugin/client";
import {
  promptAssistCancelRpc,
  promptAssistRunRpc,
  type PromptAssistKind,
  type PromptAssistTone,
} from "../shared/prompt-assist-contracts";
import { getLastObservedAgentId, hideActiveBtwOverlay } from "./btw-controller";
import { findVisibleAgentIdInDom } from "./btw-selection";
import { LumenPromptAssistOverlay } from "./prompt-assist-overlay";

export interface PromptAssistTriggerInput {
  agentId?: string | null;
  workspaceId?: string | null;
  composer?: PluginComposer | null;
  draftOverride?: string;
  kindOverride?: PromptAssistKind;
  tone?: PromptAssistTone;
}

interface UndoSnapshot {
  agentId: string;
  workspaceId: string;
  previousPrompt: string;
  pill: PluginButtonRegistration | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const UNDO_PILL_TTL_MS = 90_000;

let activePromptAssistRequester: ((input?: PromptAssistTriggerInput) => void) | null = null;
let activePromptAssistHider: (() => void) | null = null;

/** Triggers Lumen Prompt Assist from any client surface (such as the composer Action button). */
export function requestPromptAssist(input?: PromptAssistTriggerInput): void {
  activePromptAssistRequester?.(input);
}

/** Closes any visible Prompt Assist overlay without disturbing the shared warm thread cache. */
export function hideActivePromptAssistOverlay(): void {
  activePromptAssistHider?.();
}

export function createLumenPromptAssistController(client: PluginClientContext): () => void {
  let disposed = false;
  let activeAgentId: string | null = null;
  let activeWorkspaceId: string | null = null;
  let activeComposer: PluginComposer | null = null;
  let activeDraft = "";
  let activeKind: PromptAssistKind = "suggest";
  let activeTone: PromptAssistTone = "balanced";
  let runSeq = 0;

  const undoByAgent = new Map<string, UndoSnapshot>();

  function clearUndo(agentId: string): void {
    const existing = undoByAgent.get(agentId);
    if (!existing) return;
    undoByAgent.delete(agentId);
    if (existing.timer) clearTimeout(existing.timer);
    try {
      existing.pill?.remove();
    } catch {
      // ignore
    }
  }

  function showUndoPill(agentId: string, workspaceId: string, previousPrompt: string): void {
    clearUndo(agentId);
    if (!workspaceId) return;

    const pill = client.addComposerPill({
      id: "lumen-prompt-assist-undo",
      workspaceId,
      agentId,
      button: {
        title: "Restore original prompt draft",
        label: "Undo rewrite",
        icon: "Undo2",
        behavior: {
          kind: "action",
          onPress: () => {
            const composer = client.composers({ agentId })[0] ?? activeComposer;
            if (composer) {
              composer.setPrompt(previousPrompt);
              void composer.focus().catch(() => {});
            }
            clearUndo(agentId);
          },
        },
      },
    });
    const timer = setTimeout(() => {
      clearUndo(agentId);
    }, UNDO_PILL_TTL_MS);

    undoByAgent.set(agentId, {
      agentId,
      workspaceId,
      previousPrompt,
      pill,
      timer,
    });
  }

  async function resolveTarget(input?: PromptAssistTriggerInput): Promise<{
    agentId: string;
    workspaceId: string | null;
    composer: PluginComposer | null;
  } | null> {
    let agentId = input?.agentId ?? findVisibleAgentIdInDom() ?? getLastObservedAgentId();
    let composer =
      input?.composer ??
      (agentId ? client.composers({ agentId })[0] : null) ??
      client.composers({ focused: true })[0] ??
      null;

    // Fallback for newly created running agents that have no rendered Lumen timeline items yet.
    if (!agentId && composer && composer.context === "agent") {
      try {
        const listing = await client.paseo.agents.list();
        for (const entry of listing.entries ?? []) {
          if (entry.agent.archivedAt || entry.agent.background) continue;
          const candidate = client.composers({ agentId: entry.agent.id })[0];
          if (candidate && candidate === composer) {
            agentId = entry.agent.id;
            break;
          }
        }
      } catch {
        // ignore listing error
      }
    }

    if (!agentId) return null;
    if (!composer) {
      composer = client.composers({ agentId })[0] ?? client.composers({ focused: true })[0] ?? null;
    }

    let workspaceId = input?.workspaceId ?? null;
    if (!workspaceId) {
      try {
        const refreshed = await client.paseo.agents.ref(agentId).refresh();
        workspaceId = refreshed?.agent?.workspaceId ?? null;
      } catch {
        workspaceId = null;
      }
    }

    return { agentId, workspaceId, composer };
  }

  async function executeAssist(params: {
    agentId: string;
    workspaceId: string | null;
    composer: PluginComposer | null;
    draft: string;
    kind: PromptAssistKind;
    tone: PromptAssistTone;
  }): Promise<void> {
    if (disposed) return;
    hideActiveBtwOverlay();

    activeAgentId = params.agentId;
    activeWorkspaceId = params.workspaceId;
    activeComposer = params.composer;
    activeDraft = params.draft;
    activeKind = params.kind;
    activeTone = params.tone;

    const mySeq = (runSeq += 1);
    overlay.update({
      visible: true,
      status: "loading",
      kind: params.kind,
      tone: params.tone,
      startedAt: Date.now(),
      error: null,
      candidates: [],
      refinedPrompt: null,
      changeSummary: null,
      cacheState: null,
      provider: null,
      model: null,
      thinkingLabel: null,
      elapsedMs: null,
    });

    try {
      const res = await client.rpc(promptAssistRunRpc, {
        agentId: params.agentId,
        draft: params.draft,
        kind: params.kind,
        tone: params.tone,
      });
      if (disposed || mySeq !== runSeq) return;
      overlay.update({
        visible: true,
        status: "done",
        kind: res.kind,
        tone: res.tone,
        startedAt: null,
        error: null,
        candidates: res.candidates,
        refinedPrompt: res.refinedPrompt,
        changeSummary: res.changeSummary,
        cacheState: res.cacheState,
        provider: res.provider,
        model: res.model,
        thinkingLabel: res.thinkingLabel,
        elapsedMs: res.elapsedMs,
      });
    } catch (err) {
      if (disposed || mySeq !== runSeq) return;
      overlay.update({
        visible: true,
        status: "error",
        startedAt: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const overlay = new LumenPromptAssistOverlay({
    onApply(promptText) {
      const agentId = activeAgentId;
      const workspaceId = activeWorkspaceId;
      const composer =
        (agentId ? client.composers({ agentId })[0] : null) ??
        activeComposer ??
        client.composers({ focused: true })[0] ??
        null;

      overlay.update({ visible: false, status: "idle" });
      if (!composer) return;

      const previousPrompt = composer.prompt;
      composer.setPrompt(promptText);
      void composer.focus({ selection: { start: promptText.length, end: promptText.length } }).catch(() => {});

      if (agentId && workspaceId && previousPrompt.trim().length > 0 && previousPrompt !== promptText) {
        showUndoPill(agentId, workspaceId, previousPrompt);
      }
    },
    onCancel() {
      runSeq += 1;
      const agentId = activeAgentId;
      overlay.update({ visible: false, status: "idle" });
      if (agentId) {
        void client.rpc(promptAssistCancelRpc, { agentId }).catch(() => {});
        const composer = client.composers({ agentId })[0] ?? activeComposer;
        void composer?.focus().catch(() => {});
      }
    },
    onClose() {
      const agentId = activeAgentId;
      overlay.update({ visible: false, status: "idle" });
      if (agentId) {
        const composer = client.composers({ agentId })[0] ?? activeComposer;
        void composer?.focus().catch(() => {});
      }
    },
    onRegenerate() {
      if (!activeAgentId) return;
      void executeAssist({
        agentId: activeAgentId,
        workspaceId: activeWorkspaceId,
        composer: activeComposer,
        draft: activeDraft,
        kind: activeKind,
        tone: activeTone,
      });
    },
    onToneChange(tone) {
      if (!activeAgentId) return;
      void executeAssist({
        agentId: activeAgentId,
        workspaceId: activeWorkspaceId,
        composer: activeComposer,
        draft: activeDraft,
        kind: activeKind,
        tone,
      });
    },
  });

  async function trigger(input?: PromptAssistTriggerInput): Promise<void> {
    const resolved = await resolveTarget(input);
    if (!resolved || disposed) return;
    const draft = input?.draftOverride !== undefined ? input.draftOverride : (resolved.composer?.prompt ?? "");
    const kind: PromptAssistKind = input?.kindOverride ?? (draft.trim().length > 0 ? "optimize" : "suggest");
    const tone: PromptAssistTone = input?.tone ?? "balanced";
    await executeAssist({
      agentId: resolved.agentId,
      workspaceId: resolved.workspaceId,
      composer: resolved.composer,
      draft,
      kind,
      tone,
    });
  }

  activePromptAssistRequester = (input) => {
    void trigger(input);
  };

  activePromptAssistHider = () => {
    overlay.update({ visible: false, status: "idle" });
  };

  const removeSlash = client.addSlashCommand({
    name: "prompt",
    context: "agent",
    description: "Suggest next prompts or optimize a draft prompt using the shared warm side cache",
    argumentHint: "[draft prompt to optimize]",
    async onSubmit(ctx) {
      const argDraft = ctx.args.trim();
      const composer = client.composers({ agentId: ctx.agent.id })[0] ?? null;
      await trigger({
        agentId: ctx.agent.id,
        workspaceId: ctx.workspace.id,
        composer,
        draftOverride: argDraft,
        kindOverride: argDraft.length > 0 ? "optimize" : "suggest",
      });
    },
  });

  const removeCommandCenter = client.addCommandCenterItem({
    id: "lumen-prompt-assist",
    context: "agent",
    title: "Lumen: Draft or optimize prompt",
    icon: "WandSparkles",
    keywords: ["prompt", "optimize", "rewrite", "next", "suggest", "assist", "lumen"],
    onSelect(ctx) {
      const composer = client.composers({ agentId: ctx.agent.id })[0] ?? null;
      void trigger({
        agentId: ctx.agent.id,
        workspaceId: ctx.workspace.id,
        composer,
      });
    },
  });

  const handleShortcut = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      void trigger();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", handleShortcut);
  }

  return () => {
    disposed = true;
    activePromptAssistRequester = null;
    activePromptAssistHider = null;
    removeSlash();
    removeCommandCenter();
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", handleShortcut);
    }
    for (const agentId of [...undoByAgent.keys()]) {
      clearUndo(agentId);
    }
    overlay.destroy();
  };
}
