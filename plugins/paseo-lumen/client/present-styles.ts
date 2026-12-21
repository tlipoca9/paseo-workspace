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

function withAlpha(color: string, alpha: number, fallback: string): string {
  const rgb = parseRgb(color);
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function makeKindTone(fg: string, label: string, isDark: boolean): KindTone {
  return {
    fg,
    bg: withAlpha(fg, isDark ? 0.13 : 0.09, "transparent"),
    border: withAlpha(fg, isDark ? 0.26 : 0.2, "transparent"),
    label,
  };
}

export function buildPresentTokens(theme: PluginTheme): PresentTokens {
  const { colors } = theme;
  const isDark = theme.appearance === "dark";
  const accentText = colors.accentText || colors.accent;
  const statusInfo = colors.statusInfo || accentText;
  const fgSubtle =
    colors.foregroundSubtle ||
    withAlpha(colors.foregroundMuted, isDark ? 0.72 : 0.76, colors.foregroundMuted);

  const tones: Record<PresentKind, KindTone> = {
    table: makeKindTone(statusInfo, "Table", isDark),
    markdown: makeKindTone(accentText, "Markdown", isDark),
    image: makeKindTone(colors.statusSuccess, "Image", isDark),
    html: makeKindTone(colors.statusWarning, "HTML", isDark),
    file: {
      fg: colors.foregroundMuted,
      bg: colors.surface2,
      border: colors.border,
      label: "File",
    },
    link: makeKindTone(colors.accent, "Link", isDark),
  };

  return {
    isDark,
    cardBg: colors.surface1,
    headerBg: colors.surface2,
    bodyBg: colors.surface0,
    codeBg: colors.surfaceCode || colors.surface0,
    border: colors.border,
    divider: withAlpha(colors.border, isDark ? 0.72 : 0.78, colors.border),
    hoverBg: colors.surface2,
    fg: colors.foreground,
    fgMuted: colors.foregroundMuted,
    fgSubtle,
    accent: colors.accent,
    starBlue: statusInfo,
    starBlueBg: colors.statusInfoTint || withAlpha(statusInfo, isDark ? 0.14 : 0.09, "transparent"),
    starBlueBorder: withAlpha(statusInfo, isDark ? 0.26 : 0.2, colors.border),
    starLavender: accentText,
    starEmerald: colors.statusSuccess,
    starAmber: colors.statusWarning,
    starRose: colors.statusDanger,
    danger: colors.statusDanger,
    dangerBg:
      colors.statusDangerTint ||
      withAlpha(colors.statusDanger, isDark ? 0.14 : 0.09, "transparent"),
    dangerBorder: withAlpha(colors.statusDanger, isDark ? 0.3 : 0.24, colors.statusDanger),
    success: colors.statusSuccess,
    shadow: isDark
      ? "0 2px 10px rgba(0, 0, 0, 0.24), 0 1px 2px rgba(0, 0, 0, 0.18)"
      : "0 2px 10px rgba(33, 31, 28, 0.06), 0 1px 2px rgba(33, 31, 28, 0.04)",
    insetHighlight: isDark
      ? "inset 0 1px 0 rgba(255, 255, 255, 0.04)"
      : "inset 0 1px 0 rgba(255, 255, 255, 0.72)",
    fontUi:
      theme.fontFamily?.ui ||
      'var(--paseo-ui-font, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif)',
    fontMono:
      theme.fontFamily?.mono ||
      'var(--paseo-mono-font, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace)',
    tones,
  };
}

const STYLE_ELEMENT_ID = "paseo-present-lumen-styles";

export const PRESENT_CSS = `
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
  margin-top: 0;
}

.pp-md > :last-child {
  margin-bottom: 0;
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
  overflow-wrap: anywhere;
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
  line-height: 1.45;
  padding: 1px 5px;
  margin: 0;
  border-radius: 4.5px;
  background: var(--pp-star-blue-bg);
  border: 1px solid var(--pp-star-blue-border);
  color: var(--pp-star-blue);
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: normal;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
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
  min-width: 0;
  overflow-wrap: break-word;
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

/* Mermaid & Archify Diagram Blocks (unified with Paseo native ZoomableViewport toolbar) */
.pp-md .pp-mermaid-card {
  position: relative;
  margin: 12px 0;
  border-radius: 10px;
  border: 1px solid var(--pp-divider);
  background: #ffffff;
  overflow: hidden;
}

.pp-md .pp-mermaid-card.is-source {
  background: var(--pp-code-bg);
}

.pp-md .pp-mermaid-card.is-native {
  background: var(--pp-code-bg);
}

.pp-diagram-toolbar {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms ease;
}

.pp-md .pp-mermaid-card:hover .pp-diagram-toolbar,
.pp-md .pp-mermaid-card:focus-within .pp-diagram-toolbar,
.pp-mermaid-zoom-sheet .pp-diagram-toolbar {
  opacity: 1;
  pointer-events: auto;
}

.pp-diagram-icon-btn {
  appearance: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.92);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  color: #475569;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.pp-diagram-icon-btn:hover:not(:disabled) {
  background: #eef2f6;
  border-color: rgba(15, 23, 42, 0.14);
  color: #0f172a;
}

.pp-diagram-icon-btn:focus-visible {
  outline: 2px solid var(--pp-accent);
  outline-offset: -2px;
}

.pp-diagram-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.pp-md .pp-mermaid-card.is-source .pp-diagram-icon-btn {
  background: var(--pp-header-bg);
  border-color: var(--pp-border);
  color: var(--pp-fg-muted);
  box-shadow: none;
}

.pp-md .pp-mermaid-card.is-source .pp-diagram-icon-btn:hover:not(:disabled) {
  background: var(--pp-hover-bg);
  color: var(--pp-fg);
}

.pp-mermaid-inline-viewport {
  overflow: auto;
  max-height: 520px;
  display: flex;
  background: #ffffff;
}

.pp-mermaid-inline-viewport.is-zoomed {
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}

.pp-mermaid-inline-viewport.is-dragging {
  cursor: grabbing;
}

.pp-mermaid-inline-viewport .pp-archify-stage,
.pp-mermaid-inline-viewport .pp-archify-chart {
  width: 100%;
}

.pp-mermaid-inline-canvas {
  margin: auto;
  flex-shrink: 0;
  padding: 20px 22px;
  box-sizing: content-box;
}

.pp-mermaid-inline-canvas .pp-archify-stage,
.pp-mermaid-inline-canvas .pp-archify-chart {
  width: 100%;
  height: 100%;
  padding: 0;
  overflow: visible;
  display: block;
}

.pp-mermaid-inline-canvas .pp-archify-svg {
  width: 100%;
  height: 100%;
  display: block;
}

.pp-mermaid-inline-canvas .pp-archify-stage .pp-archify-svg > svg,
.pp-mermaid-inline-canvas .pp-archify-chart > svg {
  width: 100%;
  height: 100%;
  max-width: none;
  margin: 0;
  display: block;
}

.pp-archify-stage {
  padding: 20px 22px;
  overflow-x: auto;
  display: flex;
  justify-content: center;
  background: #ffffff;
  --bg: #ffffff;
  --mask: #ffffff;
  --panel: #ffffff;
  --panel-border: #e5e7eb;
  --grid: #e9edf2;
  --canvas-dot: transparent;
  --lane-fill: rgba(248, 250, 252, 0.65);
  --lane-stroke: #cbd5e1;
  --text: #111827;
  --text-muted: #5b6474;
  --text-dim: #9aa3b2;
  --text-heading: #334155;
  --arrow: #64748b;
  --arrow-emphasis: #059669;
  --arrow-security: #b43b57;
  --arrow-dashed: #6d4fc2;
  --edge-label: #5b6474;
  --sigil-fill-mix: 10%;
  --sigil-stroke-mix: 86%;
  --frontend-stroke: #0891b2;
  --backend-stroke: #059669;
  --database-stroke: #7c3aed;
  --cloud-stroke: #d97706;
  --security-stroke: #e11d48;
  --messagebus-stroke: #ea580c;
  --external-stroke: #64748b;
  --frontend-card-fill: #eaf6f8;
  --backend-card-fill: #eaf6f2;
  --database-card-fill: #f4eefd;
  --cloud-card-fill: #fcf3ea;
  --security-card-fill: #fcecef;
  --messagebus-card-fill: #fdf1ea;
  --external-card-fill: #f2f3f5;
  --frontend-fill: rgba(34, 211, 238, 0.15);
  --backend-fill: rgba(52, 211, 153, 0.18);
  --database-fill: rgba(167, 139, 250, 0.2);
  --cloud-fill: rgba(251, 191, 36, 0.18);
  --security-fill: rgba(251, 113, 133, 0.15);
  --messagebus-fill: rgba(251, 146, 60, 0.15);
  --external-fill: rgba(148, 163, 184, 0.18);
}

.pp-archify-svg {
  width: 100%;
  display: flex;
  justify-content: center;
}

.pp-archify-stage .pp-archify-svg > svg {
  display: block;
  width: min(100%, var(--pp-af-native-w, 960px));
  max-width: none;
  height: auto;
  margin-inline: auto;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace;
}

.pp-archify-stage .pp-archify-svg > svg > rect[fill^="url("] {
  display: none;
}

/* Exact RFC classic light styling across architecture, workflow, sequence, and lifecycle */
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] .c-region {
  fill: rgba(217, 119, 6, 0.03);
  stroke: #d1ae85;
  stroke-dasharray: none;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] .c-security-group {
  fill: rgba(225, 29, 72, 0.03);
  stroke: #d86a88;
  stroke-dasharray: 4 3;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-graph-role="structural-frame-label-mask"] {
  rx: 5px;
  fill: #fbf1e6;
  stroke: #f1cba0;
  stroke-width: 0.8px;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-composition-frame-kind="security-group"] > [data-graph-role="structural-frame-label-mask"] {
  fill: #fcebef;
  stroke: #f4aebd;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect {
  rx: 10px;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask) {
  stroke-width: 1.25px;
  filter: drop-shadow(0 1px 2px rgba(15, 23, 42, 0.045)) drop-shadow(0 6px 14px rgba(15, 23, 42, 0.055));
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-frontend { fill: #eaf6f8; stroke: #5eafc7; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-backend { fill: #eaf6f2; stroke: #5cb29e; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-database { fill: #f4eefd; stroke: #9f7ee8; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-cloud { fill: #fcf3ea; stroke: #d3a066; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-security { fill: #fcecef; stroke: #d76e8b; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-messagebus { fill: #fdf1ea; stroke: #dc8f6a; }
.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-external { fill: #f2f3f5; stroke: #919fb1; }

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] g[data-edge-from] > rect.c-mask {
  rx: 6px;
  fill: #ffffff;
  stroke: none;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] g[data-edge-from] > rect[data-loopback-pill] {
  rx: 10px;
  fill: #ffffff;
  stroke: #d5dbe4;
  stroke-width: 1px;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] g[data-edge-from] > rect[data-loopback-pill="dashed"] {
  fill: #faf8ff;
  stroke: #d8ccf4;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] g[data-edge-from] > rect[data-loopback-pill="security"] {
  fill: #fff8f9;
  stroke: #f0b8c5;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] g[data-edge-from] > rect[data-loopback-pill="emphasis"] {
  fill: #f4fbf8;
  stroke: #a7e0cc;
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] .c-lane-wash {
  fill: rgba(17, 24, 39, 0.026);
}

.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] .c-lane-rule {
  stroke: #e5e7eb;
  opacity: 1;
}

.pp-archify-stage .pp-archify-svg .c-lane {
  stroke-dasharray: none;
}

.pp-archify-stage .pp-archify-svg svg[data-motion-choreography="sequence"] [data-edge-from] text {
  paint-order: stroke;
  stroke: var(--bg);
  stroke-width: 3.5px;
  stroke-linejoin: round;
}

.pp-af-bare-lanes rect[data-composition-frame-kind="lane"],
.pp-af-bare-lanes rect[data-composition-frame-kind="lane"] + text {
  display: none;
}

.pp-af-single-lane .phase-rule,
.pp-af-single-lane .phase-chip,
.pp-af-single-lane .phase-chip + text {
  transform: translateY(30px);
}

.pp-archify-chart {
  padding: 20px 22px;
  overflow-x: auto;
  display: flex;
  justify-content: center;
  background: #ffffff;
  --pele-font: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Inter", system-ui, sans-serif;
  --pele-font-mono: var(--pp-font-mono);
  --pele-title-weight: 600;
  --pele-bg: #ffffff;
  --pele-fg: #0f172a;
  --pele-muted: #475569;
  --pele-line: #e2e8f0;
  --pele-surface: #ffffff;
  --pele-surface-alt: #f8fafc;
  --pele-border: #cbd5e1;
  --pele-accent: #0052d9;
  --pele-series-1: #0052d9;
  --pele-series-2: #0e7490;
  --pele-series-3: #047857;
  --pele-series-4: #d97706;
  --pele-series-5: #dc2626;
  --pele-series-6: #7c3aed;
  --pele-series-7: #475569;
  --pele-series-8: #0284c7;
}

.pp-archify-chart .pele-slice-labels {
  fill: #ffffff;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.pp-archify-chart > svg {
  display: block;
  width: min(100%, var(--pp-af-native-w, 720px));
  height: auto;
  margin-inline: auto;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Inter", system-ui, sans-serif;
}

.pp-mermaid-native {
  padding: 12px 14px;
  background: var(--pp-code-bg);
}

.pp-mermaid-loading {
  padding: 20px 18px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #ffffff;
}

/* Fullscreen Lightbox Diagram Viewer (frameless white canvas + Paseo-native floating icon toolbar) */
.pp-mermaid-zoom-backdrop {
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.pp-mermaid-zoom-sheet {
  position: relative;
  width: min(1360px, 94vw);
  height: min(90vh, 940px);
  border-radius: 14px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  background: #ffffff;
  box-shadow: 0 24px 72px rgba(0, 0, 0, 0.5);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pp-mermaid-zoom-sheet .pp-diagram-toolbar {
  top: 12px;
  right: 12px;
}

.pp-mermaid-zoom-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: #ffffff;
  display: flex;
  position: relative;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}

.pp-mermaid-zoom-stage.is-dragging {
  cursor: grabbing;
}

.pp-mermaid-zoom-canvas {
  margin: auto;
  flex-shrink: 0;
  padding: 36px 44px;
  box-sizing: content-box;
}

.pp-mermaid-zoom-canvas .pp-archify-stage,
.pp-mermaid-zoom-canvas .pp-archify-chart {
  width: 100%;
  height: 100%;
  padding: 0;
  overflow: visible;
  display: block;
}

.pp-mermaid-zoom-canvas .pp-archify-svg {
  width: 100%;
  height: 100%;
  display: block;
}

.pp-mermaid-zoom-canvas .pp-archify-stage .pp-archify-svg > svg,
.pp-mermaid-zoom-canvas .pp-archify-chart > svg {
  width: 100%;
  height: 100%;
  max-width: none;
  margin: 0;
  display: block;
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
  background: rgba(12, 12, 14, 0.68);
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
  min-width: 0;
  max-width: 100%;
  font-family: var(--pp-font-ui);
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--pp-fg);
  overflow-wrap: break-word;
  user-select: text;
  -webkit-user-select: text;
}

.pp-md {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: break-word;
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
