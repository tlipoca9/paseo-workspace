import { StyleSheet } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export type Theme = PluginSurfaceProps["theme"];

export function palette(theme: Theme) {
  const c = theme.colors;
  return {
    ...c,
    card: c.surface1,
    inset: c.surface2,
    hover: c.surface3,
    border: c.border,
    borderSubtle: c.border,
    dangerTint: c.statusDangerTint,
    code: c.surfaceCode,
    userSurface: c.surface2,
    userBorder: c.borderStrong,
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
  title: { fontSize: 20, lineHeight: 28, fontWeight: "600" },
  heading: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  body: { fontSize: 13, lineHeight: 20 },
  caption: { fontSize: 12, lineHeight: 18 },
  label: { fontSize: 12, lineHeight: 18, fontWeight: "600" },
});
