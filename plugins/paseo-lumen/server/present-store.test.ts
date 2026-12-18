import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ArtifactStore } from "./present-store.ts";
import { createPresentArtifactTool } from "./present-tool.ts";

test("present_artifact presents file path without leaking file contents into tool output", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-present-test-"));
  try {
    const csvPath = path.join(tmpDir, "metrics.csv");
    const secretBody = "Service,LatencyMs\napi-gw,12\nworker,45\n";
    await writeFile(csvPath, secretBody, "utf8");

    const store = new ArtifactStore(path.join(tmpDir, "store"));
    const tool = createPresentArtifactTool(store);
    const result = await tool.execute(
      { title: "Latency Table", path: "metrics.csv" },
      { agent: { id: "a1", cwd: tmpDir } as never, paseo: {} as never, signal: new AbortController().signal },
    );

    assert.equal(result.isError, undefined);
    assert.ok((result.text ?? "").includes("Latency Table"));
    assert.ok(!(result.text ?? "").includes("api-gw"), "tool text must not echo file contents");
    const sc = result.structuredContent as Record<string, unknown> | undefined;
    assert.equal(sc?.kind, "table");
    assert.equal(sc?.path, csvPath);

    const loaded = await store.load({
      path: csvPath,
      kind: "table",
    });
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.table?.columns, ["Service", "LatencyMs"]);
    assert.deepEqual(loaded.table?.rows, [
      ["api-gw", "12"],
      ["worker", "45"],
    ]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("present_artifact persists inline CSV content and rejects malformed JSON table", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-present-inline-"));
  try {
    const store = new ArtifactStore(path.join(tmpDir, "store"));
    const tool = createPresentArtifactTool(store);

    const okRes = await tool.execute(
      {
        kind: "table",
        title: "Inline CSV",
        content: "A,B\n1,2\n",
      },
      { agent: { id: "a1", cwd: tmpDir } as never, paseo: {} as never, signal: new AbortController().signal },
    );
    assert.equal(okRes.isError, undefined);
    const okSc = okRes.structuredContent as Record<string, unknown> | undefined;
    assert.equal(typeof okSc?.artifactId, "string");

    const loaded = await store.load({
      artifactId: String(okSc?.artifactId),
      kind: "table",
    });
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.table?.rows, [["1", "2"]]);

    const badRes = await tool.execute(
      {
        kind: "table",
        format: "json",
        title: "Broken JSON",
        content: "{not valid json",
      },
      { agent: { id: "a1", cwd: tmpDir } as never, paseo: {} as never, signal: new AbortController().signal },
    );
    assert.equal(badRes.isError, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
