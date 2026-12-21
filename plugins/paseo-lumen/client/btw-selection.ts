import { getLatestLumenTokens, subscribeLumenTokens, type LumenTokens } from "./theme.ts";

const PILL_ID = "paseo-lumen-sel-pill";
const TOAST_ID = "paseo-lumen-sel-toast";
const MIN_SELECTION_CHARS = 3;
const MAX_SELECTION_CHARS = 3000;

export const OM_PIN_NOTE_BRIDGE_KEY = Symbol.for("paseo.observationalMemory.pinNote");

export interface OmPinNoteBridgeInput {
  agentId: string;
  content: string;
  relevance?: "low" | "medium" | "high" | "critical";
  workspaceId?: string;
}

export interface OmPinNoteBridgeOutput {
  ok: boolean;
  [key: string]: unknown;
}

export type OmPinNoteBridgeFn = (input: OmPinNoteBridgeInput) => Promise<OmPinNoteBridgeOutput>;

export type SelectionActionId = "ask" | "explain" | "remember";

export interface SelectionActionSpec {
  readonly id: SelectionActionId;
  readonly label: string;
}

export interface SelectionActionPayload {
  text: string;
  agentId: string | null;
}

export interface SelectionBarCallbacks {
  onAsk(input: SelectionActionPayload): void;
  onExplain(input: SelectionActionPayload): void;
  onRemember?: (
    input: SelectionActionPayload,
  ) => Promise<{ ok: boolean; message: string }> | { ok: boolean; message: string };
}

export function getOmPinNoteBridge(
  scope: Record<PropertyKey, unknown> = globalThis as Record<PropertyKey, unknown>,
): OmPinNoteBridgeFn | null {
  const candidate = scope[OM_PIN_NOTE_BRIDGE_KEY];
  return typeof candidate === "function" ? (candidate as OmPinNoteBridgeFn) : null;
}

export function isOmPinNoteBridgeAvailable(
  scope: Record<PropertyKey, unknown> = globalThis as Record<PropertyKey, unknown>,
): boolean {
  return getOmPinNoteBridge(scope) !== null;
}

export function getSelectionBarActions(opts: {
  canRemember: boolean;
}): readonly SelectionActionSpec[] {
  const actions: SelectionActionSpec[] = [
    { id: "ask", label: "顺便问" },
    { id: "explain", label: "解释" },
  ];
  if (opts.canRemember) {
    actions.push({ id: "remember", label: "记住" });
  }
  return actions;
}

export function buildSelectionExplainPrompt(quote: string): string {
  return `请简洁解释下面这段内容：\n\`\`\`\n${quote.trim()}\n\`\`\``;
}

export async function pinSelectionToMemory(
  input: {
    agentId: string | null;
    content: string;
    relevance?: "low" | "medium" | "high" | "critical";
    workspaceId?: string;
  },
  scope: Record<PropertyKey, unknown> = globalThis as Record<PropertyKey, unknown>,
): Promise<{ ok: boolean; message: string }> {
  const bridge = getOmPinNoteBridge(scope);
  if (!bridge) {
    return { ok: false, message: "记忆功能未启用" };
  }
  const agentId = input.agentId?.trim() ?? "";
  const content = input.content.trim();
  if (!agentId) {
    return { ok: false, message: "未找到当前会话" };
  }
  if (!content) {
    return { ok: false, message: "没有可记住的内容" };
  }
  try {
    const res = await bridge({
      agentId,
      content,
      relevance: input.relevance ?? "high",
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    });
    if (res && res.ok) {
      return { ok: true, message: "已记住" };
    }
    return { ok: false, message: "保存失败" };
  } catch {
    return { ok: false, message: "保存失败" };
  }
}

