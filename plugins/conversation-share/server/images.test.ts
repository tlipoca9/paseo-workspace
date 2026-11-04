import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { captureImages, readImage, maxImageBytes } from "./images.ts";
import { markdownImages } from "../shared/markdown-images.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9XYAAAAASUVORK5CYII=",
  "base64",
);

test("snapshots upload local images in message order, including references and escaped paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "share-images-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "图 (1).png"), png);
  const uri = pathToFileURL(join(dir, "图 (1).png"))
    .href.replaceAll("(", "%28")
    .replaceAll(")", "%29");
  const original = `Before\n\n![截图](${uri})\n\nBetween\n\n![第二张][ref]\n\nAfter\n\n[ref]: <图%20%281%29.png>`;
  const entry = await captureImages(
    { id: "1", kind: "assistant", text: original },
    dir,
  );
  assert.equal(entry.images?.length, 2);
  for (const image of entry.images!) {
    assert.ok("data" in image);
    assert.deepEqual(Buffer.from(image.data, "base64"), png);
  }
  assert.deepEqual(
    markdownImages(entry.text!).map((image) => image.source),
    ["paseo-share-image:0", "paseo-share-image:1"],
  );
  assert.match(
    entry.text!,
    /Before[\s\S]*paseo-share-image:0[\s\S]*Between[\s\S]*paseo-share-image:1[\s\S]*After/,
  );
  await rm(dir, { recursive: true });
  assert.deepEqual(
    Buffer.from((entry.images![0] as { data: string }).data, "base64"),
    png,
  );
});

test("image extraction ignores prose, fenced code, inline code, and ordinary links", async () => {
  const text =
    "`![example](/missing.png)`\n\n```md\n![example](/missing.png)\n```\n\n[download](/missing.png)";
  const entry = { id: "1", kind: "assistant" as const, text };
  assert.deepEqual(await captureImages(entry), entry);
});

test("embedded user images are retained and duplicates share one payload", async () => {
  const uri = `data:image/png;base64,${png.toString("base64")}`;
  const entry = await captureImages({
    id: "1",
    kind: "user",
    text: `![first](${uri})\n\n![again](${uri})`,
  });
  assert.equal(entry.images?.length, 1);
  assert.deepEqual(
    markdownImages(entry.text!).map((image) => image.source),
    ["paseo-share-image:0", "paseo-share-image:0"],
  );
});

test("unavailable, oversized, and non-image files produce explicit errors instead of disappearing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "share-images-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "secret.png"), "not an image");
  await writeFile(join(dir, "large.png"), Buffer.alloc(maxImageBytes + 1));
  for (const source of [
    "missing.png",
    "secret.png",
    "large.png",
    "https://localhost/private.png",
    "data:image/svg+xml;base64,PHN2Zz4=",
  ]) {
    assert.ok("error" in (await readImage(source, dir)), source);
  }
  const entry = await captureImages(
    { id: "1", kind: "assistant", text: "![missing](missing.png)" },
    dir,
  );
  assert.match(entry.text!, /paseo-share-image:0/);
  assert.ok(entry.images?.[0] && "error" in entry.images[0]);
});
