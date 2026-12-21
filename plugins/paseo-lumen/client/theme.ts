import type { PluginTheme } from "@getpaseo/plugin";

export type PluginThemeColors = PluginTheme["colors"];

export interface ToneColors {
  fg: string;
  bg: string;
  border: string;
}

export interface LumenTokens {
  isDark: boolean;
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surfaceRaised: string;
  surfaceBody: string;
  surfaceCode: string;
  border: string;
  borderSubtle: string;
  borderHover: string;
  foreground: string;
  foregroundMuted: string;
  foregroundSubtle: string;
  accent: string;
  accentBg: string;
  accentBorder: string;
  success: string;
  successBg: string;
  warning: string;
  warningBg: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  radius: PluginTheme["radius"];
  fontSize: PluginTheme["fontSize"];
  // Semantic accent & highlight slots derived from host PluginTheme
  starBlue: string;
  starLavender: string;
  starLilac: string;
  starGold: string;
  starRose: string;
  geminiSurface: string;
  geminiBorder: string;
  geminiBorderHover: string;
  geminiRail: string;
  thoughtBg: string;
  thoughtBorder: string;
  // Code & diff tokens
  diffAddBg: string;
  diffAddWordBg: string;
  diffAddFg: string;
  diffRemoveBg: string;
  diffRemoveWordBg: string;
  diffRemoveFg: string;
  diffHunkBg: string;
  diffHunkFg: string;
  syntax: {
    keyword: string;
    string: string;
    comment: string;
    number: string;
    property: string;
  };
  tones: {
    read: ToneColors;
    edit: ToneColors;
    write: ToneColors;
    shell: ToneColors;
    git: ToneColors;
    search: ToneColors;
    fetch: ToneColors;
    mcp: ToneColors;
    task: ToneColors;
    neutral: ToneColors;
  };
  fontUi: string;
  fontMono: string;
}

function parseColorRgb(color: string): [number, number, number] | null {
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
  const rgb = parseColorRgb(color);
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function shadeColor(color: string, delta: number, alpha: number, fallback: string): string {
  const rgb = parseColorRgb(color);
  if (!rgb) return fallback;
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `rgba(${clamp(rgb[0] + delta)}, ${clamp(rgb[1] + delta)}, ${clamp(rgb[2] + delta)}, ${alpha})`;
}

function isDarkColor(color: string): boolean {
  const rgb = parseColorRgb(color);
  if (!rgb) return true;
  const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return luminance < 0.5;
}

const DEFAULT_RADIUS: PluginTheme["radius"] = {
  sm: 4,
  control: 8,
  panel: 10,
  sheet: 14,
  pill: 999,
};

const DEFAULT_FONT_SIZE: PluginTheme["fontSize"] = {
  xs: 11,
  sm: 12,
  ui: 13,
  base: 14,
  code: 12,
};

const FALLBACK_UI_FONT =
  'var(--paseo-ui-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)';
const FALLBACK_MONO_FONT =
  'var(--paseo-mono-font, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)';

const tokenCache = new WeakMap<PluginTheme, LumenTokens>();
let latestTokens: LumenTokens | null = null;
const tokenListeners = new Set<(tokens: LumenTokens) => void>();

function syncDocumentTableVars(tokens: LumenTokens): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement.style;
  root.setProperty("--lumen-tbl-bg", tokens.surface0);
  root.setProperty("--lumen-tbl-head-bg", tokens.surface2);
  root.setProperty(
    "--lumen-tbl-row-alt",
    tokens.isDark ? "rgba(255, 255, 255, 0.018)" : "rgba(33, 31, 28, 0.02)",
  );
  root.setProperty(
    "--lumen-tbl-row-hover",
    withAlpha(tokens.accent, tokens.isDark ? 0.08 : 0.06, tokens.accentBg),
  );
  root.setProperty("--lumen-tbl-border", tokens.borderSubtle);
  root.setProperty("--lumen-tbl-border-strong", tokens.border);
  root.setProperty("--lumen-tbl-fg", tokens.foreground);
  root.setProperty("--lumen-tbl-head-fg", tokens.foreground);
  root.setProperty("--lumen-tbl-muted", tokens.foregroundMuted);
  root.setProperty("--lumen-tbl-code-bg", tokens.surfaceCode);
  root.setProperty("--lumen-tbl-code-border", tokens.borderSubtle);
  root.setProperty("--lumen-tbl-font-ui", tokens.fontUi);
  root.setProperty("--lumen-tbl-font-mono", tokens.fontMono);
}

