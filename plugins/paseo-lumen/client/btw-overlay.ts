import type {
  BtwMode,
  BtwModeOption,
  BtwModelOption,
  BtwSnapshot,
  BtwThinkingOption,
  BtwTurn,
} from "../shared/btw-contracts";
import {
  formatBtwThinkingLabel,
  pickFastThinkingOptionFromList,
  resolveBtwThinkingOption,
} from "../shared/btw-thinking";
import { getSharedLumenAnimationGate } from "./animation-gate";
import { renderBtwMarkdown } from "./btw-markdown";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
} from "./mascot-assets";
import { getLatestLumenTokens, subscribeLumenTokens, type LumenTokens } from "./theme";

export interface BtwOverlayCallbacks {
  onSubmit(question: string, mode: BtwMode, targetOverride: string, thinkingOptionId: string): void;
  onCancel(): void;
  onClear(): void;
  onClearQuote(): void;
  onMinimize(): void;
  onClose(): void;
  onInsert(text: string): void;
  onModeChange(mode: BtwMode): void;
  onTargetChange(target: string): void;
  onThinkingChange(thinkingOptionId: string): void;
  onRequestCatalog(): void;
}

export interface BtwOverlayViewState {
  visible: boolean;
  agentLabel: string;
  mainProvider: string | null;
  mainModel: string | null;
  mainModeId: string | null;
  mainThinkingOptionId: string | null;
  /** `""` means follow main agent's active mode; or `"chat-only"` / provider-native modeId. */
  mode: BtwMode;
  /** `""` means follow main agent (or Settings default); `"provider/model"` overrides. */
  targetOverride: string;
  /** `""` means fastest thinking for model; `"follow"` matches main; or explicit thinkingOptionId. */
  thinkingOptionId: string;
  /** Optional quoted snippet from text selection or error diagnosis. */
  quotedText: string;
  models: BtwModelOption[];
  providerModes: Record<string, BtwModeOption[]>;
  catalogLoading: boolean;
  snapshot: BtwSnapshot | null;
}

const ROOT_ID = "paseo-lumen-btw-root";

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

