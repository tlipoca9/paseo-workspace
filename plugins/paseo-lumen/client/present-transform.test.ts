import assert from "node:assert/strict";
import test from "node:test";
import { isPresentArtifactToolCall, transformPresentToolCall } from "./present-transform.ts";

test("transforms present_artifact tool calls across provider naming formats", () => {
  for (const name of [
    "present_artifact",
    "mcp__paseo__present_artifact",
    "mcp_paseo_present_artifact",
    "paseo:present_artifact",
    "paseo.present_artifact",
    "paseo/present_artifact",
  ]) {
    const item = {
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
    } as never;

    assert.equal(isPresentArtifactToolCall(item), true, `expected predicate to match ${name}`);
    const result = transformPresentToolCall({
      phase: "complete",
      item,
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

test("transforms Antigravity lazy call_mcp_tool degraded shell rows and parses receipt title/kind/path", () => {
  const realMarkdownRow = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "MCP Tool present_artifact",
      output:
        'Presented markdown "Closure 验证与迭代效率瓶颈盘点及提速方案" (/Users/tlipoca9/.paseo/plugin-data/paseo-present/31ccf177-5828-4c20-b860-db47c0e6a6bd.md) to the user.',
    },
  } as never;

  assert.equal(isPresentArtifactToolCall(realMarkdownRow), true);
  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: realMarkdownRow })?.items[0]?.data, {
    kind: "markdown",
    title: "Closure 验证与迭代效率瓶颈盘点及提速方案",
    path: "/Users/tlipoca9/.paseo/plugin-data/paseo-present/31ccf177-5828-4c20-b860-db47c0e6a6bd.md",
    status: "completed",
  });

  // Title containing parentheses and slashes + path containing parentheses
  const trickyHtmlRow = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "MCP Tool present_artifact",
      output:
        'Presented html "Paseo Desktop Workbench UI 交互原型 (I2 + 1A/2A/3A/4A)" (/Users/me/dir (v2)/prototype-v4.html) to the user.',
    },
  } as never;

  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: trickyHtmlRow })?.items[0]?.data, {
    kind: "html",
    title: "Paseo Desktop Workbench UI 交互原型 (I2 + 1A/2A/3A/4A)",
    path: "/Users/me/dir (v2)/prototype-v4.html",
    status: "completed",
  });

  // Link receipt carrying URL
  const linkRow = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "MCP Tool present_artifact",
      output: 'Presented link "Paseo Docs" (https://paseo.sh/docs) to the user.',
    },
  } as never;

  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: linkRow })?.items[0]?.data, {
    kind: "link",
    title: "Paseo Docs",
    url: "https://paseo.sh/docs",
    status: "completed",
  });

  // In-progress call_mcp_tool before output arrives
  const runningRow = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "running",
    error: null,
    detail: {
      type: "shell",
      command: "MCP Tool present_artifact",
    },
  } as never;

  assert.equal(isPresentArtifactToolCall(runningRow), true);
  assert.deepEqual(transformPresentToolCall({ phase: "streaming", item: runningRow })?.items[0]?.data, {
    kind: "file",
    title: "Artifact",
    status: "running",
  });

  // Failed call_mcp_tool with generic object error and detailed shell output
  const failedRow = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "failed",
    error: { message: "Tool failed" },
    detail: {
      type: "shell",
      command: "MCP Tool present_artifact",
      output: 'Cannot present "/tmp/missing.md": ENOENT',
    },
  } as never;

  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: failedRow })?.items[0]?.data, {
    kind: "file",
    title: "Artifact",
    status: "failed",
    error: 'Cannot present "/tmp/missing.md": ENOENT',
  });
});

test("transforms structured call_mcp_tool and Cursor ACP wrapped present_artifact calls", () => {
  const structuredLazy = {
    type: "tool_call",
    name: "call_mcp_tool",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: {
        ServerName: "paseo",
        ToolName: "present_artifact",
        Arguments: {
          kind: "markdown",
          title: "Structured Lazy Report",
          caption: "Summary",
          content: "# Hello",
        },
      },
      output: 'Presented markdown "Structured Lazy Report" (/tmp/lazy.md) to the user.',
    },
  } as never;

  assert.equal(isPresentArtifactToolCall(structuredLazy), true);
  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: structuredLazy })?.items[0]?.data, {
    kind: "markdown",
    title: "Structured Lazy Report",
    caption: "Summary",
    path: "/tmp/lazy.md",
    inlineContent: "# Hello",
    status: "completed",
  });

  const cursorWrapped = {
    type: "tool_call",
    name: "other",
    status: "completed",
    error: null,
    metadata: { title: "paseo: present_artifact" },
    detail: {
      type: "unknown",
      input: {
        providerIdentifier: "paseo",
        toolName: "present_artifact",
        args: {
          kind: "table",
          title: "Benchmarks",
          path: "/tmp/bench.csv",
        },
      },
      output: null,
    },
  } as never;

  assert.equal(isPresentArtifactToolCall(cursorWrapped), true);
  assert.deepEqual(transformPresentToolCall({ phase: "complete", item: cursorWrapped })?.items[0]?.data, {
    kind: "table",
    title: "Benchmarks",
    path: "/tmp/bench.csv",
    status: "completed",
  });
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

test("ignores unrelated tool calls including other call_mcp_tool targets", () => {
  for (const item of [
    {
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "unknown", input: {}, output: {} },
    },
    {
      type: "tool_call",
      name: "call_mcp_tool",
      status: "completed",
      detail: { type: "shell", command: "MCP Tool om_recall", output: "ok" },
    },
    {
      type: "tool_call",
      name: "run_command",
      status: "completed",
      detail: { type: "shell", command: "MCP Tool present_artifact", output: "echoed" },
    },
  ] as never[]) {
    assert.equal(isPresentArtifactToolCall(item), false);
    assert.equal(transformPresentToolCall({ phase: "complete", item }), undefined);
  }
});