function notifyLatestTokens(tokens: LumenTokens): void {
  if (latestTokens === tokens) return;
  latestTokens = tokens;
  syncDocumentTableVars(tokens);
  for (const listener of tokenListeners) {
    try {
      listener(tokens);
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeLumenTokens(listener: (tokens: LumenTokens) => void): () => void {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
}

function buildFallbackTheme(): PluginTheme {
  let dark = true;
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const bg =
      window.getComputedStyle(document.body).backgroundColor ||
      window.getComputedStyle(document.documentElement).backgroundColor ||
      "";
    const rgb = parseColorRgb(bg);
    if (rgb && (rgb[0] + rgb[1] + rgb[2] > 0 || !bg.includes("0)"))) {
      dark = isDarkColor(bg);
    } else if (window.matchMedia?.("(prefers-color-scheme: light)").matches) {
      dark = false;
    }
  }
  const colors: PluginThemeColors = dark
    ? {
        surfaceSidebar: "#191816",
        surfaceCode: "#161513",
        surface0: "#1f1e1b",
        surface1: "#262521",
        surface2: "#302e29",
        surface3: "#3a3732",
        border: "#2c2a25",
        borderStrong: "#3b3831",
        foreground: "#f2efe9",
        foregroundMuted: "#afa99e",
        foregroundSubtle: "#8e887e",
        accent: "#b85c3c",
        accentText: "#e59678",
        accentForeground: "#ffffff",
        destructive: "#b84a40",
        destructiveForeground: "#ffffff",
        statusSuccess: "#6cb17b",
        statusSuccessTint: "#6cb17b29",
        statusWarning: "#c09664",
        statusWarningTint: "#c0966429",
        statusDanger: "#d8847b",
        statusDangerTint: "#d8847b29",
        statusInfo: "#8dbdf0",
        statusInfoTint: "#8dbdf029",
      }
    : {
        surfaceSidebar: "#f3f0ea",
        surfaceCode: "#f4f1eb",
        surface0: "#faf8f4",
        surface1: "#ffffff",
        surface2: "#ede8de",
        surface3: "#e2dcd0",
        border: "#e6e1d7",
        borderStrong: "#d4cec2",
        foreground: "#211f1c",
        foregroundMuted: "#5e5950",
        foregroundSubtle: "#6e685e",
        accent: "#b35334",
        accentText: "#9c462b",
        accentForeground: "#ffffff",
        destructive: "#b03a32",
        destructiveForeground: "#faf8f4",
        statusSuccess: "#3e704a",
        statusSuccessTint: "#3e704a1f",
        statusWarning: "#7b5d39",
        statusWarningTint: "#7b5d391f",
        statusDanger: "#9d433b",
        statusDangerTint: "#9d433b1f",
        statusInfo: "#255e9c",
        statusInfoTint: "#255e9c1f",
      };
  return {
    appearance: dark ? "dark" : "light",
    colors,
    radius: DEFAULT_RADIUS,
    spacing: { 1: 4, 2: 8, 3: 12, 4: 16, 6: 24 },
    fontSize: DEFAULT_FONT_SIZE,
    fontFamily: { ui: FALLBACK_UI_FONT, mono: FALLBACK_MONO_FONT },
  };
}

export function getLatestLumenTokens(): LumenTokens {
  return latestTokens ?? getLumenTokens(buildFallbackTheme());
}

function buildTone(fg: string, isDark: boolean): ToneColors {
  return {
    fg,
    bg: withAlpha(fg, isDark ? 0.13 : 0.09, "transparent"),
    border: withAlpha(fg, isDark ? 0.26 : 0.2, "transparent"),
  };
}

export function getLumenTokens(theme: PluginTheme): LumenTokens {
  const cached = tokenCache.get(theme);
  if (cached) {
    notifyLatestTokens(cached);
    return cached;
  }

  const { colors } = theme;
  const isDark = theme.appearance === "dark";

  const surface3 = colors.surface3 || colors.surface2;
  const surfaceCode =
    colors.surfaceCode ||
    (isDark
      ? shadeColor(colors.surface0, -8, 0.88, colors.surface0)
      : shadeColor(colors.surface1, -4, 0.96, colors.surface1));
  const foregroundSubtle =
    colors.foregroundSubtle ||
    withAlpha(colors.foregroundMuted, isDark ? 0.74 : 0.78, colors.foregroundMuted);
  const accentText = colors.accentText || colors.accent;
  const statusInfo = colors.statusInfo || accentText;
  const borderStrong = colors.borderStrong || colors.border;

  const starBlue = statusInfo;
  const starLavender = accentText;
  const starLilac = colors.accent;
  const starGold = colors.statusWarning;
  const starRose = colors.statusDanger;

  const accentSurface = withAlpha(colors.accent, isDark ? 0.13 : 0.09, "transparent");
  const accentBorder = withAlpha(colors.accent, isDark ? 0.34 : 0.28, colors.border);
  const accentBorderHover = withAlpha(colors.accent, isDark ? 0.5 : 0.42, borderStrong);

  const tokens: LumenTokens = {
    isDark,
    surface0: colors.surface0,
    surface1: colors.surface1,
    surface2: colors.surface2,
    surface3,
    surfaceRaised: colors.surface1,
    surfaceBody: colors.surface0,
    surfaceCode,
    border: colors.border,
    borderSubtle: withAlpha(colors.border, isDark ? 0.72 : 0.78, colors.border),
    borderHover: accentBorderHover,
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    foregroundSubtle,
    accent: colors.accent,
    accentBg: accentSurface,
    accentBorder,
    success: colors.statusSuccess,
    successBg:
      colors.statusSuccessTint ||
      withAlpha(colors.statusSuccess, isDark ? 0.16 : 0.12, "transparent"),
    warning: colors.statusWarning,
    warningBg:
      colors.statusWarningTint ||
      withAlpha(colors.statusWarning, isDark ? 0.16 : 0.12, "transparent"),
    danger: colors.statusDanger,
    dangerBg:
      colors.statusDangerTint ||
      withAlpha(colors.statusDanger, isDark ? 0.16 : 0.12, "transparent"),
    dangerBorder: withAlpha(colors.statusDanger, isDark ? 0.36 : 0.28, colors.statusDanger),
    radius: theme.radius ?? DEFAULT_RADIUS,
    fontSize: theme.fontSize ?? DEFAULT_FONT_SIZE,
    starBlue,
    starLavender,
    starLilac,
    starGold,
    starRose,
    geminiSurface: accentSurface,
    geminiBorder: accentBorder,
    geminiBorderHover: accentBorderHover,
    geminiRail: withAlpha(colors.accent, isDark ? 0.36 : 0.28, colors.border),
    thoughtBg: withAlpha(colors.accent, isDark ? 0.06 : 0.045, colors.surface1),
    thoughtBorder: withAlpha(colors.accent, isDark ? 0.22 : 0.18, colors.border),
    diffAddBg:
      colors.statusSuccessTint ||
      withAlpha(colors.statusSuccess, isDark ? 0.18 : 0.13, "transparent"),
    diffAddWordBg: withAlpha(colors.statusSuccess, isDark ? 0.34 : 0.26, "transparent"),
    diffAddFg: colors.statusSuccess,
    diffRemoveBg:
      colors.statusDangerTint ||
      withAlpha(colors.statusDanger, isDark ? 0.18 : 0.13, "transparent"),
    diffRemoveWordBg: withAlpha(colors.statusDanger, isDark ? 0.34 : 0.26, "transparent"),
    diffRemoveFg: colors.statusDanger,
    diffHunkBg:
      colors.statusInfoTint || withAlpha(statusInfo, isDark ? 0.14 : 0.1, "transparent"),
    diffHunkFg: statusInfo,
    syntax: {
      keyword: accentText,
      string: colors.statusSuccess,
      comment: foregroundSubtle,
      number: colors.statusWarning,
      property: statusInfo,
    },
    tones: {
      read: buildTone(statusInfo, isDark),
      edit: buildTone(accentText, isDark),
      write: buildTone(colors.accent, isDark),
      shell: buildTone(colors.foregroundMuted, isDark),
      git: buildTone(colors.statusWarning, isDark),
      search: buildTone(statusInfo, isDark),
      fetch: buildTone(statusInfo, isDark),
      mcp: buildTone(accentText, isDark),
      task: buildTone(accentText, isDark),
      neutral: {
        fg: colors.foregroundMuted,
        bg: colors.surface2,
        border: colors.border,
      },
    },
    fontUi: theme.fontFamily?.ui || FALLBACK_UI_FONT,
    fontMono: theme.fontFamily?.mono || FALLBACK_MONO_FONT,
  };

  tokenCache.set(theme, tokens);
  notifyLatestTokens(tokens);
  return tokens;
}

const STYLE_ELEMENT_ID = "paseo-lumen-styles";

export const LUMEN_CSS = `
.lumen-contain {
  contain: layout style;
}
.lumen-summary {
  transition: background-color 150ms ease, border-color 150ms ease, filter 150ms ease;
}
.lumen-summary[data-active="true"]:hover {
  filter: brightness(1.06);
}
.lumen-summary[data-active="false"]:hover {
  background-color: var(--lumen-hover) !important;
  border-color: var(--lumen-hover-border) !important;
}
.lumen-step-card {
  transition: background-color 140ms ease, border-color 140ms ease;
}
.lumen-step-card[data-interactive="true"]:hover {
  background-color: var(--lumen-hover) !important;
  border-color: var(--lumen-hover-border) !important;
}
.lumen-collapse {
  transition: background-color 140ms ease, color 140ms ease;
}
.lumen-collapse:hover {
  background-color: var(--lumen-hover) !important;
}
.lumen-copy-btn {
  transition: background-color 120ms ease, color 120ms ease;
}
.lumen-copy-btn:hover {
  background-color: var(--lumen-hover) !important;
}
.lumen-mascot-active {
  position: relative;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: 1px solid var(--lumen-hover-border, var(--lumen-btw-pill-border, rgba(128, 128, 128, 0.28)));
  background: var(--lumen-hover, var(--lumen-btw-pill-bg, transparent));
  overflow: hidden;
  flex-shrink: 0;
}
.lumen-mascot-layer {
  position: absolute;
  inset: 0;
  background-repeat: no-repeat;
  background-size: 100% 100%;
  background-position: center;
  pointer-events: none;
}
.lumen-mascot-f1 {
  transform-origin: 50% 96%;
}
.lumen-mascot-f2 {
  transform-origin: 50% 96%;
  opacity: 0;
}
.lumen-mascot-f3 {
  transform-origin: 50% 96%;
  opacity: 0;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-mascot-active[data-lumen-animating="true"] > .lumen-mascot-layer,
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-mascot[data-running="true"] > .lumen-mascot-layer {
  will-change: transform, opacity;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-mascot-active[data-lumen-animating="true"] > .lumen-mascot-f1,
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-mascot[data-running="true"] > .lumen-mascot-f1 {
  animation: lumen-mascot-motion 3.4s ease-in-out infinite;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-mascot-active[data-lumen-animating="true"] > .lumen-mascot-f2,
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-mascot[data-running="true"] > .lumen-mascot-f2 {
  animation: lumen-mascot-motion 3.4s ease-in-out infinite, lumen-mascot-f2 3.4s ease-in-out infinite;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-mascot-active[data-lumen-animating="true"] > .lumen-mascot-f3,
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-mascot[data-running="true"] > .lumen-mascot-f3 {
  animation: lumen-mascot-motion 3.4s ease-in-out infinite, lumen-mascot-f3 3.4s ease-in-out infinite;
}
.lumen-mascot-idle {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.lumen-mascot-star {
  width: 15px;
  height: 15px;
  background-repeat: no-repeat;
  background-size: contain;
  background-position: center;
  display: inline-block;
}
.lumen-dot-pulse {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-dot-pulse[data-lumen-animating="true"],
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-activity-dot {
  animation: lumen-pulse 1.4s ease-in-out infinite;
}
.lumen-node-active {
  position: relative;
  width: 12px;
  height: 12px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-node-active[data-lumen-animating="true"] {
  animation: lumen-node-glow 1.6s ease-in-out infinite;
}
.lumen-chevron {
  display: inline-flex;
  width: 15px;
  height: 15px;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}
.lumen-chevron::after {
  content: "";
  width: 6px;
  height: 6px;
  border-right: 1.6px solid currentColor;
  border-bottom: 1.6px solid currentColor;
  transform: translateY(-1.5px) rotate(45deg);
}
.lumen-chevron[data-open="true"] {
  transform: rotate(180deg);
}
.lumen-ellipsis {
  display: inline-flex;
  align-items: baseline;
  margin-left: 4px;
  gap: 1px;
}
.lumen-ellipsis > span {
  display: inline-block;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-ellipsis[data-lumen-animating="true"] > span {
  animation: lumen-ellipsis-wave 1.35s ease-in-out infinite;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-ellipsis[data-lumen-animating="true"] > span:nth-child(2) {
  animation-delay: 0.18s;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-ellipsis[data-lumen-animating="true"] > span:nth-child(3) {
  animation-delay: 0.36s;
}
@keyframes lumen-mascot-motion {
  0%, 100% { transform: translate3d(0, 0, 0) rotate(0deg) scale(1); }
  26% { transform: translate3d(0, 0.5px, 0) rotate(0.4deg) scale(0.995); }
  38% { transform: translate3d(0, -1.8px, 0) rotate(-1.5deg) scale(1.022); }
  54% { transform: translate3d(0, -0.4px, 0) rotate(0.4deg) scale(1.006); }
  66% { transform: translate3d(0, -1.1px, 0) rotate(1.8deg) scale(1.015); }
  86% { transform: translate3d(0, -0.9px, 0) rotate(-0.6deg) scale(1.01); }
}
@keyframes lumen-mascot-f2 {
  0%, 26%, 94%, 100% { opacity: 0; }
  33%, 86% { opacity: 1; }
}
@keyframes lumen-mascot-f3 {
  0%, 52%, 86%, 100% { opacity: 0; }
  59%, 79% { opacity: 1; }
}
@keyframes lumen-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.35; transform: scale(0.76); }
}
@keyframes lumen-node-glow {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.16); opacity: 0.72; }
}
@keyframes lumen-ellipsis-wave {
  0%, 15%, 100% { opacity: 0.22; transform: translateY(0); }
  42% { opacity: 1; transform: translateY(-2px); }
  68% { opacity: 0.85; transform: translateY(0); }
}
@keyframes lumen-btw-in {
  0% { opacity: 0; transform: translateY(8px) scale(0.992); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes lumen-btw-caret {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0.15; }
}

/* ── Lumen /btw floating card ─────────────────────────────────────────── */
.lumen-btw-root {
  position: fixed;
  z-index: 9500;
  pointer-events: none;
  font-family: var(--lumen-btw-font-ui);
  color: var(--lumen-btw-fg);
  box-sizing: border-box;
}
.lumen-btw-root *,
.lumen-btw-root *::before,
.lumen-btw-root *::after {
  box-sizing: border-box;
}
.lumen-btw-card {
  pointer-events: auto;
  position: relative;
  display: flex;
  flex-direction: column;
  max-height: min(56vh, 520px);
  border-radius: 14px;
  border: 1px solid var(--lumen-btw-border);
  background: var(--lumen-btw-bg);
  box-shadow: var(--lumen-btw-shadow);
  overflow: hidden;
  animation: lumen-btw-in 160ms cubic-bezier(0.22, 1, 0.36, 1);
}
.lumen-btw-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 11px;
  border-bottom: 1px solid var(--lumen-btw-divider);
  background: var(--lumen-btw-header-bg);
  flex-shrink: 0;
}
.lumen-btw-header-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.lumen-btw-header-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.lumen-btw-mascot {
  position: relative;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: 1px solid var(--lumen-btw-pill-border);
  background: var(--lumen-btw-pill-bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  flex-shrink: 0;
}
.lumen-btw-mascot[data-running="true"] {
  border-color: var(--lumen-btw-pill-border);
  background: var(--lumen-btw-pill-bg);
}
.lumen-btw-badge {
  font-family: var(--lumen-btw-font-mono);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.02em;
  padding: 2px 6px;
  border-radius: 6px;
  color: var(--lumen-btw-star-lavender);
  background: var(--lumen-btw-pill-bg);
  border: 1px solid var(--lumen-btw-pill-border);
  flex-shrink: 0;
}
.lumen-btw-model-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--lumen-btw-fg-muted);
  font-family: var(--lumen-btw-font-ui);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 7px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 250px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.lumen-btw-model-btn:hover,
.lumen-btw-model-btn[aria-expanded="true"] {
  background: var(--lumen-btw-hover);
  border-color: var(--lumen-btw-divider);
  color: var(--lumen-btw-fg);
}
.lumen-btw-model-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lumen-btw-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--lumen-btw-seg-bg);
  border: 1px solid var(--lumen-btw-divider);
}
.lumen-btw-seg-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--lumen-btw-fg-subtle);
  font-family: var(--lumen-btw-font-ui);
  font-size: 11px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
.lumen-btw-seg-btn:hover {
  color: var(--lumen-btw-fg);
  background: var(--lumen-btw-hover);
}
.lumen-btw-seg-btn[data-active="true"] {
  background: var(--lumen-btw-seg-active-bg);
  color: var(--lumen-btw-star-blue);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--lumen-btw-seg-active-border);
}
.lumen-btw-icon-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--lumen-btw-fg-muted);
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.lumen-btw-icon-btn:hover {
  background: var(--lumen-btw-hover);
  color: var(--lumen-btw-fg);
}
.lumen-btw-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.lumen-btw-controls-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}
.lumen-btw-controls-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: wrap;
}
.lumen-btw-picker-btn {
  appearance: none;
  border: 1px solid var(--lumen-btw-divider);
  background: var(--lumen-btw-seg-bg);
  color: var(--lumen-btw-fg-muted);
  font-family: var(--lumen-btw-font-ui);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 240px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.lumen-btw-picker-btn:hover,
.lumen-btw-picker-btn[aria-expanded="true"] {
  background: var(--lumen-btw-hover);
  border-color: var(--lumen-btw-border);
  color: var(--lumen-btw-fg);
}
.lumen-btw-picker-btn[data-tier="dangerous"] {
  border-color: var(--lumen-btw-danger-border);
  color: var(--lumen-btw-danger);
}
.lumen-btw-mode-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--lumen-btw-star-lavender);
  flex-shrink: 0;
}
.lumen-btw-picker-btn[data-tier="dangerous"] .lumen-btw-mode-dot {
  background: var(--lumen-btw-star-rose);
}
.lumen-btw-picker-btn[data-tier="safe"] .lumen-btw-mode-dot {
  background: var(--lumen-btw-star-blue);
}
.lumen-btw-picker-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lumen-btw-popover-desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--lumen-btw-fg-subtle);
  margin-top: 1px;
}
.lumen-btw-thinking-glyph {
  font-size: 10.5px;
  line-height: 1;
  color: var(--lumen-btw-star-blue);
  flex-shrink: 0;
}
.lumen-btw-popover {
  position: fixed;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  border-radius: 11px;
  border: 1px solid var(--lumen-btw-border);
  background: var(--lumen-btw-popover-bg);
  box-shadow: var(--lumen-btw-shadow);
  z-index: 9520;
  overflow: hidden;
}
.lumen-btw-popover-search {
  width: 100%;
  flex-shrink: 0;
  border: none;
  border-bottom: 1px solid var(--lumen-btw-divider);
  background: transparent;
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  padding: 8px 10px;
  outline: none;
}
.lumen-btw-popover-search::placeholder {
  color: var(--lumen-btw-fg-subtle);
}
.lumen-btw-popover-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.lumen-btw-popover-group {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--lumen-btw-fg-subtle);
  padding: 6px 8px 3px;
}
.lumen-btw-popover-item {
  appearance: none;
  flex-shrink: 0;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  text-align: left;
  padding: 6px 8px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}
.lumen-btw-popover-item:hover {
  background: var(--lumen-btw-hover);
}
.lumen-btw-popover-item[data-selected="true"] {
  background: var(--lumen-btw-pill-bg);
  color: var(--lumen-btw-star-blue);
}
.lumen-btw-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 76px;
}
.lumen-btw-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 2px;
  color: var(--lumen-btw-fg-muted);
  font-size: 12.5px;
  line-height: 1.5;
}
.lumen-btw-empty-title {
  color: var(--lumen-btw-fg);
  font-weight: 600;
  font-size: 13px;
}
.lumen-btw-empty-hints {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}
.lumen-btw-kbd {
  font-family: var(--lumen-btw-font-mono);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--lumen-btw-code-bg);
  border: 1px solid var(--lumen-btw-divider);
  color: var(--lumen-btw-fg-muted);
}
.lumen-btw-turn {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.lumen-btw-turn + .lumen-btw-turn {
  padding-top: 12px;
  border-top: 1px solid var(--lumen-btw-divider);
}
.lumen-btw-question {
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--lumen-btw-fg);
  font-weight: 550;
}
.lumen-btw-q-prompt {
  font-family: var(--lumen-btw-font-mono);
  color: var(--lumen-btw-star-lavender);
  font-weight: 700;
  flex-shrink: 0;
}
.lumen-btw-q-text {
  white-space: pre-wrap;
  word-break: break-word;
}
.lumen-btw-activity {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--lumen-btw-fg-muted);
  padding-left: 15px;
}
.lumen-btw-activity-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--lumen-btw-star-lavender);
  flex-shrink: 0;
}
.lumen-btw-answer-wrap {
  padding-left: 15px;
  border-left: 1.5px solid var(--lumen-btw-rail);
  min-width: 0;
}
.lumen-btw-md {
  font-size: 13px;
  line-height: 1.56;
  color: var(--lumen-btw-fg);
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.lumen-btw-md > *:first-child { margin-top: 0; }
.lumen-btw-md > *:last-child { margin-bottom: 0; }
.lumen-btw-md p { margin: 0 0 8px; }
.lumen-btw-md h1,
.lumen-btw-md h2,
.lumen-btw-md h3,
.lumen-btw-md h4 {
  margin: 10px 0 5px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--lumen-btw-fg);
}
.lumen-btw-md h1 { font-size: 15px; }
.lumen-btw-md h2 { font-size: 14px; }
.lumen-btw-md h3, .lumen-btw-md h4 { font-size: 13px; }
.lumen-btw-md ul,
.lumen-btw-md ol {
  margin: 0 0 8px;
  padding-left: 18px;
}
.lumen-btw-md li { margin: 2px 0; }
.lumen-btw-md blockquote {
  margin: 6px 0;
  padding: 4px 10px;
  border-left: 2px solid var(--lumen-btw-star-lavender);
  background: var(--lumen-btw-pill-bg);
  border-radius: 0 6px 6px 0;
  color: var(--lumen-btw-fg-muted);
}
.lumen-btw-md hr {
  border: none;
  border-top: 1px solid var(--lumen-btw-divider);
  margin: 10px 0;
}
.lumen-btw-md a {
  color: var(--lumen-btw-star-blue);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.lumen-btw-md code {
  font-family: var(--lumen-btw-font-mono);
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--lumen-btw-code-bg);
  border: 1px solid var(--lumen-btw-divider);
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: normal;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
.lumen-btw-codeblock {
  margin: 7px 0;
  border-radius: 8px;
  border: 1px solid var(--lumen-btw-divider);
  background: var(--lumen-btw-code-bg);
  overflow: hidden;
}
.lumen-btw-code-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border-bottom: 1px solid var(--lumen-btw-divider);
  font-family: var(--lumen-btw-font-mono);
  font-size: 10.5px;
  color: var(--lumen-btw-fg-subtle);
}
.lumen-btw-code-copy {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--lumen-btw-fg-muted);
  font-family: var(--lumen-btw-font-ui);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 5px;
  cursor: pointer;
}
.lumen-btw-code-copy:hover {
  background: var(--lumen-btw-hover);
  color: var(--lumen-btw-fg);
}
.lumen-btw-codeblock pre {
  margin: 0;
  padding: 8px 10px;
  overflow-x: auto;
  font-family: var(--lumen-btw-font-mono);
  font-size: 12px;
  line-height: 1.48;
}
.lumen-btw-codeblock pre code {
  padding: 0;
  border: none;
  background: transparent;
  font-size: inherit;
  overflow-wrap: normal;
  word-break: normal;
}
.lumen-btw-caret {
  display: inline-block;
  width: 6px;
  height: 13px;
  border-radius: 2px;
  background: var(--lumen-btw-star-lavender);
  vertical-align: -2px;
  margin-left: 3px;
}
:root:not([data-paseo-dormant="true"]):not([data-paseo-ambient-motion="false"]) .lumen-btw-card[data-lumen-animating="true"] .lumen-btw-caret {
  animation: lumen-btw-caret 1s steps(1) infinite;
}
.lumen-btw-error {
  margin-left: 15px;
  padding: 7px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--lumen-btw-danger);
  background: var(--lumen-btw-danger-bg);
  border: 1px solid var(--lumen-btw-danger-border);
}
.lumen-btw-turn-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  padding-left: 15px;
  flex-wrap: wrap;
}
.lumen-btw-action-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.lumen-btw-action-btn {
  appearance: none;
  border: 1px solid var(--lumen-btw-divider);
  background: transparent;
  color: var(--lumen-btw-fg-muted);
  font-family: var(--lumen-btw-font-ui);
  font-size: 11px;
  font-weight: 550;
  padding: 2.5px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.lumen-btw-action-btn:hover {
  background: var(--lumen-btw-hover);
  border-color: var(--lumen-btw-pill-border);
  color: var(--lumen-btw-fg);
}
.lumen-btw-action-btn[data-tone="primary"] {
  background: var(--lumen-btw-pill-bg);
  border-color: var(--lumen-btw-pill-border);
  color: var(--lumen-btw-star-blue);
}
.lumen-btw-action-btn[data-tone="danger"] {
  color: var(--lumen-btw-danger);
  border-color: var(--lumen-btw-danger-border);
}
.lumen-btw-meta {
  font-family: var(--lumen-btw-font-mono);
  font-size: 10.5px;
  color: var(--lumen-btw-fg-subtle);
}
.lumen-btw-footer {
  border-top: 1px solid var(--lumen-btw-divider);
  padding: 8px 11px 9px;
  background: var(--lumen-btw-header-bg);
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex-shrink: 0;
}
.lumen-btw-input-row {
  display: flex;
  align-items: flex-end;
  gap: 7px;
}
.lumen-btw-textarea {
  flex: 1;
  min-height: 28px;
  max-height: 96px;
  resize: none;
  border: 1px solid var(--lumen-btw-divider);
  border-radius: 9px;
  background: var(--lumen-btw-input-bg);
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12.5px;
  line-height: 1.42;
  padding: 6px 10px;
  outline: none;
  transition: border-color 120ms ease;
}
.lumen-btw-textarea:focus {
  border-color: var(--lumen-btw-pill-border);
}
.lumen-btw-textarea::placeholder {
  color: var(--lumen-btw-fg-subtle);
}
.lumen-btw-send-btn {
  appearance: none;
  border: 1px solid var(--lumen-btw-pill-border);
  background: var(--lumen-btw-pill-bg);
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  font-weight: 600;
  height: 30px;
  padding: 0 11px;
  border-radius: 9px;
  cursor: pointer;
  flex-shrink: 0;
  transition: filter 120ms ease, opacity 120ms ease;
}
.lumen-btw-send-btn:hover:not(:disabled) {
  filter: brightness(1.1);
}
.lumen-btw-send-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.lumen-btw-foot-hints {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--lumen-btw-fg-subtle);
}
.lumen-btw-quote-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 8px;
  border: 1px solid var(--lumen-btw-pill-border);
  background: var(--lumen-btw-pill-bg);
  font-size: 11.5px;
  color: var(--lumen-btw-fg-muted);
}
.lumen-btw-quote-mark {
  color: var(--lumen-btw-star-lavender);
  font-weight: 700;
  flex-shrink: 0;
}
.lumen-btw-quote-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--lumen-btw-font-mono);
  font-size: 11px;
  color: var(--lumen-btw-fg);
}
.lumen-btw-quote-clear {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--lumen-btw-fg-muted);
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 1px 4px;
  border-radius: 4px;
  flex-shrink: 0;
}
.lumen-btw-quote-clear:hover {
  background: var(--lumen-btw-hover);
  color: var(--lumen-btw-fg);
}

/* ── Selection floating action bar ────────────────────────────────────── */
.lumen-sel-pill {
  position: fixed;
  z-index: 9600;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  border: 1px solid var(--lumen-btw-pill-border);
  background: var(--lumen-btw-bg);
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  font-weight: 500;
  box-shadow: var(--lumen-btw-shadow);
  animation: lumen-btw-in 120ms cubic-bezier(0.22, 1, 0.36, 1);
}
.lumen-sel-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  font-weight: 550;
  line-height: 1;
  padding: 6px 10px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 110ms ease, color 110ms ease;
}
.lumen-sel-btn:hover {
  background: var(--lumen-btw-hover);
}
.lumen-sel-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.lumen-sel-sep {
  width: 1px;
  height: 14px;
  background: var(--lumen-btw-divider);
  flex-shrink: 0;
}
.lumen-sel-star {
  color: var(--lumen-btw-star-lavender);
}
.lumen-sel-toast {
  position: fixed;
  z-index: 9610;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--lumen-btw-pill-border);
  background: var(--lumen-btw-bg);
  color: var(--lumen-btw-fg);
  font-family: var(--lumen-btw-font-ui);
  font-size: 12px;
  font-weight: 500;
  box-shadow: var(--lumen-btw-shadow);
  pointer-events: none;
  animation: lumen-btw-in 120ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* ── Polish Paseo native Markdown tables (editorial hierarchy + responsive sticky scroll) ── */
:root {
  --lumen-tbl-bg: #0f1117;
  --lumen-tbl-head-bg: #181c26;
  --lumen-tbl-row-alt: rgba(255, 255, 255, 0.018);
  --lumen-tbl-row-hover: rgba(137, 180, 255, 0.065);
  --lumen-tbl-border: rgba(255, 255, 255, 0.09);
  --lumen-tbl-border-strong: rgba(255, 255, 255, 0.16);
  --lumen-tbl-fg: #e6ebf5;
  --lumen-tbl-head-fg: #f3f6fc;
  --lumen-tbl-muted: #98a2b3;
  --lumen-tbl-code-bg: rgba(255, 255, 255, 0.06);
  --lumen-tbl-code-border: rgba(255, 255, 255, 0.10);
  --lumen-tbl-font-ui: var(--paseo-ui-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --lumen-tbl-font-mono: var(--paseo-mono-font, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
}
.enrm-text div:has(> table) {
  position: relative;
  max-inline-size: 100% !important;
  max-block-size: min(560px, 72vh);
  overflow-x: auto !important;
  overflow-y: auto !important;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
  border: 1px solid var(--lumen-tbl-border);
  border-radius: 10px !important;
  background-color: var(--lumen-tbl-bg);
  scrollbar-width: thin;
}
.enrm-text table {
  border-collapse: separate !important;
  border-spacing: 0 !important;
  border: none !important;
  width: 100% !important;
  font-family: var(--lumen-tbl-font-ui) !important;
  font-size: 13px !important;
  line-height: 1.55 !important;
  font-variant-numeric: tabular-nums;
  color: var(--lumen-tbl-fg) !important;
}
.enrm-text thead th {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
  background-color: var(--lumen-tbl-head-bg) !important;
  color: var(--lumen-tbl-head-fg) !important;
  font-family: var(--lumen-tbl-font-ui) !important;
  font-size: 12.5px !important;
  font-weight: 600 !important;
  letter-spacing: -0.005em;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: normal;
  vertical-align: bottom !important;
  padding: 10px 14px !important;
  min-inline-size: 112px;
  max-inline-size: 380px;
  box-sizing: border-box;
  border: none !important;
  border-bottom: 1px solid var(--lumen-tbl-border-strong) !important;
}
.enrm-text tbody tr {
  background-color: var(--lumen-tbl-bg) !important;
}
.enrm-text tbody tr:nth-child(even) {
  background-color: var(--lumen-tbl-row-alt) !important;
}
.enrm-text tbody td {
  vertical-align: top !important;
  padding: 10px 14px !important;
  min-inline-size: 112px;
  max-inline-size: 380px;
  box-sizing: border-box;
  border: none !important;
  border-bottom: 1px solid var(--lumen-tbl-border) !important;
  overflow-wrap: anywhere;
  word-break: normal;
  transition: background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.enrm-text tbody tr:last-child td {
  border-bottom: none !important;
}
.enrm-text tbody tr:hover td {
  background-color: var(--lumen-tbl-row-hover) !important;
}
.enrm-text thead th:first-child:not(:last-child),
.enrm-text tbody td:first-child:not(:last-child) {
  position: sticky;
  inset-inline-start: 0;
  min-inline-size: 120px;
  max-inline-size: 280px;
  border-inline-end: 1px solid var(--lumen-tbl-border) !important;
}
.enrm-text thead th:first-child:not(:last-child) {
  z-index: 3;
}
.enrm-text tbody td:first-child:not(:last-child) {
  z-index: 1;
  font-weight: 500;
  background-color: var(--lumen-tbl-bg) !important;
}
.enrm-text tbody tr:nth-child(even) td:first-child:not(:last-child) {
  background-color: color-mix(in srgb, var(--lumen-tbl-bg) 97%, var(--lumen-tbl-fg) 3%) !important;
}
.enrm-text tbody tr:hover td:first-child:not(:last-child) {
  background-color: var(--lumen-tbl-row-hover) !important;
}
.enrm-text td code,
.enrm-text th code {
  white-space: normal !important;
  overflow-wrap: anywhere !important;
  word-break: normal !important;
  font-family: var(--lumen-tbl-font-mono) !important;
  font-size: 0.88em !important;
  line-height: 1.7 !important;
  padding: 1px 5px !important;
  border-radius: 4px !important;
  background-color: var(--lumen-tbl-code-bg) !important;
  border: 1px solid var(--lumen-tbl-code-border) !important;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
@media (max-width: 640px) {
  .enrm-text thead th:first-child:not(:last-child),
  .enrm-text tbody td:first-child:not(:last-child) {
    position: static;
  }
  .enrm-text thead th:first-child:not(:last-child) {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
  }
}

/* ── Lumen Prompt Assist floating card (shares /btw tokens & warm thread) ── */
.lumen-pa-root {
  position: fixed;
  z-index: 9510;
  pointer-events: none;
  font-family: var(--lumen-btw-font-ui);
  color: var(--lumen-btw-fg);
}
.lumen-pa-card {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: min(62vh, 520px);
  border-radius: 13px;
  border: 1px solid var(--lumen-btw-border);
  background: var(--lumen-btw-bg);
  box-shadow: var(--lumen-btw-shadow);
  overflow: hidden;
}
.lumen-pa-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--lumen-btw-header-bg);
  border-bottom: 1px solid var(--lumen-btw-divider);
}
.lumen-pa-header-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.lumen-pa-star {
  color: var(--lumen-btw-star-lavender);
  font-size: 13px;
  line-height: 1;
}
.lumen-pa-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--lumen-btw-fg);
  white-space: nowrap;
}
.lumen-pa-subtitle {
  font-size: 11px;
  color: var(--lumen-btw-fg-subtle);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lumen-pa-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-height: 54px;
}
.lumen-pa-cand {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--lumen-btw-divider);
  background: var(--lumen-btw-header-bg);
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.lumen-pa-cand:hover {
  border-color: var(--lumen-btw-border);
  background: var(--lumen-btw-hover);
}
.lumen-pa-cand-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lumen-pa-cand-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--lumen-btw-fg);
  min-width: 0;
}
.lumen-pa-cand-rationale {
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--lumen-btw-fg-muted);
}
.lumen-pa-prompt-box {
  font-family: var(--lumen-btw-font-ui);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--lumen-btw-fg);
  background: var(--lumen-btw-input-bg);
  border: 1px solid var(--lumen-btw-divider);
  border-radius: 8px;
  padding: 8px 10px;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.lumen-pa-summary {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--lumen-btw-star-blue);
  background: var(--lumen-btw-pill-bg);
  border: 1px solid var(--lumen-btw-pill-border);
  border-radius: 8px;
  padding: 6px 9px;
}
.lumen-pa-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--lumen-btw-divider);
  background: var(--lumen-btw-header-bg);
}
.lumen-pa-footer-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.lumen-pa-tone-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--lumen-btw-seg-bg);
  border: 1px solid var(--lumen-btw-divider);
}

:root[data-paseo-ambient-motion="false"] .lumen-mascot-layer,
:root[data-paseo-dormant="true"] .lumen-mascot-layer {
  will-change: auto !important;
}
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f1,
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f2,
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f3,
:root[data-paseo-ambient-motion="false"] .lumen-dot-pulse,
:root[data-paseo-ambient-motion="false"] .lumen-node-active,
:root[data-paseo-ambient-motion="false"] .lumen-ellipsis > span,
:root[data-paseo-ambient-motion="false"] .lumen-btw-activity-dot,
:root[data-paseo-ambient-motion="false"] .lumen-btw-caret {
  animation: none !important;
}
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f1,
:root[data-paseo-ambient-motion="false"] .lumen-ellipsis > span,
:root[data-paseo-dormant="true"] .lumen-mascot-f1,
:root[data-paseo-dormant="true"] .lumen-ellipsis > span {
  opacity: 1 !important;
  transform: none !important;
}
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f2,
:root[data-paseo-ambient-motion="false"] .lumen-mascot-f3,
:root[data-paseo-dormant="true"] .lumen-mascot-f2,
:root[data-paseo-dormant="true"] .lumen-mascot-f3 {
  opacity: 0 !important;
}
:root[data-paseo-dormant="true"] .lumen-mascot-f1,
:root[data-paseo-dormant="true"] .lumen-mascot-f2,
:root[data-paseo-dormant="true"] .lumen-mascot-f3,
:root[data-paseo-dormant="true"] .lumen-dot-pulse,
:root[data-paseo-dormant="true"] .lumen-node-active,
:root[data-paseo-dormant="true"] .lumen-ellipsis > span,
:root[data-paseo-dormant="true"] .lumen-chevron,
:root[data-paseo-dormant="true"] .lumen-summary,
:root[data-paseo-dormant="true"] .lumen-step-card,
:root[data-paseo-dormant="true"] .lumen-collapse,
:root[data-paseo-dormant="true"] .lumen-copy-btn,
:root[data-paseo-dormant="true"] .lumen-btw-card,
:root[data-paseo-dormant="true"] .lumen-btw-model-btn,
:root[data-paseo-dormant="true"] .lumen-btw-seg-btn,
:root[data-paseo-dormant="true"] .lumen-btw-icon-btn,
:root[data-paseo-dormant="true"] .lumen-btw-picker-btn,
:root[data-paseo-dormant="true"] .lumen-btw-action-btn,
:root[data-paseo-dormant="true"] .lumen-btw-textarea,
:root[data-paseo-dormant="true"] .lumen-btw-send-btn,
:root[data-paseo-dormant="true"] .lumen-btw-activity-dot,
:root[data-paseo-dormant="true"] .lumen-btw-caret,
:root[data-paseo-dormant="true"] .lumen-pa-cand,
:root[data-paseo-dormant="true"] .lumen-sel-pill,
:root[data-paseo-dormant="true"] .enrm-text tbody td {
  animation: none !important;
  transition: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .lumen-mascot-layer {
    will-change: auto !important;
  }
  .lumen-mascot-f1,
  .lumen-mascot-f2,
  .lumen-mascot-f3,
  .lumen-dot-pulse,
  .lumen-node-active,
  .lumen-ellipsis > span,
  .lumen-chevron,
  .lumen-summary,
  .lumen-step-card,
  .lumen-collapse,
  .lumen-copy-btn,
  .lumen-btw-card,
  .lumen-btw-activity-dot,
  .lumen-btw-caret,
  .lumen-pa-cand,
  .lumen-sel-pill,
  .enrm-text tbody td {
    animation: none !important;
    transition: none !important;
  }
  .lumen-mascot-f1,
  .lumen-ellipsis > span {
    opacity: 1 !important;
    transform: none !important;
  }
  .lumen-mascot-f2,
  .lumen-mascot-f3 {
    opacity: 0 !important;
  }
}
`;

export function installLumenStyles(): () => void {
  if (typeof document === "undefined") return () => {};
  let style = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    document.head.appendChild(style);
  }
  style.textContent = LUMEN_CSS;
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    existing?.remove();
  };
}
