import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ArtifactStore,
  computeWorkspaceRelativePath,
  normalizeLocalPath,
} from "./present-store.ts";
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

    const linkRes = await tool.execute(
      {
        kind: "link",
        title: "Docs",
        url: "https://paseo.sh/docs",
      },
      { agent: { id: "a1", cwd: tmpDir } as never, paseo: {} as never, signal: new AbortController().signal },
    );
    assert.equal(linkRes.isError, undefined);
    assert.equal(linkRes.text, 'Presented link "Docs" (https://paseo.sh/docs) to the user.');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("normalizes home paths, strips line selectors, and inspects workspace vs outside files", async () => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-test-"));
  try {
    const workspaceDir = path.join(fakeHome, "ws");
    const subDir = path.join(workspaceDir, "src");
    const wsFile = path.join(subDir, "app.ts");
    const homeFile = path.join(fakeHome, ".paseo-config.json");
    await mkdir(subDir, { recursive: true });
    await writeFile(wsFile, "export const x = 1;\n", "utf8");
    await writeFile(homeFile, "{}\n", "utf8");

    assert.equal(
      normalizeLocalPath("~/.paseo-config.json#L10-L20", workspaceDir, fakeHome),
      homeFile,
    );
    assert.equal(normalizeLocalPath(`${wsFile}:12:4`, workspaceDir, fakeHome), wsFile);
    assert.equal(computeWorkspaceRelativePath(wsFile, workspaceDir, fakeHome), "src/app.ts");
    assert.equal(computeWorkspaceRelativePath(homeFile, workspaceDir, fakeHome), null);

    const store = new ArtifactStore(path.join(fakeHome, "store"));
    const inspectedWsFile = await store.inspectPath({
      path: `${wsFile}#L1-L2`,
      cwd: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    assert.deepEqual(inspectedWsFile, {
      exists: true,
      kind: "file",
      absolutePath: wsFile,
      workspaceRelativePath: "src/app.ts",
    });

    const inspectedHomeFile = await store.inspectPath({
      path: `${homeFile}#L151-L158`,
      cwd: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    assert.deepEqual(inspectedHomeFile, {
      exists: true,
      kind: "file",
      absolutePath: homeFile,
      workspaceRelativePath: null,
    });

    const inspectedWsDir = await store.inspectPath({
      path: subDir,
      cwd: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    assert.deepEqual(inspectedWsDir, {
      exists: true,
      kind: "directory",
      absolutePath: subDir,
      workspaceRelativePath: "src",
    });

    const inspectedOutsideDir = await store.inspectPath({
      path: fakeHome,
      cwd: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    assert.deepEqual(inspectedOutsideDir, {
      exists: true,
      kind: "directory",
      absolutePath: fakeHome,
      workspaceRelativePath: null,
    });
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});
