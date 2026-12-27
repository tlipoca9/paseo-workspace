import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { dispatchAssistRequest, dispatchBtwRequest } from "@paseo-ws/kit/client";
import { activeAgentId, createController, readSelection, resolveDraftBaseline, slashArgs } from "./controller.ts";
import { SelectionBar } from "./selection-bar.tsx";

function setup(t: TestContext) {
  const { window } = new JSDOM(`
    <div data-testid="agent-chat-scroll" data-paseo-agent-id="main"><p>pure prose</p><code>failed tool</code></div>
    <div hidden data-testid="agent-chat-scroll" data-paseo-agent-id="hidden"></div>
    <div data-paseo-agent-id="unrelated">outside a chat</div>`);
  const { document } = window;
  for (const [key, value] of Object.entries({ document, window, CustomEvent: window.CustomEvent })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.after(() => window.close());
  const box = () => new window.DOMRect(0, 0, 500, 200);
  window.HTMLElement.prototype.getBoundingClientRect = box;
  window.Range.prototype.getBoundingClientRect = box;
  const calls: unknown[] = [];
  const client = {
    composers: ({ agentId }: { agentId: string }) => agentId === "main" ? [{}] : [],
    i18n: { locale: "zh-CN" },
    rpc: async (_: unknown, input: unknown) => {
      calls.push(input);
      return { ok: true, data: "turn" };
    },
  } as never;
  const controller = createController(client);
  return { document, calls, controller, client };
}

test("resolves host agent IDs for prose and tool selections only, refuses cross-chat ranges", t => {
  const { document, controller } = setup(t);
  assert.equal(activeAgentId(), "main");
  assert.equal(activeAgentId(document.querySelector("p")!.firstChild), "main");
  assert.equal(activeAgentId(document.querySelector("code")), "main");
  assert.equal(activeAgentId(document.querySelector("div:last-child")), undefined);
  const selection = document.getSelection()!;
  selection.setBaseAndExtent(document.querySelector("p")!, 0, document.body.lastElementChild!, 1);
  assert.equal(readSelection(selection), undefined);
  controller.dispose();
});

test("selection renders exactly Ask and Explain, quoting or immediately explaining as requested", t => {
  const { document, controller, calls } = setup(t);
  const selection = document.getSelection()!;
  for (const index of [0, 1]) {
    selection.selectAllChildren(document.querySelector("p")!);
    document.dispatchEvent(new window.Event("selectionchange"));
    const info = controller.selection.getSnapshot()!;
    assert.equal(info.agentId, "main");
    const buttons = SelectionBar({ info, controller }).props.children;
    assert.deepEqual(buttons.map((button: { key: string }) => button.key), ["ask", "explain"]);
    assert.deepEqual(buttons.map((button: { props: { children: string } }) => button.props.children), ["顺便问", "解释"]);
    buttons[index].props.onClick();
    if (index === 0) {
      assert.equal(controller.panel.getSnapshot()?.quote, "pure prose");
      assert.equal(calls.length, 0);
    }
  }
  assert.deepEqual(calls, [{ kind: "ask", agentId: "main", mode: "read-only", question: "请简洁解释这段内容\n\n> pure prose" }]);
  controller.dispose();
});

test("btwBus routes quoted failures only to their host, forwards immediate prompt, and readiness survives another host unloading", t => {
  const { document, controller, client, calls } = setup(t);
  const ready = () => document.documentElement.dataset.paseoBtwReady;
  assert.equal(ready(), "true");
  const second = createController(client);
  second.dispose();
  assert.equal(ready(), "true");
  dispatchBtwRequest({ agentId: "remote", quote: "wrong host" });
  assert.equal(controller.panel.getSnapshot(), undefined);
  dispatchBtwRequest({ quote: "exit 1", mode: "plan" });
  const view = controller.panel.getSnapshot();
  assert.equal(view?.agentId, "main");
  assert.equal(view?.mode, "plan");
  assert.equal(view?.quote, "exit 1");
  dispatchBtwRequest({ agentId: "main", quote: "exit 1", mode: "plan", prompt: "请诊断" });
  assert.deepEqual(calls, [{ kind: "ask", agentId: "main", mode: "plan", question: "请诊断\n\n> exit 1" }]);
  const afterPrompt = controller.panel.getSnapshot();
  controller.dispose();
  assert.equal(ready(), undefined);
  dispatchBtwRequest({ agentId: "main", quote: "late" });
  assert.equal(controller.panel.getSnapshot(), afterPrompt);
});

test("prompt assist distinguishes empty composer from rewrite without sending to the main session", t => {
  const { controller, calls } = setup(t);
  controller.assist("main", " ");
  controller.assist("main", "my draft");
  assert.deepEqual(calls, [
    { agentId: "main", kind: "suggest", tone: "balanced" },
    { agentId: "main", kind: "optimize", draft: "my draft", tone: "balanced" },
  ]);
  controller.dispose();
});

test("slash options preserve multi-line questions and leave unknown options intact", () => {
  assert.deepEqual(slashArgs(" -r why\nnow? "), { mode: "plan", question: "why\nnow?" });
  assert.deepEqual(slashArgs("--fast"), { mode: "chat-only", question: "" });
  assert.deepEqual(slashArgs("-x run"), { mode: "auto", question: "run" });
  assert.deepEqual(slashArgs(" --other "), { question: "--other" });
});

test("resolves agent composer even across distinct host wrapper objects and <span hidden> anchors, and rejects drafts or hidden panes", t => {
  const { controller, document } = setup(t);
  const visibleAnchor = document.createElement("span");
  visibleAnchor.hidden = true;
  document.querySelector('[data-paseo-agent-id="main"]')!.appendChild(visibleAnchor);
  const hiddenPaneAnchor = document.createElement("span");
  hiddenPaneAnchor.hidden = true;
  document.querySelector('[data-paseo-agent-id="hidden"]')!.appendChild(hiddenPaneAnchor);
  // Real host constructs distinct PluginComposer wrapper objects for useComposer() vs client.composers().
  assert.equal(controller.agentFor(visibleAnchor, { context: "agent" } as never), "main");
  assert.equal(controller.agentFor(visibleAnchor, { context: "draft" } as never), undefined);
  assert.equal(controller.agentFor(visibleAnchor, {} as never), undefined);
  assert.equal(controller.agentFor(hiddenPaneAnchor, { context: "agent" } as never), undefined);
  controller.dispose();
});

test("dispatchAssistRequest opens assist panel and runs optimize RPC for explicit agentId and non-empty draft", t => {
  const { controller, calls } = setup(t);
  dispatchAssistRequest({ agentId: "main", draft: "make this clearer" });
  const view = controller.panel.getSnapshot();
  assert.equal(view?.channel, "assist");
  assert.equal(view?.agentId, "main");
  assert.equal(view?.draft, "make this clearer");
  assert.deepEqual(calls, [{ kind: "optimize", agentId: "main", draft: "make this clearer", tone: "balanced" }]);
  controller.dispose();
});

test("dispatchAssistRequest falls back to activeAgentId when agentId is omitted", t => {
  const { controller, calls } = setup(t);
  dispatchAssistRequest({ draft: "polish this prompt" });
  const view = controller.panel.getSnapshot();
  assert.equal(view?.channel, "assist");
  assert.equal(view?.agentId, "main");
  assert.equal(view?.draft, "polish this prompt");
  assert.deepEqual(calls, [{ kind: "optimize", agentId: "main", draft: "polish this prompt", tone: "balanced" }]);
  controller.dispose();
});

test("dispatchAssistRequest opens assist panel and runs suggest RPC when draft is blank", t => {
  const { controller, calls } = setup(t);
  dispatchAssistRequest({ agentId: "main", draft: "   " });
  const view = controller.panel.getSnapshot();
  assert.equal(view?.channel, "assist");
  assert.equal(view?.agentId, "main");
  assert.equal(view?.draft, "   ");
  assert.deepEqual(calls, [{ kind: "suggest", agentId: "main", tone: "balanced" }]);
  controller.dispose();
});

test("dispatchAssistRequest ignores cross-host agentId not present in client.composers", t => {
  const { controller, calls } = setup(t);
  dispatchAssistRequest({ agentId: "remote", draft: "wrong host draft" });
  assert.equal(controller.panel.getSnapshot(), undefined);
  assert.equal(calls.length, 0);
  controller.dispose();
});

test("dispatchAssistRequest is ignored after controller.dispose()", t => {
  const { controller, calls } = setup(t);
  controller.dispose();
  dispatchAssistRequest({ agentId: "main", draft: "late assist" });
  assert.equal(controller.panel.getSnapshot(), undefined);
  assert.equal(calls.length, 0);
});

test("resolveDraftBaseline adopts incoming assist draft once composer commits, without masking later edits", () => {
  const draft = "/tlipoca9-do to-tickets\n\n第一性原理";
  // Before composer commits setPrompt(draft): baseline stays "" so no false warning on mount
  assert.equal(resolveDraftBaseline("", "", draft), "");
  // Once composer commits setPrompt(draft): baseline advances to draft so Use draft stays enabled
  assert.equal(resolveDraftBaseline("", draft, draft), draft);
  // Once baseline equals draft, manual edits diverge from baseline and trigger warning
  assert.equal(resolveDraftBaseline(draft, `${draft} + manual`, draft), draft);
  // /prompt slash command where composer remains empty keeps "" baseline
  assert.equal(resolveDraftBaseline("", "", "from slash"), "");
  // Unrelated edit while composer started empty keeps "" baseline
  assert.equal(resolveDraftBaseline("", "unrelated", draft), "");
});
