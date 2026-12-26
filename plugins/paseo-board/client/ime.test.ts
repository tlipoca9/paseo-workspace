import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isGlobalImeKeyEvent } from "@paseo-ws/kit/client";

describe("ime helpers", () => {
  it("detects IME keyboard events across nativeEvent, keyCode 229, and Process key", () => {
    assert.equal(isGlobalImeKeyEvent({ key: "Enter", isComposing: true }), true);
    assert.equal(
      isGlobalImeKeyEvent({ key: "Enter", nativeEvent: { isComposing: true, keyCode: 13 } }),
      true,
    );
    assert.equal(isGlobalImeKeyEvent({ key: "Enter", keyCode: 229 }), true);
    assert.equal(
      isGlobalImeKeyEvent({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } }),
      true,
    );
    assert.equal(isGlobalImeKeyEvent({ key: "Process", isComposing: false }), true);
    assert.equal(
      isGlobalImeKeyEvent({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 13 } }),
      false,
    );
  });
});
