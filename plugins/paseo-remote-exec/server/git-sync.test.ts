import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  isTerminalJobStatus,
  remoteExecSettingsSchema,
  type HostConfig,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import {
  createGitBranchSnapshot,
  createGitPatchSnapshot,
  deriveRepoKey,
  GitSyncError,
} from "./git-sync.ts";
import { RemoteExecManager } from "./manager.ts";
import {
  REMOTE_DO_PRUNE_SCRIPT,
  REMOTE_LIB_SCRIPT,
  REMOTE_PRUNE_SCRIPT,
} from "./remote-scripts.ts";
import { SSH_TAR_BOOTSTRAP_CMD, type SshSpawnOptions, type SshTransport } from "./ssh-transport.ts";
import { buildUstarTar } from "./tar.ts";

function makeLocalShTransport(options?: {
  remoteHome?: string;
  prependMotd?: boolean;
}): SshTransport {
  return {
    spawnRemote(_host: HostConfig, spawnOpts: SshSpawnOptions): ChildProcess {
      const tar = buildUstarTar(spawnOpts.tarEntries);
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (options?.remoteHome) env.HOME = options.remoteHome;
      const cmd = options?.prependMotd
        ? `printf '### 安全高压线警示 ###\\n' >&2; ${SSH_TAR_BOOTSTRAP_CMD}`
        : SSH_TAR_BOOTSTRAP_CMD;
      const child = spawn("/bin/sh", ["-c", cmd], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        env,
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(tar);
      return child;
    },
  };
}

function git(cwd: string, args: string[], envExtra?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...envExtra,
    },
  });
}

function makeSettings(hosts: HostConfig[], overrides: Record<string, unknown> = {}): PluginSettings<typeof remoteExecSettingsSchema> {
  const values = remoteExecSettingsSchema.parse({ hosts, ...overrides });
  return {
    read: async () => ({ status: "ready", revision: "1", values }),
    subscribe: () => () => {},
  };
}

