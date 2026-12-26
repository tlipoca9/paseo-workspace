import assert from "node:assert/strict";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import contribute from "../index.server.ts";
import { loadArtifactRpc, presentCardDataSchema } from "../shared/contracts.ts";
import { ArtifactStore } from "./present-store.ts";
import { transformPresentToolCall } from "../client/present-transform.ts";
import { PRESENT_SYSTEM_PROMPT, createPresentArtifactTool } from "./present-tool.ts";

async function setup(t: TestContext) {
  const cwd = await mkdtemp(path.join(tmpdir(), "paseo-present-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, store: new ArtifactStore(cwd) };
}

test("the system prompt is nonempty, budgeted, idempotent and omitted for side agents", async () => {
  assert.ok(PRESENT_SYSTEM_PROMPT.trim() && PRESENT_SYSTEM_PROMPT.length <= 200);
  let hook!: (arg: { request: unknown }) => Promise<{ tools: { name: string }[]; appendSystemPrompt: string[] }>;
  contribute({
    handle(contract: unknown) { assert.equal(contract, loadArtifactRpc); },
    addHook(name: string, callback: typeof hook) {
      assert.equal(name, "agent.open.before");
      hook = callback;
    },
  } as never);
  const request = await hook({ request: { tools: [] } });
  assert.equal(request.tools[0]?.name, "present_artifact");
  assert.deepEqual(request.appendSystemPrompt, [PRESENT_SYSTEM_PROMPT]);
  assert.equal(await hook({ request }), undefined);
  assert.equal(await hook({ request: { background: true } }), undefined);
});

test("inline tables, Markdown, and HTML survive a store restart with resolved paths", async t => {
  const { cwd, store } = await setup(t);
  for (const kind of ["table", "markdown", "html"] as const) {
    const content = kind === "table" ? "x\ty\n1\t2" : "<b>hello</b>";
    const target = await store.present({ kind, content });
    assert.ok("artifactId" in target);
    const loaded = loadArtifactRpc.output.parse(await new ArtifactStore(cwd).load({ kind, artifactId: target.artifactId }));
    assert.equal(loaded.resolvedPath, target.path);
    if (kind === "table") assert.deepEqual(loaded.table?.rows, [["1", "2"]]);
    else assert.equal(loaded.text, content);
  }
});

test("local paths preserve literal selectors and resolve image, file and HTML payloads", async t => {
  const { cwd, store } = await setup(t);
  for (const kind of ["image", "file", "html"] as const) {
    const file = "a#1.png";
    await writeFile(path.join(cwd, file), "123");
    const target = await store.present({ kind, cwd, path: file });
    const result = await store.load({ kind, ...target });
    assert.equal(result.resolvedPath, path.join(cwd, file));
    if (kind === "image") assert.equal(result.dataUrl, "data:image/png;base64,MTIz");
    else assert.equal(result.text, "123");
  }
});

test("blocks unsafe links, bad inline tables, directory previews and artifact traversal", async t => {
  const { cwd, store } = await setup(t);
  const link = { kind: "link", url: "https://example.org" } as const;
  assert.deepEqual(await store.present(link), { url: link.url });
  await assert.rejects(store.present({ ...link, url: "file:///tmp" }));
  await assert.rejects(store.present({ kind: "table", content: "{", format: "json" }));
  assert.equal((await store.load({ kind: "file", path: cwd })).ok, false);
  assert.equal((await store.load({ kind: "file", artifactId: "../test" })).ok, false);
});

test("local grants survive a reload but arbitrary paths and retargeted files do not", async t => {
  const { cwd, store } = await setup(t);
  const file = path.join(cwd, "report.html");
  const other = path.join(cwd, "other.txt");
  await writeFile(file, "report");
  await writeFile(other, "unrelated");
  await store.present({ kind: "html", path: file });
  const restarted = new ArtifactStore(cwd);
  assert.equal((await restarted.load({ kind: "html", path: file })).text, "report");
  assert.equal((await restarted.load({ kind: "file", cwd, path: "other.txt" })).ok, false);
  await rename(file, file + ".old");
  await symlink(other, file);
  assert.equal((await restarted.load({ kind: "html", path: file })).ok, false);
});

test("concurrent inline writes enforce a shared budget and preserve existing artifacts", async t => {
  const { cwd } = await setup(t);
  const writes = await Promise.allSettled(["123", "456"].map(content =>
    new ArtifactStore(cwd, 5).present({ kind: "file", content })));
  const saved = writes.filter(result => result.status === "fulfilled");
  assert.equal(saved.length, 1);
  const result = await new ArtifactStore(cwd).load({ ...saved[0]!.value, kind: "file" });
  assert.equal(result.text, writes[0]!.status === "fulfilled" ? "123" : "456");
});

test("independent stores concurrently register paths without losing grants", async t => {
  const { cwd, store } = await setup(t);
  await writeFile(path.join(cwd, "paths.json.pending"), "interrupted");
  await Promise.all(["a", "b", "c"].map(async file => {
    await writeFile(path.join(cwd, file), file);
    await new ArtifactStore(cwd).present({ kind: "file", cwd, path: file });
  }));
  for (const file of ["a", "b", "c"]) {
    assert.equal((await store.load({ kind: "file", cwd, path: file })).text, file);
  }
});

test("all six tool results round-trip through both MCP receipts and structured timeline output", async t => {
  const { cwd, store } = await setup(t);
  const tool = createPresentArtifactTool(store);
  await writeFile(path.join(cwd, "chart.png"), "png");
  await writeFile(path.join(cwd, "notes.txt"), "notes");
  for (const [kind, fields] of [
    ["markdown", { kind: "markdown", content: "# Report" }],
    ["table", { format: "json", content: '[{"a":1}]' }],
    ["html", { kind: "html", content: "<main>Report</main>" }],
    ["link", { url: "https://example.org" }],
    ["image", { path: "chart.png" }],
    ["file", { path: "notes.txt" }],
  ] as const) {
    const input = tool.input.parse({ title: "Result", caption: "Details", ...fields });
    const result = await tool.execute(input, { agent: { cwd } } as never);
    assert.ok(!result.isError, result.text);
    for (const output of [result, result.text]) {
      const transformed = transformPresentToolCall({ phase: "complete", item: {
        type: "tool_call", name: tool.name, status: "completed", detail: { input, output },
      } as never });
      const data = presentCardDataSchema.parse(transformed?.items[0]?.data);
      assert.equal(data.kind, kind);
      assert.equal(data.caption, "Details");
      if (kind === "link") assert.equal(data.url, "https://example.org");
      else {
        const payload = await store.load(loadArtifactRpc.input.parse(data));
        assert.equal(payload.ok, true, payload.error ?? "");
        assert.equal(payload.resolvedPath, data.path);
      }
    }
  }
});
