import type { PluginThemeContribution } from "@getpaseo/plugin";

/**
 * Dark & light themes harmonized with Paseo's Lumen Twilight and Paper Light palettes.
 *
 * - `lumen-starlight`: aligns with Paseo's Lumen Twilight indigo-slate surface hierarchy
 *   (`#161820` sidebar -> `#1b1d26` canvas -> `#222531` raised -> `#2d3142` control)
 *   with serene twilight-lavender accent (`#bab2ff`).
 * - `lumen-daylight`: aligns with Paseo's Paper Light surface hierarchy
 *   (`#f3f0ea` sidebar -> `#faf8f4` canvas -> `#ffffff` raised -> `#ede8de` control)
 *   with twilight-indigo accent (`#5f52d6`).
 *
 * Theme IDs stay stable (`lumen-starlight` / `lumen-daylight`) so active selections
 * refresh in place on plugin reload.
 */
export const LUMEN_DARK_THEME: PluginThemeContribution = {
  id: "lumen-starlight",
  name: "Lumen Twilight",
  appearance: "dark",
  colors: {
    background: "#1b1d26",
    foreground: "#eff1f7",
    raised: "#222531",
    control: "#2d3142",
    border: "#272b3a",
    accent: "#bab2ff",
    mutedForeground: "#a7adc2",
    ring: "#6a728c",
    sidebar: "#161820",
    surface3: "#363b4e",
    surface4: "#464d65",
    foregroundExtraMuted: "#8c93ab",
  },
};

export const LUMEN_LIGHT_THEME: PluginThemeContribution = {
  id: "lumen-daylight",
  name: "Lumen Daylight",
  appearance: "light",
  colors: {
    background: "#faf8f4",
    foreground: "#211f1c",
    raised: "#ffffff",
    control: "#ede8de",
    border: "#e6e1d7",
    accent: "#5f52d6",
    mutedForeground: "#5e5950",
    ring: "#767065",
    sidebar: "#f3f0ea",
    surface3: "#e2dcd0",
    surface4: "#d4cdc0",
    foregroundExtraMuted: "#6e685e",
  },
};

export const LUMEN_THEMES: readonly PluginThemeContribution[] = [
  LUMEN_DARK_THEME,
  LUMEN_LIGHT_THEME,
];
