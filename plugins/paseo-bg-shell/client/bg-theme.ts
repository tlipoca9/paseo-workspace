import { Platform } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { BgTaskStatus } from "../shared/contracts.ts";

export type BgThemeColors = PluginTheme["colors"];

export interface BgTokens {
  isDark: boolean;
  surface0: string;
  surface1: string;
  surface2: string;
  codeWell: string;
  border: string;
  hairline: string;
  foreground: string;
  foregroundMuted: string;
  foregroundSubtle: string;
  accent: string;
  accentForeground: string;
  accentTint: string;
  accentBorder: string;
  success: string;
  successTint: string;
  successBorder: string;
  warning: string;
  warningTint: string;
  warningBorder: string;
  danger: string;
  dangerTint: string;
  dangerBorder: string;
  neutralTint: string;
  monoFont: string;
}

export interface StatusPresentation {
  /** Verified Lucide icon name in Paseo's lucide-react-native catalog. */
  icon: "CircleDot" | "CircleCheck" | "CircleX" | "CircleStop" | "Clock" | "TriangleAlert";
  color: string;
  tint: string;
  border: string;
}

export function parseColorRgb(color: string): [number, number, number] | null {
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

export function isDarkColor(color: string): boolean {
  const rgb = parseColorRgb(color);
  if (!rgb) return true;
  const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return luminance < 0.5;
}

export function withAlpha(color: string, alpha: number, fallback: string): string {
  const rgb = parseColorRgb(color);
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function shiftColor(color: string, delta: number, fallback: string): string {
  const rgb = parseColorRgb(color);
  if (!rgb) return fallback;
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `rgb(${clamp(rgb[0] + delta)}, ${clamp(rgb[1] + delta)}, ${clamp(rgb[2] + delta)})`;
}

const MONO_FONT =
  Platform.select({
    ios: "Menlo",
    android: "monospace",
    default: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  }) ?? "monospace";

export function deriveBgTokens(colors: BgThemeColors): BgTokens {
  const isDark = isDarkColor(colors.surface0);
  const tintAlpha = isDark ? 0.16 : 0.11;
  const borderAlpha = isDark ? 0.34 : 0.26;

  return {
    isDark,
    surface0: colors.surface0,
    surface1: colors.surface1,
    surface2: colors.surface2,
    codeWell: isDark
      ? shiftColor(colors.surface0, -6, colors.surface0)
      : shiftColor(colors.surface1, -4, colors.surface1),
    border: colors.border,
    hairline: withAlpha(colors.border, isDark ? 0.72 : 0.85, colors.border),
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    foregroundSubtle: withAlpha(colors.foregroundMuted, isDark ? 0.76 : 0.8, colors.foregroundMuted),
    accent: colors.accent,
    accentForeground: colors.accentForeground,
    accentTint: withAlpha(colors.accent, tintAlpha, colors.surface2),
    accentBorder: withAlpha(colors.accent, borderAlpha, colors.border),
    success: colors.statusSuccess,
    successTint: withAlpha(colors.statusSuccess, tintAlpha, colors.surface2),
    successBorder: withAlpha(colors.statusSuccess, borderAlpha, colors.border),
    warning: colors.statusWarning,
    warningTint: withAlpha(colors.statusWarning, tintAlpha, colors.surface2),
    warningBorder: withAlpha(colors.statusWarning, borderAlpha, colors.border),
    danger: colors.statusDanger,
    dangerTint: withAlpha(colors.statusDanger, tintAlpha, colors.surface2),
    dangerBorder: withAlpha(colors.statusDanger, borderAlpha, colors.border),
    neutralTint: withAlpha(colors.foregroundMuted, isDark ? 0.14 : 0.1, colors.surface2),
    monoFont: MONO_FONT,
  };
}

export function getStatusPresentation(status: BgTaskStatus, tokens: BgTokens): StatusPresentation {
  switch (status) {
    case "running":
      return {
        icon: "CircleDot",
        color: tokens.accent,
        tint: tokens.accentTint,
        border: tokens.accentBorder,
      };
    case "completed":
      return {
        icon: "CircleCheck",
        color: tokens.success,
        tint: tokens.successTint,
        border: tokens.successBorder,
      };
    case "failed":
      return {
        icon: "CircleX",
        color: tokens.danger,
        tint: tokens.dangerTint,
        border: tokens.dangerBorder,
      };
    case "killed":
      return {
        icon: "CircleStop",
        color: tokens.foregroundMuted,
        tint: tokens.neutralTint,
        border: tokens.border,
      };
    case "timed_out":
      return {
        icon: "Clock",
        color: tokens.warning,
        tint: tokens.warningTint,
        border: tokens.warningBorder,
      };
    case "interrupted":
      return {
        icon: "TriangleAlert",
        color: tokens.warning,
        tint: tokens.warningTint,
        border: tokens.warningBorder,
      };
  }
}