async function waitTerminal(
  manager: RemoteExecManager,
  jobId: string,
  timeoutMs = 15_000,
): Promise<RemoteJobSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await manager.getJobStatus(jobId);
    if (res.ok && isTerminalJobStatus(res.job.status)) {
      return res.job;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for terminal job ${jobId}`);
}

const EMPTY_OWNER = { agentId: null, agentTitle: null, workspaceId: null };

test("git-patch round-trip over real POSIX remote scripts syncs unpushed commits, edits, deletes, renames, exec bits, symlinks, binary, untracked, force-staged, and resists hostile gitconfig + autocrlf + corrupt gzip", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-ssh-git-")));
  const originBare = path.join(root, "origin.git");
  const localRepo = path.join(root, "local");
  const stateDir = path.join(root, "state");
  const remoteCacheDir = path.join(root, "remote-cache");
  const remoteHome = path.join(root, "remote-home");
  const teardown = new AbortController();

  try {
    await mkdir(originBare, { recursive: true });
    await mkdir(remoteHome, { recursive: true });
    // Hostile remote ~/.gitconfig with core.autocrlf=true
    await writeFile(path.join(remoteHome, ".gitconfig"), "[core]\n\tautocrlf = true\n");

    git(originBare, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", originBare, localRepo]);

    await writeFile(path.join(localRepo, ".gitignore"), "ignored.txt\n");
    await writeFile(path.join(localRepo, "keep.txt"), "base-keep\n");
    await writeFile(path.join(localRepo, "del.txt"), "will-delete\n");
    await writeFile(path.join(localRepo, "rename-src.txt"), "renamed-content\n");
    await writeFile(path.join(localRepo, "script.sh"), "#!/bin/sh\necho hi\n");
    await mkdir(path.join(localRepo, "sub"), { recursive: true });
    await writeFile(path.join(localRepo, "sub", "hello.txt"), "sub-base\n");
    git(localRepo, ["add", "-A"]);
    git(localRepo, ["commit", "-m", "initial"]);
    git(localRepo, ["push", "-u", "origin", "main"]);

    // Local hostile .git/config
    git(localRepo, ["config", "diff.noprefix", "true"]);
    git(localRepo, ["config", "diff.mnemonicPrefix", "true"]);
    git(localRepo, ["config", "diff.external", "/bin/false"]);
    git(localRepo, ["config", "core.autocrlf", "true"]);

    // Unpushed commit
    await writeFile(path.join(localRepo, "unpushed.txt"), "from-unpushed-commit\n");
    git(localRepo, ["add", "unpushed.txt"]);
    git(localRepo, ["commit", "-m", "unpushed commit"]);

    // Working-tree mutations: edit, delete, rename, chmod +x, symlink, binary, untracked, force-staged ignored
    await writeFile(path.join(localRepo, "keep.txt"), "edited-keep\n");
    await rm(path.join(localRepo, "del.txt"));
    git(localRepo, ["mv", "rename-src.txt", "rename-dst.txt"]);
    await chmod(path.join(localRepo, "script.sh"), 0o755);
    await symlink("keep.txt", path.join(localRepo, "link.txt"));
    await writeFile(path.join(localRepo, "bin.dat"), Buffer.from([0, 1, 2, 255, 10, 13, 0, 42]));
    await writeFile(path.join(localRepo, "untracked.txt"), "hello-untracked\n");
    await writeFile(path.join(localRepo, "ignored.txt"), "force-staged-ignored\n");
    git(localRepo, ["add", "-f", "ignored.txt"]);
    await writeFile(path.join(localRepo, "sub", "hello.txt"), "sub-edited\n");

    const snap = await createGitPatchSnapshot(path.join(localRepo, "sub"));
    assert.equal(snap.subdir, "sub");
    assert.ok(snap.patchGz && snap.patchGz.byteLength > 0);

    const host: HostConfig = {
      name: "dev-1",
      sshTarget: "dev-1",
      forwardAgent: false,
      remoteCacheDir,
      maxConcurrency: 2,
      maxRepoConcurrency: 2,
    };

    const manager = new RemoteExecManager({
      stateDir,
      settings: makeSettings([host]),
      teardownSignal: teardown.signal,
      transport: makeLocalShTransport({ remoteHome }),
    });

    try {
      await manager.startupPromise;
      const submit = await manager.submitJob({
        host: "dev-1",
        name: "verify-patch",
        command: `node -e '
const fs = require("node:fs");
const p = require("node:path");
const root = p.resolve("..");
console.log(JSON.stringify({
  cwdBase: p.basename(process.cwd()),
  subHello: fs.readFileSync("hello.txt", "utf8"),
  unpushed: fs.readFileSync(p.join(root, "unpushed.txt"), "utf8"),
  keep: fs.readFileSync(p.join(root, "keep.txt"), "utf8"),
  delExists: fs.existsSync(p.join(root, "del.txt")),
  renameDst: fs.readFileSync(p.join(root, "rename-dst.txt"), "utf8"),
  execBit: Boolean(fs.statSync(p.join(root, "script.sh")).mode & 0o111),
  linkTarget: fs.readlinkSync(p.join(root, "link.txt")),
  bin: Array.from(fs.readFileSync(p.join(root, "bin.dat"))),
  untracked: fs.readFileSync(p.join(root, "untracked.txt"), "utf8"),
  ignored: fs.readFileSync(p.join(root, "ignored.txt"), "utf8"),
}));
'`,
        sync: {
          mode: "git-patch",
          remoteUrl: snap.remoteUrl,
          repoName: snap.repoName,
          objectFormat: snap.objectFormat,
          baseSha: snap.baseSha,
          fetchRef: snap.fetchRef,
          subdir: snap.subdir,
          hasPatch: true,
        },
        patchGz: snap.patchGz,
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(submit.ok, true);
      if (!submit.ok) return;

      const done = await waitTerminal(manager, submit.job.jobId);
      assert.equal(done.status, "succeeded", `Unexpected failure: ${done.error}`);
      const logs = await manager.getJobLogs({ jobId: submit.job.jobId });
      assert.equal(logs.ok, true);
      if (!logs.ok) return;
      const verified = JSON.parse(logs.content.trim()) as Record<string, unknown>;
      assert.equal(verified.cwdBase, "sub");
      assert.equal(verified.subHello, "sub-edited\n");
      assert.equal(verified.unpushed, "from-unpushed-commit\n");
      assert.equal(verified.keep, "edited-keep\n");
      assert.equal(verified.delExists, false);
      assert.equal(verified.renameDst, "renamed-content\n");
      assert.equal(verified.execBit, true);
      assert.equal(verified.linkTarget, "keep.txt");
      assert.deepEqual(verified.bin, [0, 1, 2, 255, 10, 13, 0, 42]);
      assert.equal(verified.untracked, "hello-untracked\n");
      assert.equal(verified.ignored, "force-staged-ignored\n");

      // Corrupt gzip payload MUST fail closed (never masked by pipeline)
      const corruptSubmit = await manager.submitJob({
        host: "dev-1",
        name: "corrupt-gz",
        command: "echo SHOULD_NOT_RUN",
        sync: {
          mode: "git-patch",
          remoteUrl: snap.remoteUrl,
          repoName: snap.repoName,
          objectFormat: snap.objectFormat,
          baseSha: snap.baseSha,
          fetchRef: snap.fetchRef,
          subdir: ".",
          hasPatch: true,
        },
        patchGz: Buffer.from("not-a-valid-gzip-stream"),
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(corruptSubmit.ok, true);
      if (!corruptSubmit.ok) return;
      const corruptDone = await waitTerminal(manager, corruptSubmit.job.jobId);
      assert.equal(corruptDone.status, "failed");
      assert.match(corruptDone.error ?? "", /patch_corrupted: gzip decompress failed: \S+/i);
    } finally {
      teardown.abort();
      await manager.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("git-sync handles SHA-256, branch + annotated tag peeling, partial repo.git & stale Git .lock recovery, ancestor repo protection, bare.lock concurrency, read-only GOMODCACHE prune, and MOTD probe", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-re-ssh-edge-")));
  const stateDir = path.join(root, "state");
  const teardown = new AbortController();

  try {
    // 1. Local edge cases: '.' upstream fallback, unborn HEAD, dirty submodule, submodule gitlink change
    const originBare = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    await mkdir(originBare, { recursive: true });
    git(originBare, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", originBare, repo]);
    await writeFile(path.join(repo, "a.txt"), "base\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "-b", "feat"]);
    git(repo, ["config", "branch.feat.remote", "."]);
    git(repo, ["config", "branch.feat.merge", "refs/heads/main"]);
    await writeFile(path.join(repo, "a.txt"), "feat-edit\n");
    const featSnap = await createGitPatchSnapshot(repo);
    assert.equal(featSnap.baseSha.length, 40);

    // Unborn HEAD
    const unborn = path.join(root, "unborn");
    await mkdir(unborn, { recursive: true });
    git(unborn, ["init"]);
    await assert.rejects(() => createGitPatchSnapshot(unborn), (err: unknown) =>
      err instanceof GitSyncError && err.code === "unborn_head",
    );

    // Submodule dirty guard + gitlink change
    const subOrigin = path.join(root, "sub.git");
    const subSrc = path.join(root, "sub-src");
    await mkdir(subOrigin, { recursive: true });
    git(subOrigin, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", subOrigin, subSrc]);
    await writeFile(path.join(subSrc, "s.txt"), "v1\n");
    git(subSrc, ["add", "-A"]);
    git(subSrc, ["commit", "-m", "sub-v1"]);
    git(subSrc, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "--", "a.txt"]);
    git(repo, ["checkout", "main"]);
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "deps/sub"]);
    git(repo, ["commit", "-m", "add submodule"]);
    git(repo, ["push", "origin", "main"]);

    await writeFile(path.join(repo, "deps/sub/untracked-inside-sub.txt"), "dirty\n");
    await assert.rejects(() => createGitPatchSnapshot(repo), (err: unknown) =>
      err instanceof GitSyncError && err.code === "unsupported_submodule_changes",
    );
    await rm(path.join(repo, "deps/sub/untracked-inside-sub.txt"));

    await writeFile(path.join(repo, "deps/sub/s.txt"), "v2\n");
    git(path.join(repo, "deps/sub"), ["commit", "-am", "sub-v2"]);
    await assert.rejects(() => createGitPatchSnapshot(repo), (err: unknown) =>
      err instanceof GitSyncError && err.code === "unsupported_submodule_changes",
    );

    // 2. Place remoteCacheDir INSIDE an ancestor Git repo to verify strict worktree ownership NEVER wipes ancestor!
    const ancestorRepo = path.join(root, "ancestor-git");
    await mkdir(ancestorRepo, { recursive: true });
    git(ancestorRepo, ["init", "-b", "main"]);
    await writeFile(path.join(ancestorRepo, "SACRED.txt"), "DO_NOT_WIPE\n");
    git(ancestorRepo, ["add", "SACRED.txt"]);
    git(ancestorRepo, ["commit", "-m", "sacred"]);
    const remoteCacheDir = path.join(ancestorRepo, "nested-cache");

    // 3. SHA-256 repo + partial broken repo.git (missing HEAD) + empty slot-0 inside ancestor git repo
    const sha256Bare = path.join(root, "sha256.git");
    const sha256Local = path.join(root, "sha256-local");
    await mkdir(sha256Bare, { recursive: true });
    git(sha256Bare, ["init", "--bare", "--object-format=sha256", "-b", "main"]);
    git(root, ["clone", sha256Bare, sha256Local]);
    await writeFile(path.join(sha256Local, "file.txt"), "sha256-base\n");
    git(sha256Local, ["add", "-A"]);
    git(sha256Local, ["commit", "-m", "sha256-init"]);
    git(sha256Local, ["push", "-u", "origin", "main"]);

    const sha256Snap = await createGitPatchSnapshot(sha256Local);
    assert.equal(sha256Snap.objectFormat, "sha256");
    assert.equal(sha256Snap.baseSha.length, 64);

    const sha256Key = deriveRepoKey(sha256Snap.remoteUrl, "sha256");
    // Pre-seed corrupted repo.git (missing HEAD) AND empty slot-0 directory (no .git file!) inside ancestorRepo
    await mkdir(path.join(remoteCacheDir, "repos", sha256Key, "repo.git"), { recursive: true });
    await writeFile(path.join(remoteCacheDir, "repos", sha256Key, "repo.git", "partial.tmp"), "broken\n");
    await mkdir(path.join(remoteCacheDir, "repos", sha256Key, "worktrees", "slot-0"), { recursive: true });

    // 4. Branch + annotated tag repo + pre-seeded repo.git WITH HEAD, WITHOUT origin, WITH stale config.lock!
    const branchBare = path.join(root, "branch-origin.git");
    const branchLocal = path.join(root, "branch-local");
    await mkdir(branchBare, { recursive: true });
    git(branchBare, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", branchBare, branchLocal]);
    await writeFile(path.join(branchLocal, "marker.txt"), "main-v1\n");
    git(branchLocal, ["add", "-A"]);
    git(branchLocal, ["commit", "-m", "init"]);
    git(branchLocal, ["push", "-u", "origin", "main"]);
    git(branchLocal, ["checkout", "-b", "feat/ssh-branch"]);
    await writeFile(path.join(branchLocal, "marker.txt"), "tagged-v2\n");
    git(branchLocal, ["commit", "-am", "feat"]);
    git(branchLocal, ["tag", "-a", "v2.0.0", "-m", "release v2"]);
    git(branchLocal, ["push", "-u", "origin", "feat/ssh-branch", "v2.0.0"]);

    const tagSnap = await createGitBranchSnapshot({ cwd: branchLocal, ref: "v2.0.0" });
    const branchKey = deriveRepoKey(tagSnap.remoteUrl, tagSnap.objectFormat);
    const halfBare = path.join(remoteCacheDir, "repos", branchKey, "repo.git");
    await mkdir(path.dirname(halfBare), { recursive: true });
    git(path.dirname(halfBare), ["init", "--bare", halfBare]);
    await writeFile(path.join(halfBare, "config.lock"), "stale-lock\n");

    // Create a custom bin dir for extraPath probe verification
    const customBin = path.join(root, "custom-bin");
    await mkdir(customBin, { recursive: true });
    await writeFile(path.join(customBin, "myfakego"), "#!/bin/sh\necho 'myfakego 1.23.4'\n", { mode: 0o755 });

    const host: HostConfig = {
      name: "dev-edge",
      sshTarget: "dev-edge",
      forwardAgent: false,
      remoteCacheDir,
      extraPath: [customBin],
      extraToolchains: [{ name: "myfakego", command: "myfakego", args: ["version"] }],
      maxConcurrency: 3,
      maxRepoConcurrency: 2,
    };

    const manager = new RemoteExecManager({
      stateDir,
      settings: makeSettings([host]),
      teardownSignal: teardown.signal,
      transport: makeLocalShTransport({ prependMotd: true }),
    });

    try {
      await manager.startupPromise;

      // 5. Probe with MOTD banner + extraPath + custom toolchain + go version check
      const inv = await manager.listHosts({ refresh: true });
      assert.equal(inv.ok, true);
      if (inv.ok) {
        assert.equal(inv.hosts.length, 1);
        assert.equal(inv.hosts[0]!.status, "online");
        assert.ok(inv.hosts[0]!.machine && inv.hosts[0]!.machine.cpus >= 1);
        assert.ok(inv.hosts[0]!.machine!.diskFreeBytes !== null);
        const fakeTc = inv.hosts[0]!.toolchains.find((t) => t.name === "myfakego");
        assert.ok(fakeTc, "extraPath toolchain must be discovered despite MOTD banner");
        assert.match(fakeTc.version, /1\.23\.4/);
      }

      // 6. SHA-256 recovery + ancestor SACRED.txt intact!
      const s1 = await manager.submitJob({
        host: "dev-edge",
        name: "sha256-recover",
        command: "cat file.txt",
        sync: {
          mode: "git-patch",
          remoteUrl: sha256Snap.remoteUrl,
          repoName: sha256Snap.repoName,
          objectFormat: "sha256",
          baseSha: sha256Snap.baseSha,
          fetchRef: sha256Snap.fetchRef,
          subdir: ".",
          hasPatch: false,
        },
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(s1.ok, true);
      if (!s1.ok) return;
      const d1 = await waitTerminal(manager, s1.job.jobId);
      assert.equal(d1.status, "succeeded", d1.error ?? "");
      assert.equal(await readFile(path.join(ancestorRepo, "SACRED.txt"), "utf8"), "DO_NOT_WIPE\n");

      // 7. Concurrent same-repo jobs on annotated tag + half-initialized bare repo + stale config.lock + stale slot index.lock!
      const [b1, b2] = await Promise.all([
        manager.submitJob({
          host: "dev-edge",
          name: "branch-concurrent-1",
          command: "cat marker.txt && sleep 0.2",
          sync: {
            mode: "branch",
            remoteUrl: tagSnap.remoteUrl,
            repoName: tagSnap.repoName,
            objectFormat: tagSnap.objectFormat,
            ref: tagSnap.ref,
            subdir: ".",
          },
          notifyOnCompletion: false,
          owner: EMPTY_OWNER,
        }),
        manager.submitJob({
          host: "dev-edge",
          name: "branch-concurrent-2",
          command: "cat marker.txt && sleep 0.2",
          sync: {
            mode: "branch",
            remoteUrl: tagSnap.remoteUrl,
            repoName: tagSnap.repoName,
            objectFormat: tagSnap.objectFormat,
            ref: tagSnap.ref,
            subdir: ".",
          },
          notifyOnCompletion: false,
          owner: EMPTY_OWNER,
        }),
      ]);
      assert.equal(b1.ok, true);
      assert.equal(b2.ok, true);
      if (!b1.ok || !b2.ok) return;
      const [bd1, bd2] = await Promise.all([
        waitTerminal(manager, b1.job.jobId),
        waitTerminal(manager, b2.job.jobId),
      ]);
      assert.equal(bd1.status, "succeeded", bd1.error ?? "");
      assert.equal(bd2.status, "succeeded", bd2.error ?? "");
      assert.notEqual(bd1.slotId, bd2.slotId, "concurrent same-repo jobs must occupy distinct worktree slots");

      // Plant stale slot index.lock and verify next run recovers cleanly!
      const slotMetaDir = path.join(halfBare, "worktrees", `slot-${bd1.slotId}`);
      await writeFile(path.join(slotMetaDir, "index.lock"), "stale-index-lock\n");
      const b3 = await manager.submitJob({
        host: "dev-edge",
        name: "stale-index-lock-recover",
        command: "cat marker.txt",
        sync: {
          mode: "branch",
          remoteUrl: tagSnap.remoteUrl,
          repoName: tagSnap.repoName,
          objectFormat: tagSnap.objectFormat,
          ref: tagSnap.ref,
          subdir: ".",
        },
        notifyOnCompletion: false,
        owner: EMPTY_OWNER,
      });
      assert.equal(b3.ok, true);
      if (!b3.ok) return;
      const bd3 = await waitTerminal(manager, b3.job.jobId);
      assert.equal(bd3.status, "succeeded", bd3.error ?? "");
      const logs3 = await manager.getJobLogs({ jobId: b3.job.jobId });
      assert.equal(logs3.ok, true);
      if (logs3.ok) {
        assert.match(logs3.content, /tagged-v2/);
        assert.equal(logs3.content.includes("__PASEO_RE_"), false, "control markers must be stripped from logs");
      }

      // 8. Verify REMOTE_PRUNE_SCRIPT cleans read-only 0555/0444 GOMODCACHE and excess repos when idle,
      //    while skipping any excess repo whose bare.lock is actively held!
      const modDir = path.join(remoteCacheDir, "cache", "gomodcache", "pkg", "mod", "example.com@v1.0.0");
      await mkdir(modDir, { recursive: true });
      const modFile = path.join(modDir, "mod.go");
      await writeFile(modFile, Buffer.alloc(4096, 65));
      await chmod(modFile, 0o444);
      await chmod(modDir, 0o555);

      const oldRepoDir = path.join(remoteCacheDir, "repos", "0000000000000001");
      await mkdir(oldRepoDir, { recursive: true });
      await writeFile(path.join(oldRepoDir, "x"), "old");
      const past = new Date(Date.now() - 3_600_000);
      await utimes(oldRepoDir, past, past);

      const lockedRepoDir = path.join(remoteCacheDir, "repos", "0000000000000000");
      await mkdir(lockedRepoDir, { recursive: true });
      await writeFile(path.join(lockedRepoDir, "x"), "locked");
      const olderPast = new Date(Date.now() - 7_200_000);
      await utimes(lockedRepoDir, olderPast, olderPast);

      // Hold bare.lock on lockedRepoDir across REMOTE_PRUNE_SCRIPT execution
      const lockHolder = spawn(
        "perl",
        [
          "-MFcntl=:flock",
          "-e",
          'open(my $fh, ">>", $ARGV[0]) or die $!; flock($fh, LOCK_EX) or die $!; $|=1; print "LOCKED\\n"; sleep 30;',
          path.join(lockedRepoDir, "bare.lock"),
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out acquiring test bare.lock")), 5_000);
          lockHolder.stdout.once("data", () => {
            clearTimeout(timer);
            resolve();
          });
          lockHolder.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        const pruneTar = buildUstarTar([
          { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
          { name: "run.sh", data: REMOTE_PRUNE_SCRIPT, mode: 0o700 },
          { name: "do_prune.sh", data: REMOTE_DO_PRUNE_SCRIPT, mode: 0o700 },
          { name: "m_marker", data: "__PRUNE_TEST__" },
          { name: "m_remote_root", data: remoteCacheDir },
          { name: "m_max_repo_cache", data: "2" },
          { name: "m_max_cache_bytes", data: "1024" },
        ]);
        const pruneChild = spawn("/bin/sh", ["-c", SSH_TAR_BOOTSTRAP_CMD], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        pruneChild.stdin.end(pruneTar);
        await new Promise<void>((resolve) => pruneChild.once("close", () => resolve()));

        const oldRepoExists = await stat(oldRepoDir).then(() => true, () => false);
        const lockedRepoExists = await stat(lockedRepoDir).then(() => true, () => false);
        const modCacheExists = await stat(path.join(remoteCacheDir, "cache", "gomodcache")).then(() => true, () => false);
        assert.equal(oldRepoExists, false, "unlocked excess repo must be pruned when idle");
        assert.equal(lockedRepoExists, true, "excess repo with active bare.lock must NOT be pruned");
        assert.equal(modCacheExists, false, "read-only 0555/0444 GOMODCACHE must be deleted cleanly");

        // 9. Staged cache pruning: when gocache pushes total over budget, prune gocache first and preserve gomodcache!
        const stagedGoCache = path.join(remoteCacheDir, "cache", "gocache", "big.bin");
        const stagedModCache = path.join(remoteCacheDir, "cache", "gomodcache", "keep.mod");
        await mkdir(path.dirname(stagedGoCache), { recursive: true });
        await mkdir(path.dirname(stagedModCache), { recursive: true });
        await writeFile(stagedGoCache, Buffer.alloc(128 * 1024, 66));
        await writeFile(stagedModCache, Buffer.alloc(4 * 1024, 67));
        const stagedTar = buildUstarTar([
          { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
          { name: "run.sh", data: REMOTE_PRUNE_SCRIPT, mode: 0o700 },
          { name: "do_prune.sh", data: REMOTE_DO_PRUNE_SCRIPT, mode: 0o700 },
          { name: "m_marker", data: "__PRUNE_STAGED__" },
          { name: "m_remote_root", data: remoteCacheDir },
          { name: "m_max_repo_cache", data: "8" },
          { name: "m_max_cache_bytes", data: String(64 * 1024) },
        ]);
        const stagedChild = spawn("/bin/sh", ["-c", SSH_TAR_BOOTSTRAP_CMD], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        stagedChild.stdin.end(stagedTar);
        await new Promise<void>((resolve) => stagedChild.once("close", () => resolve()));
        const goCacheAfter = await stat(stagedGoCache).then(() => true, () => false);
        const modCacheAfter = await stat(stagedModCache).then(() => true, () => false);
        assert.equal(goCacheAfter, false, "ephemeral gocache must be pruned first when over budget");
        assert.equal(modCacheAfter, true, "gomodcache must be preserved once pruning gocache brings cache under budget");

        // 10. Mid-loop .meta arrival aborts remaining cache prune stages immediately
        const liveGoCache = path.join(remoteCacheDir, "cache", "gocache", "big1.bin");
        const liveLintCache = path.join(remoteCacheDir, "cache", "golangci-lint", "big2.bin");
        const liveKroosCache = path.join(remoteCacheDir, "cache", "kroos", "big3.bin");
        await mkdir(path.dirname(liveGoCache), { recursive: true });
        await mkdir(path.dirname(liveLintCache), { recursive: true });
        await mkdir(path.dirname(liveKroosCache), { recursive: true });
        await mkdir(path.join(remoteCacheDir, "jobs"), { recursive: true });
        await writeFile(liveGoCache, Buffer.alloc(64 * 1024, 68));
        await writeFile(liveLintCache, Buffer.alloc(64 * 1024, 69));
        await writeFile(liveKroosCache, Buffer.alloc(64 * 1024, 70));

        // Wrapper rm that simulates a new job creating jobs/live.meta right after gocache is deleted
        const wrapBin = path.join(root, "prune-wrap-bin");
        await mkdir(wrapBin, { recursive: true });
        const realRm = "/bin/rm";
        await writeFile(
          path.join(wrapBin, "rm"),
          `#!/bin/sh\n"${realRm}" "$@"\n_rc=$?\ncase "$*" in *"/cache/gocache"*) : > "${path.join(remoteCacheDir, "jobs", "live.meta")}" ;; esac\nexit $_rc\n`,
          { mode: 0o755 },
        );
        const midMetaTar = buildUstarTar([
          { name: "lib.sh", data: REMOTE_LIB_SCRIPT, mode: 0o600 },
          { name: "run.sh", data: REMOTE_PRUNE_SCRIPT, mode: 0o700 },
          { name: "do_prune.sh", data: REMOTE_DO_PRUNE_SCRIPT, mode: 0o700 },
          { name: "m_marker", data: "__PRUNE_MID_META__" },
          { name: "m_remote_root", data: remoteCacheDir },
          { name: "m_max_repo_cache", data: "8" },
          { name: "m_max_cache_bytes", data: String(16 * 1024) },
        ]);
        const midMetaChild = spawn("/bin/sh", ["-c", SSH_TAR_BOOTSTRAP_CMD], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, PATH: `${wrapBin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        });
        midMetaChild.stdin.end(midMetaTar);
        await new Promise<void>((resolve) => midMetaChild.once("close", () => resolve()));

        assert.equal(await stat(liveGoCache).then(() => true, () => false), false, "first stage (gocache) deleted before live job arrived");
        assert.equal(await stat(liveLintCache).then(() => true, () => false), true, "golangci-lint must NOT be deleted once live.meta appears");
        assert.equal(await stat(liveKroosCache).then(() => true, () => false), true, "kroos cache must NOT be deleted once live.meta appears");
      } finally {
        lockHolder.kill("SIGKILL");
        await new Promise<void>((resolve) => lockHolder.once("close", () => resolve()));
      }
    } finally {
      teardown.abort();
      await manager.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
