import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractOutlineFromSource, outlineFiles } from "./outline.ts";
import { runBatchSearch, scoreFuzzyPath, validateReadOnlyGitArgs } from "./search.ts";
import { buildWorkspaceSnapshot } from "./snapshot.ts";

test("scoreFuzzyPath ranks basename matches above deep path matches", () => {
  const exact = scoreFuzzyPath("src/auth/login.ts", ["login"]);
  const deep = scoreFuzzyPath("src/login-helpers/utils/foo.ts", ["login"]);
  const miss = scoreFuzzyPath("src/billing/invoice.ts", ["login"]);
  assert.ok(exact > deep);
  assert.equal(miss, 0);
});

test("validateReadOnlyGitArgs allows read-only subcommands and blocks mutations", () => {
  assert.equal(validateReadOnlyGitArgs("status --short").ok, true);
  assert.equal(validateReadOnlyGitArgs("log -n 5 --oneline").ok, true);
  assert.equal(validateReadOnlyGitArgs("branch --list").ok, true);
  assert.equal(validateReadOnlyGitArgs("branch -D main").ok, false);
  assert.equal(validateReadOnlyGitArgs("reset --hard").ok, false);
  assert.equal(validateReadOnlyGitArgs("push origin main").ok, false);
});

test("extractOutlineFromSource parses TS, Go, Python, and Markdown symbols", () => {
  const ts = extractOutlineFromSource(
    "app.ts",
    "export interface Config {}\nexport async function startServer() {}\nexport class Engine {}\n",
  );
  assert.deepEqual(
    ts.map((e) => [e.line, e.kind, e.label]),
    [
      [1, "interface", "Config"],
      [2, "function", "startServer"],
      [3, "class", "Engine"],
    ],
  );

  const go = extractOutlineFromSource(
    "main.go",
    "type Server struct {}\nfunc (s *Server) Start() {}\nfunc main() {}\n",
  );
  assert.deepEqual(
    go.map((e) => [e.line, e.kind, e.label]),
    [
      [1, "struct", "Server"],
      [2, "method", "*Server.Start"],
      [3, "func", "main"],
    ],
  );

  const md = extractOutlineFromSource("README.md", "# Title\n```md\n## Ignored\n```\n## Real\n");
  assert.deepEqual(
    md.map((e) => [e.line, e.kind, e.label]),
    [
      [1, "h1", "Title"],
      [5, "h2", "Real"],
    ],
  );
});

test("runBatchSearch, outlineFiles, and buildWorkspaceSnapshot work end-to-end on disk", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-fast-search-"));
  try {
    await mkdir(path.join(tmpDir, "src"), { recursive: true });
    await writeFile(
      path.join(tmpDir, "src/router.ts"),
      "export function routeRequest(id: string) {\n  return `ok:${id}`;\n}\n",
      "utf8",
    );

    const searchRes = await runBatchSearch(
      [
        { kind: "files", query: "router" },
        { kind: "grep", query: "routeRequest" },
      ],
      tmpDir,
    );
    assert.equal(searchRes.outcomes.every((o) => o.ok), true);
    assert.ok(searchRes.text.includes("src/router.ts"));
    assert.ok(searchRes.text.includes("routeRequest"));

    const outline = await outlineFiles(["src/router.ts"], tmpDir);
    assert.ok(outline.includes("L1 [function] routeRequest"));

    const snapshot = await buildWorkspaceSnapshot(tmpDir);
    assert.ok(snapshot?.includes("[Paseo Workspace Snapshot]"));
    assert.ok(snapshot?.includes("src/"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
