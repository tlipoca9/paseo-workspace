import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { createToolGroups } from "./controller.ts";

const cleanups: Array<() => void> = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
);

function chat() {
  const dom = new JSDOM('<div data-testid="agent-chat-scroll"><main></main></div>');
  const doc = dom.window.document;
  const root = doc.querySelector("main")!;
  const groups = createToolGroups(doc);
  cleanups.push(
    () => dom.window.close(),
    () => groups.dispose(),
  );
  function tool(id: string, kind: string, status = "completed", scope = "host/agent") {
    const row = doc.createElement("div");
    row.dataset.historyRowId = id;
    row.dataset.pluginRow = "true";
    const wrapper = doc.createElement("div");
    const content = doc.createElement("div");
    content.dataset.bcToolContent = "";
    content.textContent = `Original ${id} card`;
    wrapper.append(content);
    row.append(wrapper);
    root.append(row);
    const metadata: {
      scope: string;
      kind: string;
      status: string;
      agentRunning?: boolean;
      agentName?: string;
      appearance: {
        foreground: string;
        muted: string;
        surface: string;
        surfaceHover: string;
        glass: string;
        border: string;
        accent: string;
        accentBg: string;
        danger: string;
        dangerBg: string;
        font: string;
        fontMono: string;
        radius: number;
        chipRadius: number;
        shadow: string;
        isDark: boolean;
      };
    } = {
      scope,
      kind,
      status,
      appearance: {
        foreground: "#eee",
        muted: "#aaa",
        surface: "#222",
        surfaceHover: "#333",
        glass: "#222",
        border: "#555",
        accent: "#0af",
        accentBg: "#023",
        danger: "#f55",
        dangerBg: "#300",
        font: "sans-serif",
        fontMono: "monospace",
        radius: 12,
        chipRadius: 5,
        shadow: "0 2px 5px #0002",
        isDark: true,
      },
    };
    const registration = groups.register(wrapper, metadata);
    return { row, wrapper, content, registration, metadata };
  }
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { doc, root, groups, tool, settle };
}

test("consecutive calls collapse to one summary and expand to the original cards", async () => {
  const { doc, tool, settle } = chat();
  const first = tool("one", "bash");
  const second = tool("two", "read");
  await settle();
  const summary = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!;
  assert.ok(summary, "the group has an accessible summary button");
  assert.match(summary.textContent!, /2 tool calls/);
  assert.doesNotMatch(summary.textContent!, /1 command/);
  assert.equal(summary.getAttribute("aria-expanded"), "false");
  assert.equal(doc.defaultView!.getComputedStyle(first.content).display, "none");
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "hidden");
  summary.click();
  await settle();
  assert.equal(summary.getAttribute("aria-expanded"), "true");
  assert.notEqual(doc.defaultView!.getComputedStyle(first.content).display, "none");
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "visible");
  assert.equal(first.content.parentElement, first.wrapper);
  assert.equal(second.content.parentElement, second.wrapper);
  summary.click();
  await settle();
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "hidden");
});

test("collapsed history rows keep a zero-height layout box for scroll anchoring", async () => {
  const { doc, tool, settle } = chat();
  tool("one", "bash");
  const second = tool("two", "read");
  second.row.style.display = "flex";
  second.row.style.flexDirection = "column";
  second.row.dataset.index = "1";
  second.row.previousElementSibling!.setAttribute("data-index", "0");
  await settle();
  const collapsed = doc.defaultView!.getComputedStyle(second.row);
  assert.equal(collapsed.display, "flex", "the host must still measure the row's actual position");
  assert.equal(collapsed.height, "0px");
  assert.equal(collapsed.visibility, "hidden");
  assert.equal(collapsed.overflow, "hidden");

  doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!.click();
  await settle();
  const expanded = doc.defaultView!.getComputedStyle(second.row);
  assert.equal(expanded.display, "flex");
  assert.notEqual(expanded.height, "0px");
  assert.equal(expanded.visibility, "visible");
});

