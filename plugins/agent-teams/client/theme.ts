import { Platform, StyleSheet, type TextProps, type TextStyle } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export type Theme = PluginSurfaceProps["theme"];
export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

// Match Beautiful Chat's surface hierarchy without its runtime or embedded fonts.
export const radius = { card: 12, block: 8, chip: 5 } as const;
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const fontMono = Platform.OS === "web" || Platform.OS === "ios" ? "Menlo" : "monospace";
export const monoText = { dataSet: { pmono: true } } as unknown as TextProps;

function alpha(color: string, opacity: number) {
  let hex = color.replace(/^#/, "");
  if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join("");
  if (color.startsWith("#") && /^[\da-f]{6}([\da-f]{2})?$/i.test(hex)) {
    const channel = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    return `rgba(${channel(0)}, ${channel(2)}, ${channel(4)}, ${
      opacity * (hex.length === 8 ? channel(6) / 255 : 1)
    })`;
  }
  const channels = /^rgba?\(([^)]+)\)$/i
    .exec(color)?.[1]
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number);
  if (channels && channels.length >= 3 && channels.every(Number.isFinite)) {
    return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${opacity * (channels[3] ?? 1)})`;
  }
  return color;
}

export function palette(theme: Theme) {
  const c = theme.colors;
  return {
    ...c,
    card: alpha(c.foreground, 0.025),
    inset: alpha(c.foreground, 0.045),
    hover: alpha(c.foreground, 0.075),
    border: alpha(c.foreground, 0.12),
    borderSubtle: alpha(c.foreground, 0.07),
    tones: {
      neutral: {
        icon: c.foregroundMuted,
        background: alpha(c.foreground, 0.06),
      },
      accent: { icon: c.accent, background: alpha(c.accent, 0.12) },
      success: {
        icon: c.statusSuccess,
        background: alpha(c.statusSuccess, 0.1),
      },
      warning: {
        icon: c.statusWarning,
        background: alpha(c.statusWarning, 0.1),
      },
      danger: { icon: c.statusDanger, background: alpha(c.statusDanger, 0.08) },
    },
  };
}

// Long model names, paths, and errors must wrap on web as they do in native text.
const wrap: TextStyle = Platform.OS === "web" ? ({ overflowWrap: "anywhere" } as TextStyle) : {};

export const styles = StyleSheet.create({
  page: {
    width: "100%",
    maxWidth: 840,
    alignSelf: "center",
    gap: space.xl,
    padding: space.lg,
    paddingBottom: space.xxl,
  },
  section: { gap: space.md, minWidth: 0 },
  stack: { gap: space.lg, minWidth: 0 },
  group: { gap: space.sm, minWidth: 0 },
  field: { gap: space.xs, minWidth: 0 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.sm,
    minWidth: 0,
  },
  between: { justifyContent: "space-between" },
  grow: { flex: 1, minWidth: 0 },
  card: {
    borderWidth: 1,
    borderRadius: radius.card,
    padding: space.lg,
    gap: space.lg,
    minWidth: 0,
  },
  inset: {
    padding: space.md,
    borderRadius: radius.block,
    gap: space.md,
    minWidth: 0,
  },
  text: { minWidth: 0, maxWidth: "100%", flexShrink: 1, ...wrap },
  title: { fontSize: 20, lineHeight: 28, fontWeight: "600" },
  heading: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  body: { fontSize: 13, lineHeight: 20 },
  caption: { fontSize: 12, lineHeight: 18 },
  label: { fontSize: 12, lineHeight: 18, fontWeight: "600" },
  code: { fontFamily: fontMono, fontSize: 12, lineHeight: 20 },
  divider: { borderTopWidth: 1, paddingTop: space.lg },
  input: {
    minWidth: 0,
    width: "100%",
    minHeight: 44,
    padding: space.md,
    borderWidth: 1,
    borderRadius: radius.block,
    fontSize: 13,
    lineHeight: 20,
  },
  multiline: { minHeight: 96, textAlignVertical: "top" },
  action: {
    minHeight: 40,
    maxWidth: "100%",
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderWidth: 1,
    borderRadius: radius.block,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    alignSelf: "flex-start",
    maxWidth: "100%",
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.chip,
  },
});
