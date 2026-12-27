import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_SNIPPET_BYTES,
  parseSnippetMarkdown,
  serializeSnippetMarkdown,
  type SerializeSnippetInput,
} from "./parser.ts";

describe("parseSnippetMarkdown", () => {
  it("parses valid frontmatter with title, inline keywords, and body", () => {
    const warnings: string[] = [];
    const raw = [
      "---",
      "title: 拆 Tickets（第一性原理）",
      "keywords: [tickets, 拆分, do]",
      "---",
      "",
      "/tlipoca9-do to-tickets",
      "",
      "以第一性原理为底座拆分",
      "",
    ].join("\n");

    const parsed = parseSnippetMarkdown(raw, "/path/to/to-tickets.md", {
      warn: (msg) => warnings.push(msg),
    });

    assert.deepEqual(warnings, []);
    assert.deepEqual(parsed, {
      id: "to-tickets",
      title: "拆 Tickets（第一性原理）",
      keywords: ["tickets", "拆分", "do"],
      body: "/tlipoca9-do to-tickets\n\n以第一性原理为底座拆分",
    });
  });

  it("silently ignores legacy slash frontmatter without warnings", () => {
    for (const legacySlash of ["s-tickets", "UpperCase", "123-bad", "bad_slash"]) {
      const warnings: string[] = [];
      const parsed = parseSnippetMarkdown(
        `---\ntitle: Keep Me\nslash: ${legacySlash}\n---\nBody`,
        "keep.md",
        { warn: (msg) => warnings.push(msg) },
      );

      assert.deepEqual(warnings, []);
      assert.deepEqual(parsed, {
        id: "keep",
        title: "Keep Me",
        keywords: [],
        body: "Body",
      });
      assert.equal("slash" in parsed, false);
    }
  });

  it("trims and lowercases filename stem and rejects empty or whitespace-only stems", () => {
    const okWarnings: string[] = [];
    const trimmed = parseSnippetMarkdown("Body text", " My-Note .md", {
      warn: (msg) => okWarnings.push(msg),
    });
    assert.deepEqual(okWarnings, []);
    assert.deepEqual(trimmed, {
      id: "my-note",
      title: "my-note",
      keywords: [],
      body: "Body text",
    });

    for (const badFilename of [".md", "   .md", "/path/to/  \t .MD"]) {
      const warnings: string[] = [];
      const parsed = parseSnippetMarkdown("Body text", badFilename, {
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(parsed, null);
      assert.equal(warnings.length, 1);
    }
  });

  it("treats files without frontmatter as body and defaults title to lowercased id", () => {
    const warnings: string[] = [];
    const parsed = parseSnippetMarkdown("  Just a plain prompt\n", "My-Prompt.MD", {
      warn: (msg) => warnings.push(msg),
    });

    assert.deepEqual(warnings, []);
    assert.deepEqual(parsed, {
      id: "my-prompt",
      title: "my-prompt",
      keywords: [],
      body: "Just a plain prompt",
    });
  });

  it("defaults omitted or whitespace-only title in frontmatter to id", () => {
    const omitted = parseSnippetMarkdown("---\nkeywords: [a]\n---\nBody A", "Alpha.md", {
      warn: () => {},
    });
    assert.equal(omitted?.title, "alpha");

    const whitespaceOnly = parseSnippetMarkdown(
      '---\ntitle: "   "\n---\nBody B',
      "Beta.md",
      { warn: () => {} },
    );
    assert.equal(whitespaceOnly?.title, "beta");
  });

  it("parses inline lists, comma-separated strings, indented block lists, and quoted items for keywords", () => {
    const inlineQuoted = parseSnippetMarkdown(
      '---\nkeywords: [alpha, "beta", \'gamma\', "", "   "]\n---\nBody',
      "k1.md",
      { warn: () => {} },
    );
    assert.deepEqual(inlineQuoted?.keywords, ["alpha", "beta", "gamma"]);

    const commaSeparated = parseSnippetMarkdown(
      "---\nkeywords: foo, 'bar', \"baz\"\n---\nBody",
      "k2.md",
      { warn: () => {} },
    );
    assert.deepEqual(commaSeparated?.keywords, ["foo", "bar", "baz"]);

    const blockList = parseSnippetMarkdown(
      [
        "---",
        "keywords:",
        "  - first",
        '  - "second"',
        "  - 'third'",
        '  - "   "',
        "  - ",
        "---",
        "Body",
      ].join("\n"),
      "k3.md",
      { warn: () => {} },
    );
    assert.deepEqual(blockList?.keywords, ["first", "second", "third"]);
  });

  it("ignores unknown frontmatter keys, nested blocks, comments, and blank lines", () => {
    const warnings: string[] = [];
    const raw = [
      "---",
      "# leading comment",
      "author: Alice",
      "meta:",
      "  nested: value",
      "  - item",
      "",
      'title: "Known Title"',
      "---",
      "Actual body",
    ].join("\n");

    const parsed = parseSnippetMarkdown(raw, "unknown-keys.md", {
      warn: (msg) => warnings.push(msg),
    });

    assert.deepEqual(warnings, []);
    assert.deepEqual(parsed, {
      id: "unknown-keys",
      title: "Known Title",
      keywords: [],
      body: "Actual body",
    });
  });

  it("normalizes CRLF line endings to LF", () => {
    const raw = "---  \r\ntitle: CRLF Test\r\n---\t\r\nLine 1\r\nLine 2\r\n";
    const parsed = parseSnippetMarkdown(raw, "crlf.md", { warn: () => {} });

    assert.deepEqual(parsed, {
      id: "crlf",
      title: "CRLF Test",
      keywords: [],
      body: "Line 1\nLine 2",
    });
  });

  it("skips files with unclosed frontmatter fence and warns", () => {
    const warnings: string[] = [];
    const parsed = parseSnippetMarkdown("---\ntitle: Broken\nNo closing fence", "broken.md", {
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(parsed, null);
    assert.equal(warnings.length, 1);
  });

  it("skips files with empty or whitespace-only body and warns", () => {
    const warnings: string[] = [];
    assert.equal(
      parseSnippetMarkdown("---\ntitle: Empty\n---\n   \n\t\n", "empty-fm.md", {
        warn: (msg) => warnings.push(msg),
      }),
      null,
    );
    assert.equal(
      parseSnippetMarkdown("   \r\n  ", "empty-plain.md", {
        warn: (msg) => warnings.push(msg),
      }),
      null,
    );
    assert.equal(warnings.length, 2);
  });

  it("falls back safely for hand-written double-quoted strings with non-JSON escapes", () => {
    const parsed = parseSnippetMarkdown(
      '---\ntitle: "C:\\Users\\demo"\nkeywords: ["a\\x", "ok"]\n---\nBody',
      "winpath.md",
      { warn: () => {} },
    );
    assert.deepEqual(parsed, {
      id: "winpath",
      title: "C:\\Users\\demo",
      keywords: ["a\\x", "ok"],
      body: "Body",
    });
  });

  it("skips files exceeding 64 KiB and warns", () => {
    const warnings: string[] = [];
    const tooLarge = "a".repeat(MAX_SNIPPET_BYTES + 1);
    const parsed = parseSnippetMarkdown(tooLarge, "huge.md", {
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(parsed, null);
    assert.equal(warnings.length, 1);

    const exactLimit = "a".repeat(MAX_SNIPPET_BYTES);
    const okParsed = parseSnippetMarkdown(exactLimit, "exact.md", {
      warn: (msg) => warnings.push(msg),
    });
    assert.ok(okParsed !== null);
    assert.equal(okParsed.body.length, MAX_SNIPPET_BYTES);
    assert.equal(warnings.length, 1);
  });
});

describe("serializeSnippetMarkdown", () => {
  it("emits clean LF frontmatter and omits keywords when empty or omitted", () => {
    const omitted = serializeSnippetMarkdown({
      title: "Quick Review",
      body: "Review this PR carefully.",
    });
    assert.equal(omitted, "---\ntitle: Quick Review\n---\n\nReview this PR carefully.\n");

    const emptyKeywords = serializeSnippetMarkdown({
      title: "Quick Review",
      keywords: ["", "   ", "\t"],
      body: "  Line 1\r\nLine 2  \r\n",
    });
    assert.equal(emptyKeywords, "---\ntitle: Quick Review\n---\n\nLine 1\nLine 2\n");
  });

  it("round-trips losslessly with parseSnippetMarkdown across special characters and edge cases", () => {
    const cases: Array<{ name: string; input: SerializeSnippetInput; expectedKeywords?: string[] }> = [
      {
        name: "plain ASCII",
        input: {
          title: "Simple Title",
          keywords: ["alpha", "beta-2"],
          body: "Hello world",
        },
      },
      {
        name: "CJK characters",
        input: {
          title: "拆 Tickets（第一性原理）",
          keywords: ["拆分", "第一性原理", "任务"],
          body: "第一行\n\n第二行",
        },
      },
      {
        name: "colons, commas, brackets, hashes",
        input: {
          title: "Fix: [bug, #123] in parser",
          keywords: ["a:b", "c, d", "[e, f]", "#tag", "x]y"],
          body: "Details:\n- item 1\n- item 2",
        },
      },
      {
        name: "single quotes, double quotes, and backslashes",
        input: {
          title: `Say "hi" & 'bye' \\ path\\to\\"file"`,
          keywords: [`a, "b"`, `c\\,d`, `e\\`, `it's`, `"quoted"`],
          body: `Keep "quotes" and \\slashes\\ intact`,
        },
      },
      {
        name: "leading and trailing spaces in title and keywords",
        input: {
          title: "  padded title  ",
          keywords: [" leading", "trailing ", "  both  ", "   ", ""],
          body: "Body content",
        },
        expectedKeywords: [" leading", "trailing ", "  both  "],
      },
      {
        name: "YAML special leading characters",
        input: {
          title: "- leading dash",
          keywords: ["?q", "{obj}", "}", "&ref", "*alias", "!tag", "|pipe", ">fold", "%pct", "@at", "`tick"],
          body: "Special leading chars",
        },
      },
      {
        name: "CRLF multiline body",
        input: {
          title: "Multiline",
          keywords: ["multi"],
          body: "\r\n  First line\r\n\r\nSecond line\r\n  ",
        },
      },
    ];

    for (const tc of cases) {
      const serialized = serializeSnippetMarkdown(tc.input);
      assert.equal(serialized.includes("\r"), false, `${tc.name}: should emit LF only`);
      assert.equal(serialized.endsWith("\n"), true, `${tc.name}: should end with trailing LF`);

      const warnings: string[] = [];
      const parsed = parseSnippetMarkdown(serialized, "round-trip.md", {
        warn: (msg) => warnings.push(msg),
      });

      assert.deepEqual(warnings, [], `${tc.name}: expected no warnings`);
      assert.deepEqual(
        parsed,
        {
          id: "round-trip",
          title: tc.input.title,
          keywords: tc.expectedKeywords ?? [...(tc.input.keywords ?? [])],
          body: tc.input.body.replace(/\r\n/g, "\n").trim(),
        },
        `${tc.name}: round-trip mismatch`,
      );
    }
  });
});