test("expanded groups can collapse from the last card and return to the summary", async () => {
  const { doc, tool, settle } = chat();
  const first = tool("one", "bash");
  const second = tool("two", "read");
  await settle();
  const summary = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!;
  assert.equal(doc.querySelector("button[data-bc-tool-collapse]"), null);
  summary.click();
  await settle();
  const collapse = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-collapse]");
  assert.ok(collapse, "an expanded group has a collapse button after its last card");
  assert.equal(second.content.nextElementSibling, collapse);
  assert.match(collapse.textContent!, /Collapse 2 tool calls/);

  const third = tool("three", "edit");
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-collapse]").length, 1);
  assert.equal(third.content.nextElementSibling, collapse);
  assert.match(collapse.textContent!, /Collapse 3 tool calls/);

  let scrolled = false;
  summary.scrollIntoView = (options) => {
    assert.deepEqual(options, { block: "nearest" });
    assert.equal(summary.getAttribute("aria-expanded"), "false");
    assert.equal(doc.defaultView!.getComputedStyle(third.row).visibility, "hidden");
    scrolled = true;
  };
  collapse.focus();
  collapse.click();
  await settle();
  assert.equal(scrolled, true, "the summary is brought into view after the cards collapse");
  assert.equal(doc.activeElement, summary);
  assert.equal(doc.querySelector("button[data-bc-tool-collapse]"), null);
  assert.equal(doc.defaultView!.getComputedStyle(first.content).display, "none");
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "hidden");
});

test("groups stop at messages, other agents, and gaps in virtualized history", async () => {
  const { doc, root, tool, settle } = chat();
  tool("one", "read");
  tool("two", "read");
  const message = doc.createElement("div");
  message.dataset.historyRowId = "reply";
  message.textContent = "Assistant reply stays visible";
  root.append(message);
  const solo = tool("three", "bash");
  tool("four", "read", "completed", "another-host/another-agent");
  const beforeGap = tool("five", "read");
  beforeGap.row.dataset.index = "5";
  const afterGap = tool("seven", "read");
  afterGap.row.dataset.index = "7";
  await settle();
  const summaries = doc.querySelectorAll<HTMLButtonElement>("button[data-bc-tool-summary]");
  assert.equal(summaries.length, 5);
  assert.match(summaries[0]!.textContent!, /2 tool calls/);
  assert.match(summaries[1]!.textContent!, /1 tool call/);
  assert.match(summaries[2]!.textContent!, /1 tool call/);
  assert.match(summaries[3]!.textContent!, /1 tool call/);
  assert.match(summaries[4]!.textContent!, /1 tool call/);
  for (const row of [message, solo.row, beforeGap.row, afterGap.row]) {
    assert.equal(doc.defaultView!.getComputedStyle(row).visibility, "visible");
  }
});

test("live calls update the summary without reopening a collapsed group", async () => {
  const { doc, groups, tool, settle } = chat();
  tool("one", "bash");
  const second = tool("two", "read", "running");
  await settle();
  const summary = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!;
  assert.match(summary.textContent!, /1 running/);
  second.registration();
  groups.register(second.wrapper, { ...second.metadata, status: "failed" });
  tool("three", "bash", "running");
  await settle();
  assert.match(summary.textContent!, /3 tool calls/);
  assert.match(summary.getAttribute("aria-label")!, /1 running/);
  assert.doesNotMatch(summary.getAttribute("aria-label")!, /failed/);
  assert.equal(summary.getAttribute("aria-expanded"), "false");
  summary.click();
  await settle();
  tool("four", "edit");
  await settle();
  assert.match(summary.textContent!, /4 tool calls/);
  assert.equal(summary.getAttribute("aria-expanded"), "true");
});

test("disabling grouping restores every card and reloading releases the old observer", async () => {
  const { doc, groups, tool, settle } = chat();
  const first = tool("one", "bash");
  const second = tool("two", "read");
  await settle();
  doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!.click();
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-collapse]").length, 1);
  first.registration();
  second.registration();
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 0);
  assert.equal(doc.querySelectorAll("button[data-bc-tool-collapse]").length, 0);
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "visible");
  groups.register(first.wrapper, first.metadata);
  groups.register(second.wrapper, second.metadata);
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 1);
  assert.equal(doc.querySelectorAll("button[data-bc-tool-collapse]").length, 1);
  groups.dispose();
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 0);
  assert.equal(doc.querySelectorAll("button[data-bc-tool-collapse]").length, 0);
  assert.notEqual(doc.defaultView!.getComputedStyle(first.content).display, "none");
  assert.equal(doc.defaultView!.getComputedStyle(second.row).visibility, "visible");
  const reloaded = createToolGroups(doc);
  cleanups.push(() => reloaded.dispose());
  reloaded.register(first.wrapper, first.metadata);
  reloaded.register(second.wrapper, second.metadata);
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 1);
});

