import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  deriveRepoName,
  isSafeGitRefInput,
  MAX_PATCH_COMPRESSED_BYTES,
  MAX_PATCH_UNCOMPRESSED_BYTES,
  MAX_UNTRACKED_FILE_BYTES,
  MAX_UNTRACKED_TOTAL_BYTES,
  sanitizeRemoteUrl,
} from "../shared/contracts.ts";

const execFileAsync = promisify(execFile);

export function deriveRepoKey(cloneUrl: string, objectFormat: "sha1" | "sha256"): string {
  return createHash("sha256")
    .update(`${cloneUrl}\0${objectFormat}`)
    .digest("hex")
    .slice(0, 16);
}

export class GitSyncError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GitSyncError";
    this.code = code;
  }
}

export interface GitPatchSnapshot {
  mode: "git-patch";
  remoteUrl: string;
  repoName: string;
  objectFormat: "sha1" | "sha256";
  baseSha: string;
  fetchRef: string | null;
  subdir: string;
  patchSha256: string | null;
  patchGz: Buffer | null;
  uncompressedBytes: number;
}

export interface GitBranchSnapshot {
  mode: "branch";
  remoteUrl: string;
  repoName: string;
  objectFormat: "sha1" | "sha256";
  ref: string;
  subdir: string;
}

function isolatedGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function runGitText(
  cwd: string,
  args: string[],
  options?: { extraEnv?: Record<string, string>; allowFailure?: boolean; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync("git", args, {
      cwd,
      env: isolatedGitEnv(options?.extraEnv),
      encoding: "utf8",
      maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
      timeout: 60_000,
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    if (options?.allowFailure && typeof e.code === "number") {
      return {
        stdout: typeof e.stdout === "string" ? e.stdout : "",
        stderr: typeof e.stderr === "string" ? e.stderr : "",
        exitCode: e.code,
      };
    }
    throw new GitSyncError(
      "git_error",
      `git ${args[0] ?? ""} failed: ${(typeof e.stderr === "string" && e.stderr.trim()) || e.message || String(err)}`,
    );
  }
}

async function runGitBuffer(
  cwd: string,
  args: string[],
  options?: { extraEnv?: Record<string, string>; maxBuffer?: number },
): Promise<Buffer> {
  try {
    const res = await execFileAsync("git", args, {
      cwd,
      env: isolatedGitEnv(options?.extraEnv),
      encoding: "buffer",
      maxBuffer: options?.maxBuffer ?? MAX_PATCH_UNCOMPRESSED_BYTES + 1024 * 1024,
      timeout: 60_000,
    });
    return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
  } catch (err) {
    const e = err as { code?: string; stderr?: Buffer | string; message?: string };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new GitSyncError(
        "patch_too_large",
        `Generated working-tree patch exceeds ${MAX_PATCH_UNCOMPRESSED_BYTES} bytes`,
      );
    }
    const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8").trim() : (e.stderr ?? "");
    throw new GitSyncError("git_error", `git diff failed: ${stderr || e.message || String(err)}`);
  }
}

export async function isInsideGitWorkTree(cwd: string): Promise<boolean> {
  try {
    const res = await runGitText(cwd, ["rev-parse", "--is-inside-work-tree"], {
      allowFailure: true,
    });
    return res.exitCode === 0 && res.stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function resolveRepoBasics(cwd: string): Promise<{
  repoRoot: string;
  subdir: string;
  objectFormat: "sha1" | "sha256";
}> {
  const topRes = await runGitText(cwd, ["rev-parse", "--show-toplevel"]);
  const repoRoot = await realpath(topRes.stdout.trim());
  const realCwd = await realpath(cwd);
  const rel = path.relative(repoRoot, realCwd);
  const subdir = rel === "" ? "." : rel.split(path.sep).join("/");

  const fmtRes = await runGitText(repoRoot, ["rev-parse", "--show-object-format"], {
    allowFailure: true,
  });
  const fmt = fmtRes.exitCode === 0 ? fmtRes.stdout.trim() : "sha1";
  const objectFormat = fmt === "sha256" ? "sha256" : "sha1";

  return { repoRoot, subdir, objectFormat };
}

async function resolveRemoteAndBase(repoRoot: string): Promise<{
  remoteName: string;
  remoteUrl: string;
  baseSha: string;
  fetchRef: string | null;
}> {
  // Verify HEAD exists (fail closed on unborn HEAD)
  const headRes = await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"], {
    allowFailure: true,
  });
  if (headRes.exitCode !== 0) {
    throw new GitSyncError("unborn_head", "Cannot sync repository with an unborn HEAD (0 commits)");
  }

  // Try current branch's configured remote (skipping local-branch "." upstream!)
  const branchRes = await runGitText(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowFailure: true,
  });
  if (branchRes.exitCode === 0) {
    const branch = branchRes.stdout.trim();
    const remoteCfg = await runGitText(repoRoot, ["config", "--get", `branch.${branch}.remote`], {
      allowFailure: true,
    });
    const configuredRemote = remoteCfg.exitCode === 0 ? remoteCfg.stdout.trim() : "";
    if (configuredRemote && configuredRemote !== ".") {
      const upstreamRes = await runGitText(repoRoot, ["rev-parse", "--verify", "@{upstream}"], {
        allowFailure: true,
      });
      if (upstreamRes.exitCode === 0) {
        const mbRes = await runGitText(repoRoot, ["merge-base", "HEAD", "@{upstream}"], {
          allowFailure: true,
        });
        const urlRes = await runGitText(repoRoot, ["remote", "get-url", configuredRemote], {
          allowFailure: true,
        });
        if (mbRes.exitCode === 0 && urlRes.exitCode === 0) {
          const mergeCfg = await runGitText(
            repoRoot,
            ["config", "--get", `branch.${branch}.merge`],
            { allowFailure: true },
          );
          const fetchRef = mergeCfg.exitCode === 0 ? mergeCfg.stdout.trim() || null : null;
          return {
            remoteName: configuredRemote,
            remoteUrl: sanitizeRemoteUrl(urlRes.stdout.trim()),
            baseSha: mbRes.stdout.trim(),
            fetchRef,
          };
        }
      }
    }
  }

  // Fallback: origin tracking refs
  const originUrlRes = await runGitText(repoRoot, ["remote", "get-url", "origin"], {
    allowFailure: true,
  });
  if (originUrlRes.exitCode !== 0 || !originUrlRes.stdout.trim()) {
    throw new GitSyncError(
      "no_common_remote_base",
      "Repository has no configured upstream remote or origin URL",
    );
  }
  const remoteUrl = sanitizeRemoteUrl(originUrlRes.stdout.trim());

  const refsRes = await runGitText(repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/remotes/origin/",
  ]);
  const trackingRefs = refsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((ref) => ref.length > 0 && ref !== "refs/remotes/origin/HEAD");

  if (trackingRefs.length === 0) {
    throw new GitSyncError(
      "no_common_remote_base",
      "No remote-tracking refs found under refs/remotes/origin/",
    );
  }

  // Compute merge-base against each tracking ref, deduplicate SHAs, pick minimum commit distance
  const shaToRef = new Map<string, string>();
  for (const ref of trackingRefs) {
    const mbRes = await runGitText(repoRoot, ["merge-base", "HEAD", ref], { allowFailure: true });
    if (mbRes.exitCode !== 0) continue;
    const sha = mbRes.stdout.trim();
    if (sha && !shaToRef.has(sha)) shaToRef.set(sha, ref);
  }

  if (shaToRef.size === 0) {
    throw new GitSyncError(
      "no_common_remote_base",
      "No common merge-base found between HEAD and any refs/remotes/origin/* ref",
    );
  }

  let bestSha: string | null = null;
  let bestRef: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const [sha, ref] of shaToRef) {
    const cntRes = await runGitText(repoRoot, ["rev-list", "--count", `${sha}..HEAD`], {
      allowFailure: true,
    });
    if (cntRes.exitCode !== 0) continue;
    const dist = Number.parseInt(cntRes.stdout.trim(), 10);
    if (Number.isFinite(dist) && dist < bestDist) {
      bestDist = dist;
      bestSha = sha;
      bestRef = ref;
    }
  }

  if (!bestSha || !bestRef) {
    throw new GitSyncError("no_common_remote_base", "Failed to compute distance to remote merge-base");
  }

  const branchPart = bestRef.slice("refs/remotes/origin/".length);
  const fetchRef = branchPart ? `refs/heads/${branchPart}` : null;
  return { remoteName: "origin", remoteUrl, baseSha: bestSha, fetchRef };
}

