import type { PluginTheme } from "@getpaseo/plugin";
import type { PresentKind } from "../shared/present-contracts.ts";

export interface KindTone {
  fg: string;
  bg: string;
  border: string;
  label: string;
}

export interface PresentTokens {
  isDark: boolean;
  cardBg: string;
  headerBg: string;
  bodyBg: string;
  codeBg: string;
  border: string;
  divider: string;
  hoverBg: string;
  fg: string;
  fgMuted: string;
  fgSubtle: string;
  accent: string;
  starBlue: string;
  starBlueBg: string;
  starBlueBorder: string;
  starLavender: string;
  starEmerald: string;
  starAmber: string;
  starRose: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  success: string;
  shadow: string;
  insetHighlight: string;
  fontUi: string;
  fontMono: string;
  tones: Record<PresentKind, KindTone>;
}

function parseRgb(color: string): [number, number, number] | null {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1]!;
    if (raw.length === 3) {
      return [
        parseInt(raw[0]! + raw[0]!, 16),
        parseInt(raw[1]! + raw[1]!, 16),
        parseInt(raw[2]! + raw[2]!, 16),
      ];
    }
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgb = color.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function isDarkColor(color: string): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return true;
  const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return lum < 0.5;
}

export function buildPresentTokens(colors: PluginTheme["colors"]): PresentTokens {
  const isDark = isDarkColor(colors.surface0 || colors.surface1);

  const tones: Record<PresentKind, KindTone> = isDark
    ? {
        table: {
          fg: "#7dd3fc",
          bg: "rgba(56, 189, 248, 0.12)",
          border: "rgba(56, 189, 248, 0.24)",
          label: "Table",
        },
        markdown: {
          fg: "#c4b5fd",
          bg: "rgba(167, 139, 250, 0.12)",
          border: "rgba(167, 139, 250, 0.24)",
          label: "Markdown",
        },
        image: {
          fg: "#6ee7b7",
          bg: "rgba(52, 211, 153, 0.12)",
          border: "rgba(52, 211, 153, 0.24)",
          label: "Image",
        },
        html: {
          fg: "#fcd34d",
          bg: "rgba(251, 191, 36, 0.12)",
          border: "rgba(251, 191, 36, 0.24)",
          label: "HTML",
        },
        file: {
          fg: colors.foregroundMuted,
          bg: "rgba(255, 255, 255, 0.06)",
          border: "rgba(255, 255, 255, 0.12)",
          label: "File",
        },
        link: {
          fg: "#f0abfc",
          bg: "rgba(232, 121, 249, 0.12)",
          border: "rgba(232, 121, 249, 0.24)",
          label: "Link",
        },
      }
    : {
        table: {
          fg: "#0369a1",
          bg: "rgba(2, 132, 199, 0.09)",
          border: "rgba(2, 132, 199, 0.22)",
          label: "Table",
        },
        markdown: {
          fg: "#6d28d9",
          bg: "rgba(124, 58, 237, 0.09)",
          border: "rgba(124, 58, 237, 0.22)",
          label: "Markdown",
        },
        image: {
          fg: "#047857",
          bg: "rgba(5, 150, 105, 0.09)",
          border: "rgba(5, 150, 105, 0.22)",
          label: "Image",
        },
        html: {
          fg: "#b45309",
          bg: "rgba(217, 119, 6, 0.09)",
          border: "rgba(217, 119, 6, 0.22)",
          label: "HTML",
        },
        file: {
          fg: colors.foregroundMuted,
          bg: "rgba(15, 23, 42, 0.05)",
          border: "rgba(15, 23, 42, 0.12)",
          label: "File",
        },
        link: {
          fg: "#a21caf",
          bg: "rgba(192, 38, 211, 0.09)",
          border: "rgba(192, 38, 211, 0.22)",
          label: "Link",
        },
      };

  return {
    isDark,
    cardBg: colors.surface1,
    headerBg: isDark ? "rgba(255, 255, 255, 0.024)" : "rgba(36, 28, 58, 0.025)",
    bodyBg: colors.surface0,
    codeBg: isDark ? "rgba(0, 0, 0, 0.26)" : "rgba(15, 23, 42, 0.035)",
    border: isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(36, 28, 58, 0.11)",
    divider: isDark ? "rgba(255, 255, 255, 0.065)" : "rgba(36, 28, 58, 0.075)",
    hoverBg: isDark ? "rgba(255, 255, 255, 0.065)" : "rgba(36, 28, 58, 0.055)",
    fg: colors.foreground,
    fgMuted: colors.foregroundMuted,
    fgSubtle: isDark ? "rgba(255, 255, 255, 0.42)" : "rgba(15, 23, 42, 0.46)",
    accent: isDark ? "#b89cff" : "#7c3aed",
    starBlue: isDark ? "#e0d4ff" : "#5b21b6",
    starBlueBg: isDark ? "rgba(167, 139, 250, 0.10)" : "rgba(124, 58, 237, 0.07)",
    starBlueBorder: isDark ? "rgba(167, 139, 250, 0.20)" : "rgba(124, 58, 237, 0.18)",
    starLavender: isDark ? "#c4b5fd" : "#6d28d9",
    starEmerald: isDark ? "#8fd4a4" : "#047857",
    starAmber: isDark ? "#e8be7d" : "#b45309",
    starRose: isDark ? "#e8a2ad" : "#be123c",
    danger: colors.statusDanger,
    dangerBg: isDark ? "rgba(239, 68, 68, 0.10)" : "rgba(220, 38, 38, 0.07)",
    dangerBorder: isDark ? "rgba(239, 68, 68, 0.28)" : "rgba(220, 38, 38, 0.24)",
    success: colors.statusSuccess,
    shadow: isDark
      ? "0 2px 10px rgba(0, 0, 0, 0.26), 0 1px 2px rgba(0, 0, 0, 0.20)"
      : "0 2px 10px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.04)",
    insetHighlight: isDark
      ? "inset 0 1px 0 rgba(255, 255, 255, 0.05)"
      : "inset 0 1px 0 rgba(255, 255, 255, 0.75)",
    fontUi:
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif',
    fontMono:
      'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
    tones,
  };
}

