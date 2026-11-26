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
  // Gemini-chan starlight palette
  starBlue: string;
  starLavender: string;
  starLilac: string;
  geminiSurface: string;
  geminiBorder: string;
  geminiBorderHover: string;
  geminiRail: string;
  thoughtBg: string;
  thoughtBorder: string;
  // Code & diff tokens
  diffAddBg: string;
  diffAddFg: string;
  diffRemoveBg: string;
  diffRemoveFg: string;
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

function isDarkColor(color: string): boolean {
  const rgb = parseColorRgb(color);
  if (!rgb) return true;
  const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return luminance < 0.5;
}

const tokenCache = new WeakMap<PluginThemeColors, LumenTokens>();

export function getLumenTokens(colors: PluginThemeColors): LumenTokens {
  const cached = tokenCache.get(colors);
  if (cached) return cached;

  const isDark = isDarkColor(colors.surface0);
  const starBlue = isDark ? "#89B4FF" : "#3E75E0";
  const starLavender = isDark ? "#AE8EFF" : "#7152D9";
  const starLilac = isDark ? "#E7A6FF" : "#B258CF";

  const tokens: LumenTokens = {
    isDark,
    surface0: colors.surface0,
    surface1: colors.surface1,
    surface2: colors.surface2,
    surfaceRaised: isDark ? "rgba(255, 255, 255, 0.032)" : "rgba(15, 23, 42, 0.025)",
    surfaceBody: isDark ? "rgba(12, 14, 22, 0.34)" : "rgba(248, 249, 253, 0.78)",
    surfaceCode: isDark ? "rgba(8, 10, 16, 0.62)" : "rgba(243, 245, 250, 0.92)",
    border: colors.border,
    borderSubtle: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.09)",
    borderHover: isDark ? "rgba(174, 142, 255, 0.34)" : "rgba(113, 82, 217, 0.28)",
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    foregroundSubtle: withAlpha(
      colors.foregroundMuted,
      isDark ? 0.72 : 0.76,
      colors.foregroundMuted,
    ),
    accent: colors.accent,
    accentBg: withAlpha(colors.accent, isDark ? 0.13 : 0.09, "rgba(137, 180, 255, 0.12)"),
    accentBorder: withAlpha(colors.accent, isDark ? 0.34 : 0.28, "rgba(137, 180, 255, 0.32)"),
    success: colors.statusSuccess,
    successBg: withAlpha(colors.statusSuccess, isDark ? 0.14 : 0.11, "rgba(63, 185, 80, 0.14)"),
    warning: colors.statusWarning,
    warningBg: withAlpha(colors.statusWarning, isDark ? 0.14 : 0.12, "rgba(210, 153, 34, 0.14)"),
    danger: colors.statusDanger,
    dangerBg: withAlpha(colors.statusDanger, isDark ? 0.14 : 0.1, "rgba(248, 81, 73, 0.14)"),
    dangerBorder: withAlpha(colors.statusDanger, isDark ? 0.36 : 0.28, "rgba(248, 81, 73, 0.34)"),
    starBlue,
    starLavender,
    starLilac,
    geminiSurface: isDark ? "rgba(154, 134, 255, 0.11)" : "rgba(124, 96, 235, 0.07)",
    geminiBorder: isDark ? "rgba(174, 142, 255, 0.26)" : "rgba(124, 96, 235, 0.22)",
    geminiBorderHover: isDark ? "rgba(174, 142, 255, 0.44)" : "rgba(124, 96, 235, 0.36)",
    geminiRail: isDark
      ? "linear-gradient(180deg, rgba(137, 180, 255, 0.52) 0%, rgba(174, 142, 255, 0.44) 55%, rgba(231, 166, 255, 0.28) 100%)"
      : "linear-gradient(180deg, rgba(62, 117, 224, 0.34) 0%, rgba(113, 82, 217, 0.30) 55%, rgba(178, 88, 207, 0.20) 100%)",
    thoughtBg: isDark ? "rgba(174, 142, 255, 0.055)" : "rgba(113, 82, 217, 0.045)",
    thoughtBorder: isDark ? "rgba(174, 142, 255, 0.20)" : "rgba(113, 82, 217, 0.17)",
    diffAddBg: isDark ? "rgba(63, 185, 80, 0.14)" : "rgba(34, 160, 72, 0.11)",
    diffAddFg: isDark ? "#7EE787" : "#1A7F37",
    diffRemoveBg: isDark ? "rgba(248, 81, 73, 0.14)" : "rgba(218, 54, 51, 0.10)",
    diffRemoveFg: isDark ? "#FFA198" : "#CF222E",
    diffHunkFg: isDark ? "#A5C8FF" : "#3E75E0",
    syntax: isDark
      ? {
          keyword: "#C9A8FF",
          string: "#A5D6FF",
          comment: "#7D8590",
          number: "#F2B880",
          property: "#89D4CE",
        }
      : {
          keyword: "#6F42C1",
          string: "#0A3069",
          comment: "#6E7781",
          number: "#953800",
          property: "#0550AE",
        },
    tones: {
      read: {
        fg: isDark ? "#89B4FF" : "#2F66D0",
        bg: isDark ? "rgba(137, 180, 255, 0.13)" : "rgba(47, 102, 208, 0.09)",
        border: isDark ? "rgba(137, 180, 255, 0.26)" : "rgba(47, 102, 208, 0.18)",
      },
      edit: {
        fg: isDark ? "#B89BFF" : "#6E4AD1",
        bg: isDark ? "rgba(184, 155, 255, 0.13)" : "rgba(110, 74, 209, 0.09)",
        border: isDark ? "rgba(184, 155, 255, 0.26)" : "rgba(110, 74, 209, 0.18)",
      },
      write: {
        fg: isDark ? "#D7A6FF" : "#8F48C4",
        bg: isDark ? "rgba(215, 166, 255, 0.13)" : "rgba(143, 72, 196, 0.09)",
        border: isDark ? "rgba(215, 166, 255, 0.26)" : "rgba(143, 72, 196, 0.18)",
      },
      shell: {
        fg: isDark ? "#9EB2CC" : "#495B75",
        bg: isDark ? "rgba(158, 178, 204, 0.12)" : "rgba(73, 91, 117, 0.09)",
        border: isDark ? "rgba(158, 178, 204, 0.22)" : "rgba(73, 91, 117, 0.16)",
      },
      git: {
        fg: isDark ? "#F09B8A" : "#C4523E",
        bg: isDark ? "rgba(240, 155, 138, 0.13)" : "rgba(196, 82, 62, 0.09)",
        border: isDark ? "rgba(240, 155, 138, 0.25)" : "rgba(196, 82, 62, 0.18)",
      },
      search: {
        fg: isDark ? "#7AD6E6" : "#177C8F",
        bg: isDark ? "rgba(122, 214, 230, 0.12)" : "rgba(23, 124, 143, 0.09)",
        border: isDark ? "rgba(122, 214, 230, 0.24)" : "rgba(23, 124, 143, 0.17)",
      },
      fetch: {
        fg: isDark ? "#7ECAE8" : "#227599",
        bg: isDark ? "rgba(126, 202, 232, 0.12)" : "rgba(34, 117, 153, 0.09)",
        border: isDark ? "rgba(126, 202, 232, 0.24)" : "rgba(34, 117, 153, 0.17)",
      },
      mcp: {
        fg: isDark ? "#E0A8FF" : "#9345C7",
        bg: isDark ? "rgba(224, 168, 255, 0.13)" : "rgba(147, 69, 199, 0.09)",
        border: isDark ? "rgba(224, 168, 255, 0.25)" : "rgba(147, 69, 199, 0.18)",
      },
      task: {
        fg: isDark ? "#F0A3D6" : "#B5458F",
        bg: isDark ? "rgba(240, 163, 214, 0.13)" : "rgba(181, 69, 143, 0.09)",
        border: isDark ? "rgba(240, 163, 214, 0.25)" : "rgba(181, 69, 143, 0.18)",
      },
      neutral: {
        fg: colors.foregroundMuted,
        bg: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.05)",
        border: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.10)",
      },
    },
    fontUi: 'var(--paseo-ui-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    fontMono:
      'var(--paseo-mono-font, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
  };

  tokenCache.set(colors, tokens);
  return tokens;
}

