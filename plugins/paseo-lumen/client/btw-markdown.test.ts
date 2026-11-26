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
});
