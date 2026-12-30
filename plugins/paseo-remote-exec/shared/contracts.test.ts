import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  canonicalJson,
  decodePatchChunk,
  deriveRepoName,
  encodePatchChunk,
  isSafeGitRefInput,
  MAX_PATCH_CHUNK_BYTES,
  sanitizeRemoteUrl,
} from "./contracts.ts";

test("patch chunk binary framing round-trips and validates bounds", () => {
  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const frame = encodePatchChunk(
    { uploadId: "upl_12345678", sha256, index: 0, total: 2 },
    payload,
  );
  const decoded = decodePatchChunk(frame);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;
  assert.equal(decoded.header.uploadId, "upl_12345678");
  assert.equal(decoded.header.sha256, sha256);
  assert.equal(decoded.header.index, 0);
  assert.equal(decoded.header.total, 2);
  assert.deepEqual(Array.from(decoded.chunk), [10, 20, 30, 40, 50]);

  // Truncated frame rejected
  const trunc = decodePatchChunk(new Uint8Array([0]));
  assert.equal(trunc.ok, false);

  // Oversized chunk rejected
  assert.throws(() =>
    encodePatchChunk(
      { uploadId: "upl_12345678", sha256, index: 0, total: 1 },
      new Uint8Array(MAX_PATCH_CHUNK_BYTES + 1),
    ),
  );
});

test("sanitizeRemoteUrl strips embedded credentials while preserving scp-style SSH", () => {
  assert.equal(
    sanitizeRemoteUrl("https://user:supersecret@github.com/org/repo.git?token=abc#frag"),
    "https://github.com/org/repo.git",
  );
  assert.equal(
    sanitizeRemoteUrl("http://token@internal.git/team/app.git"),
    "http://internal.git/team/app.git",
  );
  assert.equal(
    sanitizeRemoteUrl("ssh://git:pass123@git.example.com/team/app.git"),
    "ssh://git@git.example.com/team/app.git",
  );
  assert.equal(
    sanitizeRemoteUrl("git@github.com:org/repo.git"),
    "git@github.com:org/repo.git",
  );
  assert.equal(deriveRepoName("git@github.com:org/my-service.git"), "my-service");
  assert.equal(deriveRepoName("https://user:secret@example.com/org/app/"), "app");
});

test("isSafeGitRefInput rejects option injection and malformed refs", () => {
  assert.equal(isSafeGitRefInput("main"), true);
  assert.equal(isSafeGitRefInput("feature/remote-exec_v1.2"), true);
  assert.equal(isSafeGitRefInput("refs/heads/main"), true);
  assert.equal(isSafeGitRefInput("--upload-pack=evil"), false);
  assert.equal(isSafeGitRefInput("-n"), false);
  assert.equal(isSafeGitRefInput("a..b"), false);
  assert.equal(isSafeGitRefInput("main@{0}"), false);
  assert.equal(isSafeGitRefInput("bad.lock"), false);
  assert.equal(isSafeGitRefInput("has space"), false);
  assert.equal(isSafeGitRefInput(""), false);
});

test("canonicalJson produces identical strings regardless of key ordering", () => {
  const a = canonicalJson({ z: 1, a: { c: 3, b: 2 }, u: undefined });
  const b = canonicalJson({ a: { b: 2, c: 3 }, z: 1 });
  assert.equal(a, b);
});
