import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildOpenSshArgs,
  classifySshFailure,
  SSH_TAR_BOOTSTRAP_CMD,
} from "./ssh-transport.ts";
import { buildUstarTar } from "./tar.ts";

test("buildOpenSshArgs enforces non-forwarding, non-multiplexing, non-interactive flags and rejects option injection", () => {
  const args = buildOpenSshArgs(
    {
      name: "linux-1",
      sshTarget: "alice@dev-box.internal",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519",
      forwardAgent: false,
    },
    { connectTimeoutSec: 7 },
  );

  const pairs = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-o") {
      const [k, v] = args[i + 1]!.split("=");
      pairs.set(k!, v!);
    }
  }

  assert.equal(pairs.get("BatchMode"), "yes");
  assert.equal(pairs.get("ConnectTimeout"), "7");
  assert.equal(pairs.get("ServerAliveInterval"), "15");
  assert.equal(pairs.get("ServerAliveCountMax"), "3");
  assert.equal(pairs.get("ClearAllForwardings"), "yes");
  assert.equal(pairs.get("ControlMaster"), "no");
  assert.equal(pairs.get("ControlPath"), "none");
  assert.equal(pairs.get("ControlPersist"), "no");
  assert.equal(pairs.get("ForwardAgent"), "no");
  assert.equal(pairs.get("ForwardX11"), "no");
  assert.equal(pairs.get("RequestTTY"), "no");

  assert.equal(args.includes("-p"), true);
  assert.equal(args[args.indexOf("-p") + 1], "2222");
  assert.equal(args.includes("-i"), true);
  assert.equal(args[args.indexOf("-i") + 1], path.join(os.homedir(), ".ssh/id_ed25519"));
  assert.equal(args[args.length - 3], "--");
  assert.equal(args[args.length - 2], "alice@dev-box.internal");
  assert.equal(args[args.length - 1], SSH_TAR_BOOTSTRAP_CMD);

  // Never emits -L/-R/-D/-W
  for (const forbidden of ["-L", "-R", "-D", "-W"]) {
    assert.equal(args.includes(forbidden), false);
  }

  // Option injection rejected
  assert.throws(() =>
    buildOpenSshArgs({
      name: "bad",
      sshTarget: "-oProxyCommand=evil",
      forwardAgent: false,
    }),
  );
});

test("SSH_TAR_BOOTSTRAP_CMD executes cleanly across all installed login shells including tcsh", () => {
  const tar = buildUstarTar([
    {
      name: "run.sh",
      data: '#!/bin/sh\nset -eu\nD="$1"\ntrap \'rm -rf "$D"\' EXIT\ncat "$D/msg"\n',
      mode: 0o700,
    },
    { name: "msg", data: "BOOTSTRAP_OK\n" },
  ]);

  const shells = ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh", "/bin/tcsh"].filter((s) =>
    existsSync(s),
  );
  assert.ok(shells.length >= 2);
  for (const sh of shells) {
    const res = spawnSync(sh, ["-c", SSH_TAR_BOOTSTRAP_CMD], { input: tar, encoding: "utf8" });
    assert.equal(res.status, 0, `${sh} failed: ${res.stderr}`);
    assert.equal(res.stdout.trim(), "BOOTSTRAP_OK", `${sh} unexpected stdout`);
  }
});

test("classifySshFailure distinguishes auth_failed, timeout, and offline", () => {
  assert.equal(classifySshFailure(255, "Permission denied (publickey).", false), "auth_failed");
  assert.equal(classifySshFailure(255, "Host key verification failed.", false), "auth_failed");
  assert.equal(classifySshFailure(255, "ssh: connect to host x: Connection timed out", false), "offline");
  assert.equal(classifySshFailure(null, "", true), "timeout");
});
