import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWorkspaceSnapshot } from "./snapshot.ts";

test("buildWorkspaceSnapshot summarizes top-level directory contents", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-workspace-snapshot-"));
  try {
    await mkdir(path.join(tmpDir, "src"), { recursive: true });
    await writeFile(path.join(tmpDir, "README.md"), "# Demo\n", "utf8");

    const snapshot = await buildWorkspaceSnapshot(tmpDir);
    assert.ok(snapshot?.includes("[Paseo Workspace Snapshot]"));
    assert.ok(snapshot?.includes("README.md"));
    assert.ok(snapshot?.includes("src/"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
