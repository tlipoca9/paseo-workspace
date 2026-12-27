import assert from "node:assert/strict";
import test from "node:test";
import { computeOpenMotionGeometry, computeOpenVisibleSlots } from "./collapse-motion.ts";

test("computeOpenMotionGeometry glides strictly past viewport edges before settling off-screen steps", () => {
  // Short 7-step trail fits completely inside the viewport: animates full height with no snap.
  const short = computeOpenMotionGeometry({
    rawHeight: 330,
    rectTop: 180,
    viewTop: 0,
    viewBottom: 900,
    viewHeight: 900,
    anchorBottom: false,
    hasScroller: true,
    hasDeferredOffscreen: false,
  });
  assert.equal(short.endH, 330);
  assert.equal(short.scrollDelta, 0);

  // Tall 50-step trail opened mid-screen: scrolls header up and glides past viewBottom (+64px)
  // so remaining steps attach strictly below the visible viewport.
  const tallHead = computeOpenMotionGeometry({
    rawHeight: 1140,
    rectTop: 220,
    viewTop: 0,
    viewBottom: 900,
    viewHeight: 900,
    anchorBottom: false,
    hasScroller: true,
    hasDeferredOffscreen: true,
  });
  assert.equal(tallHead.scrollDelta, 156); // 220 -> 64
  const finalBodyTop = 220 - tallHead.scrollDelta;
  assert.ok(finalBodyTop + tallHead.endH >= 900 + 64);

  // Bottom-anchored 50-step trail: glides past full viewHeight (+64px above viewTop)
  // so earlier steps prepend strictly above the visible viewport.
  const tallTail = computeOpenMotionGeometry({
    rawHeight: 1140,
    rectTop: 800,
    viewTop: 0,
    viewBottom: 900,
    viewHeight: 900,
    anchorBottom: true,
    hasScroller: true,
    hasDeferredOffscreen: true,
  });
  assert.equal(tallTail.scrollDelta, 0);
  assert.ok(tallTail.endH >= 900 + 64);
  assert.equal(tallTail.cutTop, 1140 - tallTail.endH);

  // Dynamic visible slots always exceed viewport height + generous offscreen margin.
  const fakeEl = {
    closest: () => ({
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
    }),
  } as unknown as HTMLElement;
  const slots600 = computeOpenVisibleSlots(fakeEl);
  assert.ok(slots600 * 38 >= 600 + 192);
});
