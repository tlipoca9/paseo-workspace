import assert from "node:assert/strict";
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
