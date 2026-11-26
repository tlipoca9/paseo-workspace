import { splitTrailingEllipsis } from "./persona-copy.ts";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
  isGeminiActor,
} from "./mascot-assets.ts";

export interface GroupAppearance {
  foreground: string;
  muted: string;
  surface: string;
  surfaceHover: string;
  glass: string;
  border: string;
  accent: string;
  accentBg: string;
  success?: string;
  danger: string;
  dangerBg: string;
  font: string;
  fontMono: string;
  radius: number;
  chipRadius: number;
  shadow: string;
  isDark: boolean;
}

export interface GroupStatus {
  kind: "running" | "thinking" | "failed" | "canceled";
  count: number;
}

export const groupStyles = `
  [data-bc-tool-summary], [data-bc-tool-collapse] {
    appearance: none; box-sizing: border-box; width: 100%; cursor: pointer;
    color: var(--bc-group-foreground); font-family: var(--bc-group-font);
    text-align: left; line-height: 16px; margin: 6px 0;
    border: 1px solid var(--bc-group-border); border-radius: var(--bc-group-radius);
    background-color: var(--bc-group-glass); padding: 0; overflow: hidden;
  }
  [data-bc-tool-summary] { container-type: inline-size; box-shadow: var(--bc-group-shadow); }
  .bc-group-header {
    display: flex; align-items: flex-start; justify-content: space-between;
    gap: 10px; padding: 10px 14px;
    background-color: var(--bc-group-surface); border-radius: inherit;
    transition: background-color 150ms ease;
  }
  [data-bc-tool-summary][data-active="true"] .bc-group-header {
    background-color: var(--bc-group-accent-bg);
  }
  [data-bc-tool-summary][data-active="true"]:hover .bc-group-header {
    background-color: var(--bc-group-accent-bg);
    filter: brightness(1.08);
  }
  [data-bc-tool-summary]:not([data-active="true"]):hover .bc-group-header,
  [data-bc-tool-collapse]:hover { background-color: var(--bc-group-hover); }
  .bc-group-left {
    display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1;
  }
  .bc-group-icon {
    width: 22px; height: 22px; border-radius: 6px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
    background-color: var(--bc-group-hover); color: var(--bc-group-muted);
    font: 600 11px/1 var(--bc-group-mono);
  }
  [data-bc-tool-summary][data-active="true"] .bc-group-icon {
    color: var(--bc-group-accent);
  }
  .bc-group-icon[data-mascot="gemini"] {
    position: relative;
    width: 44px;
    height: 44px;
    border-radius: 10px;
    border: 1px solid rgba(155, 134, 255, 0.55);
    background: radial-gradient(
      circle at 30% 18%,
      rgba(66, 133, 244, 0.42) 0%,
      rgba(155, 114, 203, 0.3) 56%,
      rgba(217, 101, 112, 0.22) 100%
    );
    box-shadow:
      0 0 14px rgba(138, 120, 255, 0.32),
      inset 0 0 10px rgba(137, 180, 255, 0.22);
    overflow: hidden;
  }
  .bc-mascot-layer {
    position: absolute;
    inset: 0;
    background-repeat: no-repeat;
    background-size: 100% 100%;
    background-position: center;
    pointer-events: none;
    will-change: transform, opacity;
  }
  .bc-mascot-face-base {
    transform-origin: 50% 96%;
    animation: bc-mascot-motion 3.4s ease-in-out infinite;
  }
  .bc-mascot-face-half {
    transform-origin: 50% 96%;
    opacity: 0;
    animation:
      bc-mascot-motion 3.4s ease-in-out infinite,
      bc-mascot-fade-f2 3.4s ease-in-out infinite;
  }
  .bc-mascot-face-closed {
    transform-origin: 50% 96%;
    opacity: 0;
    animation:
      bc-mascot-motion 3.4s ease-in-out infinite,
      bc-mascot-fade-f3 3.4s ease-in-out infinite;
  }
  .bc-group-icon[data-mascot="gemini-idle"] {
    width: 22px;
    height: 22px;
    border-radius: 6px;
    border: 1px solid rgba(174, 142, 255, 0.24);
    background-color: rgba(174, 142, 255, 0.1);
    background-repeat: no-repeat;
    background-size: 15px 15px;
    background-position: center;
  }
  @keyframes bc-mascot-motion {
    0%, 100% { transform: translate3d(0, 0, 0) rotate(0deg) scale(1); }
    26% { transform: translate3d(0, 0.5px, 0) rotate(0.4deg) scale(0.995); }
    38% { transform: translate3d(0, -1.8px, 0) rotate(-1.5deg) scale(1.022); }
    54% { transform: translate3d(0, -0.4px, 0) rotate(0.4deg) scale(1.006); }
    66% { transform: translate3d(0, -1.1px, 0) rotate(1.8deg) scale(1.015); }
    86% { transform: translate3d(0, -0.9px, 0) rotate(-0.6deg) scale(1.01); }
  }
  @keyframes bc-mascot-fade-f2 {
    0%, 26%, 94%, 100% { opacity: 0; }
    33%, 86% { opacity: 1; }
  }
  @keyframes bc-mascot-fade-f3 {
    0%, 52%, 86%, 100% { opacity: 0; }
    59%, 79% { opacity: 1; }
  }
  .bc-group-titles {
    display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1;
  }
  .bc-group-title {
    font-size: 13px; font-weight: 600; line-height: 18px;
    color: var(--bc-group-foreground); white-space: normal;
    overflow-wrap: anywhere;
  }
  .bc-group-dots {
    display: inline-flex;
    align-items: baseline;
    margin-left: 0.28em;
    gap: 0.08em;
  }
  .bc-group-dots > span {
    display: inline-block;
    animation: bc-ellipsis-dot 1.35s ease-in-out infinite;
  }
  .bc-group-dots > span:nth-child(2) {
    animation-delay: 0.18s;
  }
  .bc-group-dots > span:nth-child(3) {
    animation-delay: 0.36s;
  }
  @keyframes bc-ellipsis-dot {
    0%, 15%, 100% { opacity: 0.22; transform: translateY(0); }
    42% { opacity: 1; transform: translateY(-2px); }
    68% { opacity: 0.85; transform: translateY(0); }
  }
  .bc-group-meta {
    display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap;
  }
  .bc-group-count {
    font-size: 11px; font-weight: 500; line-height: 15px; white-space: nowrap;
    padding: 1px 6px; border-radius: var(--bc-group-chip-radius);
    background-color: var(--bc-group-hover); color: var(--bc-group-muted);
    flex-shrink: 0;
  }
  .bc-group-details {
    font-size: 11px; font-weight: 400; line-height: 15px; color: var(--bc-group-muted);
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .bc-group-right {
    display: flex; align-items: flex-start; gap: 8px; flex-shrink: 0; padding-top: 1px;
  }
  .bc-group-statuses { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .bc-group-status {
    font-size: 11px; font-weight: 600; line-height: 16px; white-space: nowrap;
    color: var(--bc-group-muted);
  }
  .bc-group-status[data-status="running"],
  .bc-group-status[data-status="thinking"] {
    display: inline-flex; align-items: center; gap: 6px;
    color: var(--bc-group-accent);
  }
  .bc-group-status[data-status="running"]::before,
  .bc-group-status[data-status="thinking"]::before {
    content: ""; width: 6px; height: 6px; border-radius: 999px;
    background-color: currentColor; animation: bc-group-pulse 1.4s ease-in-out infinite;
  }
  @keyframes bc-group-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.35; transform: scale(0.75); }
  }
  .bc-group-status[data-status="failed"] {
    color: var(--bc-group-danger);
  }
  .bc-group-chevron {
    display: inline-flex; width: 16px; height: 16px; align-items: center;
    justify-content: center; color: var(--bc-group-muted); flex-shrink: 0;
    transition: transform 150ms ease;
  }
  .bc-group-chevron::after {
    content: ""; width: 7px; height: 7px; border-right: 1.8px solid;
    border-bottom: 1.8px solid; transform: translateY(-2px) rotate(45deg);
  }
  [data-bc-tool-summary][aria-expanded="true"] .bc-group-chevron,
  [data-bc-tool-collapse] .bc-group-chevron { transform: rotate(180deg); }
  [data-bc-tool-summary]:focus-visible, [data-bc-tool-collapse]:focus-visible {
    outline: 2px solid var(--bc-group-accent); outline-offset: 2px;
  }
  [data-bc-timeline-row] {
    margin-top: 0 !important;
    margin-bottom: 0 !important;
    padding-top: 0 !important;
    padding-bottom: 0 !important;
  }
  [data-bc-timeline-row] > * {
    margin-top: 0 !important;
    margin-bottom: 0 !important;
    padding-top: 0 !important;
    padding-bottom: 0 !important;
  }
  [data-bc-tool-summary][aria-expanded="true"] {
    margin-bottom: 0;
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
    box-shadow: none;
  }
  [data-bc-tool-collapse] {
    display: flex; align-items: center; justify-content: center; gap: 6px;
    min-height: 32px; padding: 6px 12px; margin-top: 0; margin-bottom: 6px;
    border: 1px solid var(--bc-group-border);
    border-top-left-radius: 0; border-top-right-radius: 0;
    background-color: var(--bc-group-surface); color: var(--bc-group-muted);
    font-size: 11px; font-weight: 500;
  }
  [data-bc-timeline-pos] > [data-bc-tool-content] {
    position: relative;
    padding: 4px 16px 4px 38px;
    background-color: var(--bc-group-glass);
    border-left: 1px solid var(--bc-group-border);
    border-right: 1px solid var(--bc-group-border);
  }
  [data-bc-timeline-pos] > [data-bc-tool-content] > * {
    margin-top: 2px !important;
    margin-bottom: 2px !important;
  }
  [data-bc-timeline-pos="first"] > [data-bc-tool-content],
  [data-bc-timeline-pos="single"] > [data-bc-tool-content] {
    padding-top: 12px;
  }
  [data-bc-timeline-pos="last"] > [data-bc-tool-content],
  [data-bc-timeline-pos="single"] > [data-bc-tool-content] {
    padding-bottom: 12px;
  }
  [data-bc-timeline-pos] > [data-bc-tool-content]::before {
    content: "";
    position: absolute;
    left: 21px;
    top: -2px;
    bottom: -2px;
    width: 2px;
    background-color: var(--bc-group-border);
    pointer-events: none;
  }
  [data-bc-timeline-pos="single"] > [data-bc-tool-content]::before {
    display: none;
  }
  [data-bc-timeline-pos="first"] > [data-bc-tool-content]::before {
    top: 26px;
  }
  [data-bc-timeline-pos="last"] > [data-bc-tool-content]::before {
    bottom: calc(100% - 20px);
  }
  [data-bc-timeline-pos] > [data-bc-tool-content]::after {
    content: "✓";
    position: absolute;
    left: 15px;
    top: 14px;
    width: 14px;
    height: 14px;
    border-radius: 999px;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 9px;
    font-weight: 700;
    line-height: 1;
    color: #ffffff;
    background-color: var(--bc-group-success);
    pointer-events: none;
  }
  [data-bc-timeline-pos="first"] > [data-bc-tool-content]::after,
  [data-bc-timeline-pos="single"] > [data-bc-tool-content]::after {
    top: 22px;
  }
  [data-bc-timeline-status="active"] > [data-bc-tool-content]::after {
    content: "";
    border: 2px solid var(--bc-group-accent);
    background-color: var(--bc-group-surface);
    box-shadow: 0 0 0 3px var(--bc-group-accent-bg, transparent);
    animation: bc-group-pulse 1.4s ease-in-out infinite;
  }
  [data-bc-timeline-status="failed"] > [data-bc-tool-content]::after {
    content: "×";
    font-size: 11px;
    background-color: var(--bc-group-danger);
    color: #ffffff;
  }
  @media (pointer: coarse) {
    .bc-group-header, [data-bc-tool-collapse] { min-height: 44px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bc-group-header, .bc-group-chevron, .bc-group-status::before, .bc-group-dots > span, .bc-mascot-layer {
      transition: none; animation: none;
    }
    .bc-group-dots > span, .bc-mascot-face-base { opacity: 1; transform: none; }
    .bc-mascot-face-half, .bc-mascot-face-closed { opacity: 0; transform: none; }
  }
`;