test("recycled virtual rows regroup only when their indexes become consecutive", async () => {
  const { doc, tool, settle } = chat();
  const first = tool("one", "read");
  const second = tool("two", "read");
  first.row.dataset.index = "5";
  second.row.dataset.index = "7";
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 2);
  second.row.dataset.index = "6";
  await settle();
  assert.equal(doc.querySelectorAll("button[data-bc-tool-summary]").length, 1);
});

test("single tool call or reasoning step also collapses into a summary card", async () => {
  const { doc, tool, settle } = chat();
  const thought = tool("r1", "reasoning", "running");
  await settle();
  const summary = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!;
  assert.ok(summary);
  assert.match(summary.textContent!, /1 step/);
  assert.equal(doc.defaultView!.getComputedStyle(thought.content).display, "none");
  summary.click();
  await settle();
  assert.equal(thought.wrapper.getAttribute("data-bc-timeline-pos"), "single");
  const collapse = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-collapse]")!;
  assert.match(collapse.textContent!, /Collapse 1 step/);
});

test("reasoning rows group together with adjacent tool calls as steps", async () => {
  const { doc, tool, settle } = chat();
  tool("r1", "reasoning");
  tool("t1", "bash");
  tool("r2", "reasoning", "running");
  tool("t2", "read");
  await settle();
  const summaries = doc.querySelectorAll<HTMLButtonElement>("button[data-bc-tool-summary]");
  assert.equal(summaries.length, 1);
  assert.match(summaries[0]!.textContent!, /4 steps/);
  assert.doesNotMatch(summaries[0]!.textContent!, /thoughts|command|file read/);
  assert.match(summaries[0]!.textContent!, /1 running/);
  summaries[0]!.click();
  await settle();
  const collapse = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-collapse]");
  assert.match(collapse!.textContent!, /Collapse 4 steps/);
});

test("tail group shows thinking badge while agent is running between tool calls", async () => {
  const { doc, root, tool, settle } = chat();
  const first = tool("a", "bash", "completed");
  const second = tool("b", "read", "completed");
  first.metadata.agentRunning = true;
  second.metadata.agentRunning = true;
  await settle();
  const summary = doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!;
  assert.match(summary.textContent!, /thinking/);
  assert.equal(summary.querySelectorAll(".bc-group-dots > span").length, 3);

  // Once a trailing reply row appears after the group, the thinking badge clears.
  const reply = doc.createElement("div");
  reply.dataset.historyRowId = "reply-1";
  root.append(reply);
  await settle();
  assert.doesNotMatch(summary.textContent!, /thinking/);
  assert.equal(summary.querySelectorAll(".bc-group-dots > span").length, 0);
});

test("gemini groups show animated mascot while active and quiet star emblem when completed", async () => {
  const { doc, groups, tool, settle } = chat();
  const first = tool("g1", "bash", "running");
  const second = tool("g2", "read", "completed");
  groups.register(first.wrapper, { ...first.metadata, agentName: "Gemini" });
  groups.register(second.wrapper, { ...second.metadata, agentName: "Gemini" });
  await settle();
  const icon = doc.querySelector<HTMLElement>("button[data-bc-tool-summary] .bc-group-icon")!;
  assert.equal(icon.dataset.mascot, "gemini");
  assert.equal(icon.textContent, "");
  assert.equal(icon.querySelectorAll(".bc-mascot-layer").length, 3);
  assert.match(
    icon.querySelector<HTMLElement>(".bc-mascot-face-base")!.style.backgroundImage,
    /data:image\/webp;base64,/,
  );

  groups.update(first.wrapper, { status: "completed", agentRunning: false });
  await settle();
  assert.equal(icon.dataset.mascot, "gemini-idle");
  assert.equal(icon.querySelectorAll(".bc-mascot-layer").length, 0);
  assert.match(icon.style.backgroundImage, /data:image\/svg\+xml/);
});

test("expanding a group dispatches paseo:hold-row for the clicked history row", async () => {
  const { doc, tool, settle } = chat();
  const scroller = doc.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  const held: Array<{ rowId?: string; triggerEdge?: string }> = [];
  scroller.addEventListener("paseo:hold-row", (event) => {
    event.preventDefault();
    held.push((event as CustomEvent<{ rowId?: string; triggerEdge?: string }>).detail);
  });
  tool("row-expand-1", "bash");
  tool("row-expand-2", "read");
  await settle();
  doc.querySelector<HTMLButtonElement>("button[data-bc-tool-summary]")!.click();
  await settle();
  assert.deepEqual(held, [{ rowId: "row-expand-1", triggerEdge: "top" }]);
});