async function checkUntrackedGuards(repoRoot: string): Promise<void> {
  const res = await runGitText(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const entries = res.stdout.split("\0").filter((p) => p.length > 0);
  let totalBytes = 0;
  for (const relPath of entries) {
    const st = await lstat(path.join(repoRoot, relPath)).catch(() => null);
    if (!st || !st.isFile()) continue;
    if (st.size > MAX_UNTRACKED_FILE_BYTES) {
      throw new GitSyncError(
        "untracked_file_too_large",
        `Untracked file "${relPath}" (${st.size} bytes) exceeds ${MAX_UNTRACKED_FILE_BYTES} bytes limit`,
      );
    }
    totalBytes += st.size;
    if (totalBytes > MAX_UNTRACKED_TOTAL_BYTES) {
      throw new GitSyncError(
        "untracked_file_too_large",
        `Total untracked files exceed ${MAX_UNTRACKED_TOTAL_BYTES} bytes limit`,
      );
    }
  }
}

async function checkDirtySubmodules(repoRoot: string): Promise<void> {
  // Collect all tracked mode-160000 submodule paths in index
  const stageRes = await runGitText(repoRoot, ["ls-files", "--stage", "-z"]);
  const submodulePaths = new Set<string>();
  for (const entry of stageRes.stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const meta = entry.slice(0, tab);
    const filePath = entry.slice(tab + 1);
    if (meta.startsWith("160000 ")) {
      submodulePaths.add(filePath);
    }
  }
  if (submodulePaths.size === 0) return;

  // Check git status with --ignore-submodules=none to catch dirty tracked & untracked files inside submodules
  const statusRes = await runGitText(repoRoot, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    "--ignore-submodules=none",
    "-z",
  ]);
  const tokens = statusRes.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const pathPart = token.slice(3);
    // In porcelain -z, R and C entries have a second NUL-terminated original path
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      i += 1;
    }
    if (submodulePaths.has(pathPart)) {
      throw new GitSyncError(
        "unsupported_submodule_changes",
        `Submodule "${pathPart}" has uncommitted changes; submodule content syncing is unsupported in git-patch mode`,
      );
    }
  }
}

