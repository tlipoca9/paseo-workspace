import assert from "node:assert/strict";
import { test } from "node:test";
import { refreshInterval, startRefresh } from "./refresh.ts";

class Page extends EventTarget {
  hidden = true;
  querySelector() { return null; }
  toggle() {
    this.hidden = !this.hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

test("hidden pages stop polling and resume immediately without overlapping an in-flight RPC", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = new Page();
  let calls = 0;
  let finish!: () => void;
  const loop = startRefresh("monitor", () => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  }, page);
  t.after(loop.dispose);
  t.mock.timers.tick(2 * refreshInterval);
  assert.equal(calls, 0);
  page.toggle();
  await loop.update();
  assert.equal(calls, 1);
  page.toggle();
  finish();
  await Promise.resolve();
  t.mock.timers.tick(2 * refreshInterval);
  assert.equal(calls, 1);
  page.toggle();
  assert.equal(calls, 2);
  finish();
  await Promise.resolve();
  t.mock.timers.tick(refreshInterval);
  assert.equal(calls, 3);
  finish();
  await Promise.resolve();
  page.toggle();
  t.mock.timers.tick(2 * refreshInterval);
  assert.equal(calls, 3);
});

test("disposal aborts late responses, detaches listeners and prevents future polls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = new Page();
  page.hidden = false;
  const signals: AbortSignal[] = [];
  const loop = startRefresh("monitor", async signal => { signals.push(signal); }, page);
  assert.equal(signals[0]?.aborted, false);
  loop.dispose();
  assert.equal(signals[0]?.aborted, true);
  await Promise.resolve();
  page.toggle();
  page.toggle();
  t.mock.timers.tick(refreshInterval);
  assert.equal(signals.length, 1);
});

test("a mounted drawer starts sampling only when intersecting and disconnects on teardown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "IntersectionObserver", previous);
    else Reflect.deleteProperty(globalThis, "IntersectionObserver");
  });
  let intersect!: (visible: boolean) => void;
  let disconnected = false;
  const panel = {} as Element;
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = visible => notify([{ isIntersecting: visible }]);
      }
      observe(element: Element) { assert.equal(element, panel); }
      disconnect() { disconnected = true; }
    },
  });
  const page = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector(selector: string) {
      assert.equal(selector, '[data-testid="monitor"]');
      return panel;
    },
  });
  let calls = 0;
  const loop = startRefresh("monitor", async () => { calls++; }, page);
  assert.equal(calls, 0);
  intersect(true);
  await Promise.resolve();
  assert.equal(calls, 1);
  intersect(false);
  t.mock.timers.tick(2 * refreshInterval);
  assert.equal(calls, 1);
  intersect(true);
  assert.equal(calls, 2);
  loop.dispose();
  assert.ok(disconnected);
});