function applyAppearance(button: HTMLButtonElement, appearance: GroupAppearance) {
  const variables = {
    foreground: appearance.foreground,
    muted: appearance.muted,
    surface: appearance.surface,
    hover: appearance.surfaceHover,
    glass: appearance.glass,
    border: appearance.border,
    accent: appearance.accent,
    "accent-bg": appearance.accentBg,
    danger: appearance.danger,
    "danger-bg": appearance.dangerBg,
    font:
      appearance.font === "System"
        ? "-apple-system, BlinkMacSystemFont, sans-serif"
        : appearance.font,
    mono: appearance.fontMono,
    radius: `${appearance.radius}px`,
    "chip-radius": `${appearance.chipRadius}px`,
    shadow: appearance.shadow,
  };
  for (const [name, value] of Object.entries(variables)) {
    button.style.setProperty(`--bc-group-${name}`, value);
  }
  button.dataset.bcglow = appearance.isDark ? "dark" : "light";
}

function setText(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

function span(doc: Document, className: string, decorative = false) {
  const element = doc.createElement("span");
  element.className = className;
  if (decorative) element.setAttribute("aria-hidden", "true");
  return element;
}

export function createSummary(doc: Document, onClick: () => void) {
  const element = doc.createElement("button");
  element.type = "button";
  element.dataset.bcToolSummary = "";
  element.dataset.ompfrost = "true";
  element.addEventListener("click", onClick);
  const header = span(doc, "bc-group-header");
  const left = span(doc, "bc-group-left");
  const icon = span(doc, "bc-group-icon", true);
  icon.textContent = "✦";
  const titles = span(doc, "bc-group-titles");
  const title = span(doc, "bc-group-title");
  const titleText = span(doc, "bc-group-title-text");
  const titleDots = span(doc, "bc-group-dots", true);
  for (let i = 0; i < 3; i += 1) {
    const dot = doc.createElement("span");
    dot.textContent = ".";
    titleDots.append(dot);
  }
  title.append(titleText);
  const meta = span(doc, "bc-group-meta");
  const countBadge = span(doc, "bc-group-count");
  meta.append(countBadge);
  titles.append(title, meta);
  left.append(icon, titles);
  const right = span(doc, "bc-group-right");
  const statuses = span(doc, "bc-group-statuses");
  right.append(statuses, span(doc, "bc-group-chevron", true));
  header.append(left, right);
  element.append(header);
  let displayedHeadline = "";
  let displayedStatusKey = "";
  let visualStateInitialized = false;
  let visualStateTimer: number | undefined;

  const applyVisualState = (headline: string, state: GroupStatus[]) => {
    const formatStatus = ({ count: c, kind }: GroupStatus) =>
      kind === "thinking" ? "thinking" : `${c} ${kind}`;
    const statusKey = state.map(formatStatus).join(" · ");
    const statusChanged = statusKey !== displayedStatusKey;
    displayedHeadline = headline;
    displayedStatusKey = statusKey;
    visualStateInitialized = true;
    const { base, hasEllipsis } = splitTrailingEllipsis(headline);
    setText(titleText, base);
    if (hasEllipsis) {
      if (titleDots.parentElement !== title) title.append(titleDots);
    } else if (titleDots.parentElement === title) {
      titleDots.remove();
    }
    if (statusChanged) {
      statuses.replaceChildren(
        ...state.map((entry) => {
          const badge = span(doc, "bc-group-status");
          badge.dataset.status = entry.kind;
          badge.textContent = formatStatus(entry);
          return badge;
        }),
      );
    }
  };

  return {
    element,
    update(
      count: number,
      categories: string,
      state: GroupStatus[],
      open: boolean,
      appearance: GroupAppearance,
      unit = "tool calls",
      activeHeadline: string | null = null,
      actor?: string,
    ) {
      const formatStatus = ({ count: c, kind }: GroupStatus) =>
        kind === "thinking" ? "thinking" : `${c} ${kind}`;
      const isRunning = state.some(({ kind }) => kind === "running");
      const isThinking = !isRunning && state.some(({ kind }) => kind === "thinking");
      const isActive = isRunning || isThinking;
      const isGemini = isGeminiActor(actor);
      if (isGemini) {
        const nextMascot = isActive ? "gemini" : "gemini-idle";
        if (icon.dataset.mascot !== nextMascot) {
          icon.dataset.mascot = nextMascot;
          if (isActive) {
            icon.style.backgroundImage = "";
            const openFace = span(doc, "bc-mascot-layer bc-mascot-face-base", true);
            openFace.style.backgroundImage = `url("${GEMINI_BLINK_OPEN_URI}")`;
            const halfFace = span(doc, "bc-mascot-layer bc-mascot-face-half", true);
            halfFace.style.backgroundImage = `url("${GEMINI_BLINK_HALF_URI}")`;
            const closedFace = span(doc, "bc-mascot-layer bc-mascot-face-closed", true);
            closedFace.style.backgroundImage = `url("${GEMINI_BLINK_CLOSED_URI}")`;
            icon.replaceChildren(openFace, halfFace, closedFace);
          } else {
            icon.replaceChildren();
            icon.style.backgroundImage = `url("${GEMINI_IDLE_STAR_URI}")`;
          }
        }
      } else if (icon.dataset.mascot) {
        delete icon.dataset.mascot;
        icon.style.backgroundImage = "";
        icon.replaceChildren();
        icon.textContent = "✦";
      }
      const headline =
        activeHeadline ?? (isRunning ? "Working…" : isThinking ? "Thinking…" : "Activity summary");
      const countLabel = `${count} ${unit}`;
      const statusLabel = state.map(formatStatus).join(" · ");
      const displayedLabel = displayedHeadline || headline;
      element.dataset.active = isActive ? "true" : "false";
      element.setAttribute(
        "aria-label",
        `${displayedLabel} · ${countLabel} · ${categories}${statusLabel ? ` · ${statusLabel}` : ""}`,
      );
      element.setAttribute("aria-expanded", String(open));
      setText(countBadge, countLabel);
      if (visualStateTimer !== undefined) {
        doc.defaultView?.clearTimeout(visualStateTimer);
        visualStateTimer = undefined;
      }
      if (!visualStateInitialized) {
        applyVisualState(headline, state);
      } else if (
        (!/(?:…|\.\.\.)$/.test(displayedHeadline) && /(?:…|\.\.\.)$/.test(headline)) ||
        (displayedStatusKey.includes("thinking") && statusLabel.includes("running"))
      ) {
        // Surface the start of real work immediately. Debouncing only the
        // return to a passive label avoids a stale "Thinking" indicator.
        applyVisualState(headline, state);
      } else if (!isActive && state.length === 0) {
        // A group that is no longer the live tail has finished its turn. Clear
        // its transient badge immediately instead of leaving stale status text.
        applyVisualState(headline, state);
      } else if (headline !== displayedHeadline || statusLabel !== displayedStatusKey) {
        // Tool and reasoning events can alternate several times within one second.
        // Keep the summary readable while still reflecting a stable latest state.
        visualStateTimer = doc.defaultView?.setTimeout(() => {
          visualStateTimer = undefined;
          applyVisualState(headline, state);
        }, 650);
      }
      applyAppearance(element, appearance);
    },
    dispose() {
      if (visualStateTimer !== undefined) {
        doc.defaultView?.clearTimeout(visualStateTimer);
        visualStateTimer = undefined;
      }
    },
  };
}

export function createCollapse(doc: Document, onClick: () => void) {
  const element = doc.createElement("button");
  element.type = "button";
  element.dataset.bcToolCollapse = "";
  element.addEventListener("click", onClick);
  const label = span(doc, "bc-group-collapse-label");
  element.append(span(doc, "bc-group-chevron", true), label);
  return {
    element,
    update(count: number, appearance: GroupAppearance, unit = "tool calls") {
      setText(label, `Collapse ${count} ${unit}`);
      applyAppearance(element, appearance);
    },
  };
}
