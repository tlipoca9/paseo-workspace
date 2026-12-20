import type {
  PromptAssistCandidate,
  PromptAssistKind,
  PromptAssistTone,
} from "../shared/prompt-assist-contracts";
import type { BtwCacheState } from "../shared/btw-contracts";
import { getLatestLumenTokens, subscribeLumenTokens, type LumenTokens } from "./theme";

export interface PromptAssistOverlayCallbacks {
  onApply(prompt: string): void;
  onCancel(): void;
  onClose(): void;
  onRegenerate(): void;
  onToneChange(tone: PromptAssistTone): void;
}

export interface PromptAssistOverlayState {
  visible: boolean;
  status: "idle" | "loading" | "done" | "error";
  kind: PromptAssistKind;
  tone: PromptAssistTone;
  startedAt: number | null;
  error: string | null;
  candidates: PromptAssistCandidate[];
  refinedPrompt: string | null;
  changeSummary: string | null;
  cacheState: BtwCacheState | null;
  provider: string | null;
  model: string | null;
  thinkingLabel: string | null;
  elapsedMs: number | null;
}

const ROOT_ID = "paseo-lumen-prompt-assist-root";

function formatElapsed(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

function shortModelName(model?: string | null): string {
  if (!model) return "default";
  const slash = model.lastIndexOf("/");
  const clean = slash >= 0 ? model.slice(slash + 1) : model;
  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
}

function copyText(text: string): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    return;
  }
  fallbackCopy(text);
}

function fallbackCopy(text: string): void {
  if (typeof document === "undefined") return;
  const el = document.createElement("textarea");
  el.value = text;
  el.style.position = "fixed";
  el.style.opacity = "0";
  document.body.appendChild(el);
  el.select();
  try {
    document.execCommand("copy");
  } catch {
    // ignore
  }
  el.remove();
}

function findVisibleComposerRect(): DOMRect | null {
  if (typeof document === "undefined") return null;
  const candidates = document.querySelectorAll<HTMLElement>('[data-testid="message-input-root"]');
  let best: DOMRect | null = null;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width >= 180 && rect.height >= 24 && rect.bottom > 0 && rect.top < window.innerHeight) {
      if (!best || rect.bottom > best.bottom) {
        best = rect;
      }
    }
  }
  return best;
}

function applyThemeVars(root: HTMLElement, tokens: LumenTokens): void {
  const s = root.style;
  s.setProperty("--lumen-btw-font-ui", tokens.fontUi);
  s.setProperty("--lumen-btw-font-mono", tokens.fontMono);
  s.setProperty("--lumen-btw-fg", tokens.foreground);
  s.setProperty("--lumen-btw-fg-muted", tokens.foregroundMuted);
  s.setProperty("--lumen-btw-fg-subtle", tokens.foregroundSubtle);
  s.setProperty("--lumen-btw-star-blue", tokens.starBlue);
  s.setProperty("--lumen-btw-star-lavender", tokens.starLavender);
  s.setProperty("--lumen-btw-star-rose", tokens.starRose);
  s.setProperty("--lumen-btw-bg", tokens.surface0);
  s.setProperty(
    "--lumen-btw-header-bg",
    tokens.isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(36, 28, 58, 0.025)",
  );
  s.setProperty("--lumen-btw-input-bg", tokens.surfaceCode);
  s.setProperty(
    "--lumen-btw-seg-bg",
    tokens.isDark ? "rgba(255, 255, 255, 0.04)" : "rgba(36, 28, 58, 0.04)",
  );
  s.setProperty("--lumen-btw-seg-active-bg", tokens.geminiSurface);
  s.setProperty("--lumen-btw-seg-active-border", tokens.geminiBorder);
  s.setProperty("--lumen-btw-border", tokens.geminiBorder);
  s.setProperty("--lumen-btw-divider", tokens.borderSubtle);
  s.setProperty(
    "--lumen-btw-hover",
    tokens.isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(36, 28, 58, 0.06)",
  );
  s.setProperty("--lumen-btw-pill-bg", tokens.geminiSurface);
  s.setProperty("--lumen-btw-pill-border", tokens.geminiBorder);
  s.setProperty("--lumen-btw-danger", tokens.danger);
  s.setProperty("--lumen-btw-danger-bg", tokens.dangerBg);
  s.setProperty("--lumen-btw-danger-border", tokens.dangerBorder);
  s.setProperty(
    "--lumen-btw-shadow",
    tokens.isDark
      ? "0 18px 46px rgba(8, 6, 18, 0.58), 0 0 0 1px rgba(183, 156, 255, 0.16)"
      : "0 14px 36px rgba(36, 28, 58, 0.14), 0 0 0 1px rgba(120, 88, 228, 0.12)",
  );
}