function applyPillTheme(el: HTMLElement, tokens: LumenTokens): void {
  el.style.setProperty("--lumen-btw-font-ui", tokens.fontUi);
  el.style.setProperty("--lumen-btw-fg", tokens.foreground);
  el.style.setProperty("--lumen-btw-star-lavender", tokens.starLavender);
  el.style.setProperty("--lumen-btw-bg", tokens.surface1);
  el.style.setProperty("--lumen-btw-hover", tokens.surface2);
  el.style.setProperty("--lumen-btw-divider", tokens.borderSubtle);
  el.style.setProperty("--lumen-btw-pill-border", tokens.border);
  el.style.setProperty(
    "--lumen-btw-shadow",
    tokens.isDark
      ? "0 10px 26px rgba(0, 0, 0, 0.44), 0 1px 3px rgba(0, 0, 0, 0.28)"
      : "0 10px 24px rgba(33, 31, 28, 0.12), 0 1px 3px rgba(33, 31, 28, 0.08)",
  );
}

function isEditableNode(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el) return false;
  return Boolean(el.closest("input, textarea, [contenteditable='true'], #paseo-lumen-btw-root"));
}

function findChatContainer(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el) return null;
  return (
    el.closest<HTMLElement>('[data-testid="agent-chat-scroll"]') ??
    el.closest<HTMLElement>("[data-history-row-id]")?.parentElement ??
    el.closest<HTMLElement>(".pp-modal-sheet") ??
    el.closest<HTMLElement>("[data-lumen-agent-id]") ??
    null
  );
}

export function findVisibleAgentIdInDom(scope?: ParentNode | null): string | null {
  if (typeof document === "undefined") return null;
  const root = scope ?? document;
  const nodes = root.querySelectorAll<HTMLElement>("[data-lumen-agent-id]");
  for (const node of nodes) {
    const id = node.getAttribute("data-lumen-agent-id");
    if (!id) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return id;
    }
  }
  return null;
}

export function getSelectedChatText(): { text: string; agentId: string | null } | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  if (isEditableNode(sel.anchorNode) || isEditableNode(sel.focusNode)) return null;
  const container = findChatContainer(sel.anchorNode) ?? findChatContainer(sel.focusNode);
  if (!container) return null;
  const raw = sel.toString().trim();
  if (raw.length < MIN_SELECTION_CHARS) return null;
  const text = raw.length > MAX_SELECTION_CHARS ? `${raw.slice(0, MAX_SELECTION_CHARS)}…` : raw;
  const agentId = findVisibleAgentIdInDom(container) ?? findVisibleAgentIdInDom(document);
  return { text, agentId };
}

function showSelectionToast(message: string, anchor: { left: number; top: number }): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  document.getElementById(TOAST_ID)?.remove();
  const toast = document.createElement("div");
  toast.id = TOAST_ID;
  toast.className = "lumen-sel-toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  applyPillTheme(toast, getLatestLumenTokens());
  const left = Math.max(12, Math.min(window.innerWidth - 140, anchor.left));
  const top = Math.max(12, Math.min(window.innerHeight - 44, anchor.top));
  toast.style.left = `${Math.round(left)}px`;
  toast.style.top = `${Math.round(top)}px`;
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 1800);
}

/**
 * Shows a calm 3-action floating bar (`顺便问` / `解释` / `记住`) above text selected in the chat
 * stream. The `记住` action is dynamically hidden when the observational-memory bridge is absent.
 */
