import { getLatestLumenTokens, subscribeLumenTokens, type LumenTokens } from "./theme";

const PILL_ID = "paseo-lumen-sel-pill";
const MIN_SELECTION_CHARS = 3;
const MAX_SELECTION_CHARS = 3000;

function applyPillTheme(el: HTMLElement, tokens: LumenTokens): void {
  el.style.setProperty("--lumen-btw-font-ui", tokens.fontUi);
  el.style.setProperty("--lumen-btw-fg", tokens.foreground);
  el.style.setProperty("--lumen-btw-star-lavender", tokens.starLavender);
  el.style.setProperty("--lumen-btw-bg", tokens.surface1);
  el.style.setProperty("--lumen-btw-pill-border", tokens.geminiBorder);
  el.style.setProperty(
    "--lumen-btw-shadow",
    tokens.isDark
      ? "0 8px 24px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(174, 142, 255, 0.22)"
      : "0 8px 20px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(113, 82, 217, 0.16)",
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

/**
 * Shows a subtle floating `✦ Ask /btw` pill right above text selected in the chat
 * stream, allowing instant side-questions without copy-pasting.
 */
export function installLumenSelectionAsk(onAsk: (input: { text: string; agentId: string | null }) => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let pill: HTMLButtonElement | null = null;
  let pendingText = "";
  let pendingAgentId: string | null = null;
  let checkTimer: ReturnType<typeof setTimeout> | null = null;

  const hidePill = () => {
    if (pill) pill.style.display = "none";
    pendingText = "";
    pendingAgentId = null;
  };

  const ensurePill = (): HTMLButtonElement => {
    if (pill && document.body.contains(pill)) return pill;
    document.getElementById(PILL_ID)?.remove();
    const btn = document.createElement("button");
    btn.id = PILL_ID;
    btn.type = "button";
    btn.className = "lumen-sel-pill";
    btn.style.display = "none";
    btn.innerHTML = `<span class="lumen-sel-star">✦</span><span>Ask /btw</span>`;
    applyPillTheme(btn, getLatestLumenTokens());
    btn.addEventListener("mousedown", (e) => {
      // Prevent clearing selection before click runs
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = pendingText;
      const agentId = pendingAgentId;
      hidePill();
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // ignore
      }
      if (text) {
        onAsk({ text, agentId });
      }
    });
    document.body.appendChild(btn);
    pill = btn;
    return btn;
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

    const btn = ensurePill();
    applyPillTheme(btn, getLatestLumenTokens());
    pendingText = found.text;
    pendingAgentId = found.agentId;

    const pillWidth = 96;
    const pillHeight = 30;
    const centerX = rect.left + rect.width / 2;
    const left = Math.max(12, Math.min(window.innerWidth - pillWidth - 12, centerX - pillWidth / 2));
    const preferTop = rect.top - pillHeight - 8;
    const top = preferTop >= 12 ? preferTop : Math.min(window.innerHeight - pillHeight - 12, rect.bottom + 8);

    btn.style.left = `${Math.round(left)}px`;
    btn.style.top = `${Math.round(top)}px`;
    btn.style.display = "inline-flex";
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
    pill?.remove();
    pill = null;
  };
}
