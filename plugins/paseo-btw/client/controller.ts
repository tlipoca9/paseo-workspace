import type { PluginClientContext, PluginComposer } from "@getpaseo/plugin/client";
import {
  createSubscriptionStore, isGlobalImeKeyEvent, setBtwAvailable, subscribeAssistRequest, subscribeBtwRequest,
} from "@paseo-ws/kit/client";
import { controlRpc, runRpc, type SidePrompt } from "../shared/contracts.ts";

const chat = '[data-testid="agent-chat-scroll"][data-paseo-agent-id]';

export function activeAgentId(from?: Node | null): string | undefined {
  const element = from?.nodeType === 1 ? from as Element : from?.parentElement;
  if (element) return element.closest<HTMLElement>(chat)?.dataset.paseoAgentId || undefined;
  if (typeof document === "undefined") return;
  const visible = [...document.querySelectorAll<HTMLElement>(chat)].filter(node => {
    if (node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
      rect.right > 0 && rect.left < window.innerWidth && window.getComputedStyle(node).visibility !== "hidden";
  });
  if (visible.length === 1) return visible[0]!.dataset.paseoAgentId;
  return visible.find(node => node.contains(document.activeElement))?.dataset.paseoAgentId;
}

function composerAgentId(anchor: Element | null) {
  if (anchor?.parentElement?.closest('[hidden], [aria-hidden="true"], [inert]')) return undefined;
  // Scope split panes to the closest ancestor containing a single chat.
  for (let node = anchor?.parentElement; node; node = node.parentElement) {
    const chats = node.querySelectorAll<HTMLElement>(chat);
    if (chats.length === 1) return activeAgentId(chats[0]);
    if (chats.length > 1) break;
  }
  return activeAgentId();
}

export const actions = [
  { id: "ask", zh: "顺便问", en: "Ask" },
  { id: "explain", zh: "解释", en: "Explain" },
] as const;

export function readSelection(selection: Selection | null) {
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const agentId = activeAgentId(selection.anchorNode);
  const quote = selection.toString().trim();
  if (!agentId || agentId !== activeAgentId(selection.focusNode) || quote.length < 3 || quote.length > 3000) return;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (!rect.width && !rect.height) return;
  return { agentId, quote, top: rect.top, bottom: rect.bottom, center: rect.left + rect.width / 2 };
}

export type SelectionInfo = NonNullable<ReturnType<typeof readSelection>>;
export type Panel = {
  agentId: string;
  channel: "ask" | "assist";
  quote?: string;
  mode?: string;
  draft?: string;
  revision: number;
  pending?: boolean;
  error?: string;
  turnId?: string;
};

export function slashArgs(raw: string) {
  const match = raw.trim().match(/^(-r|--read|--inspect|--plan|!|-f|--fast|--chat|-x|--auto|--run)(?:\s+|$)/i);
  if (!match) return { question: raw.trim() };
  const flag = match[1]!.toLowerCase();
  const mode = ["-f", "--chat", "--fast"].includes(flag) ? "chat-only"
    : ["-x", "--auto", "--run"].includes(flag) ? "auto" : "plan";
  return { mode, question: raw.trim().slice(match[0].length) };
}

function setupSelection(publish: (value: SelectionInfo | undefined) => void) {
  if (typeof document === "undefined") return () => {};
  const reset = () => publish(undefined);
  const read = () => publish(readSelection(document.getSelection()));
  document.addEventListener("selectionchange", read);
  document.addEventListener("scroll", reset, true);
  window.addEventListener("resize", reset);
  return () => {
    document.removeEventListener("selectionchange", read);
    document.removeEventListener("scroll", reset, true);
    window.removeEventListener("resize", reset);
  };
}

function announce() {
  if (typeof document === "undefined") return () => {};
  const dataset = document.documentElement.dataset;
  dataset.btwHosts = String(Number(dataset.btwHosts ?? 0) + 1);
  setBtwAvailable(true);
  return () => {
    const remaining = Number(dataset.btwHosts) - 1;
    if (remaining > 0) dataset.btwHosts = String(remaining);
    else {
      delete dataset.btwHosts;
      setBtwAvailable(false);
    }
  };
}

export function createController(client: PluginClientContext) {
  const panel = createSubscriptionStore<Panel | undefined>(undefined);
  const selection = createSubscriptionStore<SelectionInfo | undefined>(undefined, setupSelection);
  let revision = 0;
  let request = 0;

  function open(view: Omit<Panel, "revision">) {
    panel.setSnapshot({ ...view, revision: ++revision });
    selection.setSnapshot(undefined);
  }
  function close() {
    panel.setSnapshot(undefined);
  }
  function update(value: Partial<Panel>, sequence: number) {
    const view = panel.getSnapshot();
    if (view && sequence === request) panel.setSnapshot({ ...view, ...value });
  }
  async function send(input: SidePrompt) {
    const sequence = ++request;
    const source = panel.getSnapshot()?.revision;
    update({ pending: true, error: undefined }, sequence);
    try {
      const result = await client.rpc(runRpc, input);
      if (!result.ok) throw new Error(result.error);
      if (source !== panel.getSnapshot()?.revision) return false;
      update({ pending: false, turnId: result.data, quote: undefined }, sequence);
      return true;
    } catch (error) {
      if (source === panel.getSnapshot()?.revision) update({ pending: false, error: String(error) }, sequence);
      return false;
    }
  }

  async function control(action: "cancel" | "clear", turnId?: string) {
    const view = panel.getSnapshot();
    if (!view) return;
    const sequence = ++request;
    try {
      const result = await client.rpc(controlRpc, { action, agentId: view.agentId, channel: view.channel, turnId });
      if (!result.ok) throw new Error(result.error);
      if (view.revision === panel.getSnapshot()?.revision) update({ pending: false, error: undefined }, sequence);
    } catch (error) {
      if (view.revision === panel.getSnapshot()?.revision) update({ pending: false, error: String(error) }, sequence);
    }
  }

  function ask(agentId: string, quote?: string, mode?: string, question?: string) {
    open({ agentId, channel: "ask", quote, mode });
    if (question) void send({ agentId, kind: "ask", question, mode });
  }
  function assist(agentId: string, draft = client.composers({ agentId })[0]?.prompt ?? "") {
    open({ agentId, channel: "assist", draft });
    const tone = "balanced";
    void send(draft.trim() ? { kind: "optimize", agentId, draft, tone } : { kind: "suggest", agentId, tone });
  }
  function fromSelection(info: SelectionInfo, action: typeof actions[number]["id"]) {
    document.getSelection()?.removeAllRanges();
    if (action === "ask") ask(info.agentId, info.quote);
    else {
      const message = client.i18n.locale.startsWith("zh") ? "请简洁解释这段内容" : "Briefly explain this excerpt";
      ask(info.agentId, undefined, "read-only", `${message}\n\n${quoted(info.quote)}`);
    }
  }
  const unsubscribe = subscribeBtwRequest(({ agentId, quote, mode, prompt }) => {
    const id = agentId || activeAgentId();
    if (!id || !client.composers({ agentId: id }).length) return;
    const trimmed = prompt?.trim();
    if (trimmed) {
      ask(id, undefined, mode, quote.trim() ? `${trimmed}\n\n${quoted(quote)}` : trimmed);
      return;
    }
    ask(id, quote, mode);
  });
  const unsubscribeAssist = subscribeAssistRequest(({ agentId, draft }) => {
    const id = agentId || activeAgentId();
    if (!id || !client.composers({ agentId: id }).length) return;
    assist(id, draft);
  });
  const unannounce = announce();
  let disposed = false;
  const shortcut = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== "e"
      || event.defaultPrevented || isGlobalImeKeyEvent(event)) return;
    const id = composerAgentId(document.activeElement);
    if (!id || !client.composers({ agentId: id }).length) return;
    event.preventDefault();
    assist(id);
  };
  globalThis.window?.addEventListener("keydown", shortcut);

  return {
    panel, selection, send, control, ask, assist, close, fromSelection,
    language: () => client.i18n.locale.startsWith("zh") ? "zh" as const : "en" as const,
    agentFor(anchor: Element | null, composer: PluginComposer) {
      if (composer.context !== "agent") return undefined;
      const id = composerAgentId(anchor);
      return id && client.composers({ agentId: id }).length > 0 ? id : undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      globalThis.window?.removeEventListener("keydown", shortcut);
      unsubscribe();
      unsubscribeAssist();
      unannounce();
      selection.dispose();
      panel.dispose();
    },
  };
}

export function quoted(text: string) {
  return text.split("\n").map(line => "> " + line).join("\n");
}

export function resolveDraftBaseline(original: string, prompt: string, draft?: string): string {
  return draft !== undefined && original !== draft && prompt === draft ? draft : original;
}

export type Controller = ReturnType<typeof createController>;
