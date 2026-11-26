import type { PluginThemeContribution } from "@getpaseo/plugin";

/**
 * Ghostty-skinned dark theme and clean neutral light theme for paseo-lumen.
 *
 * Uses Paseo's proven Ghostty neutral slate-gray surface hierarchy verbatim
 * (`#21252d` sidebar -> `#282c34` canvas -> `#2f333d` raised -> `#383c48` control),
 * keeping borders, muted text, and terminal `brightBlack` (`ring`) strictly neutral
 * while applying Gemini-chan's soft periwinkle-lavender accent (`#b0a8fc` / `#6858e0`).
 *
 * Theme IDs stay stable (`lumen-starlight` / `lumen-daylight`) so active selections
 * refresh in place on plugin reload.
 */
export const LUMEN_DARK_THEME: PluginThemeContribution = {
  id: "lumen-starlight",
  name: "Lumen Dark",
  appearance: "dark",
  colors: {
    background: "#282c34",
    foreground: "#fafafa",
    raised: "#2f333d",
    control: "#383c48",
    border: "#353a47",
    accent: "#b0a8fc",
    mutedForeground: "#c8ccd8",
    ring: "#636a7e",
    sidebar: "#21252d",
    surface3: "#4a4f5e",
    surface4: "#5b6175",
    foregroundExtraMuted: "#9aa0b0",
  },
};

export const LUMEN_LIGHT_THEME: PluginThemeContribution = {
  id: "lumen-daylight",
  name: "Lumen Light",
  appearance: "light",
  colors: {
    background: "#ffffff",
    foreground: "#1a1a1e",
    raised: "#fafafa",
    control: "#f4f4f5",
    border: "#e4e4e7",
    accent: "#6858e0",
    mutedForeground: "#62626c",
    ring: "#71717a",
    sidebar: "#f4f4f5",
    surface3: "#e4e4e7",
    surface4: "#d4d4d8",
    foregroundExtraMuted: "#7a7a84",
  },
};

export const LUMEN_THEMES: readonly PluginThemeContribution[] = [
  LUMEN_DARK_THEME,
  LUMEN_LIGHT_THEME,
];
