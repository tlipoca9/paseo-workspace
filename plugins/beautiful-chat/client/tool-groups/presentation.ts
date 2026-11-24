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
  kind: "running" | "failed" | "canceled";
  count: number;
}

export const groupStyles = `
  [data-bc-tool-summary], [data-bc-tool-collapse] {
    appearance: none; box-sizing: border-box; width: 100%; cursor: pointer;
    color: var(--bc-group-foreground); font-family: var(--bc-group-font);
    text-align: left; line-height: 16px; margin: 4px 0;
    border: 1px solid var(--bc-group-border); border-radius: var(--bc-group-radius);
    background-color: var(--bc-group-glass); padding: 0;
  }
  [data-bc-tool-summary] { container-type: inline-size; box-shadow: var(--bc-group-shadow); }
  .bc-group-header {
    display: grid; grid-template-columns: 13px auto minmax(0, 1fr) auto 16px;
    align-items: center; gap: 8px; padding: 6px 10px;
    background-color: var(--bc-group-surface); border-radius: inherit;
    transition: background-color 150ms ease;
  }
  [data-bc-tool-summary]:hover .bc-group-header,
  [data-bc-tool-collapse]:hover { background-color: var(--bc-group-hover); }
  .bc-group-icon {
    font: 400 11px/13px var(--bc-group-mono); color: var(--bc-group-accent);
    width: 13px; text-align: center;
  }
  .bc-group-title { font-size: 12px; font-weight: 600; white-space: nowrap; }
  .bc-group-details {
    font-size: 11px; font-weight: 400; color: var(--bc-group-muted);
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .bc-group-statuses { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .bc-group-status {
    font-size: 10px; font-weight: 600; line-height: 16px; white-space: nowrap;
    padding: 0 6px; border-radius: var(--bc-group-chip-radius);
    color: var(--bc-group-muted); background-color: var(--bc-group-hover);
  }
  .bc-group-status[data-status="running"] {
    color: var(--bc-group-accent); background-color: var(--bc-group-accent-bg);
  }
  .bc-group-status[data-status="failed"] {
    color: var(--bc-group-danger); background-color: var(--bc-group-danger-bg);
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
  @container (max-width: 480px) {
    .bc-group-header { grid-template-columns: 13px 1fr auto 16px; column-gap: 8px; row-gap: 4px; }
    .bc-group-details { grid-column: 2 / -1; grid-row: 2; }
    .bc-group-statuses { grid-column: 3; grid-row: 1; justify-content: end; }
    .bc-group-header > .bc-group-chevron { grid-column: 4; grid-row: 1; }
  }
  @media (pointer: coarse) {
    .bc-group-header, [data-bc-tool-collapse] { min-height: 44px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bc-group-header, .bc-group-chevron { transition: none; }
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
  const icon = span(doc, "bc-group-icon", true);
  icon.textContent = ">_";
  const title = span(doc, "bc-group-title");
  const details = span(doc, "bc-group-details");
  const statuses = span(doc, "bc-group-statuses");
  header.append(icon, title, details, statuses, span(doc, "bc-group-chevron", true));
  element.append(header);
  let statusKey = "";
  return {
    element,
    update(
      count: number,
      categories: string,
      state: GroupStatus[],
      open: boolean,
      appearance: GroupAppearance,
      unit = "tool calls",
    ) {
      const label = `${count} ${unit}`;
      const statusLabel = state.map(({ count, kind }) => `${count} ${kind}`).join(" · ");
      element.setAttribute(
        "aria-label",
        `${label} · ${categories}${statusLabel ? ` · ${statusLabel}` : ""}`,
      );
      element.setAttribute("aria-expanded", String(open));
      setText(title, label);
      setText(details, categories);
      details.title = categories;
      if (statusLabel !== statusKey) {
        statusKey = statusLabel;
        statuses.replaceChildren(
          ...state.map(({ count, kind }) => {
            const badge = span(doc, "bc-group-status");
            badge.dataset.status = kind;
            badge.textContent = `${count} ${kind}`;
            return badge;
          }),
        );
      }
      applyAppearance(element, appearance);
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
