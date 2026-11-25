export interface GroupAppearance {
  foreground: string;
  muted: string;
  surface: string;
  surfaceHover: string;
  glass: string;
  border: string;
  accent: string;
  accentBg: string;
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
  [data-bc-tool-summary]:hover .bc-group-header,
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
  .bc-group-titles {
    display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1;
  }
  .bc-group-title {
    font-size: 13px; font-weight: 600; line-height: 18px;
    color: var(--bc-group-foreground); white-space: normal;
    overflow-wrap: anywhere;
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
  [data-bc-tool-collapse] {
    display: flex; align-items: center; justify-content: center; gap: 6px;
    min-height: 32px; padding: 6px 10px; margin-top: 8px; border-color: transparent;
    background-color: var(--bc-group-surface); color: var(--bc-group-muted);
    font-size: 11px; font-weight: 500;
  }
  @media (pointer: coarse) {
    .bc-group-header, [data-bc-tool-collapse] { min-height: 44px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bc-group-header, .bc-group-chevron, .bc-group-status::before { transition: none; animation: none; }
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
    setText(title, headline);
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
    ) {
      const formatStatus = ({ count: c, kind }: GroupStatus) =>
        kind === "thinking" ? "thinking" : `${c} ${kind}`;
      const isRunning = state.some(({ kind }) => kind === "running");
      const isThinking = !isRunning && state.some(({ kind }) => kind === "thinking");
      const isActive = isRunning || isThinking;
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
        (!displayedHeadline.endsWith("…") && headline.endsWith("…")) ||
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
