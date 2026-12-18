import assert from "node:assert/strict";
import test from "node:test";
import { transformPresentToolCall } from "./present-transform.ts";

test("transforms present_artifact tool calls across provider naming formats", () => {
  for (const name of [
    "present_artifact",
    "mcp__paseo__present_artifact",
    "mcp_paseo_present_artifact",
    "paseo:present_artifact",
  ]) {
    const result = transformPresentToolCall({
      phase: "complete",
      item: {
        type: "tool_call",
        name,
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { title: "Comparison", path: "/tmp/compare.csv" },
          output: {
            structuredContent: {
              artifactId: "art-1",
              kind: "table",
              title: "Comparison",
              path: "/tmp/compare.csv",
            },
          },
        },
      } as never,
    });

    assert.ok(result, `expected transformer to match ${name}`);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.kind, "paseo-present-card");
    assert.deepEqual(result.items[0]?.data, {
      artifactId: "art-1",
      kind: "table",
      title: "Comparison",
      path: "/tmp/compare.csv",
      status: "completed",
    });
  }
});

test("preserves inlineContent and parses path from plain-text MCP receipts", () => {
  const inlineOnly = transformPresentToolCall({
    phase: "complete",
    item: {
      type: "tool_call",
      name: "present_artifact",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          kind: "markdown",
          title: "Status",
          content: "# Live\n\nAll good",
        },
        output: 'Presented markdown "Status" to the user.',
      },
    } as never,
  });

  assert.deepEqual(inlineOnly?.items[0]?.data, {
    kind: "markdown",
    title: "Status",
    inlineContent: "# Live\n\nAll good",
    status: "completed",
  });

  const receiptWithPath = transformPresentToolCall({
    phase: "complete",
    item: {
      type: "tool_call",
      name: "present_artifact",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          kind: "markdown",
          title: "Status",
          content: "# Live",
        },
        output: {
          content: [
            {
              type: "text",
              text: 'Presented markdown "Status" (/Users/me/.paseo/plugin-data/paseo-present/abc.md) to the user.',
            },
          ],
        },
      },
    } as never,
  });

  assert.deepEqual(receiptWithPath?.items[0]?.data, {
    kind: "markdown",
    title: "Status",
    path: "/Users/me/.paseo/plugin-data/paseo-present/abc.md",
    inlineContent: "# Live",
    status: "completed",
  });
});

test("ignores unrelated tool calls", () => {
  const result = transformPresentToolCall({
    phase: "complete",
    item: {
      type: "tool_call",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: {}, output: {} },
    } as never,
  });
  assert.equal(result, undefined);
});
