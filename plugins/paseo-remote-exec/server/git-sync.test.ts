import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createGitBranchSnapshot,
  createGitPatchSnapshot,
  GitSyncError,
} from "./git-sync.ts";
import { getProcessStartTime } from "./process-utils.ts";
import { RunnerManager } from "./runner-manager.ts";
import { remoteExecSettingsSchema } from "../shared/contracts.ts";
import type { PluginSettings } from "@getpaseo/plugin/server";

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
  }).trim();
}

function makeFakeSettings(
  overrides: Partial<ReturnType<typeof remoteExecSettingsSchema.parse>> = {},
): PluginSettings<typeof remoteExecSettingsSchema> {
  const values = remoteExecSettingsSchema.parse(overrides);
  return {
    async read() {
      return { status: "ready", revision: "rev1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

async function waitForTerminalJob(runner: RunnerManager, jobId: string, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await runner.getJobStatus({ jobId });
    assert.equal(res.ok, true);
    if (res.ok && res.jobs[0]) {
      const st = res.jobs[0].status;
      if (st === "succeeded" || st === "failed" || st === "timed_out" || st === "canceled") {
        return res.jobs[0];
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test("git-patch round-trip syncs unpushed commits, edits, deletes, renames, exec bits, symlinks, binary, untracked, force-staged, and ignores hostile gitconfig & remote autocrlf", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-git-"));
  const originBare = path.join(root, "origin.git");
  const localRepo = path.join(root, "local");
  const stateDir = path.join(root, "state");
  const hostileHome = path.join(root, "hostile-home");
  const teardown = new AbortController();

  try {
    await mkdir(originBare, { recursive: true });
    await mkdir(hostileHome, { recursive: true });
    git(originBare, ["init", "--bare", "-b", "main"]);

    git(root, ["clone", originBare, localRepo]);
    await mkdir(path.join(localRepo, "pkg"), { recursive: true });
    await writeFile(path.join(localRepo, ".gitignore"), "ignored.log\n");
    await writeFile(path.join(localRepo, ".gitattributes"), "*.crlf text eol=crlf\n");
    await writeFile(path.join(localRepo, "keep.txt"), "base-line1\nbase-line2\n");
    await writeFile(path.join(localRepo, "delete-me.txt"), "gone\n");
    await writeFile(path.join(localRepo, "rename-src.txt"), "move-me\n");
    await writeFile(path.join(localRepo, "pkg", "sample.crlf"), "a\r\nb\r\n");
    git(localRepo, ["add", "-A"]);
    git(localRepo, ["commit", "-m", "base"]);
    git(localRepo, ["push", "-u", "origin", "main"]);

    // Configure hostile repo-local gitconfig traps
    git(localRepo, ["config", "color.ui", "always"]);
    git(localRepo, ["config", "diff.noprefix", "true"]);
    git(localRepo, ["config", "diff.relative", "true"]);
    git(localRepo, ["config", "diff.mnemonicPrefix", "true"]);
    git(localRepo, ["config", "diff.context", "0"]);

    // Also configure a hostile global ~/.gitconfig with core.autocrlf=true for remote!
    await writeFile(
      path.join(hostileHome, ".gitconfig"),
      "[core]\n\tautocrlf = true\n[color]\n\tui = always\n[diff]\n\tcontext = 0\n\tnoprefix = true\n",
    );

    // 1. Unpushed local commit
    await writeFile(path.join(localRepo, "committed-unpushed.txt"), "unpushed commit\n");
    git(localRepo, ["add", "committed-unpushed.txt"]);
    git(localRepo, ["commit", "-m", "unpushed"]);

    // 2. Tracked edit (racy same-second same-size edit test too!)
    const keepPath = path.join(localRepo, "keep.txt");
    const keepStat = await stat(keepPath);
    await writeFile(keepPath, "edit-line1\nbase-line2\n"); // exact same byte length
    await utimes(keepPath, keepStat.atime, keepStat.mtime);

    // 3. Deletion, rename, exec bit, symlink, binary, untracked, force-staged ignored, crlf edit
    await rm(path.join(localRepo, "delete-me.txt"));
    git(localRepo, ["mv", "rename-src.txt", "rename-dst.txt"]);
    await writeFile(path.join(localRepo, "run.sh"), "#!/bin/sh\necho ok\n");
    await chmod(path.join(localRepo, "run.sh"), 0o755);
    await symlink("keep.txt", path.join(localRepo, "link.txt"));
    await writeFile(path.join(localRepo, "bin.dat"), Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x42]));
    await writeFile(path.join(localRepo, "untracked.txt"), "brand-new\n");
    await writeFile(path.join(localRepo, "ignored.log"), "forced-ignored-content\n");
    git(localRepo, ["add", "-f", "ignored.log"]);
    await writeFile(path.join(localRepo, "pkg", "sample.crlf"), "a\r\nb\r\nc\r\n");

    // Snapshot from nested subdirectory `pkg/`!
    const snap = await createGitPatchSnapshot(path.join(localRepo, "pkg"));
    assert.equal(snap.subdir, "pkg");
    assert.equal(snap.objectFormat, "sha1");
    assert.ok(snap.patchSha256);
    assert.ok(snap.patchGz);

    // Materialize onto RunnerManager with hostile HOME (core.autocrlf=true)
    const prevHome = process.env.HOME;
    process.env.HOME = hostileHome;
    const runner = new RunnerManager({
      stateDir,
      settings: makeFakeSettings(),
      teardownSignal: teardown.signal,
      watchPollMs: 50,
    });
    try {
      await runner.startupPromise;
      const { encodePatchChunk } = await import("../shared/contracts.ts");
      const frame = encodePatchChunk(
        { uploadId: "upl_gitroundtrip1", sha256: snap.patchSha256, index: 0, total: 1 },
        new Uint8Array(snap.patchGz),
      );
      const up = await runner.patchUploadChunk(frame);
      assert.equal(up.ok, true);

      const submit = await runner.submitJob({
        submitId: "sub_gitroundtrip1",
        name: "verify-worktree",
        command: [
          'test "$(basename "$PWD")" = "pkg"',
          'test "$(cat ../keep.txt)" = "edit-line1\nbase-line2"',
          'test ! -e ../delete-me.txt',
          'test "$(cat ../rename-dst.txt)" = "move-me"',
          'test -x ../run.sh',
          'test -L ../link.txt',
          'test "$(cat ../committed-unpushed.txt)" = "unpushed commit"',
          'test "$(cat ../untracked.txt)" = "brand-new"',
          'test "$(cat ../ignored.log)" = "forced-ignored-content"',
          'node -e "const fs=require(\'fs\'); const b=fs.readFileSync(\'../bin.dat\'); if(b.length!==5||b[2]!==0xff) process.exit(9); const c=fs.readFileSync(\'sample.crlf\',\'utf8\'); if(!c.includes(\'\\r\\n\')) process.exit(10);"',
          "echo ALL_CHECKS_PASSED",
        ].join(" && "),
        sync: {
          mode: "git-patch",
          remoteUrl: snap.remoteUrl,
          repoName: snap.repoName,
          objectFormat: snap.objectFormat,
          baseSha: snap.baseSha,
          fetchRef: snap.fetchRef,
          subdir: snap.subdir,
          patchSha256: snap.patchSha256,
        },
        owner: {
          clientServerId: "srv_local",
          clientLabel: "mac",
          agentId: "ag_1",
          agentTitle: "test",
          workspaceId: null,
          workspaceTitle: null,
        },
      });
      assert.equal(submit.ok, true);
      if (!submit.ok) return;

      const done = await waitForTerminalJob(runner, submit.job.jobId);
      const logs = await runner.getJobLogs({ jobId: submit.job.jobId });
      assert.equal(done.status, "succeeded", `Job failed: ${done.error} | logs: ${logs.ok ? logs.content : ""}`);
      assert.equal(logs.ok, true);
      if (logs.ok) assert.match(logs.content, /ALL_CHECKS_PASSED/);
    } finally {
      process.env.HOME = prevHome;
      teardown.abort();
      await runner.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("git-sync handles local '.' upstream fallback, unborn HEAD, dirty submodule worktree, submodule gitlink change, and SHA-256 repos", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-re-gitedge-"));
  const teardown = new AbortController();

  try {
    // 1. Unborn HEAD fails closed
    const unborn = path.join(root, "unborn");
    await mkdir(unborn, { recursive: true });
    git(unborn, ["init", "-b", "main"]);
    await assert.rejects(
      () => createGitPatchSnapshot(unborn),
      (err: unknown) => err instanceof GitSyncError && err.code === "unborn_head",
    );

    // 2. Local '.' upstream falls back to origin tracking refs
    const bare = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    await mkdir(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", bare, repo]);
    await writeFile(path.join(repo, "a.txt"), "hello\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["push", "-u", "origin", "main"]);
    git(repo, ["checkout", "-b", "feat", "--track", "main"]); // sets branch.feat.remote = "."
    await writeFile(path.join(repo, "a.txt"), "hello-feat\n");
    const featSnap = await createGitPatchSnapshot(repo);
    assert.equal(featSnap.remoteUrl, bare);
    assert.ok(featSnap.patchSha256);

    // 3. Submodule dirty untracked file (HEAD unchanged!) fails closed
    const subBare = path.join(root, "sub.git");
    const subSrc = path.join(root, "sub-src");
    await mkdir(subBare, { recursive: true });
    git(subBare, ["init", "--bare", "-b", "main"]);
    git(root, ["clone", subBare, subSrc]);
    await writeFile(path.join(subSrc, "s.txt"), "sub\n");
    git(subSrc, ["add", "-A"]);
    git(subSrc, ["commit", "-m", "sub-init"]);
    git(subSrc, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "--", "a.txt"]);
    git(repo, ["checkout", "main"]);
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subBare, "deps/sub"]);
    git(repo, ["commit", "-m", "add submodule"]);
    git(repo, ["push", "origin", "main"]);

    // Clean submodule succeeds
    const cleanSubSnap = await createGitPatchSnapshot(repo);
    assert.equal(cleanSubSnap.patchSha256, null);

    // Untracked file inside submodule (submodule HEAD unchanged) fails closed!
    await writeFile(path.join(repo, "deps", "sub", "dirty.txt"), "untracked inside sub\n");
    await assert.rejects(
      () => createGitPatchSnapshot(repo),
      (err: unknown) => err instanceof GitSyncError && err.code === "unsupported_submodule_changes",
    );
    await rm(path.join(repo, "deps", "sub", "dirty.txt"));

    // Submodule gitlink commit change fails closed!
    await writeFile(path.join(repo, "deps", "sub", "s.txt"), "sub-v2\n");
    git(path.join(repo, "deps", "sub"), ["add", "-A"]);
    git(path.join(repo, "deps", "sub"), ["commit", "-m", "sub-v2"]);
    await assert.rejects(
      () => createGitPatchSnapshot(repo),
      (err: unknown) => err instanceof GitSyncError && err.code === "unsupported_submodule_changes",
    );

    // 4. SHA-256 repo + partial repo.git recovery on remote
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

    // 4a. Create REAL partial broken repo.git dir (missing HEAD) and verify runner wipes & recovers cleanly
    const stateDir = path.join(root, "state-sha256");
    const sha256RepoKey = createHash("sha256")
      .update(`sha256:${sha256Snap.remoteUrl}`)
      .digest("hex")
      .slice(0, 16);
    const brokenBareDir = path.join(stateDir, "repos", sha256RepoKey, "repo.git");
    await mkdir(brokenBareDir, { recursive: true });
    await writeFile(path.join(brokenBareDir, "partial.tmp"), "corrupted-init\n");

    const runner = new RunnerManager({
      stateDir,
      settings: makeFakeSettings(),
      teardownSignal: teardown.signal,
      watchPollMs: 50,
    });
    try {
      await runner.startupPromise;
      const submit = await runner.submitJob({
        submitId: "sub_sha256_run1",
        name: "sha256-test",
        command: "cat file.txt",
        sync: {
          mode: "git-patch",
          remoteUrl: sha256Snap.remoteUrl,
          repoName: sha256Snap.repoName,
          objectFormat: "sha256",
          baseSha: sha256Snap.baseSha,
          fetchRef: sha256Snap.fetchRef,
          subdir: ".",
          patchSha256: null,
        },
        owner: {
          clientServerId: null,
          clientLabel: null,
          agentId: null,
          agentTitle: null,
          workspaceId: null,
          workspaceTitle: null,
        },
      });
      assert.equal(submit.ok, true);
      if (!submit.ok) return;
      const done = await waitForTerminalJob(runner, submit.job.jobId);
      assert.equal(done.status, "succeeded");
      const logs = await runner.getJobLogs({ jobId: submit.job.jobId });
      assert.equal(logs.ok, true);
      if (logs.ok) assert.equal(logs.content.trim(), "sha256-base");

      // 4b. Pre-seed partial repo.git WITH HEAD (from `git init --bare`) but WITHOUT `origin` remote or fetch refspec
      // (simulates SIGKILL/cancel right after git init --bare), then verify runner heals origin & succeeds on sync:"branch"!
      const originBare2 = path.join(root, "branch-origin.git");
      const local2 = path.join(root, "branch-local");
      await mkdir(originBare2, { recursive: true });
      git(originBare2, ["init", "--bare", "-b", "main"]);
      git(root, ["clone", originBare2, local2]);
      await writeFile(path.join(local2, "marker.txt"), "main-v1\n");
      git(local2, ["add", "-A"]);
      git(local2, ["commit", "-m", "init"]);
      git(local2, ["push", "-u", "origin", "main"]);
      git(local2, ["checkout", "-b", "feat/remote-branch"]);
      await writeFile(path.join(local2, "marker.txt"), "feat-branch-v2\n");
      git(local2, ["commit", "-am", "feat"]);
      git(local2, ["push", "-u", "origin", "feat/remote-branch"]);

      const branchSnap = await createGitBranchSnapshot({ cwd: local2, ref: "feat/remote-branch" });
      const branchRepoKey = createHash("sha256")
        .update(`${branchSnap.objectFormat}:${branchSnap.remoteUrl}`)
        .digest("hex")
        .slice(0, 16);
      const headlessOriginBareDir = path.join(stateDir, "repos", branchRepoKey, "repo.git");
      await mkdir(path.dirname(headlessOriginBareDir), { recursive: true });
      git(path.dirname(headlessOriginBareDir), ["init", "--bare", headlessOriginBareDir]);

      const branchSubmit = await runner.submitJob({
        submitId: "sub_branch_heal_01",
        name: "branch-heal-test",
        command: "cat marker.txt",
        sync: {
          mode: "branch",
          remoteUrl: branchSnap.remoteUrl,
          repoName: branchSnap.repoName,
          objectFormat: branchSnap.objectFormat,
          ref: branchSnap.ref,
          subdir: ".",
        },
        owner: {
          clientServerId: null,
          clientLabel: null,
          agentId: null,
          agentTitle: null,
          workspaceId: null,
          workspaceTitle: null,
        },
      });
      assert.equal(branchSubmit.ok, true);
      if (!branchSubmit.ok) return;
      const branchDone = await waitForTerminalJob(runner, branchSubmit.job.jobId);
      assert.equal(branchDone.status, "succeeded");
      const branchLogs = await runner.getJobLogs({ jobId: branchSubmit.job.jobId });
      assert.equal(branchLogs.ok, true);
      if (branchLogs.ok) assert.equal(branchLogs.content.trim(), "feat-branch-v2");

      // 4c. bare.lock contention: supervisor awaiting sleep(150) MUST stay alive until lock releases!
      const bareLockPath = path.join(stateDir, "repos", branchRepoKey, "bare.lock");
      const myStart = await getProcessStartTime(process.pid);
      await writeFile(
        bareLockPath,
        `${JSON.stringify({ pid: process.pid, startTime: myStart, jobId: "rjob_external_holder" })}\n`,
        { mode: 0o600 },
      );
      const releaseTimer = setTimeout(() => {
        void unlink(bareLockPath).catch(() => undefined);
      }, 350);

      try {
        const contendedSubmit = await runner.submitJob({
          submitId: "sub_bare_lock_contended_01",
          name: "bare-lock-contend",
          command: "cat marker.txt",
          sync: {
            mode: "branch",
            remoteUrl: branchSnap.remoteUrl,
            repoName: branchSnap.repoName,
            objectFormat: branchSnap.objectFormat,
            ref: branchSnap.ref,
            subdir: ".",
          },
          owner: {
            clientServerId: null,
            clientLabel: null,
            agentId: null,
            agentTitle: null,
            workspaceId: null,
            workspaceTitle: null,
          },
        });
        assert.equal(contendedSubmit.ok, true);
        if (!contendedSubmit.ok) return;
        const contendedDone = await waitForTerminalJob(runner, contendedSubmit.job.jobId, 10_000);
        assert.equal(contendedDone.status, "succeeded");
        const contendedLogs = await runner.getJobLogs({ jobId: contendedSubmit.job.jobId });
        assert.equal(contendedLogs.ok, true);
        if (contendedLogs.ok) assert.equal(contendedLogs.content.trim(), "feat-branch-v2");
      } finally {
        clearTimeout(releaseTimer);
        await unlink(bareLockPath).catch(() => undefined);
      }
    } finally {
      teardown.abort();
      await runner.dispose();
    }

    // 5. Branch snapshot rejects leading '-' ref
    await assert.rejects(
      () => createGitBranchSnapshot({ repoUrl: bare, ref: "--upload-pack=x" }),
      (err: unknown) => err instanceof GitSyncError && err.code === "invalid_input",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
