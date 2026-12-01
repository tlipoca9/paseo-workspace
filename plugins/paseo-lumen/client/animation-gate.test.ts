import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createLumenAnimationGate,
  PASEO_AMBIENT_MOTION_ATTR,
  PASEO_DORMANT_ATTR,
  readHostMotionState,
  shouldAnimateLumenCard,
  type AttributeReader,
  type HostAttributeObserverHandle,
  type LumenAnimationGatePorts,
  type ViewportIntersectionEntry,
  type ViewportObserverHandle,
} from "./animation-gate.ts";

function createAttributeReader(attrs: Readonly<Record<string, string | null>>): AttributeReader {
  return {
    getAttribute(name: string): string | null {
      return attrs[name] ?? null;
    },
  };
}

describe("readHostMotionState", () => {
  it("allows ambient motion and is not dormant when attributes are absent", () => {
    assert.deepEqual(readHostMotionState(null), {
      isDormant: false,
      isAmbientMotionAllowed: true,
    });
    assert.deepEqual(readHostMotionState(createAttributeReader({})), {
      isDormant: false,
      isAmbientMotionAllowed: true,
    });
    assert.deepEqual(
      readHostMotionState(
        createAttributeReader({
          [PASEO_DORMANT_ATTR]: "false",
          [PASEO_AMBIENT_MOTION_ATTR]: "true",
        }),
      ),
      {
        isDormant: false,
        isAmbientMotionAllowed: true,
      },
    );
  });

  it("blocks ambient motion when data-paseo-ambient-motion is false without forcing dormancy", () => {
    assert.deepEqual(
      readHostMotionState(
        createAttributeReader({
          [PASEO_DORMANT_ATTR]: "false",
          [PASEO_AMBIENT_MOTION_ATTR]: "false",
        }),
      ),
      {
        isDormant: false,
        isAmbientMotionAllowed: false,
      },
    );
  });

  it("marks both dormant and ambient motion disabled when data-paseo-dormant is true", () => {
    assert.deepEqual(
      readHostMotionState(
        createAttributeReader({
          [PASEO_DORMANT_ATTR]: "true",
          [PASEO_AMBIENT_MOTION_ATTR]: "true",
        }),
      ),
      {
        isDormant: true,
        isAmbientMotionAllowed: false,
      },
    );
  });
});

describe("shouldAnimateLumenCard", () => {
  const cases: readonly {
    readonly name: string;
    readonly isRunning: boolean;
    readonly isInViewport: boolean;
    readonly isDormant: boolean;
    readonly isAmbientMotionAllowed: boolean;
    readonly expected: boolean;
  }[] = [
    {
      name: "running + in viewport + awake + ambient allowed -> animates",
      isRunning: true,
      isInViewport: true,
      isDormant: false,
      isAmbientMotionAllowed: true,
      expected: true,
    },
    {
      name: "completed card -> never animates even in viewport and awake",
      isRunning: false,
      isInViewport: true,
      isDormant: false,
      isAmbientMotionAllowed: true,
      expected: false,
    },
    {
      name: "running card outside viewport -> does not animate",
      isRunning: true,
      isInViewport: false,
      isDormant: false,
      isAmbientMotionAllowed: true,
      expected: false,
    },
    {
      name: "running card in viewport while host dormant -> does not animate",
      isRunning: true,
      isInViewport: true,
      isDormant: true,
      isAmbientMotionAllowed: true,
      expected: false,
    },
    {
      name: "running card in viewport while ambient motion off -> does not animate",
      isRunning: true,
      isInViewport: true,
      isDormant: false,
      isAmbientMotionAllowed: false,
      expected: false,
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      assert.equal(
        shouldAnimateLumenCard({
          isRunning: tc.isRunning,
          isInViewport: tc.isInViewport,
          isDormant: tc.isDormant,
          isAmbientMotionAllowed: tc.isAmbientMotionAllowed,
        }),
        tc.expected,
      );
    });
  }
});

interface FakeCardTarget {
  readonly id: string;
}

