import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEVCLOUD_AUTO_REMOTE_CACHE_DIR,
  DEVCLOUD_DEFAULT_PORT,
  isDevCloudHost,
  isDevCloudTarget,
  remoteExecSettingsSchema,
} from "../shared/contracts.ts";
import {
  formatDevCloudProbeError,
  isDirectDevCloudAddress,
  parseDevCloudSshConfigText,
  resolveDevCloudLocalConfig,
} from "./devcloud.ts";
import { buildOpenSshArgs } from "./ssh-transport.ts";

test("DevCloud target/preset detection and schema validation", () => {
  assert.equal(isDevCloudTarget("finofliu-any59.devcloud.woa.com"), true);
  assert.equal(isDevCloudTarget("root@21.6.10.20.devcloud.woa.com"), true);
  assert.equal(isDevCloudTarget(".devcloud.woa.com"), false);
  assert.equal(isDevCloudTarget("dev.example.com"), false);

  assert.equal(isDevCloudHost({ sshTarget: "finofliu-any59.devcloud.woa.com" }), true);
  assert.equal(isDevCloudHost({ sshTarget: "finofliu-any59.devcloud.woa.com", preset: "ssh" }), false);
  assert.equal(isDevCloudHost({ sshTarget: "21.6.10.20", preset: "devcloud" }), true);
  assert.equal(isDevCloudHost({ sshTarget: "21.6.10.20" }), false);

  assert.equal(isDirectDevCloudAddress("finofliu-any59.devcloud.woa.com"), true);
  assert.equal(isDirectDevCloudAddress("21.6.10.20"), true);
  assert.equal(isDirectDevCloudAddress("root@21.6.10.20"), true);
  assert.equal(isDirectDevCloudAddress("dev"), false);

  const ok = remoteExecSettingsSchema.safeParse({
    hosts: [
      { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com" },
      { name: "any-ip", sshTarget: "21.6.10.20", preset: "devcloud", user: "alice" },
    ],
  });
  assert.equal(ok.success, true);

  // Reject conflicting host.user + user@sshTarget
  const conflict = remoteExecSettingsSchema.safeParse({
    hosts: [{ name: "bad", sshTarget: "root@21.6.10.20", user: "alice" }],
  });
  assert.equal(conflict.success, false);

  // Reject unsafe user
  const badUser = remoteExecSettingsSchema.safeParse({
    hosts: [{ name: "bad", sshTarget: "21.6.10.20", user: "-oProxyCommand=x" }],
  });
  assert.equal(badUser.success, false);
});

test("parseDevCloudSshConfigText and resolveDevCloudLocalConfig handle iOA devcloud_config and codev_* key rotation", async () => {
  const parsed = parseDevCloudSshConfigText(`
# comment
Host other.example.com
    User nobody
    IdentityFile ~/.ssh/id_other

Host *.devcloud.woa.com !blocked.devcloud.woa.com
    User root
    IdentityFile ~/.ssh/codev_sk-abc123
    StrictHostKeyChecking no
    UserKnownHostsFile /dev/null
`);
  assert.deepEqual(parsed, { user: "root", identityFile: "~/.ssh/codev_sk-abc123" });

  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-re-dc-"));
  const sshDir = path.join(home, ".ssh");
  await mkdir(sshDir, { recursive: true });
  try {
    const key1 = path.join(sshDir, "codev_sk-111");
    const key2 = path.join(sshDir, "codev_sk-222");
    const key2Pub = path.join(sshDir, "codev_sk-222.pub");
    await writeFile(key1, "dummy-key-1\n");
    await writeFile(key2, "dummy-key-2\n");
    await writeFile(key2Pub, "dummy-pub-2\n");
    await chmod(key1, 0o600);
    await chmod(key2, 0o600);
    await utimes(key1, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await utimes(key2, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));

    // 1. Uses devcloud_config IdentityFile when file exists
    await writeFile(
      path.join(sshDir, "devcloud_config"),
      "Host *.devcloud.woa.com\n  User root\n  IdentityFile ~/.ssh/codev_sk-111\n",
    );
    const r1 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r1, { user: "root", identityFile: key1 });

    // 2. Falls back to newest codev_* private key (ignoring .pub) when devcloud_config key is stale/missing
    await writeFile(
      path.join(sshDir, "devcloud_config"),
      "Host *.devcloud.woa.com\n  User root\n  IdentityFile ~/.ssh/codev_sk-deleted\n",
    );
    const r2 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r2, { user: "root", identityFile: key2 });

    // 3. Works when devcloud_config does not exist at all
    await rm(path.join(sshDir, "devcloud_config"));
    const r3 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r3, { user: null, identityFile: key2 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("buildOpenSshArgs applies DevCloud defaults safely without breaking custom SSH aliases or non-forwarding guards", () => {
  // 1. Auto-detected *.devcloud.woa.com host gets port 36000, root user, dynamic codev key, hostkey + LogLevel=ERROR
  const dcArgs = buildOpenSshArgs(
    {
      name: "any59",
      sshTarget: "finofliu-any59.devcloud.woa.com",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(dcArgs[dcArgs.indexOf("-p") + 1], String(DEVCLOUD_DEFAULT_PORT));
  assert.equal(dcArgs[dcArgs.indexOf("-l") + 1], "root");
  assert.equal(dcArgs[dcArgs.indexOf("-i") + 1], "/tmp/codev_sk-test");
  assert.equal(dcArgs.includes("StrictHostKeyChecking=no"), true);
  assert.equal(dcArgs.includes("UserKnownHostsFile=/dev/null"), true);
  assert.equal(dcArgs.includes("LogLevel=ERROR"), true);
  assert.equal(dcArgs.includes("ClearAllForwardings=yes"), true);
  assert.equal(dcArgs.includes("ControlMaster=no"), true);

  // 2. Raw IP with preset="devcloud" and explicit WXG real-name user honors host.user
  const rawIpArgs = buildOpenSshArgs(
    {
      name: "wxg-dev",
      sshTarget: "21.6.10.20",
      preset: "devcloud",
      user: "alice",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-p") + 1], "36000");
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-l") + 1], "alice");
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-i") + 1], "/tmp/codev_sk-test");

  // 3. Custom ~/.ssh/config alias with preset="devcloud" does NOT inject -l root or -i codev_* (preserves alias keys/user)
  const aliasArgs = buildOpenSshArgs(
    {
      name: "my-alias",
      sshTarget: "dev",
      preset: "devcloud",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(aliasArgs[aliasArgs.indexOf("-p") + 1], "36000");
  assert.equal(aliasArgs.includes("-l"), false);
  assert.equal(aliasArgs.includes("-i"), false);

  // 4. Explicit preset="ssh" opts out of DevCloud hostkey relaxation & auto-port
  const optOutArgs = buildOpenSshArgs({
    name: "strict-dc",
    sshTarget: "finofliu-any59.devcloud.woa.com",
    preset: "ssh",
    forwardAgent: false,
  });
  assert.equal(optOutArgs.includes("StrictHostKeyChecking=no"), false);
  assert.equal(optOutArgs.includes("-p"), false);

  // 5. DevCloud probe error hints preserve original error text and only apply to DevCloud hosts
  const authHint = formatDevCloudProbeError(
    { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com", forwardAgent: false },
    "auth_failed",
    "Permission denied",
  );
  assert.match(authHint, /Permission denied/);
  assert.match(authHint, /DevCloud hint/);
  assert.match(authHint, /codev_\*/);

  const offlineHint = formatDevCloudProbeError(
    { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com", forwardAgent: false },
    "timeout",
    "SSH probe timed out",
  );
  assert.match(offlineHint, /hibernated/i);

  const plainErr = formatDevCloudProbeError(
    { name: "plain", sshTarget: "dev-box", forwardAgent: false },
    "auth_failed",
    "Permission denied",
  );
  assert.equal(plainErr, "Permission denied");
  assert.equal(DEVCLOUD_AUTO_REMOTE_CACHE_DIR, "@devcloud-auto");
});

test("_paseo_re_resolve_root resolves @devcloud-auto deterministically and preserves explicit paths", async () => {
  const { spawnSync } = await import("node:child_process");
  const { REMOTE_LIB_SCRIPT } = await import("./remote-scripts.ts");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-re-lib-"));
  try {
    const libPath = path.join(tmp, "lib.sh");
    await writeFile(libPath, REMOTE_LIB_SCRIPT, { mode: 0o600 });
    const fakeHome = path.join(tmp, "home");
    await mkdir(fakeHome, { recursive: true });

    const res = spawnSync(
      "/bin/sh",
      [
        "-c",
        `. "$1"; printf 'AUTO=%s\\nEXP=%s\\nABS=%s\\n' "$(_paseo_re_resolve_root '@devcloud-auto')" "$(_paseo_re_resolve_root '~/.cache/custom')" "$(_paseo_re_resolve_root '/var/tmp/re')"`,
        "_",
        libPath,
      ],
      { env: { ...process.env, HOME: fakeHome }, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    // On macOS /data does not exist -> falls back to realpath(HOME)/.cache/paseo-remote-exec
    assert.match(res.stdout, /AUTO=.*\/home\/\.cache\/paseo-remote-exec/);
    assert.match(res.stdout, new RegExp(`EXP=${fakeHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.cache/custom`));
    assert.match(res.stdout, /ABS=\/var\/tmp\/re/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
