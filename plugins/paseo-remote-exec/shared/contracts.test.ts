import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  deriveRepoName,
  isSafeEnvKey,
  isSafeGitRefInput,
  isSafeRemoteCacheDir,
  isSafeRemoteCwd,
  isSafeSshTarget,
  migrateRemoteExecSettings,
  normalizeRemoteCwd,
  remoteExecSettingsSchema,
  sanitizeRemoteUrl,
} from "./contracts.ts";
import { deriveRepoKey } from "../server/git-sync.ts";

test("SSH target, remote cache dir, cwd, env key, and git ref validators fail closed", () => {
  assert.equal(isSafeSshTarget("dev-linux-1"), true);
  assert.equal(isSafeSshTarget("alice@10.0.0.5"), true);
  assert.equal(isSafeSshTarget("user@2001:db8::1"), true);
  assert.equal(isSafeSshTarget("-oProxyCommand=evil"), false);
  assert.equal(isSafeSshTarget("host name"), false);
  assert.equal(isSafeSshTarget("host;id"), false);

  assert.equal(isSafeRemoteCacheDir("~/.cache/paseo-remote-exec"), true);
  assert.equal(isSafeRemoteCacheDir("/var/tmp/remote-exec"), true);
  assert.equal(isSafeRemoteCacheDir("/"), false);
  assert.equal(isSafeRemoteCacheDir("///"), false);
  assert.equal(isSafeRemoteCacheDir("~"), false);
  assert.equal(isSafeRemoteCacheDir("~/"), false);
  assert.equal(isSafeRemoteCacheDir("relative/cache"), false);
  assert.equal(isSafeRemoteCacheDir("/tmp/../etc"), false);
  assert.equal(isSafeRemoteCacheDir("-bad"), false);

  assert.equal(isSafeRemoteCwd("/srv/app"), true);
  assert.equal(isSafeRemoteCwd("~/app"), false);
  assert.equal(isSafeRemoteCwd("relative/dir"), false);
  assert.equal(isSafeRemoteCwd("/srv/../etc"), false);
  assert.equal(normalizeRemoteCwd("/srv/app/"), "/srv/app");
  assert.equal(normalizeRemoteCwd("/srv//app/./"), "/srv/app");
  assert.equal(normalizeRemoteCwd("/"), "/");

  assert.equal(isSafeEnvKey("GOFLAGS"), true);
  assert.equal(isSafeEnvKey("CGO_ENABLED"), true);
  assert.equal(isSafeEnvKey("PATH"), false);
  assert.equal(isSafeEnvKey("LD_PRELOAD"), false);
  assert.equal(isSafeEnvKey("_PASEO_RE_ROOT"), false);
  assert.equal(isSafeEnvKey("GIT_CONFIG_GLOBAL"), false);
  assert.equal(isSafeEnvKey("SSH_AUTH_SOCK"), false);
  assert.equal(isSafeEnvKey("ELECTRON_RUN_AS_NODE"), false);

  assert.equal(isSafeGitRefInput("main"), true);
  assert.equal(isSafeGitRefInput("feat/foo-bar_1.2"), true);
  assert.equal(isSafeGitRefInput("--upload-pack=evil"), false);
  assert.equal(isSafeGitRefInput("main..dev"), false);
  assert.equal(isSafeGitRefInput("refs/heads/a@{0}"), false);
});

test("sanitizeRemoteUrl, deriveRepoName, and deriveRepoKey behave deterministically", () => {
  assert.equal(
    sanitizeRemoteUrl("https://alice:secret123@git.example.com/org/app.git"),
    "https://git.example.com/org/app.git",
  );
  assert.equal(
    sanitizeRemoteUrl("git@git.example.com:org/app.git"),
    "git@git.example.com:org/app.git",
  );
  assert.equal(deriveRepoName("git@git.example.com:org/my-service.git"), "my-service");

  const k1 = deriveRepoKey("https://git.example.com/org/app.git", "sha1");
  const k2 = deriveRepoKey("https://git.example.com/org/app.git", "sha256");
  assert.equal(k1.length, 16);
  assert.notEqual(k1, k2);
});

test("remoteExecSettingsSchema enforces unique hosts & timeout invariants, and v1->v2 migrate satisfies z.json()", () => {
  const valid = remoteExecSettingsSchema.safeParse({
    maxCacheBytes: 200_000_000_000,
    hosts: [
      { name: "linux-1", sshTarget: "dev-linux-1", extraPath: ["/usr/local/go/bin", "~/go/bin"] },
    ],
  });
  assert.equal(valid.success, true);
  if (valid.success) {
    assert.equal(valid.data.maxCacheBytes, 200_000_000_000);
  }

  const dup = remoteExecSettingsSchema.safeParse({
    hosts: [
      { name: "box", sshTarget: "a" },
      { name: "box", sshTarget: "b" },
    ],
  });
  assert.equal(dup.success, false);

  const badTimeout = remoteExecSettingsSchema.safeParse({
    defaultTimeoutSeconds: 1000,
    maxTimeoutSeconds: 500,
  });
  assert.equal(badTimeout.success, false);

  const migrated = migrateRemoteExecSettings(
    {
      maxHostConcurrency: 4,
      maxRepoConcurrency: 3,
      maxRepoCacheRepos: 100, // old v1 allowed up to 100; v2 clamps to 64
      gitUrlRewrites: [
        { prefix: "https://a/", replacement: "ssh://b/" },
        { prefix: "https://bad/", replacement: "" }, // dropped cleanly
      ],
      env: { GOFLAGS: "-v", PATH: "/evil", _PASEO_RE_D: "/evil" },
      unknownLegacyField: true,
    },
    1,
  );
  // Must satisfy Paseo PluginSettingsStore's z.json().parse() (zero undefined keys!)
  assert.equal(z.json().safeParse(migrated).success, true);
  const parsed = remoteExecSettingsSchema.parse(migrated);
  assert.deepEqual(parsed.hosts, []);
  assert.equal(parsed.defaultMaxConcurrency, 4);
  assert.equal(parsed.maxRepoCacheRepos, 64);
  assert.deepEqual(parsed.gitUrlRewrites, [{ prefix: "https://a/", replacement: "ssh://b/" }]);
  assert.deepEqual(parsed.env, { GOFLAGS: "-v" });

  // Legacy config setting only maxTimeoutSeconds < 600 must clamp defaultTimeoutSeconds to remain valid
  const lowMaxMigrated = migrateRemoteExecSettings({ maxTimeoutSeconds: 300 }, 1);
  assert.equal(z.json().safeParse(lowMaxMigrated).success, true);
  const lowMaxParsed = remoteExecSettingsSchema.safeParse(lowMaxMigrated);
  assert.equal(lowMaxParsed.success, true);
  if (lowMaxParsed.success) {
    assert.equal(lowMaxParsed.data.maxTimeoutSeconds, 300);
    assert.equal(lowMaxParsed.data.defaultTimeoutSeconds, 300);
  }
});
