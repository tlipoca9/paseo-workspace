import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PRESENT_CSS } from "./present-styles.ts";

function extractRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `Expected CSS rule for selector "${selector}"`);
  return match[1]!;
}

describe("PRESENT_CSS inline code wrapping", () => {
  it("wraps long inline code spans instead of clipping them horizontally", () => {
    const rule = extractRuleBlock(PRESENT_CSS, ".pp-md .pp-inline-code");
    assert.doesNotMatch(rule, /white-space\s*:\s*nowrap/);
    assert.doesNotMatch(rule, /display\s*:\s*inline-block/);
    assert.match(rule, /white-space\s*:\s*normal/);
    assert.match(rule, /overflow-wrap\s*:\s*anywhere/);
    assert.match(rule, /box-decoration-break\s*:\s*clone/);
  });

  it("constrains markdown prose containers and list items so long tokens stay inside width", () => {
    const prose = extractRuleBlock(PRESENT_CSS, ".pp-prose-wrap");
    assert.match(prose, /min-width\s*:\s*0/);
    assert.match(prose, /max-width\s*:\s*100%/);

    const link = extractRuleBlock(PRESENT_CSS, ".pp-md .pp-link");
    assert.match(link, /overflow-wrap\s*:\s*anywhere/);
  });
});

describe("PRESENT_CSS Archify RFC light canvas & lightbox viewer", () => {
  it("uses pure flat white canvas, RFC node palette, and omits dark canvas theme", () => {
    const stage = extractRuleBlock(PRESENT_CSS, ".pp-archify-stage");
    assert.match(stage, /background:\s*#ffffff;/);
    assert.doesNotMatch(stage, /radial-gradient/);
    assert.doesNotMatch(PRESENT_CSS, /pp-archify-(?:stage|chart)\[data-theme="dark"\]/);
    assert.doesNotMatch(PRESENT_CSS, /pp-mermaid-zoom-stage\[data-theme="dark"\]/);

    const frontendCard = extractRuleBlock(
      PRESENT_CSS,
      '.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-node-id] > rect:not(.c-mask).c-frontend',
    );
    assert.match(frontendCard, /fill:\s*#eaf6f8;/);
    assert.match(frontendCard, /stroke:\s*#5eafc7;/);

    const labelMask = extractRuleBlock(
      PRESENT_CSS,
      '.pp-archify-stage .pp-archify-svg svg[data-preset="classic"] [data-graph-role="structural-frame-label-mask"]',
    );
    assert.match(labelMask, /fill:\s*#fbf1e6;/);
    assert.match(labelMask, /stroke:\s*#f1cba0;/);

    const nativeWidthRule = extractRuleBlock(PRESENT_CSS, ".pp-archify-stage .pp-archify-svg > svg");
    assert.match(nativeWidthRule, /width:\s*min\(100%,\s*var\(--pp-af-native-w,\s*960px\)\)/);

    const zoomCanvas = extractRuleBlock(PRESENT_CSS, ".pp-mermaid-zoom-canvas");
    assert.match(zoomCanvas, /margin:\s*auto;/);
    assert.match(zoomCanvas, /flex-shrink:\s*0;/);

    const zoomSvg = extractRuleBlock(
      PRESENT_CSS,
      ".pp-mermaid-zoom-canvas .pp-archify-stage .pp-archify-svg > svg,\n.pp-mermaid-zoom-canvas .pp-archify-chart > svg",
    );
    assert.match(zoomSvg, /width:\s*100%;/);
    assert.match(zoomSvg, /height:\s*100%;/);
  });

  it("removes dark canvas toggle and uses Paseo-unified floating icon toolbar without text Copy/放大 chrome", () => {
    const cardSource = readFileSync(
      new URL("./components/present-card.tsx", import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(cardSource, /toggleCanvasTheme|切换为暗底画布/);
    assert.doesNotMatch(cardSource, /transform:\s*`scale\(/);
    assert.doesNotMatch(cardSource, /className="pp-mermaid-bar"/);
    assert.match(cardSource, /className="pp-diagram-toolbar"/);
    assert.match(cardSource, /<ZoomInIcon \/>/);
    assert.match(cardSource, /<MaximizeIcon \/>/);
    assert.match(cardSource, /className="pp-mermaid-zoom-canvas"/);
    assert.match(cardSource, /cloneScopedArchifyForModal/);
  });
});
