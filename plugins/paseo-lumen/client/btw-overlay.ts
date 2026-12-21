import type {
  BtwMode,
  BtwModeOption,
  BtwModelOption,
  BtwSnapshot,
  BtwThinkingOption,
  BtwTurn,
} from "../shared/btw-contracts.ts";
import {
  formatBtwThinkingLabel,
  pickFastThinkingOptionFromList,
  resolveBtwThinkingOption,
} from "../shared/btw-thinking.ts";
import { getSharedLumenAnimationGate } from "./animation-gate.ts";
import { renderBtwMarkdown } from "./btw-markdown.ts";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
} from "./mascot-assets.ts";
import { getLatestLumenTokens, subscribeLumenTokens, type LumenTokens } from "./theme.ts";

export const BTW_OVERLAY_COPY = {
  dialogLabel: "顺便问一句",
  badge: "顺便问一句",
  clearTitle: "清空对话",
  minimizeTitle: "收起 (Esc)",
  closeTitle: "关闭",
  emptyTitle: "顺便问一句，不打断主对话",
  emptyBody: "会自动参考当前会话上下文；随时切换模式、模型或思考强度也不会丢失这里的对话。",
  placeholderDefault: "顺便问一句，或快速查一下…",
  placeholderQuote: "针对选中内容继续提问，或直接回车解释…",
  placeholderFollowUp: "继续追问…",
  askAction: "提问",
  sendAction: "发送",
  stopAction: "停止",
  copyAction: "复制",
  copiedAction: "已复制",
  insertAction: "插入输入框",
  insertTitle: "将这段回复插入主输入框",
  thinkingFallback: "正在思考…",
  streamingFallback: "正在回复…",
  canceledStatus: "已取消",
  removeQuoteTitle: "移除引用片段",
  modePickerTitle: "选择执行模式",
  modelPickerTitle: "选择模型",
  thinkingPickerTitle: "选择思考强度",
  followMain: "跟随主会话",
  chatOnly: "纯对话",
  followMainModeDesc: "自动匹配主会话当前的执行模式",
  chatOnlyModeDesc: "仅基于当前对话上下文纯文字回复（不调用工具，响应最快）",
  loadingModes: "正在加载可用模式…",
  providerModesSuffix: "可用模式",
  modelFilterPlaceholder: "搜索提供商或模型…",
  loadingModels: "正在加载可用模型…",
  noMatchingModels: "未找到匹配的模型",
  loadingThinking: "正在加载思考强度…",
  noThinkingOptions: "当前模型没有可调思考强度",
  fastThinkingPrefix: "快速",
  fastThinkingDesc: "使用最低思考开销，响应更轻快",
  followMainThinkingDesc: "与主会话当前的思考强度保持一致",
  thinkingEffortGroup: "思考强度",
} as const;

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

function shortModelName(model?: string | null): string {
  if (!model) return "default";
  const slash = model.lastIndexOf("/");
  const clean = slash >= 0 ? model.slice(slash + 1) : model;
  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
}

