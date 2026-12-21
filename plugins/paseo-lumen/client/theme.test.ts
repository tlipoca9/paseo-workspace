import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import { getLumenTokens, LUMEN_CSS } from "./theme.ts";
import { buildPresentTokens } from "./present-styles.ts";
import {
  LUMEN_ANIMATING_ATTR,
  PASEO_AMBIENT_MOTION_ATTR,
  PASEO_DORMANT_ATTR,
} from "./animation-gate.ts";

interface CssRule {
  readonly selector: string;
  readonly body: string;
  readonly media: string | null;
}

/**
 * Lightweight deterministic parser for top-level and single-nested `@media` rules
 * in LUMEN_CSS so tests inspect actual selector/declaration pairings.
 */
function parseCssRules(css: string): CssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];

  function parseBlock(source: string, media: string | null): void {
    let idx = 0;
    while (idx < source.length) {
      const open = source.indexOf("{", idx);
      if (open === -1) break;
      const header = source.slice(idx, open).trim();
      let depth = 1;
      let cursor = open + 1;
      while (cursor < source.length && depth > 0) {
        const ch = source[cursor];
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        cursor += 1;
      }
      const body = source.slice(open + 1, cursor - 1).trim();
      if (header.startsWith("@media")) {
        parseBlock(body, header);
      } else if (!header.startsWith("@keyframes")) {
        for (const selector of header.split(",")) {
          const clean = selector.trim();
          if (clean) {
            rules.push({ selector: clean, body, media });
          }
        }
      }
      idx = cursor;
    }
  }

  parseBlock(stripped, null);
  return rules;
}

describe("LUMEN_CSS static backdrop blur removal", () => {
  it("contains zero backdrop-filter or -webkit-backdrop-filter rules", () => {
    assert.doesNotMatch(LUMEN_CSS, /backdrop-filter\s*:/i);

    const rules = parseCssRules(LUMEN_CSS);
    for (const targetSelector of [
      ".lumen-btw-card",
      ".lumen-sel-pill",
    ]) {
      const matching = rules.filter((r) => r.selector === targetSelector && r.media === null);
      assert.ok(matching.length >= 1, `expected base rule for ${targetSelector}`);
      for (const rule of matching) {
        assert.doesNotMatch(rule.body, /backdrop-filter/i);
      }
    }
  });
});

describe("LUMEN_CSS quiet host harmonization", () => {
  it("keeps /btw cards border-clean and leaves host chat-outline styles owned by Paseo", () => {
    const rules = parseCssRules(LUMEN_CSS);

    assert.equal(
      rules.some((r) => r.selector === ".lumen-btw-card::before"),
      false,
      "Lumen /btw card uses clean border styling without decorative top pseudo-elements",
    );
    assert.equal(
      rules.some((r) => r.selector.includes('[data-testid="chat-outline-rail"]')),
      false,
      "LUMEN_CSS leaves chat-outline-rail styling owned by host theme",
    );
    assert.equal(
      rules.some((r) => r.selector.includes('[data-testid="chat-outline-preview"]')),
      false,
      "LUMEN_CSS leaves chat-outline-preview styling owned by host theme",
    );
    assert.doesNotMatch(
      LUMEN_CSS,
      /linear-gradient\([^)]*#89B4FF/i,
      "LUMEN_CSS must not contain hardcoded neon rainbow gradients",
    );
  });
});