const TONE_OPTIONS: readonly { value: PromptAssistTone; label: string }[] = [
  { value: "concise", label: "Concise" },
  { value: "balanced", label: "Balanced" },
  { value: "detailed", label: "Detailed" },
];

export class LumenPromptAssistOverlay {
  private root: HTMLDivElement | null = null;
  private card: HTMLDivElement | null = null;
  private subtitleEl: HTMLSpanElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private footerEl: HTMLDivElement | null = null;
  private elapsedEl: HTMLSpanElement | null = null;

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private rafAnchor: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedComposer: Element | null = null;
  private unsubTheme: (() => void) | null = null;

  private state: PromptAssistOverlayState = {
    visible: false,
    status: "idle",
    kind: "suggest",
    tone: "balanced",
    startedAt: null,
    error: null,
    candidates: [],
    refinedPrompt: null,
    changeSummary: null,
    cacheState: null,
    provider: null,
    model: null,
    thinkingLabel: null,
    elapsedMs: null,
  };

  private readonly callbacks: PromptAssistOverlayCallbacks;

  constructor(callbacks: PromptAssistOverlayCallbacks) {
    this.callbacks = callbacks;
  }

  private ensureMounted(): boolean {
    if (typeof document === "undefined") return false;
    if (this.root && document.body.contains(this.root)) return true;

    document.getElementById(ROOT_ID)?.remove();

    const root = document.createElement("div");
    root.id = ROOT_ID;
    root.className = "lumen-pa-root";
    root.style.display = "none";
    applyThemeVars(root, getLatestLumenTokens());

    const card = document.createElement("div");
    card.className = "lumen-pa-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Lumen Prompt Assist");

    const header = document.createElement("div");
    header.className = "lumen-pa-header";

