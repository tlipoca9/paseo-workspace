import { Platform, StyleSheet, type TextProps } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export type Theme = PluginSurfaceProps["theme"];

// Match Beautiful Chat's card, block, and chip hierarchy without depending on another plugin.
export const radius = { card: 12, block: 8, chip: 5 } as const;
export const fontMono =
  Platform.OS === "web" || Platform.OS === "ios" ? "Menlo" : "monospace";

// Paseo's global UI font rule excludes data-pmono and its descendants.
export const monoText = { dataSet: { pmono: true } } as unknown as TextProps;

function alpha(color: string, opacity: number) {
  let hex = color.replace(/^#/, "");
  if (hex.length === 3 || hex.length === 4)
    hex = [...hex].map((c) => c + c).join("");
  if (color.startsWith("#") && /^[\da-f]{6}([\da-f]{2})?$/i.test(hex)) {
    const channel = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    return `rgba(${channel(0)}, ${channel(2)}, ${channel(4)}, ${opacity * (hex.length === 8 ? channel(6) / 255 : 1)})`;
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
  const [r, g, b] = alpha(c.surface0, 1)
    .match(/[\d.]+/g)
    ?.map(Number) ?? [0, 0, 0];
  const dark = (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
  return {
    ...c,
    card: alpha(c.foreground, 0.03),
    inset: alpha(c.foreground, 0.045),
    hover: alpha(c.foreground, 0.06),
    border: alpha(c.foreground, 0.1),
    borderSubtle: alpha(c.foreground, 0.06),
    dangerTint: alpha(c.statusDanger, 0.08),
    code: dark ? "rgba(0, 0, 0, 0.22)" : alpha(c.foreground, 0.03),
    userSurface: alpha(c.foreground, dark ? 0.1 : 0.06),
    userBorder: alpha(c.foreground, dark ? 0.14 : 0.12),
  };
}

export const styles = StyleSheet.create({
  page: {
    width: "100%",
    maxWidth: 800,
    alignSelf: "center",
    padding: 16,
    paddingBottom: 32,
  },
  stack: { gap: 12 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  card: { borderWidth: 1, borderRadius: radius.card, padding: 16, gap: 12 },
  title: { fontSize: 20, lineHeight: 28, fontWeight: "600" },
  heading: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  body: { fontSize: 13, lineHeight: 20 },
  caption: { fontSize: 12, lineHeight: 18 },
  label: { fontSize: 12, lineHeight: 18, fontWeight: "600" },
  code: { fontFamily: fontMono, fontSize: 12, lineHeight: 19 },
});
