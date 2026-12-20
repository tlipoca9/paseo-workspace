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

test("parses inline and multi-line display LaTeX math without misparsing currency", () => {
  const inline = parseInline("L2 共识：`repo` $O(\\Delta)$ 与 $B_R(t)$，费用 $100 to $200。");
  const maths = inline.filter((n) => n.type === "math");
  assert.deepEqual(
    maths.map((n) => n.tex),
    ["O(\\Delta)", "B_R(t)"],
  );
  assert.equal(
    inline.some((n) => n.type === "text" && n.text.includes("$100 to $200")),
    true,
  );

  const blocks = parseArtifactMarkdown(
    [
      "### L2 架构设计共识：`pre_cache_image_repositories` $O(\\Delta)$",
      "",
      "- 仓库基线：",
      "$$\\text{in\\_steady}(i, T^-) \\iff \\text{ready\\_at} < T \\;\\land\\;",
      "\\text{storage\\_free\\_at} \\ge T \\;\\land\\; \\text{size}(i) > 0$$",
      "- 变更事件",
    ].join("\n"),
  );
  const mathBlocks = blocks.filter((b) => b.type === "math");
  assert.equal(mathBlocks.length, 1);
  assert.match(mathBlocks[0]!.tex, /\\text\{in\\_steady\}/);
  assert.match(mathBlocks[0]!.tex, /\\text\{size\}\(i\) > 0/);
});

test("keeps emphasis intact when inline code, math, or links contain delimiter characters", () => {
  const line =
    "1. **源码全部 6 个 `paseo-*` skill 瘦身**（[tlipoca9/paseo/skills/](file:///Users/tlipoca9/code/github.com/tlipoca9/paseo/skills)，未动你 `personal` 分支上原有的 4 个正文定制）：";
  const blocks = parseArtifactMarkdown(line);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.type, "ol");
  if (blocks[0]?.type !== "ol") return;

  const nodes = blocks[0].items[0]!.children;
  assert.deepEqual(nodes, [
    {
      type: "strong",
      children: [
        { type: "text", text: "源码全部 6 个 " },
        { type: "code", code: "paseo-*" },
        { type: "text", text: " skill 瘦身" },
      ],
    },
    { type: "text", text: "（" },
    {
      type: "fileLink",
      label: "tlipoca9/paseo/skills/",
      children: [{ type: "text", text: "tlipoca9/paseo/skills/" }],
      path: "/Users/tlipoca9/code/github.com/tlipoca9/paseo/skills",
    },
    { type: "text", text: "，未动你 " },
    { type: "code", code: "personal" },
    { type: "text", text: " 分支上原有的 4 个正文定制）：" },
  ]);

  assert.deepEqual(parseInline("*(注：`paseo-*` 版本)*"), [
    {
      type: "em",
      children: [
        { type: "text", text: "(注：" },
        { type: "code", code: "paseo-*" },
        { type: "text", text: " 版本)" },
      ],
    },
  ]);

  assert.deepEqual(parseInline("**复杂度 $O(n * m)$ 与 $x_1$**"), [
    {
      type: "strong",
      children: [
        { type: "text", text: "复杂度 " },
        { type: "math", tex: "O(n * m)" },
        { type: "text", text: " 与 " },
        { type: "math", tex: "x_1" },
      ],
    },
  ]);

  assert.deepEqual(parseInline("**见 [wiki](https://en.wikipedia.org/wiki/Foo_(bar)*baz)**"), [
    {
      type: "strong",
      children: [
        { type: "text", text: "见 " },
        {
          type: "link",
          label: "wiki",
          children: [{ type: "text", text: "wiki" }],
          href: "https://en.wikipedia.org/wiki/Foo_(bar)*baz",
        },
      ],
    },
  ]);

  assert.deepEqual(parseInline("**https://example.com/a*b**"), [
    {
      type: "strong",
      children: [
        {
          type: "link",
          label: "https://example.com/a*b",
          href: "https://example.com/a*b",
        },
      ],
    },
  ]);

  assert.deepEqual(parseInline("~~deleted `a~b` text~~ 与 ~100ms 到 ~200ms"), [
    {
      type: "del",
      children: [
        { type: "text", text: "deleted " },
        { type: "code", code: "a~b" },
        { type: "text", text: " text" },
      ],
    },
    { type: "text", text: " 与 ~100ms 到 ~200ms" },
  ]);
});

