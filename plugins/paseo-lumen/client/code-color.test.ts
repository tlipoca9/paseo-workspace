import assert from "node:assert/strict";
import test from "node:test";
import { colorizeDiffLines, colorizeLines, overlayDiffSegments, parseAnsiLines, stripAnsi } from "./code-color.ts";

test("parseAnsiLines renders 16-color, 256-color, truecolor, bold/dim, and cross-line ANSI state", () => {
  const lines = parseAnsiLines([
    "\x1b[1;32mPASS\x1b[0m \x1b[38;5;196mfail-256\x1b[0m",
    "\x1b[38;2;120;180;255mtruecolor-start",
    "truecolor-continued\x1b[0m plain",
  ]);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], [
    { text: "PASS", ansiFg: "green", bold: true },
    { text: " " },
    { text: "fail-256", rgbFg: "rgb(255, 0, 0)" },
  ]);
  assert.deepEqual(lines[1], [{ text: "truecolor-start", rgbFg: "rgb(120, 180, 255)" }]);
  assert.deepEqual(lines[2], [
    { text: "truecolor-continued", rgbFg: "rgb(120, 180, 255)" },
    { text: " plain" },
  ]);
});

test("stripAnsi removes SGR/CSI/OSC escapes and resolves carriage-return progress overwrites", () => {
  assert.equal(
    stripAnsi("\x1b[32mDownloading 10%\r\x1b[32mDownloading 100%\x1b[0m\n\x1b]8;;https://example.com\x07link\x1b]8;;\x07"),
    "Downloading 100%\nlink",
  );
});

test("colorizeLines highlights bash scripts including flags, variables, comments, pipes, and heredocs", () => {
  const lines = [
    "set -euo pipefail",
    'SS=/Users/dev/work',
    'mkdir -p "$SS"',
    "# Wire go.work",
    'cat > "$SS/go.work" <<EOF',
    "go 1.25.7",
    "  $SS",
    "EOF",
    'ps aux | grep -E "rossi" || true',
  ];
  const colored = colorizeLines(lines, { language: "bash" })!;
  assert.equal(colored.length, lines.length);

  // Line 0: set (keyword), -euo (flag)
  assert.equal(colored[0]![0]?.token, "keyword");
  assert.equal(colored[0]![0]?.text, "set");
  assert.ok(colored[0]!.some((s) => s.text === "-euo" && s.token === "flag"));

  // Line 1: SS (variable), = (operator)
  assert.equal(colored[1]![0]?.text, "SS");
  assert.equal(colored[1]![0]?.token, "variable");
  assert.equal(colored[1]![1]?.text, "=");
  assert.equal(colored[1]![1]?.token, "operator");

  // Line 2: mkdir (command), -p (flag), "$SS" interpolated variable inside string
  assert.equal(colored[2]![0]?.text, "mkdir");
  assert.equal(colored[2]![0]?.token, "command");
  assert.ok(colored[2]!.some((s) => s.text === "$SS" && s.token === "variable"));

  // Line 3: comment
  assert.deepEqual(colored[3], [{ text: "# Wire go.work", token: "comment" }]);

  // Line 5-7: heredoc body expands $SS and closes at EOF
  assert.equal(colored[5]![0]?.token, "string");
  assert.ok(colored[6]!.some((s) => s.text === "$SS" && s.token === "variable"));
  assert.deepEqual(colored[7], [{ text: "EOF", token: "keyword" }]);

  // Line 8: pipe and || true
  assert.ok(colored[8]!.some((s) => s.text === "|" && s.token === "operator"));
  assert.ok(colored[8]!.some((s) => s.text === "true" && s.token === "keyword"));
});

test("colorizeLines highlights plain shell outputs semantically and JSON outputs structurally", () => {
  const plainOut = colorizeLines(
    [
      "=== 0. Check active rossi procs ===",
      "ok  github.com/org/rossi 0.42s",
      "FAIL client/foo.test.ts:12:4",
      "WARN deprecated option",
    ],
    { mode: "output" },
  )!;
  assert.equal(plainOut[0]![0]?.token, "heading");
  assert.equal(plainOut[1]![0]?.token, "success");
  assert.ok(plainOut[2]!.some((s) => s.text === "FAIL" && s.token === "danger"));
  assert.ok(plainOut[2]!.some((s) => s.text === "client/foo.test.ts:12:4" && s.token === "command"));
  assert.ok(plainOut[3]!.some((s) => s.text === "WARN" && s.token === "warning"));

  const jsonOut = colorizeLines(['{', '  "status": "ok",', '  "count": 3', '}'], {
    mode: "output",
  })!;
  assert.ok(jsonOut[1]!.some((s) => s.text === '"status"' && s.token === "property"));
  assert.ok(jsonOut[1]!.some((s) => s.text === '"ok"' && s.token === "string"));
  assert.ok(jsonOut[2]!.some((s) => s.text === "3" && s.token === "number"));
});

test("colorizeDiffLines syntax-highlights Go diffs and overlays word-diff changed spans without breaking token kinds", () => {
  const rows = [
    { type: "hunk" as const, text: "@@ -122,7 +125,7 @@" },
    { type: "context" as const, text: "type logState struct {" },
    {
      type: "remove" as const,
      text: "\tw.bind(stream)",
      segments: [{ text: "\tw.bind(stream)", changed: false }],
    },
    {
      type: "add" as const,
      text: "\tw.bind(stream, stream.process.archive.offset())",
      segments: [
        { text: "\tw.bind(stream", changed: false },
        { text: ", stream.process.archive.offset()", changed: true },
        { text: ")", changed: false },
      ],
    },
  ];
  const colored = colorizeDiffLines(rows, "go");
  assert.equal(colored.length, 4);

  // Hunk header
  assert.deepEqual(colored[0], [{ text: "@@ -122,7 +125,7 @@", token: "command" }]);
  // Context Go line has keyword `type` and `struct`
  assert.ok(colored[1]!.some((s) => s.text === "type" && s.token === "keyword"));
  assert.ok(colored[1]!.some((s) => s.text === "struct" && s.token === "keyword"));
  // Added Go line preserves `offset` function token AND marks changed slice with diffChanged
  const offsetSpan = colored[3]!.find((s) => s.text === "offset");
  assert.equal(offsetSpan?.token, "function");
  assert.equal(offsetSpan?.diffChanged, true);
  // Unchanged `bind` function token stays syntax-colored without diffChanged
  const bindSpan = colored[3]!.find((s) => s.text === "bind");
  assert.equal(bindSpan?.token, "function");
  assert.equal(bindSpan?.diffChanged, undefined);
});

test("colorizeDiffLines isolates multi-line block comments between deleted and added lines and handles plain files", () => {
  const rows = [
    { type: "remove" as const, text: "/* unclosed in removed" },
    { type: "add" as const, text: "const x = 42" },
  ];
  const colored = colorizeDiffLines(rows, "typescript");
  assert.equal(colored[0]![0]?.token, "comment");
  assert.equal(colored[1]![0]?.text, "const");
  assert.equal(colored[1]![0]?.token, "keyword");

  const plain = overlayDiffSegments([{ text: "hello world" }], [
    { text: "hello ", changed: false },
    { text: "world", changed: true },
  ]);
  assert.deepEqual(plain, [{ text: "hello " }, { text: "world", diffChanged: true }]);
});