const STYLE_ELEMENT_ID = "paseo-present-lumen-styles";

const PRESENT_CSS = `
.pp-card {
  position: relative;
  border-radius: 12px;
  border: 1px solid var(--pp-border);
  background: var(--pp-card-bg);
  box-shadow: var(--pp-shadow), var(--pp-inset);
  overflow: hidden;
  font-family: var(--pp-font-ui);
  color: var(--pp-fg);
  margin: 4px 0;
  transition: border-color 140ms ease;
  user-select: text;
  -webkit-user-select: text;
}

.pp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  background: var(--pp-header-bg);
  border-bottom: 1px solid var(--pp-divider);
}

.pp-header.is-collapsed {
  border-bottom-color: transparent;
}

.pp-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.pp-icon-badge {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border: 1px solid var(--pp-tone-border);
  background: var(--pp-tone-bg);
  color: var(--pp-tone-fg);
}

.pp-title-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.pp-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.pp-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--pp-fg);
  letter-spacing: -0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.pp-meta-pill {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
  color: var(--pp-fg-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pp-caption {
  font-size: 12px;
  line-height: 1.4;
  color: var(--pp-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pp-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.pp-ghost-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--pp-fg-muted);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  padding: 6px 8px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.pp-ghost-btn:hover {
  background: var(--pp-hover-bg);
  color: var(--pp-fg);
}

.pp-ghost-btn:focus-visible {
  outline: 2px solid var(--pp-accent);
  outline-offset: -1px;
}

.pp-ghost-btn.is-active {
  color: var(--pp-success);
}

.pp-icon-btn {
  padding: 6px;
}

.pp-chevron {
  transition: transform 160ms ease;
}

.pp-chevron.is-collapsed {
  transform: rotate(-90deg);
}

/* Body containers */
.pp-body {
  position: relative;
}

.pp-md-scroll-wrap {
  position: relative;
}

.pp-md-scroll {
  padding: 16px 20px;
  overflow-y: auto;
  overflow-x: hidden;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--pp-fg);
}

.pp-md-scroll.is-clamped {
  max-height: 460px;
}

.pp-md-fade {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 48px;
  background: linear-gradient(to bottom, transparent, var(--pp-card-bg) 88%);
  pointer-events: none;
}

.pp-expand-bar {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 7px 14px;
  border-top: 1px solid var(--pp-divider);
  background: var(--pp-header-bg);
}

.pp-expand-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--pp-fg-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background-color 120ms ease, color 120ms ease;
}

.pp-expand-btn:hover {
  background: var(--pp-hover-bg);
  color: var(--pp-fg);
}

/* Editorial Markdown typography */
.pp-md > :first-child {
  margin-top: 0 !important;
}

.pp-md > :last-child {
  margin-bottom: 0 !important;
}

.pp-md .pp-h1 {
  font-size: 20px;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.02em;
  margin: 24px 0 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--pp-accent) 32%, transparent);
  color: var(--pp-fg);
}

.pp-md .pp-h2 {
  font-size: 16.5px;
  font-weight: 650;
  line-height: 1.35;
  letter-spacing: -0.015em;
  margin: 22px 0 10px;
  padding-left: 10px;
  border-left: 3px solid var(--pp-accent);
  color: var(--pp-fg);
}

.pp-md .pp-h3 {
  font-size: 15.5px;
  font-weight: 650;
  line-height: 1.35;
  letter-spacing: -0.01em;
  margin: 22px 0 8px;
  color: var(--pp-fg);
}

.pp-md .pp-h4 {
  font-size: 13.5px;
  font-weight: 650;
  line-height: 1.4;
  margin: 16px 0 6px;
  color: var(--pp-fg);
}

.pp-md :is(.pp-h1, .pp-h2, .pp-h3, .pp-h4) .pp-inline-code {
  font-size: 0.86em;
  vertical-align: 0.04em;
}

.pp-md .pp-p {
  margin: 0 0 10px;
  color: var(--pp-fg);
}

.pp-md strong {
  font-weight: 600;
  color: var(--pp-fg);
}

.pp-md em {
  color: var(--pp-fg-muted);
}

.pp-md .pp-link {
  color: var(--pp-accent);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--pp-accent) 42%, transparent);
  transition: border-color 120ms ease, color 120ms ease;
}

.pp-md .pp-link:hover {
  border-bottom-color: var(--pp-accent);
}

.pp-md .pp-md-img {
  display: block;
  max-width: 100%;
  max-height: 440px;
  object-fit: contain;
  border-radius: 8px;
  border: 1px solid var(--pp-border);
  background: var(--pp-code-bg);
  margin: 10px auto;
}

.pp-md .pp-md-img-skeleton {
  display: block;
  width: 240px;
  height: 120px;
  border-radius: 8px;
  border: 1px solid var(--pp-border);
  background: var(--pp-code-bg);
  margin: 10px auto;
  animation: pp-pulse 1.4s ease-in-out infinite;
}

.pp-md .pp-md-img-fallback {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  margin: 4px 0;
  border-radius: 7px;
  border: 1px solid var(--pp-border);
  background: var(--pp-code-bg);
  color: var(--pp-fg-muted);
  font-size: 12px;
  text-decoration: none;
}

.pp-md .pp-md-img-fallback:hover {
  background: var(--pp-hover-bg);
  color: var(--pp-fg);
}

.pp-md .pp-md-img-path {
  font-family: var(--pp-font-mono);
  font-size: 11px;
  opacity: 0.75;
}

.pp-md .pp-inline-code {
  font-family: var(--pp-font-mono);
  font-size: 11.5px;
  line-height: 1.25;
  padding: 0.5px 5px;
  margin: 0;
  border-radius: 4.5px;
  background: var(--pp-star-blue-bg);
  border: 1px solid var(--pp-star-blue-border);
  color: var(--pp-star-blue);
  white-space: nowrap;
  display: inline-block;
  vertical-align: baseline;
}

.pp-md .pp-ul,
.pp-md .pp-ol {
  margin: 0 0 12px;
  padding-left: 0;
  list-style: none;
}

.pp-md .pp-ol {
  counter-reset: pp-ol 0;
}

.pp-md .pp-ul .pp-ul,
.pp-md .pp-ul .pp-ol,
.pp-md .pp-ol .pp-ul,
.pp-md .pp-ol .pp-ol {
  margin: 4px 0 2px;
}

.pp-md .pp-ul > li,
.pp-md .pp-ol > li {
  position: relative;
  margin: 5px 0;
  padding-left: 22px;
}

.pp-md .pp-ul > li:not(.pp-task-item)::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 0.68em;
  width: 4.5px;
  height: 4.5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--pp-accent) 78%, transparent);
}

.pp-md .pp-ol > li {
  counter-increment: pp-ol;
}

.pp-md .pp-ol > li::before {
  content: counter(pp-ol) ".";
  position: absolute;
  left: 2px;
  top: 0;
  width: 18px;
  text-align: left;
  color: color-mix(in srgb, var(--pp-accent) 78%, transparent);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.pp-md li.pp-task-item {
  list-style: none;
  padding-left: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.pp-md .pp-task-box {
  width: 15px;
  height: 15px;
  margin-top: 3px;
  border-radius: 4px;
  border: 1px solid var(--pp-border);
  background: var(--pp-code-bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
  color: transparent;
}

.pp-md .pp-task-box.is-checked {
  border-color: color-mix(in srgb, var(--pp-star-emerald) 45%, transparent);
  background: color-mix(in srgb, var(--pp-star-emerald) 16%, transparent);
  color: var(--pp-star-emerald);
}

.pp-md .pp-quote {
  margin: 10px 0;
  padding: 7px 14px;
  border-left: 3px solid var(--pp-star-lavender);
  background: color-mix(in srgb, var(--pp-star-lavender) 7%, transparent);
  border-radius: 0 8px 8px 0;
  color: var(--pp-fg-muted);
}

/* Syntax tokens inside fenced code blocks */
.pp-tok-kw { color: var(--pp-star-lavender); font-weight: 500; }
.pp-tok-str { color: var(--pp-star-emerald); }
.pp-tok-num { color: var(--pp-star-amber); }
.pp-tok-cmt { color: var(--pp-fg-subtle); font-style: italic; }
.pp-tok-fn { color: var(--pp-star-blue); }
.pp-tok-key { color: var(--pp-star-blue); }

.pp-md .pp-hr {
  border: none;
  border-top: 1px solid var(--pp-divider);
  margin: 14px 0;
}

.pp-md .pp-codeblock {
  margin: 10px 0;
  border-radius: 9px;
  border: 1px solid var(--pp-divider);
  background: var(--pp-code-bg);
  overflow: hidden;
}

.pp-md .pp-codebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
  border-bottom: 1px solid var(--pp-divider);
  background: var(--pp-header-bg);
}

.pp-md .pp-codelang {
  font-family: var(--pp-font-mono);
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--pp-fg-muted);
}

.pp-md .pp-codecopy {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--pp-fg-muted);
  font-family: var(--pp-font-ui);
  font-size: 11px;
  font-weight: 500;
  padding: 2px 6px;
  border-radius: 5px;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.pp-md .pp-codecopy:hover {
  background: var(--pp-hover-bg);
  color: var(--pp-fg);
}

.pp-md .pp-codepre {
  margin: 0;
  padding: 11px 14px;
  overflow-x: auto;
  font-family: var(--pp-font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--pp-fg);
}

/* LaTeX math (KaTeX MathML output) */
.pp-md .pp-math-block {
  margin: 10px 0 12px;
  padding: 12px 16px;
  border-radius: 9px;
  border: 1px solid var(--pp-divider);
  background: var(--pp-code-bg);
  color: var(--pp-fg);
  font-size: 15px;
  line-height: 1.55;
  text-align: center;
  overflow-x: auto;
}

.pp-md .pp-math-inline {
  display: inline-block;
  vertical-align: baseline;
  color: var(--pp-fg);
  padding: 0 1px;
}

/* Embedded GFM table inside Markdown */
.pp-md .pp-md-table-wrap {
  margin: 12px 0;
  border-radius: 9px;
  border: 1px solid var(--pp-divider);
  overflow-x: auto;
  background: var(--pp-code-bg);
}

.pp-md .pp-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  line-height: 1.8;
}

.pp-md .pp-md-table th {
  text-align: left;
  padding: 9px 13px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-fg-muted);
  background: var(--pp-header-bg);
  border-bottom: 1px solid var(--pp-divider);
  white-space: nowrap;
}

.pp-md .pp-md-table td {
  padding: 10px 13px;
  border-bottom: 1px solid var(--pp-divider);
  vertical-align: top;
  color: var(--pp-fg);
  overflow-wrap: break-word;
  word-break: normal;
}

.pp-md .pp-md-table td:first-child {
  white-space: nowrap;
}

.pp-md .pp-md-table tbody tr:last-child td {
  border-bottom: none;
}

.pp-md .pp-md-table tbody tr:hover {
  background: var(--pp-hover-bg);
}

.pp-md .pp-md-table .pp-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pp-md .pp-md-table .pp-center {
  text-align: center;
}

/* Interactive Data Table (kind === "table") */
.pp-table-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--pp-divider);
  background: var(--pp-header-bg);
  flex-wrap: wrap;
}

.pp-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 160px;
  max-width: 280px;
}

.pp-search-icon {
  position: absolute;
  left: 9px;
  color: var(--pp-fg-subtle);
  pointer-events: none;
  display: flex;
}

.pp-search-input {
  width: 100%;
  height: 28px;
  padding: 0 26px 0 28px;
  border-radius: 7px;
  border: 1px solid var(--pp-border);
  background: var(--pp-code-bg);
  color: var(--pp-fg);
  font-family: inherit;
  font-size: 12px;
  outline: none;
  transition: border-color 120ms ease;
}

.pp-search-input:focus {
  border-color: var(--pp-tone-border);
}

.pp-search-clear {
  position: absolute;
  right: 5px;
  border: none;
  background: transparent;
  color: var(--pp-fg-muted);
  cursor: pointer;
  padding: 2px 4px;
  font-size: 12px;
  line-height: 1;
  border-radius: 4px;
}

.pp-search-clear:hover {
  color: var(--pp-fg);
}

.pp-table-scroll {
  overflow-x: auto;
  overflow-y: auto;
  max-height: 440px;
}

.pp-data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  line-height: 1.45;
}

.pp-data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  text-align: left;
  padding: 9px 14px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-fg-muted);
  background: var(--pp-card-bg);
  border-bottom: 1px solid var(--pp-border);
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: color 120ms ease;
}

.pp-data-table th:hover,
.pp-data-table th.is-sorted {
  color: var(--pp-fg);
}

.pp-data-table td {
  padding: 8px 14px;
  border-bottom: 1px solid var(--pp-divider);
  color: var(--pp-fg);
  vertical-align: top;
  max-width: 360px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.pp-data-table tbody tr:last-child td {
  border-bottom: none;
}

.pp-data-table tbody tr:hover {
  background: var(--pp-hover-bg);
}

.pp-data-table .pp-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pp-table-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--pp-divider);
  background: var(--pp-header-bg);
  font-size: 11.5px;
  color: var(--pp-fg-muted);
  font-variant-numeric: tabular-nums;
}

/* Alert & Skeleton */
.pp-alert {
  margin: 12px 14px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--pp-danger-border);
  border-left: 3px solid var(--pp-danger);
  background: var(--pp-danger-bg);
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--pp-danger);
}

.pp-skeleton {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pp-skel-line {
  height: 11px;
  border-radius: 6px;
  background: var(--pp-hover-bg);
  animation: pp-pulse 1.4s ease-in-out infinite;
}

@keyframes pp-pulse {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 0.9; }
}

/* Image & HTML */
.pp-image-stage {
  padding: 16px;
  background: var(--pp-code-bg);
  display: flex;
  justify-content: center;
  align-items: center;
  overflow: auto;
}

.pp-image-stage img {
  display: block;
  border-radius: 8px;
  border: 1px solid var(--pp-divider);
  box-shadow: var(--pp-shadow);
  cursor: zoom-in;
  transition: transform 160ms ease;
}

.pp-image-stage img.is-zoomed {
  cursor: zoom-out;
}

.pp-html-frame {
  width: 100%;
  height: 460px;
  border: none;
  display: block;
  background: #ffffff;
}

.pp-raw-pre {
  margin: 0;
  padding: 14px 18px;
  overflow: auto;
  max-height: 440px;
  font-family: var(--pp-font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--pp-fg);
  background: var(--pp-code-bg);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* Fullscreen / Large View Modal (below .lumen-sel-pill z-index 9600 & /btw overlay) */
.pp-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9500;
  background: rgba(6, 8, 14, 0.72);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  font-family: var(--pp-font-ui);
  color: var(--pp-fg);
}

.pp-modal-sheet {
  width: min(1280px, 94vw);
  height: min(90vh, 960px);
  border-radius: 14px;
  border: 1px solid var(--pp-border);
  background: var(--pp-card-bg);
  box-shadow: 0 24px 72px rgba(0, 0, 0, 0.55), var(--pp-inset);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pp-modal-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pp-modal-body .pp-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.pp-modal-body .pp-md-scroll-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.pp-modal-body .pp-md-scroll {
  flex: 1;
  max-height: none;
  padding: 24px 32px;
}

.pp-modal-body .pp-table-scroll {
  flex: 1;
  max-height: none;
}

.pp-modal-body .pp-html-frame {
  flex: 1;
  height: 100%;
}

.pp-modal-body .pp-raw-pre {
  flex: 1;
  max-height: none;
}

.pp-modal-body .pp-image-stage {
  flex: 1;
  min-height: 0;
}

/* Borderless Editorial Assistant Message (no card chrome, hover-only expand for rich content) */
.pp-prose-wrap {
  position: relative;
  font-family: var(--pp-font-ui);
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--pp-fg);
  user-select: text;
  -webkit-user-select: text;
}

.pp-md,
.pp-data-table td,
.pp-raw-pre {
  user-select: text;
  -webkit-user-select: text;
}

.pp-prose-actions {
  position: absolute;
  top: -2px;
  right: 0;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--pp-card-bg);
  border: 1px solid var(--pp-border);
  box-shadow: var(--pp-shadow);
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms ease;
  z-index: 2;
}

.pp-prose-wrap:hover .pp-prose-actions,
.pp-prose-wrap:focus-within .pp-prose-actions {
  opacity: 1;
  pointer-events: auto;
}
`;

export function ensurePresentStyles(): void {
  if (typeof document === "undefined") return;
  const existing = document.getElementById(STYLE_ELEMENT_ID);
  if (existing) {
    if (existing.textContent !== PRESENT_CSS) {
      existing.textContent = PRESENT_CSS;
    }
    return;
  }
  const style = document.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = PRESENT_CSS;
  document.head.appendChild(style);
}
