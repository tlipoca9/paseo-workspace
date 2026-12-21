import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  OM_PIN_NOTE_BRIDGE_KEY,
  buildSelectionExplainPrompt,
  getSelectionBarActions,
  isOmPinNoteBridgeAvailable,
  pinSelectionToMemory,
} from "./btw-selection.ts";

describe("3-action chat text-selection floating bar", () => {
  it("exposes 顺便问, 解释, and 记住 when the observational-memory bridge is available", () => {
    const actions = getSelectionBarActions({ canRemember: true });
    assert.deepEqual(
      actions.map((a) => ({ id: a.id, label: a.label })),
      [
        { id: "ask", label: "顺便问" },
        { id: "explain", label: "解释" },
        { id: "remember", label: "记住" },
      ],
    );
  });

  it("hides 记住 when the observational-memory bridge is not mounted", () => {
    const actions = getSelectionBarActions({ canRemember: false });
    assert.deepEqual(
      actions.map((a) => ({ id: a.id, label: a.label })),
      [
        { id: "ask", label: "顺便问" },
        { id: "explain", label: "解释" },
      ],
    );
  });

  it("detects bridge presence via Symbol.for('paseo.observationalMemory.pinNote')", () => {
    const scope: Record<PropertyKey, unknown> = {};
    assert.equal(isOmPinNoteBridgeAvailable(scope), false);

    scope[OM_PIN_NOTE_BRIDGE_KEY] = async () => ({ ok: true });
    assert.equal(isOmPinNoteBridgeAvailable(scope), true);

    scope[OM_PIN_NOTE_BRIDGE_KEY] = "not-a-function";
    assert.equal(isOmPinNoteBridgeAvailable(scope), false);
  });

  it("pins selected text via the observational-memory bridge and handles errors cleanly", async () => {
    const calls: unknown[] = [];
    const scope: Record<PropertyKey, unknown> = {
      [OM_PIN_NOTE_BRIDGE_KEY]: async (input: unknown) => {
        calls.push(input);
        return { ok: true, id: "obs-1" };
      },
    };

    const okResult = await pinSelectionToMemory(
      { agentId: "agent-42", content: "Always verify with npm test", workspaceId: "ws-1" },
      scope,
    );
    assert.equal(okResult.ok, true);
    assert.equal(okResult.message, "已记住");
    assert.deepEqual(calls, [
      {
        agentId: "agent-42",
        content: "Always verify with npm test",
        relevance: "high",
        workspaceId: "ws-1",
      },
    ]);

    // Missing bridge
    const noBridge = await pinSelectionToMemory({ agentId: "agent-42", content: "note" }, {});
    assert.equal(noBridge.ok, false);

    // Missing agentId
    const noAgent = await pinSelectionToMemory({ agentId: null, content: "note" }, scope);
    assert.equal(noAgent.ok, false);

    // Bridge returns ok: false
    const failingScope: Record<PropertyKey, unknown> = {
      [OM_PIN_NOTE_BRIDGE_KEY]: async () => ({ ok: false }),
    };
    const failed = await pinSelectionToMemory({ agentId: "agent-42", content: "note" }, failingScope);
    assert.equal(failed.ok, false);
  });

  it("builds a concise explanation prompt containing the selected quote", () => {
    const prompt = buildSelectionExplainPrompt("const x = Symbol.for('a')");
    assert.match(prompt, /const x = Symbol\.for\('a'\)/);
    assert.match(prompt, /解释/);
  });
});
