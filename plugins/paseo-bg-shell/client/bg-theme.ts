import type { PluginTheme } from "@getpaseo/plugin";
import type { BadgeTone } from "@getpaseo/plugin/client/ui";
import type { BgTaskStatus } from "../shared/contracts.ts";

export interface BgTokens {
  readonly isDark: boolean;
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly surface3: string;
  readonly surfaceCode: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly foregroundSubtle: string;
  readonly accent: string;
  readonly accentText: string;
  readonly accentForeground: string;
  readonly destructive: string;
  readonly success: string;
  readonly successTint: string;
  readonly warning: string;
  readonly warningTint: string;
  readonly danger: string;
  readonly dangerTint: string;
  readonly info: string;
  readonly infoTint: string;
  readonly radius: PluginTheme["radius"];
  readonly spacing: PluginTheme["spacing"];
  readonly fontSize: PluginTheme["fontSize"];
  readonly monoFont: string;
}

export interface StatusPresentation {
  /** Verified Lucide icon name in Paseo's lucide-react-native catalog. */
  readonly icon: "CircleDot" | "CircleCheck" | "CircleX" | "CircleStop" | "Clock" | "TriangleAlert";
  readonly badgeTone: BadgeTone;
  readonly color: string;
  readonly tint: string;
}

export function deriveBgTokens(theme: PluginTheme): BgTokens {
  const { colors, radius, spacing, fontSize, fontFamily, appearance } = theme;
  return {
    isDark: appearance === "dark",
    surface0: colors.surface0,
    surface1: colors.surface1,
    surface2: colors.surface2,
    surface3: colors.surface3,
    surfaceCode: colors.surfaceCode,
    border: colors.border,
    borderStrong: colors.borderStrong,
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    foregroundSubtle: colors.foregroundSubtle,
    accent: colors.accent,
    accentText: colors.accentText,
    accentForeground: colors.accentForeground,
    destructive: colors.destructive,
    success: colors.statusSuccess,
    successTint: colors.statusSuccessTint,
    warning: colors.statusWarning,
    warningTint: colors.statusWarningTint,
    danger: colors.statusDanger,
    dangerTint: colors.statusDangerTint,
    info: colors.statusInfo,
    infoTint: colors.statusInfoTint,
    radius,
    spacing,
    fontSize,
    monoFont: fontFamily.mono,
  };
}

export function getStatusPresentation(status: BgTaskStatus, tokens: BgTokens): StatusPresentation {
  switch (status) {
    case "running":
      return {
        icon: "CircleDot",
        badgeTone: "accent",
        color: tokens.accent,
        tint: tokens.infoTint,
      };
    case "completed":
      return {
        icon: "CircleCheck",
        badgeTone: "success",
        color: tokens.success,
        tint: tokens.successTint,
      };
    case "failed":
      return {
        icon: "CircleX",
        badgeTone: "danger",
        color: tokens.danger,
        tint: tokens.dangerTint,
      };
    case "killed":
      return {
        icon: "CircleStop",
        badgeTone: "neutral",
        color: tokens.foregroundMuted,
        tint: tokens.surface2,
      };
    case "timed_out":
      return {
        icon: "Clock",
        badgeTone: "warning",
        color: tokens.warning,
        tint: tokens.warningTint,
      };
    case "interrupted":
      return {
        icon: "TriangleAlert",
        badgeTone: "warning",
        color: tokens.warning,
        tint: tokens.warningTint,
      };
  }
}
