import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderBtwMarkdown } from "./btw-markdown.ts";

describe("renderBtwMarkdown", () => {
  it("escapes HTML to prevent XSS while preserving formatting", () => {
    const html = renderBtwMarkdown('Use `<script>alert(1)</script>` and **safe** <img onerror=x>');
    assert.ok(html.includes("<code>&lt;script&gt;alert(1)&lt;/script&gt;</code>"));
    assert.ok(html.includes("<strong>safe</strong>"));
    assert.ok(html.includes("&lt;img onerror=x&gt;"));
    assert.ok(!html.includes("<script>"));
    assert.ok(!html.includes("<img"));
  });

  it("renders fenced code blocks including streaming unclosed fences with copy payload", () => {
    const html = renderBtwMarkdown("Before\n```ts\nconst x = 1 < 2;\n```\nAfter");
    assert.ok(html.includes('<span class="lumen-btw-code-lang">ts</span>'));
    assert.ok(html.includes('data-lumen-copy="const x = 1 &lt; 2;"'));
    assert.ok(html.includes("<pre><code>const x = 1 &lt; 2;</code></pre>"));

    const streaming = renderBtwMarkdown("```bash\nnpm test");
    assert.ok(streaming.includes("<pre><code>npm test</code></pre>"));
  });

  it("renders headings, lists, blockquotes, and strips unsafe javascript links", () => {
    const md = [
      "## Summary",
      "- First item with *emphasis*",
      "- Second with `**literal**`",
      "1. Step one",
      "> Important note",
      "[Docs](https://example.com) and [Bad](javascript:alert(1))",
    ].join("\n");
    const html = renderBtwMarkdown(md);
    assert.ok(html.includes("<h2>Summary</h2>"));
    assert.ok(html.includes("<ul><li>First item with <em>emphasis</em></li>"));
    assert.ok(html.includes("<code>**literal**</code>"));
    assert.ok(html.includes("<ol><li>Step one</li></ol>"));
    assert.ok(html.includes("<blockquote>Important note</blockquote>"));
    assert.ok(html.includes('<a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a>'));
    assert.ok(!html.includes("href=\"javascript:"));
  });

  it("never hangs on streaming partial headings, fence info strings with spaces, or inline triple backticks", () => {
    const edgeCases = [
      "# ",
      "## ",
      "### ",
      "####   ",
      "### 1. First\n\n### ",
      "```ts title=\"demo.ts\"\nconst x = 1;\n```",
      "```inline```",
      "````md\n```ts\ncode\n```\n````",
      "---\n- ",
      "1. ",
      ">",
    ];
    for (const input of edgeCases) {
      const html = renderBtwMarkdown(input);
      assert.equal(typeof html, "string");
    }

    const metaFence = renderBtwMarkdown('```ts title="demo.ts"\nconst x = 1;\n```');
    assert.ok(metaFence.includes('<span class="lumen-btw-code-lang">ts</span>'));
    assert.ok(metaFence.includes("<pre><code>const x = 1;</code></pre>"));

    const nestedFence = renderBtwMarkdown("````md\n```ts\nconst y = 2;\n```\n````");
    assert.ok(nestedFence.includes('<span class="lumen-btw-code-lang">md</span>'));
    assert.ok(nestedFence.includes("```ts\nconst y = 2;\n```"));
  });

  it("terminates cleanly for every character-by-character streaming prefix", () => {
    const sample = [
      "Intro line with **bold** and `code`.",
      "",
      "### 1. Section One",
      "- bullet item",
      "  - nested item",
      "",
      "### 2. Section Two",
      '```bash -eu',
      "echo ok",
      "```",
      "",
      "1. ordered",
      "> quote",
      "---",
      "```inline```",
    ].join("\n");

    for (let len = 0; len <= sample.length; len++) {
      const html = renderBtwMarkdown(sample.slice(0, len));
      assert.equal(typeof html, "string");
    }
  });

  it("preserves bold around inline code with asterisks, multi-backticks, and URLs with delimiters", () => {
    const html = renderBtwMarkdown(
      "**源码全部 6 个 `paseo-*` skill 瘦身**，含 `` `a*b` `` 与 **see [docs](https://example.com/a*b_c)**",
    );
    assert.ok(html.includes("<strong>源码全部 6 个 <code>paseo-*</code> skill 瘦身</strong>"));
    assert.ok(html.includes("<code>`a*b`</code>"));
    assert.ok(
      html.includes(
        '<strong>see <a href="https://example.com/a*b_c" target="_blank" rel="noopener noreferrer">docs</a></strong>',
      ),
    );
  });
});