export async function createGitPatchSnapshot(cwd: string): Promise<GitPatchSnapshot> {
  const { repoRoot, subdir, objectFormat } = await resolveRepoBasics(cwd);
  const { remoteUrl, baseSha, fetchRef } = await resolveRemoteAndBase(repoRoot);
  await checkUntrackedGuards(repoRoot);
  await checkDirtySubmodules(repoRoot);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), `paseo-remote-idx-${randomUUID().slice(0, 8)}-`));
  const tempIndex = path.join(tmpDir, "index");
  try {
    // Racy-git-safe temporary index copy (preserving rounded-down mtime)
    const idxPathRes = await runGitText(repoRoot, ["rev-parse", "--git-path", "index"]);
    const realIndexPath = path.resolve(repoRoot, idxPathRes.stdout.trim());
    const realIndexStat = await stat(realIndexPath).catch(() => null);
    if (realIndexStat?.isFile()) {
      await copyFile(realIndexPath, tempIndex);
      const roundedSec = Math.floor(realIndexStat.mtimeMs / 1000);
      await utimes(tempIndex, realIndexStat.atime, roundedSec);
    } else {
      await runGitText(repoRoot, ["read-tree", "--empty"], {
        extraEnv: { GIT_INDEX_FILE: tempIndex },
      });
    }

    const idxEnv = { GIT_INDEX_FILE: tempIndex };
    await runGitText(repoRoot, ["add", "-A"], { extraEnv: idxEnv });

    // Check submodule gitlink changes against baseSha (note: <baseSha> BEFORE --)
    const rawDiff = await runGitText(
      repoRoot,
      ["diff", "--cached", "--raw", "--no-color", "--no-textconv", baseSha, "--"],
      { extraEnv: idxEnv },
    );
    for (const line of rawDiff.stdout.split(/\r?\n/)) {
      if (!line.startsWith(":")) continue;
      // Format: :<oldMode> <newMode> <oldHash> <newHash> <status>\t<path>
      const parts = line.slice(1).split(" ");
      if (parts[0] === "160000" || parts[1] === "160000") {
        throw new GitSyncError(
          "unsupported_submodule_changes",
          `Submodule gitlink changed relative to ${baseSha.slice(0, 12)}; submodule syncing is unsupported in git-patch mode`,
        );
      }
    }

    const diffBuf = await runGitBuffer(
      repoRoot,
      [
        "-c",
        "core.quotePath=true",
        "-c",
        "diff.relative=false",
        "-c",
        "diff.mnemonicPrefix=false",
        "-c",
        "diff.noprefix=false",
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U3",
        "--cached",
        "--binary",
        "--full-index",
        baseSha,
        "--",
      ],
      { extraEnv: idxEnv },
    );

    if (diffBuf.byteLength > MAX_PATCH_UNCOMPRESSED_BYTES) {
      throw new GitSyncError(
        "patch_too_large",
        `Generated patch (${diffBuf.byteLength} bytes) exceeds ${MAX_PATCH_UNCOMPRESSED_BYTES} bytes`,
      );
    }

    if (diffBuf.byteLength === 0) {
      return {
        mode: "git-patch",
        remoteUrl,
        repoName: deriveRepoName(remoteUrl),
        objectFormat,
        baseSha,
        fetchRef,
        subdir,
        patchSha256: null,
        patchGz: null,
        uncompressedBytes: 0,
      };
    }

    const gz = zlib.gzipSync(diffBuf);
    if (gz.byteLength > MAX_PATCH_COMPRESSED_BYTES) {
      throw new GitSyncError(
        "patch_too_large",
        `Compressed patch (${gz.byteLength} bytes) exceeds ${MAX_PATCH_COMPRESSED_BYTES} bytes`,
      );
    }
    const patchSha256 = createHash("sha256").update(gz).digest("hex");

    return {
      mode: "git-patch",
      remoteUrl,
      repoName: deriveRepoName(remoteUrl),
      objectFormat,
      baseSha,
      fetchRef,
      subdir,
      patchSha256,
      patchGz: gz,
      uncompressedBytes: diffBuf.byteLength,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function createGitBranchSnapshot(options: {
  cwd?: string;
  repoUrl?: string;
  ref?: string;
}): Promise<GitBranchSnapshot> {
  if (options.repoUrl) {
    const ref = options.ref?.trim();
    if (!ref) {
      throw new GitSyncError("invalid_input", 'sync="branch" with explicit repoUrl requires ref');
    }
    if (!isSafeGitRefInput(ref)) {
      throw new GitSyncError("invalid_input", `Invalid git ref: ${ref}`);
    }
    const sanitized = sanitizeRemoteUrl(options.repoUrl);
    return {
      mode: "branch",
      remoteUrl: sanitized,
      repoName: deriveRepoName(sanitized),
      objectFormat: "sha1",
      ref,
      subdir: ".",
    };
  }

  const cwd = options.cwd;
  if (!cwd || !(await isInsideGitWorkTree(cwd))) {
    throw new GitSyncError(
      "invalid_input",
      'sync="branch" without repoUrl must be invoked inside a local Git repository',
    );
  }
  const { repoRoot, subdir, objectFormat } = await resolveRepoBasics(cwd);
  const urlRes = await runGitText(repoRoot, ["remote", "get-url", "origin"], {
    allowFailure: true,
  });
  if (urlRes.exitCode !== 0 || !urlRes.stdout.trim()) {
    throw new GitSyncError("no_common_remote_base", "Local repository has no origin remote URL");
  }
  const remoteUrl = sanitizeRemoteUrl(urlRes.stdout.trim());

  let ref = options.ref?.trim();
  if (!ref) {
    const sym = await runGitText(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowFailure: true,
    });
    if (sym.exitCode === 0 && sym.stdout.trim()) {
      ref = sym.stdout.trim();
    } else {
      const head = await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"]);
      ref = head.stdout.trim();
    }
  }
  if (!isSafeGitRefInput(ref)) {
    throw new GitSyncError("invalid_input", `Invalid git ref: ${ref}`);
  }
  return {
    mode: "branch",
    remoteUrl,
    repoName: deriveRepoName(remoteUrl),
    objectFormat,
    ref,
    subdir,
  };
}