test("supports multi-backtick code spans, backslash escapes, nested emphasis, and CJK flanking", () => {
  assert.deepEqual(parseInline("**写 `` `paseo-*` `` 模板**"), [
    {
      type: "strong",
      children: [
        { type: "text", text: "写 " },
        { type: "code", code: "`paseo-*`" },
        { type: "text", text: " 模板" },
      ],
    },
  ]);

  assert.deepEqual(parseInline("`a``b` and ``unclosed`"), [
    { type: "code", code: "a``b" },
    { type: "text", text: " and ``unclosed`" },
  ]);

  assert.deepEqual(parseInline("\\*literal\\* and **bold \\*star\\* bold**"), [
    { type: "text", text: "*literal* and " },
    { type: "strong", children: [{ type: "text", text: "bold *star* bold" }] },
  ]);

  assert.deepEqual(parseInline("**bold *italic* bold** and ***both***"), [
    {
      type: "strong",
      children: [
        { type: "text", text: "bold " },
        { type: "em", children: [{ type: "text", text: "italic" }] },
        { type: "text", text: " bold" },
      ],
    },
    { type: "text", text: " and " },
    {
      type: "em",
      children: [{ type: "strong", children: [{ type: "text", text: "both" }] }],
    },
  ]);

  assert.deepEqual(parseInline("中文**（关键）**中文，这是**100%**的提升，2 * 3 * 4"), [
    { type: "text", text: "中文" },
    { type: "strong", children: [{ type: "text", text: "（关键）" }] },
    { type: "text", text: "中文，这是" },
    { type: "strong", children: [{ type: "text", text: "100%" }] },
    { type: "text", text: "的提升，2 * 3 * 4" },
  ]);

  assert.deepEqual(parseInline("__pre_cache_image__ and pre_cache_image_repositories and a__b__c"), [
    { type: "strong", children: [{ type: "text", text: "pre_cache_image" }] },
    { type: "text", text: " and pre_cache_image_repositories and a__b__c" },
  ]);

  assert.deepEqual(parseInline("[`SKILL.md`](file:///tmp/SKILL.md) and [https://a.com](https://b.com)"), [
    {
      type: "fileLink",
      label: "`SKILL.md`",
      children: [{ type: "code", code: "SKILL.md" }],
      path: "/tmp/SKILL.md",
    },
    { type: "text", text: " and " },
    {
      type: "link",
      label: "https://a.com",
      children: [{ type: "text", text: "https://a.com" }],
      href: "https://b.com",
    },
  ]);
});

test("keeps pipes inside inline code spans within the same GFM table cell", () => {
  const blocks = parseArtifactMarkdown(
    ["| Kind | Type |", "| --- | --- |", "| Union | `string | number` |"].join("\n"),
  );
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.type, "table");
  if (blocks[0]?.type !== "table") return;
  assert.equal(blocks[0].rows.length, 1);
  assert.deepEqual(blocks[0].rows[0], [
    [{ type: "text", text: "Union" }],
    [{ type: "code", code: "string | number" }],
  ]);
});

test("terminates quickly on streaming prefixes and adversarial repeated delimiters", () => {
  const sample =
    "1. **源码全部 6 个 `paseo-*` skill 瘦身**（[tlipoca9/paseo/skills/](file:///Users/tlipoca9/code/github.com/tlipoca9/paseo/skills)，未动你 `personal` 分支上原有的 4 个正文定制）：";
  for (let len = 0; len <= sample.length; len++) {
    const blocks = parseArtifactMarkdown(sample.slice(0, len));
    assert.ok(Array.isArray(blocks));
  }

  const startedAt = Date.now();
  parseInline("* ".repeat(5000));
  parseInline("**a ".repeat(2000));
  parseInline("`a ".repeat(2000));
  parseInline("~~a ".repeat(2000));
  assert.ok(Date.now() - startedAt < 500);
});

test("parses home-relative, relative, and line-range file links while rejecting unsafe schemes", () => {
  const nodes = parseInline(
    [
      "[config](file:///Users/me/.paseo/config.json#L151-L158)",
      "[tilde](~/.agents/AGENTS.md#L10)",
      "[rel](plugins/paseo-lumen/client/present-markdown.ts:42-50)",
      "[dotfile](foo.ts:12:4)",
      "[bad](javascript:alert(1))",
      "[data](data:text/html,hi)",
      "[tel](tel:12345)",
      "[anchor](#section-1)",
    ].join(" "),
  );

  const fileLinks = nodes.filter((n) => n.type === "fileLink");
  assert.deepEqual(
    fileLinks.map(({ label, path, lineStart, lineEnd }) => ({ label, path, lineStart, lineEnd })),
    [
      { label: "config", path: "/Users/me/.paseo/config.json", lineStart: 151, lineEnd: 158 },
      { label: "tilde", path: "~/.agents/AGENTS.md", lineStart: 10, lineEnd: undefined },
      {
        label: "rel",
        path: "plugins/paseo-lumen/client/present-markdown.ts",
        lineStart: 42,
        lineEnd: 50,
      },
      { label: "dotfile", path: "foo.ts", lineStart: 12, lineEnd: undefined },
    ],
  );
  assert.equal(
    nodes.some((n) => n.type === "link"),
    false,
  );
});
