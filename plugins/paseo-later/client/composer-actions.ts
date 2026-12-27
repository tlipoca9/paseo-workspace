import type { PluginComposerFocusOptions } from "@getpaseo/plugin/client";
import {
  createIdempotencyKey,
  type LaterItem,
  type LaterMutateData,
  type LaterMutation,
} from "../shared/contracts.ts";
import { isAgentIdleReady, type AgentIdleState } from "./pill-reconciler.ts";

export interface ComposerSnapshot {
  readonly prompt: string;
  setPrompt(text: string): void;
  focus(options?: PluginComposerFocusOptions): Promise<void>;
}

export type GetComposer = () => ComposerSnapshot | undefined;

export type ComposerActionNotifyVariant = "default" | "info" | "success" | "warning" | "error";

export type ComposerActionNotify = (
  message: string,
  variant?: ComposerActionNotifyVariant,
) => void;

export interface ParkCurrentDraftOptions {
  readonly agentId: string;
  readonly getComposer: GetComposer;
  readonly mutate: (mutation: LaterMutation) => Promise<LaterMutateData>;
  readonly idempotencyKey?: string;
}

export type ParkCurrentDraftResult =
  | { readonly status: "empty" }
  | {
      readonly status: "parked";
      readonly itemId: string | undefined;
      readonly cleared: boolean;
      readonly text: string;
    };

export async function parkCurrentDraft(
  options: ParkCurrentDraftOptions,
): Promise<ParkCurrentDraftResult> {
  const { agentId, getComposer, mutate, idempotencyKey } = options;
  const before = getComposer();
  const draftBefore = before?.prompt ?? "";
  const trimmed = draftBefore.trim();

  if (trimmed === "") {
    return { status: "empty" };
  }

  const data = await mutate({
    type: "add",
    agentId,
    text: trimmed,
    idempotencyKey: idempotencyKey ?? createIdempotencyKey(),
  });

  const latest = getComposer();
  let cleared = false;
  if (latest && latest.prompt === draftBefore) {
    latest.setPrompt("");
    cleared = true;
  }

  return {
    status: "parked",
    itemId: data.itemId,
    cleared,
    text: trimmed,
  };
}

export interface StageToComposerOptions {
  readonly item: Pick<LaterItem, "text">;
  readonly getComposer: GetComposer;
  readonly close: () => void;
  readonly copyText: (text: string) => Promise<void>;
  readonly notify?: ComposerActionNotify;
}

export type StageToComposerResult =
  | { readonly outcome: "replaced"; readonly nextPrompt: string }
  | { readonly outcome: "appended"; readonly nextPrompt: string }
  | { readonly outcome: "copied" }
  | { readonly outcome: "copy_failed"; readonly error: unknown };

export async function stageToComposer(
  options: StageToComposerOptions,
): Promise<StageToComposerResult> {
  const { item, getComposer, close, copyText, notify } = options;
  const composer = getComposer();

  if (!composer) {
    try {
      await copyText(item.text);
      notify?.("当前输入框不可用，已复制待议内容到剪贴板", "info");
      return { outcome: "copied" };
    } catch (error) {
      notify?.("当前输入框不可用且复制失败", "error");
      return { outcome: "copy_failed", error };
    }
  }

  const existing = composer.prompt;
  const isEmpty = existing.trim() === "";
  const nextPrompt = isEmpty ? item.text : `${existing.trimEnd()}\n\n${item.text}`;

  composer.setPrompt(nextPrompt);
  if (!isEmpty) {
    notify?.("已追加到当前草稿", "info");
  }

  close();
  void composer
    .focus({ selection: { start: nextPrompt.length, end: nextPrompt.length } })
    .catch(() => {});

  return {
    outcome: isEmpty ? "replaced" : "appended",
    nextPrompt,
  };
}

export const DIRECT_SEND_BUSY_MESSAGE =
  "会话忙碌中，请先填入输入框或待空闲后发送";

export { isAgentIdleReady, type AgentIdleState };

export interface DirectSendLock {
  has(agentId: string): boolean;
  acquire(agentId: string): boolean;
  release(agentId: string): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): ReadonlySet<string>;
}

export function createDirectSendLock(): DirectSendLock {
  let inFlight: ReadonlySet<string> = new Set<string>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        console.warn("paseo-later: direct send lock listener failed", error);
      }
    }
  };

  return {
    has(agentId: string): boolean {
      return inFlight.has(agentId);
    },
    acquire(agentId: string): boolean {
      if (inFlight.has(agentId)) {
        return false;
      }
      const next = new Set(inFlight);
      next.add(agentId);
      inFlight = next;
      emit();
      return true;
    },
    release(agentId: string): void {
      if (!inFlight.has(agentId)) {
        return;
      }
      const next = new Set(inFlight);
      next.delete(agentId);
      inFlight = next;
      emit();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): ReadonlySet<string> {
      return inFlight;
    },
  };
}

export interface DirectSendOptions {
  readonly activeTurnBehavior: "queue";
}

export interface SendLaterItemOptions {
  readonly agentId: string;
  readonly item: Pick<LaterItem, "id" | "text">;
  readonly agent: AgentIdleState | null | undefined;
  readonly inFlightLock: DirectSendLock;
  readonly send: (text: string, options: DirectSendOptions) => Promise<unknown>;
  readonly mutate: (mutation: LaterMutation) => Promise<LaterMutateData>;
  readonly close: () => void;
  readonly notify?: ComposerActionNotify;
  readonly warn?: (message: string, error: unknown) => void;
}

export type SendLaterItemResult =
  | { readonly outcome: "sent"; readonly markedSent: boolean }
  | { readonly outcome: "not_idle" }
  | { readonly outcome: "in_flight" }
  | { readonly outcome: "send_failed"; readonly error: unknown };

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() !== "" ? error.message : String(error);
  }
  if (typeof error === "string" && error.trim() !== "") {
    return error;
  }
  return String(error);
}

export async function sendLaterItem(
  options: SendLaterItemOptions,
): Promise<SendLaterItemResult> {
  const { agentId, item, agent, inFlightLock, send, mutate, close, notify } = options;
  const warn =
    options.warn ?? ((message: string, error: unknown) => console.warn(message, error));

  if (inFlightLock.has(agentId)) {
    return { outcome: "in_flight" };
  }

  if (!isAgentIdleReady(agent)) {
    notify?.(DIRECT_SEND_BUSY_MESSAGE, "warning");
    return { outcome: "not_idle" };
  }

  if (!inFlightLock.acquire(agentId)) {
    return { outcome: "in_flight" };
  }

  try {
    try {
      await send(item.text, { activeTurnBehavior: "queue" });
    } catch (error) {
      notify?.(`发送失败：${formatErrorMessage(error)}`, "error");
      return { outcome: "send_failed", error };
    }

    try {
      close();
    } catch (error) {
      warn("paseo-later: direct send succeeded but close failed", error);
    }

    try {
      await mutate({ type: "markSent", agentId, itemId: item.id });
      return { outcome: "sent", markedSent: true };
    } catch (error) {
      warn("paseo-later: direct send succeeded but markSent failed", error);
      notify?.("消息已发送，但更新“已发送”标记失败", "warning");
      return { outcome: "sent", markedSent: false };
    }
  } finally {
    inFlightLock.release(agentId);
  }
}