describe("LUMEN_CSS triple-gated infinite animations & idle will-change removal", () => {
  const ROOT_ACTIVE_GUARD = `:root:not([${PASEO_DORMANT_ATTR}="true"]):not([${PASEO_AMBIENT_MOTION_ATTR}="false"])`;
  const ANIMATING_ATTR_SELECTOR = `[${LUMEN_ANIMATING_ATTR}="true"]`;

  it("never puts permanent will-change on idle .lumen-mascot-layer", () => {
    const rules = parseCssRules(LUMEN_CSS);

    const baseMascotLayerRules = rules.filter(
      (r) => r.selector === ".lumen-mascot-layer" && r.media === null,
    );
    assert.ok(baseMascotLayerRules.length >= 1, "expected base .lumen-mascot-layer rule");
    for (const rule of baseMascotLayerRules) {
      assert.doesNotMatch(rule.body, /will-change/i);
    }

    const activeWillChangeRules = rules.filter(
      (r) => /will-change\s*:/i.test(r.body) && !/will-change\s*:\s*auto\b/i.test(r.body),
    );
    assert.ok(activeWillChangeRules.length >= 1, "expected gated active will-change rule for mascot layers");
    for (const rule of activeWillChangeRules) {
      assert.ok(
        rule.selector.includes(ROOT_ACTIVE_GUARD),
        `will-change rule must check host root active guard: ${rule.selector}`,
      );
      assert.ok(
        rule.selector.includes(ANIMATING_ATTR_SELECTOR),
        `will-change rule must check ${ANIMATING_ATTR_SELECTOR}: ${rule.selector}`,
      );
    }
  });

  it("triple-gates all 5 infinite animation groups and keeps base classes static", () => {
    const rules = parseCssRules(LUMEN_CSS);

    const staticBaseSelectors = [
      ".lumen-mascot-f1",
      ".lumen-mascot-f2",
      ".lumen-mascot-f3",
      ".lumen-dot-pulse",
      ".lumen-btw-activity-dot",
      ".lumen-node-active",
      ".lumen-ellipsis > span",
      ".lumen-btw-caret",
    ];
    for (const sel of staticBaseSelectors) {
      const baseRules = rules.filter((r) => r.selector === sel && r.media === null);
      assert.ok(baseRules.length >= 1, `expected base rule for ${sel}`);
      for (const rule of baseRules) {
        assert.doesNotMatch(rule.body, /\banimation\s*:/i, `base ${sel} must not declare animation`);
      }
    }

    const infiniteRules = rules.filter((r) => /animation\s*:[^;]*\binfinite\b/i.test(r.body));
    assert.ok(infiniteRules.length >= 8, `expected gated infinite rules across all 5 groups, got ${infiniteRules.length}`);

    for (const rule of infiniteRules) {
      assert.ok(
        rule.selector.includes(ROOT_ACTIVE_GUARD),
        `infinite animation must be gated on host dormancy/ambient-motion: ${rule.selector}`,
      );
      assert.ok(
        rule.selector.includes(ANIMATING_ATTR_SELECTOR),
        `infinite animation must be gated on ${ANIMATING_ATTR_SELECTOR}: ${rule.selector}`,
      );
    }

    // Confirm all 5 animation groups are represented in the gated infinite rules
    const requiredGroups: readonly { readonly name: string; readonly match: RegExp }[] = [
      { name: "mascot f1", match: /\.lumen-mascot-f1\b/ },
      { name: "mascot f2", match: /\.lumen-mascot-f2\b/ },
      { name: "mascot f3", match: /\.lumen-mascot-f3\b/ },
      { name: "status dot pulse", match: /\.lumen-dot-pulse\b/ },
      { name: "btw activity dot pulse", match: /\.lumen-btw-activity-dot\b/ },
      { name: "trail rail active node glow", match: /\.lumen-node-active\b/ },
      { name: "wave-hopping ellipsis", match: /\.lumen-ellipsis\[data-lumen-animating="true"\]\s*>\s*span\b/ },
      { name: "btw streaming caret", match: /\.lumen-btw-caret\b/ },
    ];
    for (const group of requiredGroups) {
      assert.ok(
        infiniteRules.some((r) => group.match.test(r.selector)),
        `missing gated infinite animation rule for ${group.name}`,
      );
    }
  });

  it("enforces two-tier root dormancy vs ambient-motion-off and reduced-motion rules", () => {
    const rules = parseCssRules(LUMEN_CSS);

    const infiniteTargets = [
      ".lumen-mascot-f1",
      ".lumen-mascot-f2",
      ".lumen-mascot-f3",
      ".lumen-dot-pulse",
      ".lumen-node-active",
      ".lumen-ellipsis > span",
      ".lumen-btw-activity-dot",
      ".lumen-btw-caret",
    ];
    const interactiveTransitions = [
      ".lumen-chevron",
      ".lumen-summary",
      ".lumen-step-card",
      ".lumen-collapse",
      ".lumen-copy-btn",
    ];

    const ambientDisabledPrefix = `:root[${PASEO_AMBIENT_MOTION_ATTR}="false"]`;
    const dormantPrefix = `:root[${PASEO_DORMANT_ATTR}="true"]`;

    for (const target of infiniteTargets) {
      const ambientStop = rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${ambientDisabledPrefix} ${target}` &&
          /animation\s*:\s*none\s*!important/i.test(r.body),
      );
      assert.ok(ambientStop, `expected ambient-motion=false stop rule for ${target}`);

      const dormantStop = rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${dormantPrefix} ${target}` &&
          /animation\s*:\s*none\s*!important/i.test(r.body) &&
          /transition\s*:\s*none\s*!important/i.test(r.body),
      );
      assert.ok(dormantStop, `expected dormancy stop rule for ${target}`);
    }

    // data-paseo-ambient-motion="false" must NOT freeze short interactive transitions
    for (const interactive of interactiveTransitions) {
      const ambientFreezesTransition = rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${ambientDisabledPrefix} ${interactive}` &&
          /transition\s*:\s*none/i.test(r.body),
      );
      assert.equal(
        ambientFreezesTransition,
        false,
        `ambient-motion=false should not freeze interactive transition on ${interactive}`,
      );

      const dormantFreezesTransition = rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${dormantPrefix} ${interactive}` &&
          /transition\s*:\s*none\s*!important/i.test(r.body),
      );
      assert.ok(
        dormantFreezesTransition,
        `dormancy must freeze transition on ${interactive}`,
      );
    }

    // Mascot layer will-change resets to auto under ambient-motion=false, dormancy, and prefers-reduced-motion
    assert.ok(
      rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${ambientDisabledPrefix} .lumen-mascot-layer` &&
          /will-change\s*:\s*auto\s*!important/i.test(r.body),
      ),
      "ambient-motion=false must reset .lumen-mascot-layer will-change to auto",
    );
    assert.ok(
      rules.some(
        (r) =>
          r.media === null &&
          r.selector === `${dormantPrefix} .lumen-mascot-layer` &&
          /will-change\s*:\s*auto\s*!important/i.test(r.body),
      ),
      "dormancy must reset .lumen-mascot-layer will-change to auto",
    );
    assert.ok(
      rules.some(
        (r) =>
          r.media !== null &&
          r.media.includes("prefers-reduced-motion: reduce") &&
          r.selector === ".lumen-mascot-layer" &&
          /will-change\s*:\s*auto\s*!important/i.test(r.body),
      ),
      "prefers-reduced-motion must reset .lumen-mascot-layer will-change to auto",
    );
  });
});

describe("LUMEN_CSS Markdown table wrapping & non-overflow invariants", () => {
  it("allows inline code inside table headers and cells to wrap instead of overflowing into adjacent columns", () => {
    const rules = parseCssRules(LUMEN_CSS);

    for (const selector of [".enrm-text td code", ".enrm-text th code"]) {
      const matching = rules.filter((r) => r.selector === selector && r.media === null);
      assert.ok(matching.length >= 1, `expected base rule for ${selector}`);
      const combined = matching.map((r) => r.body).join("\n");
      assert.doesNotMatch(
        combined,
        /white-space\s*:\s*nowrap/i,
        `${selector} must not force white-space: nowrap while cells cap max-inline-size`,
      );
      assert.doesNotMatch(
        combined,
        /overflow-wrap\s*:\s*normal/i,
        `${selector} must not disable overflow-wrap`,
      );
      assert.match(combined, /white-space\s*:\s*normal\s*!important/i);
      assert.match(combined, /overflow-wrap\s*:\s*anywhere\s*!important/i);
    }
  });

  it("wraps long tokens in table headers and cells and scopes sticky first column to multi-column tables", () => {
    const rules = parseCssRules(LUMEN_CSS);

    for (const selector of [".enrm-text thead th", ".enrm-text tbody td"]) {
      const matching = rules.filter((r) => r.selector === selector && r.media === null);
      assert.ok(matching.length >= 1, `expected base rule for ${selector}`);
      const combined = matching.map((r) => r.body).join("\n");
      assert.doesNotMatch(combined, /white-space\s*:\s*nowrap/i);
      assert.match(combined, /overflow-wrap\s*:\s*anywhere\b/i);
      assert.match(combined, /box-sizing\s*:\s*border-box\b/i);
    }

    const stickyColSelectors = [
      ".enrm-text thead th:first-child:not(:last-child)",
      ".enrm-text tbody td:first-child:not(:last-child)",
    ];
    for (const selector of stickyColSelectors) {
      assert.ok(
        rules.some(
          (r) =>
            r.media === null &&
            r.selector === selector &&
            /position\s*:\s*sticky\b/i.test(r.body),
        ),
        `expected multi-column sticky rule for ${selector}`,
      );
      assert.ok(
        rules.some(
          (r) =>
            r.media !== null &&
            r.media.includes("max-width: 640px") &&
            r.selector === selector &&
            /position\s*:\s*static\b/i.test(r.body),
        ),
        `expected narrow-viewport unpinning rule for ${selector}`,
      );
    }
  });
});

const WARM_DARK_HOST_THEME: PluginTheme = {
  appearance: "dark",
  colors: {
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
  },
  radius: { sm: 4, control: 8, panel: 10, sheet: 14, pill: 999 },
  spacing: { 1: 4, 2: 8, 3: 12, 4: 16, 6: 24 },
  fontSize: { xs: 11, sm: 12, ui: 13, base: 14, code: 12 },
  fontFamily: { ui: "Inter, sans-serif", mono: "JetBrains Mono, monospace" },
};

describe("getLumenTokens semantic derivation from expanded PluginTheme", () => {
  it("derives surfaces, semantic accents, radius, and font sizes directly from host PluginTheme without neon fallbacks", () => {
    const tokens = getLumenTokens(WARM_DARK_HOST_THEME);

    assert.equal(tokens.isDark, true);
    assert.equal(tokens.surface0, "#1f1e1b");
    assert.equal(tokens.surface1, "#262521");
    assert.equal(tokens.surface2, "#302e29");
    assert.equal(tokens.surface3, "#3a3732");
    assert.equal(tokens.surfaceCode, "#161513");
    assert.equal(tokens.border, "#2c2a25");
    assert.equal(tokens.foreground, "#f2efe9");
    assert.equal(tokens.foregroundMuted, "#afa99e");
    assert.equal(tokens.foregroundSubtle, "#8e887e");
    assert.equal(tokens.accent, "#b85c3c");
    assert.equal(tokens.success, "#6cb17b");
    assert.equal(tokens.successBg, "#6cb17b29");
    assert.equal(tokens.warning, "#c09664");
    assert.equal(tokens.warningBg, "#c0966429");
    assert.equal(tokens.danger, "#d8847b");
    assert.equal(tokens.dangerBg, "#d8847b29");
    assert.deepEqual(tokens.radius, WARM_DARK_HOST_THEME.radius);
    assert.deepEqual(tokens.fontSize, WARM_DARK_HOST_THEME.fontSize);

    // Derives accent tints directly from host clay-terracotta accent (rgb 184, 92, 60)
    assert.match(tokens.geminiSurface, /184,\s*92,\s*60/);
    assert.match(tokens.geminiBorder, /184,\s*92,\s*60/);
    assert.match(tokens.borderHover, /184,\s*92,\s*60/);
  });

  it("derives PresentTokens from expanded PluginTheme semantic colors", () => {
    const present = buildPresentTokens(WARM_DARK_HOST_THEME);
    assert.equal(present.cardBg, "#262521");
    assert.equal(present.bodyBg, "#1f1e1b");
    assert.equal(present.codeBg, "#161513");
    assert.equal(present.accent, "#b85c3c");
    assert.equal(present.fgSubtle, "#8e887e");
    assert.equal(present.danger, "#d8847b");
    assert.equal(present.dangerBg, "#d8847b29");
    assert.equal(present.success, "#6cb17b");
  });
});
