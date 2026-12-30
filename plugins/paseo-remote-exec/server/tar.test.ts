import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildUstarTar } from "./tar.ts";

test("buildUstarTar round-trips binary, multiline, and special-char payloads cleanly through real tar", () => {
  const tricky = "line1 $HOME `id` 'single' \"double\" \\\nline2\n";
  const binary = Buffer.from([0x00, 0x01, 0x02, 0x0a, 0x0d, 0x7f, 0x80, 0xfe, 0xff, 0x00]);
  const tar = buildUstarTar([
    { name: "m_tricky", data: tricky },
    { name: "patch.gz", data: binary },
    { name: "empty", data: "" },
  ]);

  const res = spawnSync(
    "/bin/sh",
    [
      "-c",
      `set -eu
d=$(mktemp -d "\${TMPDIR:-/tmp}/tar-test.XXXXXX")
trap 'rm -rf "$d"' EXIT
tar -xf - -C "$d"
node -e '
const fs = require("node:fs");
const d = process.argv[1];
console.log(JSON.stringify({
  tricky: fs.readFileSync(d + "/m_tricky", "utf8"),
  bin: Array.from(fs.readFileSync(d + "/patch.gz")),
  emptyLen: fs.readFileSync(d + "/empty").byteLength,
}));
' "$d"`,
    ],
    { input: tar, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as { tricky: string; bin: number[]; emptyLen: number };
  assert.equal(parsed.tricky, tricky);
  assert.deepEqual(parsed.bin, Array.from(binary));
  assert.equal(parsed.emptyLen, 0);
});

test("buildUstarTar rejects nested paths, >100-byte names, and case collisions", () => {
  assert.throws(() => buildUstarTar([{ name: "sub/file", data: "x" }]));
  assert.throws(() => buildUstarTar([{ name: "a".repeat(101), data: "x" }]));
  assert.throws(() =>
    buildUstarTar([
      { name: "e_foo", data: "1" },
      { name: "e_FOO", data: "2" },
    ]),
  );
});