    const headerLeft = document.createElement("div");
    headerLeft.className = "lumen-pa-header-left";
    const star = document.createElement("span");
    star.className = "lumen-pa-star";
    star.textContent = "✦";
    const title = document.createElement("span");
    title.className = "lumen-pa-title";
    title.textContent = "Prompt Assist";
    const subtitle = document.createElement("span");
    subtitle.className = "lumen-pa-subtitle";
    headerLeft.append(star, title, subtitle);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "lumen-btw-icon-btn";
    closeBtn.title = "Close (Esc)";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      if (this.state.status === "loading") {
        this.callbacks.onCancel();
      } else {
        this.callbacks.onClose();
      }
    });

    header.append(headerLeft, closeBtn);

    const body = document.createElement("div");
    body.className = "lumen-pa-body";

    const footer = document.createElement("div");
    footer.className = "lumen-pa-footer";

    card.append(header, body, footer);
    root.append(card);
    document.body.appendChild(root);

    this.root = root;
    this.card = card;
    this.subtitleEl = subtitle;
    this.bodyEl = body;
    this.footerEl = footer;

    this.unsubTheme = subscribeLumenTokens((tokens) => {
      if (this.root) applyThemeVars(this.root, tokens);
    });

    if (typeof window !== "undefined") {
      window.addEventListener("resize", this.handleViewportChange);
      window.addEventListener("keydown", this.handleGlobalKeydown);
    }

    return true;
  }

  private readonly handleViewportChange = (): void => {
    if (!this.state.visible) return;
    this.scheduleReposition();
  };

  private readonly handleGlobalKeydown = (e: KeyboardEvent): void => {
    if (!this.state.visible) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (this.state.status === "loading") {
        this.callbacks.onCancel();
      } else {
        this.callbacks.onClose();
      }
    }
  };

  private scheduleReposition(): void {
    if (this.rafAnchor !== null) return;
    this.rafAnchor = requestAnimationFrame(() => {
      this.rafAnchor = null;
      this.repositionNow();
    });
  }

  private repositionNow(): void {
    if (!this.root || !this.state.visible || typeof window === "undefined") return;
    const composer = findVisibleComposerRect();
    const margin = 12;
    if (composer) {
      const width = Math.min(Math.max(composer.width, 320), Math.min(720, window.innerWidth - margin * 2));
      const left = Math.max(margin, Math.min(window.innerWidth - width - margin, composer.left));
      const bottom = Math.max(margin, window.innerHeight - composer.top + 10);
      this.root.style.left = `${Math.round(left)}px`;
      this.root.style.width = `${Math.round(width)}px`;
      this.root.style.bottom = `${Math.round(bottom)}px`;
      this.root.style.top = "";

      const el = document.querySelector('[data-testid="message-input-root"]');
      if (el && el !== this.observedComposer && typeof ResizeObserver !== "undefined") {
        this.resizeObserver?.disconnect();
        this.observedComposer = el;
        this.resizeObserver = new ResizeObserver(() => this.scheduleReposition());
        this.resizeObserver.observe(el);
      }
    } else {
      const width = Math.min(640, window.innerWidth - margin * 2);
      const left = Math.round((window.innerWidth - width) / 2);
      this.root.style.left = `${left}px`;
      this.root.style.width = `${width}px`;
      this.root.style.bottom = "84px";
      this.root.style.top = "";
    }
  }

  private syncTickTimer(running: boolean): void {
    if (running && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        if (!this.elapsedEl || !this.state.startedAt) return;
        this.elapsedEl.textContent = formatElapsed(Date.now() - this.state.startedAt);
      }, 200);
    } else if (!running && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private formatMetaText(): string {
    const parts: string[] = [];
    if (this.state.elapsedMs !== null) parts.push(formatElapsed(this.state.elapsedMs));
    if (this.state.cacheState) parts.push(this.state.cacheState);
    if (this.state.model) {
      parts.push(shortModelName(this.state.model));
    } else if (this.state.provider) {
      parts.push(this.state.provider);
    }
    if (this.state.thinkingLabel) parts.push(this.state.thinkingLabel);
    return parts.join(" · ");
  }

  private renderContent(): void {
    if (!this.bodyEl || !this.footerEl || !this.subtitleEl) return;

    this.subtitleEl.textContent =
      this.state.kind === "optimize" ? "Optimize draft" : "Next prompt suggestions";

    this.bodyEl.innerHTML = "";
    this.footerEl.innerHTML = "";
    this.elapsedEl = null;

    if (this.state.status === "loading") {
      const act = document.createElement("div");
      act.className = "lumen-btw-activity";
      const dot = document.createElement("span");
      dot.className = "lumen-btw-activity-dot";
      const label = document.createElement("span");
      label.textContent =
        this.state.kind === "optimize" ? "Optimizing your prompt…" : "Drafting next prompts…";
      const elapsed = document.createElement("span");
      elapsed.className = "lumen-btw-meta";
      elapsed.textContent = this.state.startedAt
        ? formatElapsed(Date.now() - this.state.startedAt)
        : "0.0s";
      this.elapsedEl = elapsed;

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "lumen-btw-action-btn";
      stopBtn.dataset.tone = "danger";
      stopBtn.style.marginLeft = "auto";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", () => this.callbacks.onCancel());

      act.append(dot, label, elapsed, stopBtn);
      this.bodyEl.append(act);
      this.footerEl.style.display = "none";
      return;
    }

    if (this.state.status === "error") {
      const err = document.createElement("div");
      err.className = "lumen-btw-error";
      err.textContent = this.state.error || "Prompt Assist failed.";
      this.bodyEl.append(err);

      const left = document.createElement("div");
      left.className = "lumen-pa-footer-left";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "lumen-btw-action-btn";
      retryBtn.dataset.tone = "primary";
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", () => this.callbacks.onRegenerate());
      left.append(retryBtn);

      this.footerEl.append(left);
      this.footerEl.style.display = "flex";
      return;
    }

    if (this.state.kind === "optimize") {
      if (this.state.changeSummary) {
        const summary = document.createElement("div");
        summary.className = "lumen-pa-summary";
        summary.textContent = this.state.changeSummary;
        this.bodyEl.append(summary);
      }

      const refined = this.state.refinedPrompt ?? "";
      const box = document.createElement("div");
      box.className = "lumen-pa-prompt-box";
      box.textContent = refined || "(Empty response)";
      this.bodyEl.append(box);

      const left = document.createElement("div");
      left.className = "lumen-pa-footer-left";

      if (refined) {
        const replaceBtn = document.createElement("button");
        replaceBtn.type = "button";
        replaceBtn.className = "lumen-btw-action-btn";
        replaceBtn.dataset.tone = "primary";
        replaceBtn.textContent = "Replace composer";
        replaceBtn.addEventListener("click", () => this.callbacks.onApply(refined));

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "lumen-btw-action-btn";
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", () => {
          copyText(refined);
          copyBtn.textContent = "Copied";
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = "Copy";
          }, 1400);
        });

        left.append(replaceBtn, copyBtn);
      }

      const toneGroup = document.createElement("div");
      toneGroup.className = "lumen-pa-tone-group";
      for (const opt of TONE_OPTIONS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lumen-btw-seg-btn";
        btn.dataset.active = String(this.state.tone === opt.value);
        btn.textContent = opt.label;
        btn.addEventListener("click", () => {
          if (this.state.tone !== opt.value) {
            this.callbacks.onToneChange(opt.value);
          }
        });
        toneGroup.append(btn);
      }
      left.append(toneGroup);

      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.className = "lumen-btw-action-btn";
      regenBtn.textContent = "Regenerate";
      regenBtn.addEventListener("click", () => this.callbacks.onRegenerate());
      left.append(regenBtn);

      const meta = document.createElement("span");
      meta.className = "lumen-btw-meta";
      meta.textContent = this.formatMetaText();

      this.footerEl.append(left, meta);
      this.footerEl.style.display = "flex";
      return;
    }

    // kind === "suggest"
    if (this.state.candidates.length === 0) {
      const empty = document.createElement("div");
      empty.className = "lumen-btw-empty";
      empty.textContent = "No next-step suggestions were returned. Try regenerating.";
      this.bodyEl.append(empty);
    } else {
      for (const cand of this.state.candidates) {
        this.bodyEl.append(this.renderCandidateCard(cand));
      }
    }

    const left = document.createElement("div");
    left.className = "lumen-pa-footer-left";
    const regenBtn = document.createElement("button");
    regenBtn.type = "button";
    regenBtn.className = "lumen-btw-action-btn";
    regenBtn.textContent = "Regenerate";
    regenBtn.addEventListener("click", () => this.callbacks.onRegenerate());
    left.append(regenBtn);

    const meta = document.createElement("span");
    meta.className = "lumen-btw-meta";
    meta.textContent = this.formatMetaText();

    this.footerEl.append(left, meta);
    this.footerEl.style.display = "flex";
  }

  private renderCandidateCard(cand: PromptAssistCandidate): HTMLElement {
    const card = document.createElement("div");
    card.className = "lumen-pa-cand";
    card.addEventListener("click", () => this.callbacks.onApply(cand.prompt));

    const head = document.createElement("div");
    head.className = "lumen-pa-cand-head";

    const title = document.createElement("span");
    title.className = "lumen-pa-cand-title";
    title.textContent = cand.title;

    const actions = document.createElement("div");
    actions.className = "lumen-btw-action-group";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "lumen-btw-action-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      copyText(cand.prompt);
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = "Copy";
      }, 1400);
    });

    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "lumen-btw-action-btn";
    useBtn.dataset.tone = "primary";
    useBtn.textContent = "Use prompt";
    useBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onApply(cand.prompt);
    });

    actions.append(copyBtn, useBtn);
    head.append(title, actions);
    card.append(head);

    if (cand.rationale) {
      const rationale = document.createElement("div");
      rationale.className = "lumen-pa-cand-rationale";
      rationale.textContent = cand.rationale;
      card.append(rationale);
    }

    const box = document.createElement("div");
    box.className = "lumen-pa-prompt-box";
    box.textContent = cand.prompt;
    box.addEventListener("click", (e) => {
      // Allow text selection inside prompt box without accidentally firing card click
      const sel = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (sel && sel.length > 0) {
        e.stopPropagation();
      }
    });
    card.append(box);

    return card;
  }

  public update(patch: Partial<PromptAssistOverlayState>): void {
    this.state = { ...this.state, ...patch };
    if (!this.state.visible) {
      if (this.root) this.root.style.display = "none";
      this.syncTickTimer(false);
      return;
    }

    if (!this.ensureMounted()) return;
    if (this.root) {
      applyThemeVars(this.root, getLatestLumenTokens());
      this.root.style.display = "block";
    }
    this.syncTickTimer(this.state.status === "loading");
    this.renderContent();
    this.repositionNow();
  }

  public destroy(): void {
    this.syncTickTimer(false);
    if (this.rafAnchor !== null) {
      cancelAnimationFrame(this.rafAnchor);
      this.rafAnchor = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.observedComposer = null;
    this.unsubTheme?.();
    this.unsubTheme = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", this.handleViewportChange);
      window.removeEventListener("keydown", this.handleGlobalKeydown);
    }
    this.root?.remove();
    this.root = null;
  }
}