function humanizeModeId(id: string): string {
  if (!id) return BTW_OVERLAY_COPY.followMain;
  const lower = id.toLowerCase();
  if (lower === "chat-only" || lower === "fast") return BTW_OVERLAY_COPY.chatOnly;
  if (lower === "inspect" || lower === "plan") return "Plan";
  if (lower === "full-access") return "Full access";
  if (lower === "accept-edits") return "Accept edits";
  if (lower === "auto-review") return "Auto-review";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * Formats concise turn metadata (status, model/provider, thinking effort, and mode)
 * for the /btw footer.
 */
export function formatBtwTurnMeta(
  turn: Pick<BtwTurn, "status" | "model" | "provider" | "thinkingLabel" | "modeLabel" | "mode">,
): string {
  const parts: string[] = [];
  if (turn.status === "canceled") parts.push(BTW_OVERLAY_COPY.canceledStatus);
  if (turn.model) {
    parts.push(shortModelName(turn.model));
  } else if (turn.provider) {
    parts.push(turn.provider);
  }
  if (turn.thinkingLabel) parts.push(turn.thinkingLabel);
  const modeText = turn.modeLabel || humanizeModeId(turn.mode);
  if (modeText) parts.push(modeText);
  return parts.join(" · ");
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
  s.setProperty("--lumen-btw-header-bg", tokens.surface1);
  s.setProperty("--lumen-btw-input-bg", tokens.surfaceCode);
  s.setProperty("--lumen-btw-seg-bg", tokens.surface2);
  s.setProperty("--lumen-btw-code-bg", tokens.surfaceCode);
  s.setProperty("--lumen-btw-border", tokens.border);
  s.setProperty("--lumen-btw-divider", tokens.borderSubtle);
  s.setProperty("--lumen-btw-hover", tokens.surface2);
  s.setProperty("--lumen-btw-pill-bg", tokens.accentBg);
  s.setProperty("--lumen-btw-pill-border", tokens.accentBorder);
  s.setProperty("--lumen-btw-rail", tokens.geminiRail);
  s.setProperty("--lumen-btw-danger", tokens.danger);
  s.setProperty("--lumen-btw-danger-bg", tokens.dangerBg);
  s.setProperty("--lumen-btw-danger-border", tokens.dangerBorder);
  s.setProperty(
    "--lumen-btw-shadow",
    tokens.isDark
      ? "0 16px 40px rgba(0, 0, 0, 0.48), 0 1px 3px rgba(0, 0, 0, 0.32)"
      : "0 14px 34px rgba(33, 31, 28, 0.12), 0 1px 3px rgba(33, 31, 28, 0.08)",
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
  private unsubTheme: (() => void) | null = null;
  private unsubAnimationGate: (() => void) | null = null;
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
          : BTW_OVERLAY_COPY.followMain;
      return {
        label,
        tier: modeTierFor(mainMode || "auto", matched),
      };
    }
    if (current.toLowerCase() === "chat-only" || current.toLowerCase() === "fast") {
      return { label: BTW_OVERLAY_COPY.chatOnly, tier: "safe" };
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
    card.setAttribute("aria-label", BTW_OVERLAY_COPY.dialogLabel);

    // Minimal header: mascot + title on left, clear/minimize/close on right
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
    badge.textContent = BTW_OVERLAY_COPY.badge;

    headerLeft.append(mascot, badge);

    const headerRight = document.createElement("div");
    headerRight.className = "lumen-btw-header-right";

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "lumen-btw-icon-btn";
    clearBtn.title = BTW_OVERLAY_COPY.clearTitle;
    clearBtn.textContent = "⌫";
    clearBtn.addEventListener("click", () => this.callbacks.onClear());

    const minBtn = document.createElement("button");
    minBtn.type = "button";
    minBtn.className = "lumen-btw-icon-btn";
    minBtn.title = BTW_OVERLAY_COPY.minimizeTitle;
    minBtn.textContent = "−";
    minBtn.addEventListener("click", () => this.callbacks.onMinimize());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "lumen-btw-icon-btn";
    closeBtn.title = BTW_OVERLAY_COPY.closeTitle;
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
    modelPopoverSearch.placeholder = BTW_OVERLAY_COPY.modelFilterPlaceholder;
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
        copyBtn.textContent = BTW_OVERLAY_COPY.copiedAction;
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = orig ?? BTW_OVERLAY_COPY.copyAction;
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
    quoteClear.title = BTW_OVERLAY_COPY.removeQuoteTitle;
    quoteClear.textContent = "×";
    quoteClear.addEventListener("click", () => this.callbacks.onClearQuote());
    quoteBar.append(quoteMark, quoteText, quoteClear);

    const inputRow = document.createElement("div");
    inputRow.className = "lumen-btw-input-row";

    const textarea = document.createElement("textarea");
    textarea.className = "lumen-btw-textarea";
    textarea.rows = 1;
    textarea.placeholder = BTW_OVERLAY_COPY.placeholderDefault;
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
    modeBtn.title = BTW_OVERLAY_COPY.modePickerTitle;
    const modeDot = document.createElement("span");
    modeDot.className = "lumen-btw-mode-dot";
    const modeLabel = document.createElement("span");
    modeLabel.className = "lumen-btw-picker-label";
    modeLabel.textContent = BTW_OVERLAY_COPY.followMain;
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
    modelBtn.title = BTW_OVERLAY_COPY.modelPickerTitle;
    const modelLabel = document.createElement("span");
    modelLabel.className = "lumen-btw-picker-label";
    modelLabel.textContent = BTW_OVERLAY_COPY.followMain;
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
    thinkingBtn.title = BTW_OVERLAY_COPY.thinkingPickerTitle;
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
    sendBtn.textContent = BTW_OVERLAY_COPY.askAction;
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
      label: mainModeHint
        ? `✦ ${BTW_OVERLAY_COPY.followMain} (${mainModeHint})`
        : `✦ ${BTW_OVERLAY_COPY.followMain}`,
      desc: BTW_OVERLAY_COPY.followMainModeDesc,
    });

    const hasAsk = providerModes.some((m) => m.id.toLowerCase() === "ask");
    if (!hasAsk) {
      addOption({
        id: "chat-only",
        label: BTW_OVERLAY_COPY.chatOnly,
        desc: BTW_OVERLAY_COPY.chatOnlyModeDesc,
      });
    }

    if (this.state.catalogLoading && providerModes.length === 0) {
      const loading = document.createElement("div");
      loading.className = "lumen-btw-popover-group";
      loading.textContent = BTW_OVERLAY_COPY.loadingModes;
      list.append(loading);
      return;
    }

    if (providerModes.length > 0) {
      const heading = document.createElement("div");
      heading.className = "lumen-btw-popover-group";
      heading.textContent = `${provider} ${BTW_OVERLAY_COPY.providerModesSuffix}`;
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

    if (!q || "follow main agent".includes(q) || BTW_OVERLAY_COPY.followMain.includes(q)) {
      const followBtn = document.createElement("button");
      followBtn.type = "button";
      followBtn.className = "lumen-btw-popover-item";
      followBtn.dataset.selected = String(followSelected);
      const mainHint = this.state.mainModel
        ? `${BTW_OVERLAY_COPY.followMain} (${shortModelName(this.state.mainModel)})`
        : BTW_OVERLAY_COPY.followMain;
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
      loading.textContent = BTW_OVERLAY_COPY.loadingModels;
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
      empty.textContent = BTW_OVERLAY_COPY.noMatchingModels;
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
      loading.textContent = BTW_OVERLAY_COPY.loadingThinking;
      list.append(loading);
      return;
    }

    if (options.length === 0) {
      const empty = document.createElement("div");
      empty.className = "lumen-btw-popover-group";
      empty.textContent = BTW_OVERLAY_COPY.noThinkingOptions;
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
      label: `✦ ${BTW_OVERLAY_COPY.fastThinkingPrefix} (${fastLabel})`,
      desc: BTW_OVERLAY_COPY.fastThinkingDesc,
    });

    const mainThinking = this.state.mainThinkingOptionId?.trim() ?? "";
    const matchedMain = mainThinking
      ? options.find((o) => o.id.toLowerCase() === mainThinking.toLowerCase())
      : undefined;
    if (matchedMain) {
      addOption({
        id: "follow",
        label: `✦ ${BTW_OVERLAY_COPY.followMain} (${formatBtwThinkingLabel(matchedMain)})`,
        desc: BTW_OVERLAY_COPY.followMainThinkingDesc,
      });
    }

    const heading = document.createElement("div");
    heading.className = "lumen-btw-popover-group";
    heading.textContent = BTW_OVERLAY_COPY.thinkingEffortGroup;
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
      this.sendBtn.textContent = BTW_OVERLAY_COPY.stopAction;
      this.sendBtn.disabled = false;
    } else {
      this.sendBtn.textContent = this.state.snapshot?.turns.length
        ? BTW_OVERLAY_COPY.sendAction
        : BTW_OVERLAY_COPY.askAction;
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

  private syncAnimationGate(running: boolean): void {
    if (this.state.visible && running && this.card) {
      const gate = getSharedLumenAnimationGate();
      if (!this.unsubAnimationGate) {
        this.applyAnimatingAttr(gate.isTargetAnimating(this.card));
        this.unsubAnimationGate = gate.subscribeRunningTarget(this.card, (shouldAnimate) => {
          this.applyAnimatingAttr(shouldAnimate);
        });
      }
      return;
    }

    this.unsubAnimationGate?.();
    this.unsubAnimationGate = null;
    this.applyAnimatingAttr(false);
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
      text.textContent =
        turn.activity ||
        (turn.answer ? BTW_OVERLAY_COPY.streamingFallback : BTW_OVERLAY_COPY.thinkingFallback);
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "lumen-btw-action-btn";
      stopBtn.dataset.tone = "danger";
      stopBtn.textContent = BTW_OVERLAY_COPY.stopAction;
      stopBtn.style.marginLeft = "auto";
      stopBtn.addEventListener("click", () => this.callbacks.onCancel());
      act.append(dot, text, stopBtn);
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
        copyBtn.textContent = BTW_OVERLAY_COPY.copyAction;
        copyBtn.addEventListener("click", () => {
          copyText(turn.answer);
          copyBtn.textContent = BTW_OVERLAY_COPY.copiedAction;
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = BTW_OVERLAY_COPY.copyAction;
          }, 1400);
        });

        const insertBtn = document.createElement("button");
        insertBtn.type = "button";
        insertBtn.className = "lumen-btw-action-btn";
        insertBtn.dataset.tone = "primary";
        insertBtn.title = BTW_OVERLAY_COPY.insertTitle;
        insertBtn.textContent = BTW_OVERLAY_COPY.insertAction;
        insertBtn.addEventListener("click", () => this.callbacks.onInsert(turn.answer));

        group.append(copyBtn, insertBtn);
      }

      const meta = document.createElement("span");
      meta.className = "lumen-btw-meta";
      meta.textContent = formatBtwTurnMeta(turn);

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
        this.modelLabelEl.textContent = BTW_OVERLAY_COPY.followMain;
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
                `${t.id}|${t.status}|${t.answer.length}|${t.activity ?? ""}|${t.error ?? ""}|${t.modeLabel ?? t.mode}|${t.thinkingLabel ?? ""}`,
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
          `<div class="lumen-btw-empty-title">${BTW_OVERLAY_COPY.emptyTitle}</div>` +
          `<div>${BTW_OVERLAY_COPY.emptyBody}</div>` +
          `<div class="lumen-btw-empty-hints">` +
          `<span class="lumen-btw-kbd">⌘⇧B 开关</span>` +
          `<span class="lumen-btw-kbd">Esc 收起</span>` +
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
        ? BTW_OVERLAY_COPY.placeholderQuote
        : turns.length > 0
          ? BTW_OVERLAY_COPY.placeholderFollowUp
          : BTW_OVERLAY_COPY.placeholderDefault;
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