function createFakeGateHarness() {
  let viewportObserverCreations = 0;
  let viewportDisconnects = 0;
  let hostObserverCreations = 0;
  let hostDisconnects = 0;
  const observedTargets = new Set<FakeCardTarget>();
  let activeViewportCallback:
    | ((entries: readonly ViewportIntersectionEntry<FakeCardTarget>[]) => void)
    | null = null;
  let activeHostCallback: (() => void) | null = null;
  const attrs: Record<string, string | null> = {};

  const ports: LumenAnimationGatePorts<FakeCardTarget> = {
    createViewportObserver(onEntries): ViewportObserverHandle<FakeCardTarget> {
      viewportObserverCreations += 1;
      activeViewportCallback = onEntries;
      return {
        observe(target) {
          observedTargets.add(target);
        },
        unobserve(target) {
          observedTargets.delete(target);
        },
        disconnect() {
          viewportDisconnects += 1;
          observedTargets.clear();
          activeViewportCallback = null;
        },
      };
    },
    readHostMotionState() {
      return readHostMotionState(createAttributeReader(attrs));
    },
    observeHostMotion(onChange): HostAttributeObserverHandle {
      hostObserverCreations += 1;
      activeHostCallback = onChange;
      return {
        disconnect() {
          hostDisconnects += 1;
          activeHostCallback = null;
        },
      };
    },
  };

  return {
    ports,
    observedTargets,
    getViewportObserverCreations: () => viewportObserverCreations,
    getViewportDisconnects: () => viewportDisconnects,
    getHostObserverCreations: () => hostObserverCreations,
    getHostDisconnects: () => hostDisconnects,
    emitIntersections(entries: readonly ViewportIntersectionEntry<FakeCardTarget>[]) {
      activeViewportCallback?.(entries);
    },
    setHostAttribute(name: string, value: string | null) {
      attrs[name] = value;
      activeHostCallback?.();
    },
  };
}

