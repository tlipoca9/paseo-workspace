import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createAnimationGate } from "./animation-gate.ts";

function element() {
  const attrs = new Map<string, string>();
  return {
    getAttribute: (key: string) => attrs.get(key) ?? null,
    setAttribute: (key: string, value: string) => attrs.set(key, value),
    removeAttribute: (key: string) => attrs.delete(key),
  } as unknown as Element;
}

function browser(t: TestContext) {
  const root = element();
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: root });
  const motion = Object.assign(new EventTarget(), { matches: false });
  const observers: Viewport[] = [];
  let refresh: (() => void) | undefined;

  class Viewport {
    targets = new Set<Element>();
    disconnected = false;
    callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observers.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.disconnected = true;
    }
    report(target: Element, isIntersecting: boolean) {
      this.callback(
        [{ target, isIntersecting } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
  }

  class Attributes {
    constructor(callback: () => void) {
      refresh = callback;
    }
    observe(target: Element, options: MutationObserverInit) {
      assert.equal(target, root);
      assert.equal(options.attributes, true);
      assert.deepEqual(options.attributeFilter?.sort(), [
        "data-paseo-ambient-motion",
        "data-paseo-dormant",
      ]);
    }
    disconnect() {
      refresh = undefined;
    }
  }

  const window = {
    matchMedia(query: string) {
      assert.equal(query, "(prefers-reduced-motion: reduce)");
      return motion;
    },
  };
  const globals = {
    document,
    window,
    IntersectionObserver: Viewport,
    MutationObserver: Attributes,
  };
  const gate = createAnimationGate();
  t.after(() => gate.dispose());
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return {
    gate,
    observers,
    get connected() {
      return !!refresh;
    },
    hidden(value: boolean) {
      document.hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    reduce(value: boolean) {
      motion.matches = value;
      motion.dispatchEvent(new Event("change"));
    },
    set(name: string, value: string) {
      root.setAttribute("data-paseo-" + name, value);
      refresh?.();
    },
  };
}

const active = (target: Element) => target.getAttribute("data-lumen-animating") === "true";

test("running cards share observers, wait for intersection, and release them on the last stop", (t) => {
  const b = browser(t);
  const first = element(),
    second = element();
  const stopFirst = b.gate.observe(first)!;
  const stopSecond = b.gate.observe(second)!;
  assert.equal(b.observers.length, 1);
  const viewport = b.observers[0]!;
  assert.equal(viewport.targets.size, 2);
  assert.equal(active(first), false);
  viewport.report(first, true);
  assert.equal(active(first), true);
  assert.equal(active(second), false);
  viewport.report(first, false);
  assert.equal(active(first), false);
  viewport.report(first, true);
  stopFirst();
  stopFirst();
  assert.equal(active(first), false);
  assert.equal(viewport.targets.size, 1);
  assert.equal(b.connected, true);
  stopSecond();
  assert.equal(viewport.disconnected, true);
  assert.equal(b.connected, false);
});

test("visibility, reduced motion, dormancy and ambient motion veto independently and in combination", (t) => {
  const b = browser(t);
  const target = element();
  b.gate.observe(target);
  const viewport = b.observers[0]!;
  for (const visible of [true, false]) {
    viewport.report(target, visible);
    for (let mask = 0; mask < 16; mask++) {
      b.hidden(!!(mask & 1));
      b.reduce(!!(mask & 2));
      b.set("dormant", String(!!(mask & 4)));
      b.set("ambient-motion", String(!(mask & 8)));
      assert.equal(active(target), visible && mask === 0, `visible=${visible}, mask=${mask}`);
    }
  }
});

test("a trail reactivated after unload ignores pending entries from the old observer", (t) => {
  const b = browser(t);
  const target = element();
  b.gate.observe(target);
  const first = b.observers[0]!;
  first.report(target, true);
  b.gate.dispose();
  assert.equal(active(target), false);
  assert.equal(b.connected, false);
  b.gate.observe(target);
  first.report(target, true);
  assert.equal(active(target), false);
  b.observers[1]!.report(target, true);
  assert.equal(active(target), true);
});

test("without browser observers no animation starts", () => {
  const target = element();
  const gate = createAnimationGate();
  assert.equal(gate.observe(target), undefined);
  assert.equal(active(target), false);
  gate.dispose();
});
