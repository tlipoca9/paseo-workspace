import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceViolations } from "./check-all.mjs";

test("style gate covers stylesheets and CSS embedded in TypeScript", () => {
  for (const css of [
    "a { -webkit-backdrop-filter: blur(5px) }",
    ".a { transition: color 1s, all .2s }",
    ".a { transition-property: all }",
    ".a { transition: 200ms ease }",
    ".a { transition: opacity 200ms, .2s cubic-bezier(0, 0, 1, 1) }",
    ".a { filter: brightness(1.3) }",
    ".a { will-change: opacity }",
    ".a, .b:hover { will-change: transform }",
    "a:disabled { opacity: 0.45 !important }",
    "input:focus { outline: 2px solid var(--paseo-ring) }",
  ]) {
    for (const [file, source] of [["a.css", css], ["b.ts", "const css = `" + css + "`;"]]) {
      const errors = sourceViolations(file, source);
      assert.equal(errors.length, 1, source);
      assert.ok(errors[0].startsWith(file + ":1:"));
    }
  }
});

test("style gate covers JSX, object styles and DOM setters", () => {
  const source = [
    'const node = <div style={{ backdropFilter: "blur(4px)" }} />;',
    'const styles = { ":disabled": { opacity: .5 }, willChange: "transform" };',
    'element.style.filter = "brightness(120%)";',
    'element.style.setProperty("transition", "all 250ms");',
    'const css = `.x { backdrop-filter: blur(${size}px) }`;',
  ].join("\n");
  assert.equal(sourceViolations("a.tsx", source).length, 6);
  assert.equal(sourceViolations("a.tsx", 'const el = <div style={{ transition: "all" }} />').length, 1);
  assert.deepEqual(sourceViolations("a.ts", 'const query = { transition: "all" };'), []);
  assert.deepEqual(sourceViolations("a.ts", "const flags = { willChange: false };"), []);
  assert.deepEqual(sourceViolations("guard.ts", `
    const style = { willChange: moving ? "transform" : "auto" };
    el.style.willChange = hovered ? "opacity" : "";
  `), []);
});

test("guarded interaction styles, focus resets and comments are allowed", () => {
  assert.deepEqual(sourceViolations("a.css", `
    /* transition: all 2s */
    .a:focus { outline: none }
    .a:focus-visible { outline: 2px solid var(--paseo-ring) }
    .a:focus:not(:focus-visible) { outline: 1px solid var(--paseo-border-strong) }
    .a:not(:disabled) { opacity: 0.5 }
    .a:hover { will-change: transform }
    @media (prefers-reduced-motion: no-preference) { .a { will-change: opacity } }
    .a { will-change: auto; transition: opacity 1s }
  `), []);
});

test("boundary gate catches unmanaged styles, color helpers and database access", () => {
  for (const source of [
    'document.createElement("style")', "document.createElement('STYLE')",
    'window.document["createElement"]("style")', "ctx.paseo.db.read()", 'paseo["db"]',
    "function withAlpha(color) {}", "parseColorRgb(fg)", 'import "node:sqlite"',
    "const file = `${dir}/paseo.db`", 'join(dir, "paseo.db")', "paseo.db.prepare(sql)",
  ]) {
    assert.equal(sourceViolations("a.ts", source).length, 1, source);
  }
  assert.deepEqual(sourceViolations("a.ts", `
    // document.createElement("style"); withAlpha(); parseColorRgb(); node:sqlite
    client.addStylesheet("ui", styles);
    document.createElement("button");
    const file = "paseo.db.backup";
  `), []);
});

test("gates catch hardcoded hex colors, JSX disabled opacity ternaries, aria-disabled opacity, and cross-runtime imports", () => {
  assert.equal(sourceViolations("a.css", ".x { color: #19bc4e; }").length, 1);
  assert.equal(sourceViolations("a.css", ".x[aria-disabled=true] { opacity: 0.4; }").length, 1);
  assert.equal(sourceViolations("a.tsx", 'const el = <div style={{ color: "#19bc4e" }} />;').length, 1);
  assert.equal(sourceViolations("a.tsx", 'const el = <div style={{ opacity: disabled ? 0.4 : 1 }} />;').length, 1);
  assert.deepEqual(sourceViolations("a.tsx", 'const el = <div style={{ opacity: disabled ? 1 : 0.4 }} />;'), []);
  assert.equal(sourceViolations("plugins/foo/server/a.ts", 'import { x } from "../client/b.ts";').length, 1);
  assert.equal(sourceViolations("plugins/foo/client/a.ts", 'import { x } from "../server/b.ts";').length, 1);
  assert.equal(sourceViolations("plugins/foo/server/a.ts", 'import { x } from "@paseo-ws/kit/client";').length, 1);
  assert.equal(sourceViolations("plugins/foo/client/a.ts", 'import { x } from "@paseo-ws/kit/server";').length, 1);
  assert.equal(sourceViolations("plugins/foo/shared/a.ts", 'import { x } from "@paseo-ws/kit/server";').length, 1);
  assert.deepEqual(sourceViolations("plugins/foo/server/a.ts", 'import { x } from "../shared/b.ts";'), []);
  assert.deepEqual(sourceViolations("plugins/foo/client/a.ts", 'const note = "MR #225";'), []);
});

test("token gate catches unknown --paseo-* CSS variables in stylesheets and JSX styles", () => {
  assert.equal(sourceViolations("a.css", ".x { color: var(--paseo-foreground); }").length, 1);
  assert.equal(sourceViolations("a.css", ".x { background: var(--paseo-surface, Canvas); }").length, 1);
  assert.equal(sourceViolations("a.css", ".x { --local: var(--paseo-foreground-muted); }").length, 1);
  assert.equal(sourceViolations("a.tsx", 'const el = <div style={{ color: "var(--paseo-foreground-muted)" }} />;').length, 1);
  assert.equal(sourceViolations("a.tsx", 'const el = <div style={{ color: ok ? "var(--paseo-fg)" : "var(--paseo-foreground-muted)" }} />;').length, 1);
  assert.deepEqual(sourceViolations("a.css", ".x { color: var(--paseo-fg); background: var(--paseo-surface-2); border-color: var(--paseo-border); }"), []);
  assert.deepEqual(sourceViolations("a.tsx", 'const el = <div style={{ color: "var(--paseo-fg-muted)" }} />;'), []);
});

test("UI composition gates catch surface-2 darkening hover and conditionally mounted <Modal open>", () => {
  assert.equal(
    sourceViolations(
      "a.css",
      ".chip { background: var(--paseo-surface-2); } .chip:hover { background: var(--paseo-surface-hover); }",
    ).length,
    1,
  );
  assert.equal(
    sourceViolations(
      "a.css",
      ".chip { background-color: var(--paseo-surface-2); } .chip:not(:disabled):hover { background-color: var(--paseo-surface-hover); }",
    ).length,
    1,
  );
  assert.deepEqual(
    sourceViolations(
      "a.css",
      ".chip { background: var(--paseo-surface-2); } .chip:hover { background: var(--paseo-surface-3); } .ghost { background: transparent; } .ghost:hover { background: var(--paseo-surface-hover); }",
    ),
    [],
  );
  assert.equal(sourceViolations("a.tsx", "const el = selected && <Modal open title='x' />;").length, 1);
  assert.equal(sourceViolations("a.tsx", "const el = <Modal open={true} title='x' />;").length, 1);
  assert.deepEqual(sourceViolations("a.tsx", "const el = <Modal open={Boolean(selected)} title='x' />;"), []);
});