describe("createLumenAnimationGate shared IntersectionObserver contract", () => {
  it("shares one IntersectionObserver across all running cards and disconnects when idle", () => {
    const harness = createFakeGateHarness();
    const gate = createLumenAnimationGate(harness.ports);

    const cardA: FakeCardTarget = { id: "step-trail-1" };
    const cardB: FakeCardTarget = { id: "reasoning-2" };
    const cardC: FakeCardTarget = { id: "btw-card" };

    const aEvents: boolean[] = [];
    const bEvents: boolean[] = [];
    const cEvents: boolean[] = [];

    const unsubA = gate.subscribeRunningTarget(cardA, (v) => aEvents.push(v));
    const unsubB = gate.subscribeRunningTarget(cardB, (v) => bEvents.push(v));
    const unsubC = gate.subscribeRunningTarget(cardC, (v) => cEvents.push(v));

    assert.equal(harness.getViewportObserverCreations(), 1);
    assert.equal(gate.getObservedCount(), 3);
    assert.equal(harness.observedTargets.size, 3);
    assert.equal(gate.isTargetAnimating(cardA), false);
    assert.equal(gate.isTargetAnimating(cardB), false);

    // Card A enters viewport; Card B stays off-screen; Card C enters viewport
    harness.emitIntersections([
      { target: cardA, isIntersecting: true },
      { target: cardB, isIntersecting: false },
      { target: cardC, isIntersecting: true },
    ]);

    assert.deepEqual(aEvents, [true]);
    assert.deepEqual(bEvents, []);
    assert.deepEqual(cEvents, [true]);
    assert.equal(gate.isTargetAnimating(cardA), true);
    assert.equal(gate.isTargetAnimating(cardB), false);
    assert.equal(gate.isTargetAnimating(cardC), true);

    // Card A scrolls out of viewport
    harness.emitIntersections([{ target: cardA, isIntersecting: false }]);
    assert.deepEqual(aEvents, [true, false]);
    assert.equal(gate.isTargetAnimating(cardA), false);

    // Unsubscribe cards one by one; observer stays alive until last card leaves
    unsubA();
    assert.equal(gate.getObservedCount(), 2);
    assert.equal(harness.observedTargets.has(cardA), false);
    assert.equal(harness.getViewportDisconnects(), 0);

    unsubB();
    unsubC();
    assert.equal(gate.getObservedCount(), 0);
    assert.equal(harness.getViewportDisconnects(), 1);
    assert.equal(harness.getHostDisconnects(), 1);

    // Re-subscribing later lazily creates a fresh single shared observer
    const unsubA2 = gate.subscribeRunningTarget(cardA, (v) => aEvents.push(v));
    assert.equal(harness.getViewportObserverCreations(), 2);
    gate.dispose();
    assert.equal(gate.getObservedCount(), 0);
    assert.equal(harness.getViewportDisconnects(), 2);
    // Idempotent unsubscribe after dispose does not throw
    unsubA2();
  });

  it("gates visible running cards on host dormancy and ambient motion changes without leaking to off-screen cards", () => {
    const harness = createFakeGateHarness();
    const gate = createLumenAnimationGate(harness.ports);

    const visibleCard: FakeCardTarget = { id: "visible-card" };
    const offscreenCard: FakeCardTarget = { id: "offscreen-card" };
    const visibleEvents: boolean[] = [];
    const offscreenEvents: boolean[] = [];
    const hostEvents: { isDormant: boolean; isAmbientMotionAllowed: boolean }[] = [];

    const unsubVisible = gate.subscribeRunningTarget(visibleCard, (v) => visibleEvents.push(v));
    const unsubOffscreen = gate.subscribeRunningTarget(offscreenCard, (v) => offscreenEvents.push(v));
    const unsubHost = gate.subscribeHostMotion((s) => hostEvents.push(s));

    assert.equal(harness.getHostObserverCreations(), 1);

    harness.emitIntersections([
      { target: visibleCard, isIntersecting: true },
      { target: offscreenCard, isIntersecting: false },
    ]);
    assert.deepEqual(visibleEvents, [true]);
    assert.deepEqual(offscreenEvents, []);

    // Ambient motion turned false -> visible card stops animating; host listener sees non-dormant ambient disabled
    harness.setHostAttribute(PASEO_AMBIENT_MOTION_ATTR, "false");
    assert.deepEqual(visibleEvents, [true, false]);
    assert.deepEqual(offscreenEvents, []);
    assert.deepEqual(hostEvents, [{ isDormant: false, isAmbientMotionAllowed: false }]);

    // Redundant mutation with no state change emits nothing
    harness.setHostAttribute(PASEO_AMBIENT_MOTION_ATTR, "false");
    assert.equal(visibleEvents.length, 2);
    assert.equal(hostEvents.length, 1);

    // Ambient motion restored -> only visible card resumes; offscreen card stays false
    harness.setHostAttribute(PASEO_AMBIENT_MOTION_ATTR, "true");
    assert.deepEqual(visibleEvents, [true, false, true]);
    assert.deepEqual(offscreenEvents, []);
    assert.deepEqual(hostEvents, [
      { isDormant: false, isAmbientMotionAllowed: false },
      { isDormant: false, isAmbientMotionAllowed: true },
    ]);

    // Full dormancy -> visible card stops, host listener sees isDormant: true
    harness.setHostAttribute(PASEO_DORMANT_ATTR, "true");
    assert.deepEqual(visibleEvents, [true, false, true, false]);
    assert.equal(gate.getHostMotionState().isDormant, true);
    assert.deepEqual(hostEvents.at(-1), { isDormant: true, isAmbientMotionAllowed: false });

    // Wake from dormancy -> visible card resumes
    harness.setHostAttribute(PASEO_DORMANT_ATTR, "false");
    assert.deepEqual(visibleEvents, [true, false, true, false, true]);
    assert.deepEqual(offscreenEvents, []);

    unsubVisible();
    unsubOffscreen();
    // Host observer remains alive while subscribeHostMotion still has a subscriber
    assert.equal(harness.getViewportDisconnects(), 1);
    assert.equal(harness.getHostDisconnects(), 0);

    unsubHost();
    assert.equal(harness.getHostDisconnects(), 1);
  });

  it("handles multiple listeners on one target and null observer ports cleanly", () => {
    const harness = createFakeGateHarness();
    const gate = createLumenAnimationGate(harness.ports);
    const sharedTarget: FakeCardTarget = { id: "shared" };

    const firstEvents: boolean[] = [];
    const secondEvents: boolean[] = [];
    const unsub1 = gate.subscribeRunningTarget(sharedTarget, (v) => firstEvents.push(v));
    const unsub2 = gate.subscribeRunningTarget(sharedTarget, (v) => secondEvents.push(v));

    assert.equal(gate.getObservedCount(), 1);
    harness.emitIntersections([{ target: sharedTarget, isIntersecting: true }]);
    assert.deepEqual(firstEvents, [true]);
    assert.deepEqual(secondEvents, [true]);

    // Removing first listener keeps target observed for second listener
    unsub1();
    assert.equal(gate.getObservedCount(), 1);
    harness.emitIntersections([{ target: sharedTarget, isIntersecting: false }]);
    assert.deepEqual(firstEvents, [true]);
    assert.deepEqual(secondEvents, [true, false]);

    unsub2();
    assert.equal(gate.getObservedCount(), 0);
    assert.equal(harness.getViewportDisconnects(), 1);

    // Non-browser environment where observers are unavailable fails closed cleanly
    const headlessGate = createLumenAnimationGate<FakeCardTarget>({
      createViewportObserver: () => null,
      readHostMotionState: () => ({ isDormant: false, isAmbientMotionAllowed: true }),
      observeHostMotion: () => null,
    });
    const unsubHeadless = headlessGate.subscribeRunningTarget(sharedTarget, () => {});
    assert.equal(headlessGate.isTargetAnimating(sharedTarget), false);
    unsubHeadless();
    headlessGate.dispose();
  });
});