function humanizeModeId(id: string): string {
  if (!id) return "Follow main";
  const lower = id.toLowerCase();
  if (lower === "chat-only" || lower === "fast") return "Chat only";
  if (lower === "inspect" || lower === "plan") return "Plan";
  if (lower === "full-access") return "Full access";
  if (lower === "accept-edits") return "Accept edits";
  if (lower === "auto-review") return "Auto-review";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function modeTierFor(modeId: string, option?: BtwModeOption): "dangerous" | "safe" | "normal" {
  const lower = modeId.toLowerCase();
  if (option?.colorTier === "dangerous" || lower === "full-access") return "dangerous";
  if (lower === "chat-only" || lower === "fast" || lower === "plan" || lower === "ask" || lower === "inspect") {
    return "safe";
  }
  return "normal";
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
  s.setProperty("--lumen-btw-popover-bg", tokens.surface1);
  s.setProperty(
    "--lumen-btw-header-bg",
    tokens.isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(36, 28, 58, 0.025)",
  );
  s.setProperty("--lumen-btw-input-bg", tokens.surfaceCode);
  s.setProperty(
    "--lumen-btw-seg-bg",
    tokens.isDark ? "rgba(255, 255, 255, 0.04)" : "rgba(36, 28, 58, 0.04)",
  );
  s.setProperty("--lumen-btw-code-bg", tokens.surfaceCode);
  s.setProperty("--lumen-btw-border", tokens.geminiBorder);
  s.setProperty("--lumen-btw-divider", tokens.borderSubtle);
  s.setProperty(
    "--lumen-btw-hover",
    tokens.isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(36, 28, 58, 0.06)",
  );
  s.setProperty("--lumen-btw-pill-bg", tokens.geminiSurface);
  s.setProperty("--lumen-btw-pill-border", tokens.geminiBorder);
  s.setProperty(
    "--lumen-btw-rail",
    tokens.isDark ? "rgba(183, 156, 255, 0.42)" : "rgba(120, 88, 228, 0.30)",
  );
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

export class LumenBtwOverlay {
  private root: HTMLDivElement | null = null;
  private card: HTMLDivElement | null = null;
  private mascotEl: HTMLDivElement | null = null;
  private modeBtn: HTMLButtonElement | null = null;
  private modeLabelEl: HTMLSpanElement | null = null;
  private modelBtn: HTMLButtonElement | null = null;
  private modelLabelEl: HTMLSpanElement | null = null;
  private thinkingBtn: HTMLButtonElement | null = null;
  private thinkingLabelEl: HTMLSpanElement | null = null;
  private clearBtn: HTMLButtonElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private quoteBarEl: HTMLDivElement | null = null;
  private quoteTextEl: HTMLSpanElement | null = null;
  private textarea: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private modePopoverEl: HTMLDivElement | null = null;
  private modePopoverList: HTMLDivElement | null = null;
  private modelPopoverEl: HTMLDivElement | null = null;
  private modelPopoverSearch: HTMLInputElement | null = null;
  private modelPopoverList: HTMLDivElement | null = null;
  private thinkingPopoverEl: HTMLDivElement | null = null;
  private thinkingPopoverList: HTMLDivElement | null = null;

  private activePopover: "none" | "mode" | "model" | "thinking" = "none";
  private modelQuery = "";
  private lastTurnsRenderKey: string | null = null;
  private rafAnchor: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedComposer: Element | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private unsubTheme: (() => void) | null = null;
  private unsubAnimationGate: (() => void) | null = null;
  private unsubHostMotion: (() => void) | null = null;
  private isDormant = false;
  private state: BtwOverlayViewState = {
    visible: false,
    agentLabel: "",
    mainProvider: null,
    mainModel: null,
    mainModeId: null,
    mainThinkingOptionId: null,
    mode: "",
    targetOverride: "",
    thinkingOptionId: "",
    quotedText: "",
    models: [],
    providerModes: {},
    catalogLoading: false,
    snapshot: null,
  };
  private callbacks: BtwOverlayCallbacks;

  constructor(callbacks: BtwOverlayCallbacks) {
    this.callbacks = callbacks;
  }

  private resolveTargetProvider(): string {
    if (this.state.targetOverride) {
      const slash = this.state.targetOverride.indexOf("/");
      return slash > 0 ? this.state.targetOverride.slice(0, slash) : this.state.targetOverride;
    }
    return this.state.mainProvider ?? this.state.snapshot?.activeProvider ?? "antigravity";
  }

  private resolveTargetModelId(): string {
    if (this.state.targetOverride) {
      const slash = this.state.targetOverride.indexOf("/");
      return slash > 0 ? this.state.targetOverride.slice(slash + 1) : "";
    }
    return this.state.mainModel ?? this.state.snapshot?.activeModel ?? "";
  }

  private resolveActiveModelOption(): BtwModelOption | undefined {
    const provider = this.resolveTargetProvider();
    const modelId = this.resolveTargetModelId();
    const providerModels = this.state.models.filter((m) => m.provider === provider);
    if (providerModels.length === 0) return undefined;
    if (modelId) {
      const exact = providerModels.find((m) => m.modelId === modelId);
      if (exact) return exact;
    }
    return providerModels.find((m) => m.isDefault) ?? providerModels[0];
  }

  private resolveThinkingDisplay(): {
    visible: boolean;
    label: string;
    options: readonly BtwThinkingOption[];
    modelOption: BtwModelOption | undefined;
  } {
    const modelOption = this.resolveActiveModelOption();
    const options = modelOption?.thinkingOptions ?? [];
    if (options.length === 0) {
      return { visible: false, label: "", options: [], modelOption };
    }
    const resolved = resolveBtwThinkingOption({
      requestedThinking: this.state.thinkingOptionId,
      mainThinkingOptionId: this.state.mainThinkingOptionId,
      options,
      defaultThinkingOptionId: modelOption?.defaultThinkingOptionId,
    });
    return {
      visible: true,
      label: resolved.label ?? formatBtwThinkingLabel(options[0]!),
      options,
      modelOption,
    };
  }

  private resolveModeDisplay(): { label: string; tier: "dangerous" | "safe" | "normal" } {
    const provider = this.resolveTargetProvider();
    const modes = this.state.providerModes[provider] ?? [];
    const current = this.state.mode.trim();
    if (!current) {
      const mainMode = this.state.mainModeId ?? "";
      const matched = modes.find((m) => m.id.toLowerCase() === mainMode.toLowerCase());
      const label = matched
        ? matched.label
        : mainMode
          ? humanizeModeId(mainMode)
          : "Follow main";
      return {
        label,
        tier: modeTierFor(mainMode || "auto", matched),
      };
    }
    if (current.toLowerCase() === "chat-only" || current.toLowerCase() === "fast") {
      return { label: "Chat only", tier: "safe" };
    }
    const matched = modes.find((m) => m.id.toLowerCase() === current.toLowerCase());
    return {
      label: matched?.label ?? humanizeModeId(current),
      tier: modeTierFor(current, matched),
    };
  }

  private ensureMounted(): boolean {
    if (typeof document === "undefined") return false;
    if (this.root && document.body.contains(this.root)) return true;

    this.unsubAnimationGate?.();
    this.unsubAnimationGate = null;
    document.getElementById(ROOT_ID)?.remove();

    const root = document.createElement("div");
    root.id = ROOT_ID;
    root.className = "lumen-btw-root";
    root.style.display = "none";
    applyThemeVars(root, getLatestLumenTokens());

    const card = document.createElement("div");
    card.className = "lumen-btw-card";
    card.dataset.lumenAnimating = "false";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Lumen side thread (/btw)");

    // Minimal header: mascot + btw badge on left, clear/minimize/close on right
    const header = document.createElement("div");
    header.className = "lumen-btw-header";

    const headerLeft = document.createElement("div");
    headerLeft.className = "lumen-btw-header-left";

    const mascot = document.createElement("div");
    mascot.className = "lumen-btw-mascot";
    mascot.dataset.running = "false";
    mascot.dataset.lumenAnimating = "false";
    this.populateMascot(mascot, false);

    const badge = document.createElement("span");
    badge.className = "lumen-btw-badge";
    badge.textContent = "btw";

    headerLeft.append(mascot, badge);

    const headerRight = document.createElement("div");
    headerRight.className = "lumen-btw-header-right";

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "lumen-btw-icon-btn";
    clearBtn.title = "Clear /btw thread";
    clearBtn.textContent = "⌫";
    clearBtn.addEventListener("click", () => this.callbacks.onClear());

    const minBtn = document.createElement("button");
    minBtn.type = "button";
    minBtn.className = "lumen-btw-icon-btn";
    minBtn.title = "Minimize to composer pill (Esc)";
    minBtn.textContent = "−";
    minBtn.addEventListener("click", () => this.callbacks.onMinimize());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "lumen-btw-icon-btn";
    closeBtn.title = "Hide /btw (keeps warm cache)";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => this.callbacks.onClose());

    headerRight.append(clearBtn, minBtn, closeBtn);
    header.append(headerLeft, headerRight);

    // Mode popover (fixed outside card so card overflow:hidden never clips it)
    const modePopover = document.createElement("div");
    modePopover.className = "lumen-btw-popover";
    modePopover.style.display = "none";
    modePopover.addEventListener("mousedown", (e) => e.stopPropagation());
    const modePopoverList = document.createElement("div");
    modePopoverList.className = "lumen-btw-popover-list";
    modePopover.append(modePopoverList);

    // Model popover (fixed outside card)
    const modelPopover = document.createElement("div");
    modelPopover.className = "lumen-btw-popover";
    modelPopover.style.display = "none";
    modelPopover.addEventListener("mousedown", (e) => e.stopPropagation());

    const modelPopoverSearch = document.createElement("input");
    modelPopoverSearch.type = "text";
    modelPopoverSearch.className = "lumen-btw-popover-search";
    modelPopoverSearch.placeholder = "Filter provider or model…";
    modelPopoverSearch.addEventListener("input", () => {
      this.modelQuery = modelPopoverSearch.value;
      this.renderModelList();
    });
    modelPopoverSearch.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closePopovers();
        this.textarea?.focus();
      }
    });

    const modelPopoverList = document.createElement("div");
    modelPopoverList.className = "lumen-btw-popover-list";
    modelPopover.append(modelPopoverSearch, modelPopoverList);

    // Thinking effort popover (fixed outside card)
    const thinkingPopover = document.createElement("div");
    thinkingPopover.className = "lumen-btw-popover";
    thinkingPopover.style.display = "none";
    thinkingPopover.addEventListener("mousedown", (e) => e.stopPropagation());
    const thinkingPopoverList = document.createElement("div");
    thinkingPopoverList.className = "lumen-btw-popover-list";
    thinkingPopover.append(thinkingPopoverList);

    // Body
    const body = document.createElement("div");
    body.className = "lumen-btw-body";
    body.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      const copyBtn = target?.closest<HTMLButtonElement>("[data-lumen-copy]");
      if (copyBtn) {
        const payload = copyBtn.getAttribute("data-lumen-copy") ?? "";
        copyText(payload);
        const orig = copyBtn.textContent;
        copyBtn.textContent = "Copied";
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = orig ?? "Copy";
        }, 1400);
      }
    });

    // Footer (mirrors Paseo's normal composer: quote -> textarea -> [Mode ▾] [Model ▾] ... [Send])
    const footer = document.createElement("div");
    footer.className = "lumen-btw-footer";

    const quoteBar = document.createElement("div");
    quoteBar.className = "lumen-btw-quote-bar";
    quoteBar.style.display = "none";
    const quoteMark = document.createElement("span");
    quoteMark.className = "lumen-btw-quote-mark";
    quoteMark.textContent = "❝";
    const quoteText = document.createElement("span");
    quoteText.className = "lumen-btw-quote-text";
    const quoteClear = document.createElement("button");
    quoteClear.type = "button";
    quoteClear.className = "lumen-btw-quote-clear";
    quoteClear.title = "Remove quoted snippet";
    quoteClear.textContent = "×";
    quoteClear.addEventListener("click", () => this.callbacks.onClearQuote());
    quoteBar.append(quoteMark, quoteText, quoteClear);

    const inputRow = document.createElement("div");
    inputRow.className = "lumen-btw-input-row";

    const textarea = document.createElement("textarea");
    textarea.className = "lumen-btw-textarea";
    textarea.rows = 1;
    textarea.placeholder = "Ask a side question or run a quick command…";
    textarea.addEventListener("input", () => {
      this.autoSizeTextarea();
      this.syncSendButton();
    });
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (this.activePopover !== "none") {
          this.closePopovers();
        } else {
          this.callbacks.onMinimize();
        }
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submitFromInput();
      }
    });
    inputRow.append(textarea);

    // Familiar Paseo composer controls bar: [ ● Mode ▾ ] [ Model ▾ ]       [ Send ]
    const controlsBar = document.createElement("div");
    controlsBar.className = "lumen-btw-controls-bar";

    const controlsLeft = document.createElement("div");
    controlsLeft.className = "lumen-btw-controls-left";

    const modeBtn = document.createElement("button");
    modeBtn.type = "button";
    modeBtn.className = "lumen-btw-picker-btn";
    modeBtn.setAttribute("aria-expanded", "false");
    modeBtn.title = "Choose execution mode (same modes as the main composer)";
    const modeDot = document.createElement("span");
    modeDot.className = "lumen-btw-mode-dot";
    const modeLabel = document.createElement("span");
    modeLabel.className = "lumen-btw-picker-label";
    modeLabel.textContent = "Follow main";
    const modeCaret = document.createElement("span");
    modeCaret.textContent = "▾";
    modeCaret.style.opacity = "0.7";
    modeCaret.style.fontSize = "10px";
    modeBtn.append(modeDot, modeLabel, modeCaret);
    modeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePopover("mode");
    });

    const modelBtn = document.createElement("button");
    modelBtn.type = "button";
    modelBtn.className = "lumen-btw-picker-btn";
    modelBtn.setAttribute("aria-expanded", "false");
    modelBtn.title = "Choose provider & model for /btw";
    const modelLabel = document.createElement("span");
    modelLabel.className = "lumen-btw-picker-label";
    modelLabel.textContent = "Follow main";
    const modelCaret = document.createElement("span");
    modelCaret.textContent = "▾";
    modelCaret.style.opacity = "0.7";
    modelCaret.style.fontSize = "10px";
    modelBtn.append(modelLabel, modelCaret);
    modelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePopover("model");
    });

    const thinkingBtn = document.createElement("button");
    thinkingBtn.type = "button";
    thinkingBtn.className = "lumen-btw-picker-btn";
    thinkingBtn.setAttribute("aria-expanded", "false");
    thinkingBtn.title = "Choose thinking effort for /btw";
    thinkingBtn.style.display = "none";
    const thinkingGlyph = document.createElement("span");
    thinkingGlyph.className = "lumen-btw-thinking-glyph";
    thinkingGlyph.textContent = "✦";
    const thinkingLabel = document.createElement("span");
    thinkingLabel.className = "lumen-btw-picker-label";
    thinkingLabel.textContent = "Low";
    const thinkingCaret = document.createElement("span");
    thinkingCaret.textContent = "▾";
    thinkingCaret.style.opacity = "0.7";
    thinkingCaret.style.fontSize = "10px";
    thinkingBtn.append(thinkingGlyph, thinkingLabel, thinkingCaret);
    thinkingBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePopover("thinking");
    });

    controlsLeft.append(modeBtn, modelBtn, thinkingBtn);

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "lumen-btw-send-btn";
    sendBtn.textContent = "Ask";
    sendBtn.addEventListener("click", () => {
      if (this.isRunning() && !this.textarea?.value.trim() && !this.state.quotedText) {
        this.callbacks.onCancel();
      } else {
        this.submitFromInput();
      }
    });

    controlsBar.append(controlsLeft, sendBtn);

    footer.append(quoteBar, inputRow, controlsBar);

    card.append(header, body, footer);
    root.append(card, modePopover, modelPopover, thinkingPopover);
    document.body.appendChild(root);

    this.root = root;
    this.card = card;
    this.mascotEl = mascot;
    this.modeBtn = modeBtn;
    this.modeLabelEl = modeLabel;
    this.modelBtn = modelBtn;
    this.modelLabelEl = modelLabel;
    this.thinkingBtn = thinkingBtn;
    this.thinkingLabelEl = thinkingLabel;
    this.clearBtn = clearBtn;
    this.bodyEl = body;
    this.quoteBarEl = quoteBar;
    this.quoteTextEl = quoteText;
    this.textarea = textarea;
    this.sendBtn = sendBtn;
    this.modePopoverEl = modePopover;
    this.modePopoverList = modePopoverList;
    this.modelPopoverEl = modelPopover;
    this.modelPopoverSearch = modelPopoverSearch;
    this.modelPopoverList = modelPopoverList;
    this.thinkingPopoverEl = thinkingPopover;
    this.thinkingPopoverList = thinkingPopoverList;

    window.addEventListener("resize", this.handleViewportChange, { passive: true });
    window.addEventListener("keydown", this.handleGlobalKeydown);
    document.addEventListener("mousedown", this.handleDocumentMouseDown);
    this.unsubTheme = subscribeLumenTokens((tokens) => {
      if (this.root) applyThemeVars(this.root, tokens);
    });

    return true;
  }

  private populateMascot(container: HTMLElement, running: boolean): void {
    if (running) {
      container.innerHTML =
        `<span class="lumen-mascot-layer lumen-mascot-f1" style="background-image:url('${GEMINI_BLINK_OPEN_URI}')"></span>` +
        `<span class="lumen-mascot-layer lumen-mascot-f2" style="background-image:url('${GEMINI_BLINK_HALF_URI}')"></span>` +
        `<span class="lumen-mascot-layer lumen-mascot-f3" style="background-image:url('${GEMINI_BLINK_CLOSED_URI}')"></span>`;
    } else {
      container.innerHTML =
        `<span class="lumen-mascot-star" style="background-image:url('${GEMINI_IDLE_STAR_URI}')"></span>`;
    }
  }

  private isRunning(): boolean {
    const turns = this.state.snapshot?.turns ?? [];
    return turns.some((t) => t.status === "pending" || t.status === "running");
  }

  private autoSizeTextarea(): void {
    if (!this.textarea) return;
    this.textarea.style.height = "auto";
    const next = Math.min(96, Math.max(28, this.textarea.scrollHeight));
    this.textarea.style.height = `${next}px`;
  }

  private submitFromInput(): void {
    const rawText = this.textarea?.value.trim() ?? "";
    const quote = this.state.quotedText.trim();
    if (!rawText && !quote) return;

    const finalQuestion = quote
      ? rawText
        ? `Regarding:\n\`\`\`\n${quote}\n\`\`\`\n\n${rawText}`
        : `Explain or diagnose this briefly:\n\`\`\`\n${quote}\n\`\`\``
      : rawText;

    if (this.textarea) {
      this.textarea.value = "";
      this.autoSizeTextarea();
    }
    if (quote) {
      this.callbacks.onClearQuote();
    }
    this.closePopovers();
    this.callbacks.onSubmit(
      finalQuestion,
      this.state.mode,
      this.state.targetOverride,
      this.state.thinkingOptionId,
    );
    this.syncSendButton();
  }

  private handleViewportChange = (): void => {
    if (!this.state.visible) return;
    this.scheduleReposition();
  };

  private handleGlobalKeydown = (e: KeyboardEvent): void => {
    if (!this.state.visible) return;
    if (e.key === "Escape") {
      if (this.activePopover !== "none") {
        e.preventDefault();
        this.closePopovers();
        return;
      }
      const active = document.activeElement;
      if (this.root?.contains(active) || active === document.body) {
        e.preventDefault();
        this.callbacks.onMinimize();
      }
    }
  };

  private handleDocumentMouseDown = (e: MouseEvent): void => {
    if (this.activePopover === "none") return;
    const target = e.target as Node | null;
    if (
      target &&
      (this.modePopoverEl?.contains(target) ||
        this.modeBtn?.contains(target) ||
        this.modelPopoverEl?.contains(target) ||
        this.modelBtn?.contains(target) ||
        this.thinkingPopoverEl?.contains(target) ||
        this.thinkingBtn?.contains(target))
    ) {
      return;
    }
    this.closePopovers();
  };

  private positionActivePopover(): void {
    const entry =
      this.activePopover === "mode"
        ? { el: this.modePopoverEl, anchor: this.modeBtn, width: 320 }
        : this.activePopover === "model"
          ? { el: this.modelPopoverEl, anchor: this.modelBtn, width: 330 }
          : this.activePopover === "thinking"
            ? { el: this.thinkingPopoverEl, anchor: this.thinkingBtn, width: 256 }
            : null;
    if (!entry?.el || !entry.anchor) return;
    const rect = entry.anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const gap = 6;
    const width = Math.min(entry.width, Math.max(200, vw - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    const spaceAbove = rect.top - margin - gap;
    const spaceBelow = vh - rect.bottom - margin - gap;

    entry.el.style.width = `${Math.round(width)}px`;
    entry.el.style.left = `${Math.round(left)}px`;

    if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
      const maxH = Math.max(120, Math.min(340, Math.floor(spaceAbove)));
      entry.el.style.top = "auto";
      entry.el.style.bottom = `${Math.round(vh - rect.top + gap)}px`;
      entry.el.style.maxHeight = `${maxH}px`;
    } else {
      const maxH = Math.max(120, Math.min(340, Math.floor(spaceBelow)));
      entry.el.style.bottom = "auto";
      entry.el.style.top = `${Math.round(rect.bottom + gap)}px`;
      entry.el.style.maxHeight = `${maxH}px`;
    }
  }

  private togglePopover(which: "mode" | "model" | "thinking"): void {
    if (this.activePopover === which) {
      this.closePopovers();
      return;
    }
    this.closePopovers();
    this.activePopover = which;
    if (this.state.models.length === 0) {
      this.callbacks.onRequestCatalog();
    }
    if (which === "mode") {
      if (this.modePopoverEl) this.modePopoverEl.style.display = "flex";
      this.modeBtn?.setAttribute("aria-expanded", "true");
      this.renderModeList();
      this.positionActivePopover();
    } else if (which === "thinking") {
      if (this.thinkingPopoverEl) this.thinkingPopoverEl.style.display = "flex";
      this.thinkingBtn?.setAttribute("aria-expanded", "true");
      this.renderThinkingList();
      this.positionActivePopover();
    } else {
      this.modelQuery = "";
      if (this.modelPopoverSearch) this.modelPopoverSearch.value = "";
      if (this.modelPopoverEl) this.modelPopoverEl.style.display = "flex";
      this.modelBtn?.setAttribute("aria-expanded", "true");
      this.renderModelList();
      this.positionActivePopover();
      requestAnimationFrame(() => this.modelPopoverSearch?.focus());
    }
  }

  private closePopovers(): void {
    if (this.activePopover === "none") return;
    this.activePopover = "none";
    if (this.modePopoverEl) this.modePopoverEl.style.display = "none";
    if (this.modelPopoverEl) this.modelPopoverEl.style.display = "none";
    if (this.thinkingPopoverEl) this.thinkingPopoverEl.style.display = "none";
    this.modeBtn?.setAttribute("aria-expanded", "false");
    this.modelBtn?.setAttribute("aria-expanded", "false");
    this.thinkingBtn?.setAttribute("aria-expanded", "false");
  }

  private renderModeList(): void {
    if (!this.modePopoverList) return;
    const list = this.modePopoverList;
    list.innerHTML = "";

    const provider = this.resolveTargetProvider();
    const providerModes = this.state.providerModes[provider] ?? [];
    const selectedMode = this.state.mode.trim();

    const addOption = (opt: { id: string; label: string; desc?: string }) => {
      const isSelected = selectedMode.toLowerCase() === opt.id.toLowerCase();
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lumen-btw-popover-item";
      btn.dataset.selected = String(isSelected);
      btn.style.alignItems = "flex-start";

      const textCol = document.createElement("div");
      textCol.style.display = "flex";
      textCol.style.flexDirection = "column";
      textCol.style.minWidth = "0";
      const title = document.createElement("span");
      title.textContent = opt.label;
      title.style.fontWeight = isSelected ? "600" : "500";
      textCol.append(title);
      if (opt.desc) {
        const desc = document.createElement("span");
        desc.className = "lumen-btw-popover-desc";
        desc.textContent = opt.desc;
        textCol.append(desc);
      }

      const check = document.createElement("span");
      check.textContent = isSelected ? "✓" : "";
      check.style.flexShrink = "0";

      btn.append(textCol, check);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onModeChange(opt.id);
        this.closePopovers();
        this.textarea?.focus();
      });
      list.append(btn);
    };

    const mainModeHint = this.state.mainModeId ? humanizeModeId(this.state.mainModeId) : "";
    addOption({
      id: "",
      label: mainModeHint ? `✦ Follow main (${mainModeHint})` : "✦ Follow main session",
      desc: "Match the main agent's active mode automatically",
    });

    const hasAsk = providerModes.some((m) => m.id.toLowerCase() === "ask");
    if (!hasAsk) {
      addOption({
        id: "chat-only",
        label: "Chat only",
        desc: "Text-only from conversation context (no tools, fastest)",
      });
    }

    if (this.state.catalogLoading && providerModes.length === 0) {
      const loading = document.createElement("div");
      loading.className = "lumen-btw-popover-group";
      loading.textContent = "Loading provider modes…";
      list.append(loading);
      return;
    }

    if (providerModes.length > 0) {
      const heading = document.createElement("div");
      heading.className = "lumen-btw-popover-group";
      heading.textContent = `${provider} modes`;
      list.append(heading);
      for (const mode of providerModes) {
        addOption({ id: mode.id, label: mode.label, desc: mode.description });
      }
    }
  }

  private renderModelList(): void {
    if (!this.modelPopoverList) return;
    const list = this.modelPopoverList;
    list.innerHTML = "";

    const q = this.modelQuery.trim().toLowerCase();
    const followSelected = !this.state.targetOverride;

    if (!q || "follow main agent".includes(q)) {
      const followBtn = document.createElement("button");
      followBtn.type = "button";
      followBtn.className = "lumen-btw-popover-item";
      followBtn.dataset.selected = String(followSelected);
      const mainHint = this.state.mainModel
        ? `Follow main (${shortModelName(this.state.mainModel)})`
        : "Follow main agent";
      followBtn.innerHTML = `<span>✦ ${mainHint}</span><span>${followSelected ? "✓" : ""}</span>`;
      followBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onTargetChange("");
        this.closePopovers();
        this.textarea?.focus();
      });
      list.append(followBtn);
    }

    if (this.state.catalogLoading && this.state.models.length === 0) {
      const loading = document.createElement("div");
      loading.className = "lumen-btw-popover-group";
      loading.textContent = "Loading available models…";
      list.append(loading);
      return;
    }

    const filtered = this.state.models.filter((m) => {
      if (!q) return true;
      return (
        m.provider.toLowerCase().includes(q) ||
        m.providerLabel.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.modelLabel.toLowerCase().includes(q)
      );
    });

    const byProvider = new Map<string, { label: string; items: BtwModelOption[] }>();
    for (const item of filtered) {
      let group = byProvider.get(item.provider);
      if (!group) {
        group = { label: item.providerLabel, items: [] };
        byProvider.set(item.provider, group);
      }
      group.items.push(item);
    }

    if (byProvider.size === 0) {
      const empty = document.createElement("div");
      empty.className = "lumen-btw-popover-group";
      empty.textContent = "No matching models";
      list.append(empty);
      return;
    }

    for (const [providerId, group] of byProvider) {
      const heading = document.createElement("div");
      heading.className = "lumen-btw-popover-group";
      heading.textContent = group.label;
      list.append(heading);

      for (const m of group.items) {
        const value = `${providerId}/${m.modelId}`;
        const selected = this.state.targetOverride === value;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lumen-btw-popover-item";
        btn.dataset.selected = String(selected);
        const nameSpan = document.createElement("span");
        nameSpan.textContent = m.modelLabel;
        nameSpan.style.overflow = "hidden";
        nameSpan.style.textOverflow = "ellipsis";
        nameSpan.style.whiteSpace = "nowrap";
        const checkSpan = document.createElement("span");
        checkSpan.textContent = selected ? "✓" : "";
        btn.append(nameSpan, checkSpan);
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.callbacks.onTargetChange(value);
          this.closePopovers();
          this.textarea?.focus();
        });
        list.append(btn);
      }
    }
  }

  private renderThinkingList(): void {
    if (!this.thinkingPopoverList) return;
    const list = this.thinkingPopoverList;
    list.innerHTML = "";

    const display = this.resolveThinkingDisplay();
    const options = display.options;
    const selected = this.state.thinkingOptionId.trim();

    if (this.state.catalogLoading && options.length === 0) {
      const loading = document.createElement("div");
      loading.className = "lumen-btw-popover-group";
      loading.textContent = "Loading thinking options…";
      list.append(loading);
      return;
    }

    if (options.length === 0) {
      const empty = document.createElement("div");
      empty.className = "lumen-btw-popover-group";
      empty.textContent = "Model has no thinking options";
      list.append(empty);
      return;
    }

    const addOption = (opt: { id: string; label: string; desc?: string }) => {
      const isSelected = selected.toLowerCase() === opt.id.toLowerCase();
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lumen-btw-popover-item";
      btn.dataset.selected = String(isSelected);
      btn.style.alignItems = "flex-start";

      const textCol = document.createElement("div");
      textCol.style.display = "flex";
      textCol.style.flexDirection = "column";
      textCol.style.minWidth = "0";
      const title = document.createElement("span");
      title.textContent = opt.label;
      title.style.fontWeight = isSelected ? "600" : "500";
      textCol.append(title);
      if (opt.desc) {
        const desc = document.createElement("span");
        desc.className = "lumen-btw-popover-desc";
        desc.textContent = opt.desc;
        textCol.append(desc);
      }

      const check = document.createElement("span");
      check.textContent = isSelected ? "✓" : "";
      check.style.flexShrink = "0";

      btn.append(textCol, check);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onThinkingChange(opt.id);
        this.closePopovers();
        this.textarea?.focus();
      });
      list.append(btn);
    };

    const fastOpt = pickFastThinkingOptionFromList(options);
    const fastLabel = fastOpt ? formatBtwThinkingLabel(fastOpt) : "Low";
    addOption({
      id: "",
      label: `✦ Fast (${fastLabel})`,
      desc: "Lowest thinking effort for snappy /btw answers",
    });

    const mainThinking = this.state.mainThinkingOptionId?.trim() ?? "";
    const matchedMain = mainThinking
      ? options.find((o) => o.id.toLowerCase() === mainThinking.toLowerCase())
      : undefined;
    if (matchedMain) {
      addOption({
        id: "follow",
        label: `✦ Follow main (${formatBtwThinkingLabel(matchedMain)})`,
        desc: "Match the main agent's active thinking level",
      });
    }

    const heading = document.createElement("div");
    heading.className = "lumen-btw-popover-group";
    heading.textContent = "Thinking effort";
    list.append(heading);

    for (const opt of options) {
      addOption({
        id: opt.id,
        label: formatBtwThinkingLabel(opt),
        desc: opt.description,
      });
    }
  }

  private scheduleReposition(): void {
    if (this.rafAnchor !== null) return;
    this.rafAnchor = requestAnimationFrame(() => {
      this.rafAnchor = null;
      this.repositionNow();
    });
  }

  private repositionNow(): void {
    if (!this.root || !this.state.visible) return;
    const composerRect = findVisibleComposerRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const candidates = document.querySelectorAll<HTMLElement>('[data-testid="message-input-root"]');
    let activeEl: HTMLElement | null = null;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width >= 180 && r.height >= 24 && r.bottom > 0 && r.top < vh) {
        activeEl = el;
      }
    }
    if (activeEl && activeEl !== this.observedComposer && typeof ResizeObserver !== "undefined") {
      this.resizeObserver?.disconnect();
      this.resizeObserver = new ResizeObserver(() => this.scheduleReposition());
      this.resizeObserver.observe(activeEl);
      this.observedComposer = activeEl;
    }

    let bottom = 92;
    if (composerRect) {
      const width = Math.min(Math.max(composerRect.width, 360), Math.min(820, vw - 24));
      const left = Math.max(12, Math.min(composerRect.left, vw - width - 12));
      bottom = Math.min(Math.max(16, vh - composerRect.top + 10), Math.max(16, vh - 220));
      this.root.style.left = `${Math.round(left)}px`;
      this.root.style.width = `${Math.round(width)}px`;
      this.root.style.bottom = `${Math.round(bottom)}px`;
    } else {
      const width = Math.min(720, vw - 32);
      const left = Math.max(16, (vw - width) / 2);
      this.root.style.left = `${Math.round(left)}px`;
      this.root.style.width = `${Math.round(width)}px`;
      this.root.style.bottom = `${bottom}px`;
    }
    if (this.card) {
      const maxAvailable = Math.max(180, Math.floor(vh - bottom - 16));
      const maxCardHeight = Math.min(520, Math.round(vh * 0.56), maxAvailable);
      this.card.style.maxHeight = `${maxCardHeight}px`;
    }
    if (this.activePopover !== "none") {
      this.positionActivePopover();
    }
  }

  private syncSendButton(): void {
    if (!this.sendBtn) return;
    const running = this.isRunning();
    const hasDraft = Boolean(this.textarea?.value.trim() || this.state.quotedText.trim());
    if (running && !hasDraft) {
      this.sendBtn.textContent = "Stop";
      this.sendBtn.disabled = false;
    } else {
      this.sendBtn.textContent = this.state.snapshot?.turns.length ? "Send" : "Ask";
      this.sendBtn.disabled = !hasDraft;
    }
  }

  private applyAnimatingAttr(animating: boolean): void {
    const attrValue = animating ? "true" : "false";
    if (this.card) {
      this.card.dataset.lumenAnimating = attrValue;
    }
    if (this.mascotEl) {
      this.mascotEl.dataset.lumenAnimating = attrValue;
    }
  }

  private refreshElapsedLabels(): void {
    if (!this.bodyEl || !this.state.visible) return;
    const nodes = this.bodyEl.querySelectorAll<HTMLElement>("[data-lumen-started]");
    const now = Date.now();
    for (const node of nodes) {
      const started = Number(node.dataset.lumenStarted);
      if (Number.isFinite(started)) {
        node.textContent = formatElapsed(now - started);
      }
    }
  }

  private syncTickTimer(shouldTick: boolean): void {
    if (shouldTick && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        if (!this.bodyEl || !this.state.visible || this.isDormant) return;
        this.refreshElapsedLabels();
      }, 200);
    } else if (!shouldTick && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private syncAnimationGate(running: boolean): void {
    if (this.state.visible && running && this.card) {
      const gate = getSharedLumenAnimationGate();
      if (!this.unsubHostMotion) {
        this.isDormant = gate.getHostMotionState().isDormant;
        this.unsubHostMotion = gate.subscribeHostMotion((hostState) => {
          this.isDormant = hostState.isDormant;
          const active = this.state.visible && this.isRunning();
          this.syncTickTimer(active && !this.isDormant);
          if (active && !this.isDormant) {
            this.refreshElapsedLabels();
          }
        });
      }
      if (!this.unsubAnimationGate) {
        this.applyAnimatingAttr(gate.isTargetAnimating(this.card));
        this.unsubAnimationGate = gate.subscribeRunningTarget(this.card, (shouldAnimate) => {
          this.applyAnimatingAttr(shouldAnimate);
        });
      }
      this.syncTickTimer(!this.isDormant);
      return;
    }

    this.unsubAnimationGate?.();
    this.unsubAnimationGate = null;
    this.unsubHostMotion?.();
    this.unsubHostMotion = null;
    this.isDormant = false;
    this.applyAnimatingAttr(false);
    this.syncTickTimer(false);
  }

  private renderTurnNode(turn: BtwTurn): HTMLDivElement {
    const wrap = document.createElement("div");
    wrap.className = "lumen-btw-turn";

    const qRow = document.createElement("div");
    qRow.className = "lumen-btw-question";
    const qPrompt = document.createElement("span");
    qPrompt.className = "lumen-btw-q-prompt";
    qPrompt.textContent = ">";
    const qText = document.createElement("span");
    qText.className = "lumen-btw-q-text";
    qText.textContent = turn.question;
    qRow.append(qPrompt, qText);
    wrap.append(qRow);

    const running = turn.status === "pending" || turn.status === "running";

    if (turn.answer.length > 0) {
      const answerWrap = document.createElement("div");
      answerWrap.className = "lumen-btw-answer-wrap";
      const md = document.createElement("div");
      md.className = "lumen-btw-md";
      md.innerHTML = renderBtwMarkdown(turn.answer);
      if (running) {
        const caret = document.createElement("span");
        caret.className = "lumen-btw-caret";
        md.append(caret);
      }
      answerWrap.append(md);
      wrap.append(answerWrap);
    }

    if (running) {
      const act = document.createElement("div");
      act.className = "lumen-btw-activity";
      const dot = document.createElement("span");
      dot.className = "lumen-btw-activity-dot";
      const text = document.createElement("span");
      text.textContent = turn.activity || (turn.answer ? "Streaming…" : "Thinking…");
      const elapsed = document.createElement("span");
      elapsed.className = "lumen-btw-meta";
      elapsed.dataset.lumenStarted = String(turn.startedAt);
      elapsed.textContent = formatElapsed(Date.now() - turn.startedAt);
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "lumen-btw-action-btn";
      stopBtn.dataset.tone = "danger";
      stopBtn.textContent = "Stop";
      stopBtn.style.marginLeft = "auto";
      stopBtn.addEventListener("click", () => this.callbacks.onCancel());
      act.append(dot, text, elapsed, stopBtn);
      wrap.append(act);
    }

    if (turn.status === "error" && turn.error) {
      const err = document.createElement("div");
      err.className = "lumen-btw-error";
      err.textContent = turn.error;
      wrap.append(err);
    }

    if (!running) {
      const actionsRow = document.createElement("div");
      actionsRow.className = "lumen-btw-turn-actions";

      const group = document.createElement("div");
      group.className = "lumen-btw-action-group";

      if (turn.answer.trim().length > 0) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "lumen-btw-action-btn";
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", () => {
          copyText(turn.answer);
          copyBtn.textContent = "Copied";
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = "Copy";
          }, 1400);
        });

        const insertBtn = document.createElement("button");
        insertBtn.type = "button";
        insertBtn.className = "lumen-btw-action-btn";
        insertBtn.dataset.tone = "primary";
        insertBtn.title = "Insert this answer into the main agent composer";
        insertBtn.textContent = "Insert into composer";
        insertBtn.addEventListener("click", () => this.callbacks.onInsert(turn.answer));

        group.append(copyBtn, insertBtn);
      }

      const meta = document.createElement("span");
      meta.className = "lumen-btw-meta";
      const parts: string[] = [];
      if (turn.status === "canceled") parts.push("Canceled");
      if (turn.elapsedMs !== null) parts.push(formatElapsed(turn.elapsedMs));
      if (turn.cacheState) parts.push(turn.cacheState);
      if (turn.model) {
        parts.push(shortModelName(turn.model));
      } else if (turn.provider) {
        parts.push(turn.provider);
      }
      if (turn.thinkingLabel) parts.push(turn.thinkingLabel);
      const modeText = turn.modeLabel || humanizeModeId(turn.mode);
      if (modeText) parts.push(modeText);
      meta.textContent = parts.join(" · ");

      actionsRow.append(group, meta);
      wrap.append(actionsRow);
    }

    return wrap;
  }

  public update(patch: Partial<BtwOverlayViewState>): void {
    const wasVisible = this.state.visible;
    this.state = { ...this.state, ...patch };

    if (!this.state.visible) {
      if (this.root) this.root.style.display = "none";
      this.closePopovers();
      this.syncAnimationGate(false);
      return;
    }

    if (!this.ensureMounted()) return;
    if (this.root) {
      applyThemeVars(this.root, getLatestLumenTokens());
      this.root.style.display = "block";
    }

    const running = this.isRunning();
    this.syncAnimationGate(running);

    if (this.mascotEl && this.mascotEl.dataset.running !== String(running)) {
      this.mascotEl.dataset.running = String(running);
      this.populateMascot(this.mascotEl, running);
    }

    // Mode picker button text & tier dot
    if (this.modeBtn && this.modeLabelEl) {
      const display = this.resolveModeDisplay();
      this.modeLabelEl.textContent = display.label;
      this.modeBtn.dataset.tier = display.tier;
    }

    // Model picker button text
    if (this.modelLabelEl) {
      if (this.state.targetOverride) {
        const slash = this.state.targetOverride.indexOf("/");
        const prov = slash > 0 ? this.state.targetOverride.slice(0, slash) : this.state.targetOverride;
        const mod = slash > 0 ? this.state.targetOverride.slice(slash + 1) : "";
        this.modelLabelEl.textContent = mod ? `${prov} · ${shortModelName(mod)}` : prov;
      } else if (this.state.mainModel) {
        this.modelLabelEl.textContent = shortModelName(this.state.mainModel);
      } else {
        this.modelLabelEl.textContent = "Follow main";
      }
    }

    // Thinking picker button visibility & label
    const thinkingDisplay = this.resolveThinkingDisplay();
    if (this.thinkingBtn && this.thinkingLabelEl) {
      if (thinkingDisplay.visible) {
        this.thinkingBtn.style.display = "inline-flex";
        this.thinkingLabelEl.textContent = thinkingDisplay.label;
      } else {
        this.thinkingBtn.style.display = "none";
        if (this.activePopover === "thinking") {
          this.closePopovers();
        }
      }
    }

    const turns = this.state.snapshot?.turns ?? [];
    if (this.clearBtn) {
      this.clearBtn.disabled = turns.length === 0;
    }

    if (this.activePopover === "mode") {
      this.renderModeList();
      this.positionActivePopover();
    } else if (this.activePopover === "model") {
      this.renderModelList();
      this.positionActivePopover();
    } else if (this.activePopover === "thinking") {
      this.renderThinkingList();
      this.positionActivePopover();
    }

    const turnsRenderKey =
      turns.length === 0
        ? "empty"
        : turns
            .map(
              (t) =>
                `${t.id}|${t.status}|${t.answer.length}|${t.activity ?? ""}|${t.error ?? ""}|${t.elapsedMs ?? ""}|${t.cacheState ?? ""}|${t.modeLabel ?? t.mode}|${t.thinkingLabel ?? ""}`,
            )
            .join(";");

    if (this.bodyEl && (turnsRenderKey !== this.lastTurnsRenderKey || !wasVisible)) {
      this.lastTurnsRenderKey = turnsRenderKey;
      const prevScrollTop = this.bodyEl.scrollTop;
      const distFromBottom =
        this.bodyEl.scrollHeight - this.bodyEl.clientHeight - this.bodyEl.scrollTop;
      const shouldStickBottom = !wasVisible || distFromBottom <= 44;

      this.bodyEl.innerHTML = "";
      if (turns.length === 0) {
        const empty = document.createElement("div");
        empty.className = "lumen-btw-empty";
        empty.innerHTML =
          `<div class="lumen-btw-empty-title">Parallel side conversation without interrupting the main session</div>` +
          `<div>Follows your main session context and keeps multi-turn memory even when you switch mode, model, or thinking effort below.</div>` +
          `<div class="lumen-btw-empty-hints">` +
          `<span class="lumen-btw-kbd">Mode ▾</span>` +
          `<span class="lumen-btw-kbd">Model ▾</span>` +
          `<span class="lumen-btw-kbd">Thinking ▾</span>` +
          `<span class="lumen-btw-kbd">⌘⇧B toggle</span>` +
          `<span class="lumen-btw-kbd">Esc hide</span>` +
          `</div>`;
        this.bodyEl.append(empty);
      } else {
        for (const turn of turns) {
          this.bodyEl.append(this.renderTurnNode(turn));
        }
      }

      if (shouldStickBottom) {
        this.bodyEl.scrollTop = this.bodyEl.scrollHeight;
      } else {
        this.bodyEl.scrollTop = prevScrollTop;
      }
    }

    if (this.quoteBarEl && this.quoteTextEl) {
      const q = this.state.quotedText.trim();
      if (q) {
        const preview = q.replace(/\s+/g, " ").trim();
        this.quoteTextEl.textContent =
          preview.length > 110 ? `${preview.slice(0, 109)}…` : preview;
        this.quoteTextEl.title = q;
        this.quoteBarEl.style.display = "flex";
      } else {
        this.quoteBarEl.style.display = "none";
      }
    }

    if (this.textarea) {
      this.textarea.placeholder = this.state.quotedText.trim()
        ? "Ask about the quoted selection (or press Enter to explain)…"
        : turns.length > 0
          ? "Follow up…"
          : "Ask a side question or run a quick command…";
    }
    this.syncSendButton();
    this.repositionNow();
  }

  public focusInput(): void {
    requestAnimationFrame(() => {
      this.textarea?.focus();
    });
  }

  public destroy(): void {
    this.syncAnimationGate(false);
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
    if (typeof document !== "undefined") {
      document.removeEventListener("mousedown", this.handleDocumentMouseDown);
    }
    this.root?.remove();
    this.root = null;
  }
}