const STYLE_ELEMENT_ID = "paseo-lumen-styles";

const LUMEN_CSS = `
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
  width: 44px;
  height: 44px;
  border-radius: 10px;
  border: 1px solid rgba(155, 134, 255, 0.55);
  background: radial-gradient(
    circle at 30% 18%,
    rgba(66, 133, 244, 0.42) 0%,
    rgba(155, 114, 203, 0.30) 56%,
    rgba(217, 101, 112, 0.22) 100%
  );
  box-shadow:
    0 0 14px rgba(138, 120, 255, 0.32),
    inset 0 0 10px rgba(137, 180, 255, 0.22);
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
  will-change: transform, opacity;
}
.lumen-mascot-f1 {
  transform-origin: 50% 96%;
  animation: lumen-mascot-motion 3.4s ease-in-out infinite;
}
.lumen-mascot-f2 {
  transform-origin: 50% 96%;
  opacity: 0;
  animation: lumen-mascot-motion 3.4s ease-in-out infinite, lumen-mascot-f2 3.4s ease-in-out infinite;
}
.lumen-mascot-f3 {
  transform-origin: 50% 96%;
  opacity: 0;
  animation: lumen-mascot-motion 3.4s ease-in-out infinite, lumen-mascot-f3 3.4s ease-in-out infinite;
}
.lumen-mascot-idle {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: 1px solid rgba(174, 142, 255, 0.28);
  background-color: rgba(174, 142, 255, 0.11);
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
  animation: lumen-ellipsis-wave 1.35s ease-in-out infinite;
}
.lumen-ellipsis > span:nth-child(2) {
  animation-delay: 0.18s;
}
.lumen-ellipsis > span:nth-child(3) {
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
@media (prefers-reduced-motion: reduce) {
  .lumen-mascot-f1,
  .lumen-mascot-f2,
  .lumen-mascot-f3,
  .lumen-dot-pulse,
  .lumen-node-active,
  .lumen-ellipsis > span,
  .lumen-chevron,
  .lumen-summary,
  .lumen-step-card,
  .lumen-collapse {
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
    style.textContent = LUMEN_CSS;
    document.head.appendChild(style);
  }
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    existing?.remove();
  };
}
