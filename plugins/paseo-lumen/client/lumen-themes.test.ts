import assert from "node:assert/strict";
import test from "node:test";
import { LUMEN_THEMES } from "./lumen-themes.ts";

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function relativeLuminance(hex: string): number {
  const value = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("Lumen themes satisfy Paseo's schema and WCAG contrast floors", () => {
  assert.equal(LUMEN_THEMES.length, 2);
  assert.deepEqual(
    LUMEN_THEMES.map((t) => t.id),
    ["lumen-starlight", "lumen-daylight"],
  );

  const dark = LUMEN_THEMES.find((t) => t.id === "lumen-starlight")!;
  assert.equal(dark.appearance, "dark");
  assert.equal(dark.colors.background, "#1b1d26");
  assert.equal(dark.colors.raised, "#222531");
  assert.equal(dark.colors.control, "#2d3142");
  assert.equal(dark.colors.sidebar, "#161820");

  const light = LUMEN_THEMES.find((t) => t.id === "lumen-daylight")!;
  assert.equal(light.appearance, "light");
  assert.equal(light.colors.background, "#faf8f4");
  assert.equal(light.colors.raised, "#ffffff");
  assert.equal(light.colors.control, "#ede8de");
  assert.equal(light.colors.sidebar, "#f3f0ea");

  for (const theme of LUMEN_THEMES) {
    const c = theme.colors;
    for (const [key, value] of Object.entries(c)) {
      assert.match(value as string, HEX_COLOR, `${theme.id}.${key} must be a hex color`);
    }

    // Body and secondary text meet WCAG AA/AAA on main and raised surfaces
    assert.ok(contrastRatio(c.foreground, c.background) >= 12, `${theme.id} fg/bg`);
    assert.ok(contrastRatio(c.foreground, c.raised) >= 11, `${theme.id} fg/raised`);
    assert.ok(contrastRatio(c.mutedForeground, c.background) >= 4.5, `${theme.id} muted/bg`);
    assert.ok(contrastRatio(c.mutedForeground, c.raised) >= 4.5, `${theme.id} muted/raised`);

    // Accent carries `colors.background` as accentForeground on filled buttons in Paseo
    assert.ok(contrastRatio(c.accent!, c.background) >= 4.5, `${theme.id} accent/bg`);
    // Ring also serves as terminalBrightBlack: keep it readable and neutral
    assert.ok(contrastRatio(c.ring, c.background) >= 2.5, `${theme.id} ring/bg`);

    // Neutral fill (surface3) and surface step separation
    assert.ok(contrastRatio(c.background, c.surface3!) >= 1.2, `${theme.id} surface3 step`);
    assert.ok(contrastRatio(c.foreground, c.surface3!) >= 4.5, `${theme.id} fg/surface3`);
    assert.ok(contrastRatio(c.raised, c.control) >= 1.04, `${theme.id} raised->control`);

    // Tertiary text stays legible on page while quieter than muted text
    assert.ok(
      contrastRatio(c.foregroundExtraMuted!, c.background) >= 3.5,
      `${theme.id} extraMuted/bg`,
    );
    assert.ok(
      contrastRatio(c.foregroundExtraMuted!, c.background) <
        contrastRatio(c.mutedForeground, c.background),
      `${theme.id} extraMuted quieter than muted`,
    );
  }
});
