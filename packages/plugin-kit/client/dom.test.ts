import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import {
  dispatchAssistRequest, dispatchBtwRequest, FloatingComposerPopover, isGlobalImeKeyEvent, setBtwAvailable,
  subscribeAssistRequest, subscribeBtwRequest, useBtwAvailable, useImeGuard,
} from "@paseo-ws/kit/client";

const { window } = new JSDOM("<main></main>", { pretendToBeVisual: true });
const { document, CustomEvent, KeyboardEvent, Event } = window;
Object.assign(globalThis, {
  window, document, CustomEvent, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const container = document.querySelector("main")!;
let root: ReturnType<typeof createRoot>;
beforeEach(() => { root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); });
after(() => window.close());

test("mounted ToolCard follows BTW enable, reload and disable across independent bundles", () => {
  function ToolCard() {
    return h("button", { disabled: !useBtwAvailable() });
  }
  act(() => root.render(h(ToolCard)));
  const button = container.querySelector("button")!;
  assert.equal(button.disabled, true);
  act(() => setBtwAvailable(true));
  assert.equal(document.documentElement.dataset.paseoBtwReady, "true");
  assert.equal(button.disabled, false);
  act(() => setBtwAvailable(false));
  assert.equal(button.disabled, true);
  document.documentElement.dataset.paseoBtwReady = "true";
  act(() => { document.dispatchEvent(new CustomEvent("paseo:btw:ready-changed")); });
  assert.equal(button.disabled, false);
  act(() => setBtwAvailable(false));
  assert.equal(button.disabled, true);
  assert.equal(document.documentElement.dataset.paseoBtwReady, undefined);
});

test("BTW delivers typed quotes, ignores invalid events and unsubscribes", () => {
  const received: unknown[] = [];
  const stop = subscribeBtwRequest(data => received.push(data));
  const quote = { agentId: "a", quote: "error", mode: "plan" };
  dispatchBtwRequest(quote);
  document.dispatchEvent(new CustomEvent("paseo:btw:request", { detail: { quote: 42 } }));
  stop();
  dispatchBtwRequest(quote);
  assert.deepEqual(received, [quote]);
});

test("BTW assist bridge delivers valid drafts, ignores invalid payloads and unsubscribes", () => {
  const received: unknown[] = [];
  const stop = subscribeAssistRequest(data => received.push(data));
  const withAgent = { agentId: "a", draft: "refine this prompt" };
  const withoutAgent = { agentId: null, draft: "general draft" };
  const omittedAgent = { draft: "" };
  dispatchAssistRequest(withAgent);
  dispatchAssistRequest(withoutAgent);
  dispatchAssistRequest(omittedAgent);
  document.dispatchEvent(new CustomEvent("paseo:btw:assist", { detail: null }));
  document.dispatchEvent(new CustomEvent("paseo:btw:assist", { detail: { draft: 42 } }));
  document.dispatchEvent(new CustomEvent("paseo:btw:assist", { detail: { agentId: 123, draft: "bad agent" } }));
  stop();
  dispatchAssistRequest(withAgent);
  assert.deepEqual(received, [withAgent, withoutAgent, omittedAgent]);
});

test("IME protects Safari 229, Process, composition, blur and only 35ms of commit keys", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const commits: string[] = [];
  let guard!: ReturnType<typeof useImeGuard<HTMLInputElement>>;
  function Field() {
    guard = useImeGuard<HTMLInputElement>(value => commits.push(value));
    return h("input", guard.compositionProps);
  }
  act(() => root.render(h(Field)));
  const input = container.querySelector("input")!;
  assert.ok(guard.isImeEvent({ keyCode: 229 }));
  assert.ok(guard.isImeEvent({ nativeEvent: { keyCode: 229, isComposing: false } }));
  assert.ok(guard.isImeEvent({ key: "Process" }));
  assert.ok(guard.isImeEvent({ nativeEvent: { isComposing: true } }));
  const send = (type: string) => input.dispatchEvent(new Event(type, { bubbles: true }));
  send("compositionstart");
  assert.ok(guard.isComposing());
  assert.ok(isGlobalImeKeyEvent({ key: "/" }));
  send("focusout");
  assert.equal(guard.isComposing(), false);
  send("compositionstart");
  input.value = "拼音";
  send("compositionend");
  assert.deepEqual(commits, ["拼音"]);
  now = 35;
  assert.ok(guard.isImeEvent({ key: "Enter" }));
  assert.ok(guard.isImeEvent({ nativeEvent: { key: "Escape" } }));
  assert.equal(guard.isImeEvent({ key: "a" }), false);
  now++;
  assert.equal(guard.isImeEvent({ key: "Escape" }), false);
  send("compositionstart");
  act(() => root.render(null));
  assert.equal(isGlobalImeKeyEvent({ key: "/" }), false);
});

test("popover tracks the lowest visible composer, overrides its anchor and cleans up listeners", async (t) => {
  const composer = document.createElement("div");
  composer.dataset.testid = "message-input-root";
  document.body.append(composer);
  const hidden = composer.cloneNode() as HTMLElement;
  document.body.append(hidden);
  let top = 620;
  composer.getBoundingClientRect = () => new window.DOMRect(50, top, 600, 80);
  hidden.getBoundingClientRect = () => new window.DOMRect(200, 680, 800, 80);
  hidden.style.visibility = "hidden";
  const dismissed: string[] = [];
  let resize!: () => void;
  let frame!: FrameRequestCallback;
  let observed: Element | null = null;
  Object.assign(globalThis, { ResizeObserver: class {
    constructor(callback: () => void) { resize = callback; }
    observe(element: Element) { observed = element; }
    disconnect() { observed = null; }
  } });
  t.mock.method(window, "requestAnimationFrame", (cb: FrameRequestCallback) => { frame = cb; return 1; });
  const render = (anchorRect?: DOMRect) => act(() => root.render(h(FloatingComposerPopover, {
    anchorRect, children: "content", onDismiss: reason => dismissed.push(reason),
  })));
  render();
  const panel = container.querySelector("div")!;
  assert.equal(observed, composer);
  assert.equal(panel.style.bottom, "158px");
  top = 600;
  resize();
  frame(0);
  assert.equal(panel.style.bottom, "178px");
  const banner = document.createElement("aside");
  document.body.prepend(banner);
  await Promise.resolve();
  frame(0);
  frame = () => assert.fail("a layout change must trigger repositioning");
  top = 560;
  banner.className = "expanded";
  await Promise.resolve();
  frame(0);
  assert.equal(panel.style.bottom, "218px");
  const next = composer.cloneNode() as HTMLElement;
  next.getBoundingClientRect = () => new window.DOMRect(100, 650, 550, 50);
  frame = () => assert.fail("a new visible composer must trigger repositioning");
  document.body.append(next);
  await Promise.resolve();
  frame(0);
  assert.equal(observed, next);
  assert.equal(panel.style.bottom, "128px");
  render(new window.DOMRect(900, 580, 400, 12));
  assert.equal(observed, null);
  assert.equal(panel.style.left, "612px");
  assert.equal(panel.style.bottom, "198px");
  const outside = () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  panel.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229 }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  outside();
  act(() => root.render(null));
  outside();
  assert.deepEqual(dismissed, ["escape", "outside"]);
});