export function installLumenSelectionBar(callbacks: SelectionBarCallbacks): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let pill: HTMLDivElement | null = null;
  let lastCanRemember: boolean | null = null;
  let pendingText = "";
  let pendingAgentId: string | null = null;
  let lastAnchor = { left: 16, top: 16 };
  let checkTimer: ReturnType<typeof setTimeout> | null = null;

  const hidePill = () => {
    if (pill) pill.style.display = "none";
    pendingText = "";
    pendingAgentId = null;
  };

  const clearSelectionSafe = () => {
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
  };

  const handleAction = (actionId: SelectionActionId) => {
    const text = pendingText;
    const agentId = pendingAgentId;
    const anchor = { ...lastAnchor };
    hidePill();
    clearSelectionSafe();
    if (!text) return;

    if (actionId === "ask") {
      callbacks.onAsk({ text, agentId });
      return;
    }
    if (actionId === "explain") {
      callbacks.onExplain({ text, agentId });
      return;
    }
    if (actionId === "remember") {
      const run = callbacks.onRemember
        ? Promise.resolve(callbacks.onRemember({ text, agentId }))
        : pinSelectionToMemory({ agentId, content: text });
      void run.then((res) => {
        showSelectionToast(res.message || (res.ok ? "已记住" : "保存失败"), anchor);
      });
    }
  };

  const renderButtons = (container: HTMLDivElement, canRemember: boolean) => {
    container.innerHTML = "";
    const actions = getSelectionBarActions({ canRemember });
    actions.forEach((action, index) => {
      if (index > 0) {
        const sep = document.createElement("span");
        sep.className = "lumen-sel-sep";
        sep.setAttribute("aria-hidden", "true");
        container.appendChild(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lumen-sel-btn";
      btn.dataset.lumenSelAction = action.id;
      btn.textContent = action.label;
      btn.addEventListener("mousedown", (e) => {
        // Prevent clearing selection before click runs
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleAction(action.id);
      });
      container.appendChild(btn);
    });
    lastCanRemember = canRemember;
  };

  const ensurePill = (canRemember: boolean): HTMLDivElement => {
    if (pill && document.body.contains(pill)) {
      if (lastCanRemember !== canRemember) {
        renderButtons(pill, canRemember);
      }
      return pill;
    }
    document.getElementById(PILL_ID)?.remove();
    const bar = document.createElement("div");
    bar.id = PILL_ID;
    bar.className = "lumen-sel-pill";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "选中文本快捷操作");
    bar.style.display = "none";
    applyPillTheme(bar, getLatestLumenTokens());
    renderButtons(bar, canRemember);
    document.body.appendChild(bar);
    pill = bar;
    return bar;
  };

  const evaluateSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hidePill();
      return;
    }
    const found = getSelectedChatText();
    if (!found) {
      hidePill();
      return;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      hidePill();
      return;
    }

    const canRemember = isOmPinNoteBridgeAvailable();
    const bar = ensurePill(canRemember);
    applyPillTheme(bar, getLatestLumenTokens());
    pendingText = found.text;
    pendingAgentId = found.agentId;

    bar.style.display = "inline-flex";
    const measuredWidth = bar.offsetWidth || (canRemember ? 176 : 122);
    const pillHeight = bar.offsetHeight || 32;
    const centerX = rect.left + rect.width / 2;
    const left = Math.max(
      12,
      Math.min(window.innerWidth - measuredWidth - 12, centerX - measuredWidth / 2),
    );
    const preferTop = rect.top - pillHeight - 8;
    const top =
      preferTop >= 12 ? preferTop : Math.min(window.innerHeight - pillHeight - 12, rect.bottom + 8);

    lastAnchor = { left, top };
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
  };

  const scheduleCheck = () => {
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = null;
      evaluateSelection();
    }, 90);
  };

  const handleMouseDown = (e: MouseEvent) => {
    if (pill && e.target instanceof Node && pill.contains(e.target)) return;
    hidePill();
  };

  const handleScroll = () => {
    if (pill && pill.style.display !== "none") {
      hidePill();
    }
  };

  const unsubTheme = subscribeLumenTokens((tokens) => {
    if (pill) applyPillTheme(pill, tokens);
  });

  document.addEventListener("mouseup", scheduleCheck);
  document.addEventListener("keyup", scheduleCheck);
  document.addEventListener("mousedown", handleMouseDown);
  window.addEventListener("scroll", handleScroll, true);

  return () => {
    if (checkTimer) clearTimeout(checkTimer);
    unsubTheme();
    document.removeEventListener("mouseup", scheduleCheck);
    document.removeEventListener("keyup", scheduleCheck);
    document.removeEventListener("mousedown", handleMouseDown);
    window.removeEventListener("scroll", handleScroll, true);
    document.getElementById(TOAST_ID)?.remove();
    pill?.remove();
    pill = null;
  };
}
