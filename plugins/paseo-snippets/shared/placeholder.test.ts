import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expandSnippet } from "./placeholder.ts";

describe("placeholder", () => {
  describe("$0 anchor", () => {
    it("places caret at $0 when args are omitted or empty", () => {
      assert.deepEqual(expandSnippet("Review $0 carefully"), {
        text: "Review  carefully",
        selection: { start: 7, end: 7 },
      });
      assert.deepEqual(expandSnippet("Review $0 carefully", "   "), {
        text: "Review  carefully",
        selection: { start: 7, end: 7 },
      });
    });

    it("replaces $0 with trimmed args and places caret after replacement", () => {
      assert.deepEqual(expandSnippet("Review $0 carefully", "  PR #42  "), {
        text: "Review PR #42 carefully",
        selection: { start: 13, end: 13 },
      });
    });
  });

  describe("${0:default} anchor", () => {
    it("inserts and selects default text when args are empty", () => {
      assert.deepEqual(expandSnippet("Use ${0:gemini neon high} model"), {
        text: "Use gemini neon high model",
        selection: { start: 4, end: 20 },
      });
      assert.deepEqual(expandSnippet("Use ${0:gemini neon high} model", "\t "), {
        text: "Use gemini neon high model",
        selection: { start: 4, end: 20 },
      });
    });

    it("replaces ${0:default} with trimmed args and places caret after replacement", () => {
      assert.deepEqual(expandSnippet("Use ${0:gemini neon high} model", "  codex  "), {
        text: "Use codex model",
        selection: { start: 9, end: 9 },
      });
    });

    it("handles empty default ${0:}", () => {
      assert.deepEqual(expandSnippet("Prefix ${0:} suffix"), {
        text: "Prefix  suffix",
        selection: { start: 7, end: 7 },
      });
    });
  });

  describe("escapes", () => {
    it("unescapes \\$0 and \\${0:foo} as literal text without creating anchors", () => {
      assert.deepEqual(expandSnippet("Cost is \\$0 and literal \\${0:foo}"), {
        text: "Cost is $0 and literal ${0:foo}",
        selection: { start: 31, end: 31 },
      });
    });

    it("unescapes \\} inside ${0:...} default text", () => {
      assert.deepEqual(expandSnippet("Object: ${0:a\\}b} done"), {
        text: "Object: a}b done",
        selection: { start: 8, end: 11 },
      });
      assert.deepEqual(expandSnippet("Object: ${0:a\\}b} done", "x"), {
        text: "Object: x done",
        selection: { start: 9, end: 9 },
      });
    });
  });

  describe("unclosed placeholder", () => {
    it("treats unclosed ${0:foo as literal text and appends args", () => {
      assert.deepEqual(expandSnippet("Hello ${0:foo"), {
        text: "Hello ${0:foo",
        selection: { start: 13, end: 13 },
      });
      assert.deepEqual(expandSnippet("Hello ${0:foo", "bar"), {
        text: "Hello ${0:foo bar",
        selection: { start: 17, end: 17 },
      });
    });

    it("treats ${0:a\\}b without unescaped closing brace as literal", () => {
      assert.deepEqual(expandSnippet("Test ${0:a\\}b"), {
        text: "Test ${0:a\\}b",
        selection: { start: 13, end: 13 },
      });
    });
  });

  describe("multiple anchors", () => {
    it("only anchors on the first placeholder and renders subsequent ones as empty/default", () => {
      assert.deepEqual(expandSnippet("A ${0:first} B ${0:second} C $0 D"), {
        text: "A first B second C  D",
        selection: { start: 2, end: 7 },
      });
      assert.deepEqual(expandSnippet("A $0 B ${0:second} C $0"), {
        text: "A  B second C ",
        selection: { start: 2, end: 2 },
      });
    });

    it("replaces only the first anchor when args are provided", () => {
      assert.deepEqual(expandSnippet("A ${0:first} B ${0:second} C $0", "REPL"), {
        text: "A REPL B second C ",
        selection: { start: 6, end: 6 },
      });
      assert.deepEqual(expandSnippet("A $0 B ${0:second}", "REPL"), {
        text: "A REPL B second",
        selection: { start: 6, end: 6 },
      });
    });
  });

  describe("no anchor with non-empty args", () => {
    it("appends with single space for single-line bodies", () => {
      assert.deepEqual(expandSnippet("Check latest PR", "  #123  "), {
        text: "Check latest PR #123",
        selection: { start: 20, end: 20 },
      });
    });

    it("appends with double newline for multi-line bodies", () => {
      assert.deepEqual(expandSnippet("Line 1\nLine 2", "  extra note  "), {
        text: "Line 1\nLine 2\n\nextra note",
        selection: { start: 25, end: 25 },
      });
    });
  });

  describe("CJK and Unicode UTF-16 offsets", () => {
    it("computes exact UTF-16 code-unit selection offsets for CJK and emoji", () => {
      const body = "🚀 你好 ${0:ui 设计师} 世界";
      const result = expandSnippet(body);
      assert.equal(result.text, "🚀 你好 ui 设计师 世界");
      // "🚀" (2) + " " (1) + "你好" (2) + " " (1) = 6; "ui 设计师" = 6
      assert.deepEqual(result.selection, { start: 6, end: 12 });
      assert.equal(result.text.slice(result.selection.start, result.selection.end), "ui 设计师");

      const withArgs = expandSnippet(body, "架构师🔥");
      assert.equal(withArgs.text, "🚀 你好 架构师🔥 世界");
      // 6 + "架构师🔥".length (3 + 2 = 5) = 11
      assert.deepEqual(withArgs.selection, { start: 11, end: 11 });
    });
  });
});
