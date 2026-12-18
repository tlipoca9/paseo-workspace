import assert from "node:assert/strict";
import test from "node:test";
import { parseArtifactMarkdown, parseInline } from "./present-markdown.ts";

test("parses GFM headings, tables with numeric columns, task lists, and code blocks", () => {
  const md = [
    "# Progress Report",
    "",
    "| Agent | Done | Latency |",
    "| --- | ---: | ---: |",
    "| T08-A | 12 | 420ms |",
    "| T08-B | 8 | 190ms |",
    "",
    "- [x] Finished **schema**",
    "- [ ] Pending `tests`",
    "",
    "```ts",
    "const x = '<script>alert(1)</script>';",
    "```",
  ].join("\n");

  const blocks = parseArtifactMarkdown(md);
  assert.equal(blocks[0]?.type, "heading");
  assert.equal(blocks[1]?.type, "table");
  if (blocks[1]?.type === "table") {
    assert.deepEqual(blocks[1].numericCols, [false, true, true]);
    assert.equal(blocks[1].rows.length, 2);
  }
  assert.equal(blocks[2]?.type, "ul");
  if (blocks[2]?.type === "ul") {
    assert.equal(blocks[2].items[0]?.checked, true);
    assert.equal(blocks[2].items[1]?.checked, false);
  }
  assert.equal(blocks[3]?.type, "code");
  if (blocks[3]?.type === "code") {
    assert.equal(blocks[3].lang, "ts");
    assert.match(blocks[3].code, /alert\(1\)/);
  }
});

test("preserves ordered list numbering across nested bullet sublists", () => {
  const md = [
    "1. First",
    "2. Second",
    "   - Sub A",
    "   - Sub B",
    "3. Third",
  ].join("\n");

  const blocks = parseArtifactMarkdown(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.type, "ol");
  if (blocks[0]?.type === "ol") {
    assert.equal(blocks[0].items.length, 3);
    assert.equal(blocks[0].items[1]?.subBlocks?.[0]?.type, "ul");
  }
});

test("parses file:// links, absolute local path links, and bare autolink URLs", () => {
  const nodes = parseInline(
    "见 [check-commit-msg.sh](file:///Users/me/repo/check.sh)、[svc.go](/Users/me/repo/svc.go) 与 https://git.woa.com/agentrun/sandstorm/-/merge_requests/1879（已同步）",
  );
  assert.equal(
    nodes.some((n) => n.type === "fileLink" && n.label === "check-commit-msg.sh" && n.path === "/Users/me/repo/check.sh"),
    true,
  );
  assert.equal(
    nodes.some((n) => n.type === "fileLink" && n.label === "svc.go" && n.path === "/Users/me/repo/svc.go"),
    true,
  );
  assert.equal(
    nodes.some(
      (n) =>
        n.type === "link" &&
        n.href === "https://git.woa.com/agentrun/sandstorm/-/merge_requests/1879",
    ),
    true,
  );
});

test("rejects unsafe javascript: links as plain text", () => {
  const nodes = parseInline("[click](javascript:alert(1)) and [ok](https://example.com)");
  assert.equal(
    nodes.some((n) => n.type === "link" && n.href.startsWith("javascript:")),
    false,
  );
  assert.equal(
    nodes.some((n) => n.type === "link" && n.href === "https://example.com"),
    true,
  );
});

test("parses Markdown images (https, data URI, and local paths) without leaking !", () => {
  const nodes = parseInline(
    "![Shot](https://example.com/a.png) ![Inline](data:image/png;base64,AAAA) ![Local](/tmp/test.png)",
  );
  const imgs = nodes.filter((n) => n.type === "image");
  assert.equal(imgs.length, 3);
  assert.equal(imgs[0]?.src, "https://example.com/a.png");
  assert.equal(imgs[1]?.src, "data:image/png;base64,AAAA");
  assert.equal(imgs[2]?.localPath, "/tmp/test.png");
  assert.equal(
    nodes.some((n) => n.type === "text" && n.text.includes("!")),
    false,
  );
});
