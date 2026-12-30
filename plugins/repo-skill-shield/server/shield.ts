import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  MAX_SPARSE_FILE_BYTES,
  compileRuleToSparseSpec,
  hasExcludedDescendant,
  inspectSparseCheckoutContent,
  isPathExcludedByManagedBody,
  selectMatchingRule,
  type RepoSkillShieldConfig,
} from "./policy.ts";

const execFileAsync = promisify(execFile);

const GIT_READ_TIMEOUT_MS = 5_000;
const GIT_MUTATE_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

const GIT_IN_PROGRESS_SENTINELS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "BISECT_LOG",
] as const;

export type ShieldSkipReason =
  | "empty_cwd"
  | "missing_cwd"
  | "not_git_repo"
  | "not_worktree"
  | "aborted"
  | "sparse_file_unreadable"
  | "unmanaged_sparse_checkout"
  | "cwd_inside_shielded_path"
  | "unborn_head"
  | "git_operation_in_progress"
  | "unmerged_index"
  | "dirty_shielded_paths"
  | "unsupported_repo_format_version"
  | "unsafe_worktree_config_upgrade"
  | "git_command_failed";

export type ShieldNoopReason = "not_matched" | "worktree_opted_out" | "already_applied";

export type ShieldOutcome =
  | { readonly action: "applied" | "updated"; readonly ruleId: string; readonly sha256: string; readonly toplevel: string }
  | { readonly action: "disabled"; readonly toplevel: string }
  | { readonly action: "noop"; readonly reason: ShieldNoopReason; readonly ruleId?: string; readonly toplevel?: string }
  | {
      readonly action: "skipped";
      readonly reason: ShieldSkipReason;
      readonly ruleId?: string;
      readonly toplevel?: string;
      readonly detail?: string;
      readonly dirtyPaths?: readonly string[];
    };

export interface EnsureShieldOptions {
  readonly signal?: AbortSignal;
  /** Additional working directories (e.g. currently open agents) that must not be hidden or pruned. */
  readonly protectedCwds?: readonly string[];
}

function makeAbortError(signal: AbortSignal): Error {
  const err = new Error(signal.reason instanceof Error ? signal.reason.message : "Operation aborted");
  err.name = "AbortError";
  return err;
}

async function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise.catch(() => {});
    return;
  }
  if (signal.aborted) {
    throw makeAbortError(signal);
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(makeAbortError(signal));
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        cleanup();
        resolve();
      },
      () => {
        cleanup();
        resolve();
      },
    );
  });
}

class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }

    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => current, () => current);
    this.tails.set(key, nextTail);
    void nextTail.finally(() => {
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key);
      }
    });

    try {
      await awaitWithAbort(prev, signal);
    } catch (err) {
      // Release our slot so subsequent waiters proceed once `prev` completes,
      // while `nextTail` keeps `prev` serialized in `this.tails`.
      release();
      throw err;
    }

    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<GitExecResult> {
  try {
    const res = await execFileAsync("git", [...args], {
      cwd,
      env: buildGitEnv(),
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      timeout: options?.timeoutMs ?? GIT_READ_TIMEOUT_MS,
      signal: options?.signal,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
      name?: string;
    };
    if (e.name === "AbortError" || options?.signal?.aborted) {
      throw err;
    }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.message ?? String(err),
    };
  }
}

async function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs = GIT_MUTATE_TIMEOUT_MS,
): Promise<GitExecResult> {
  return await new Promise<GitExecResult>((resolve) => {
    const child = spawn("git", [...args], {
      cwd,
      env: buildGitEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    let escalateTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      escalateTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 2_000);
      escalateTimer.unref?.();
    }, timeoutMs);

    const finish = (exitCode: number, extraStderr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      const stderr = extraStderr ?? Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => finish(1, err.message));
    child.on("close", (code) => {
      if (timedOut) {
        finish(124, `git ${args[0] ?? ""} timed out after ${timeoutMs}ms`);
        return;
      }
      finish(code ?? 1);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(stdinText, "utf8");
  });
}

/**
 * Matches Git's `git_parse_maybe_bool`: keywords, empty string (false),
 * valueless key (true), and signed 64-bit decimal/hex integers with optional
 * k/m/g suffixes (0 => false, non-zero => true). Returns null for invalid input.
 */
export function parseGitBool(value: string | null): boolean | null {
  if (value === null) return true;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "false" || normalized === "no" || normalized === "off" || normalized === "") {
    return false;
  }

  const intMatch = /^([+-]?)(0x[0-9a-f]+|[0-9]+)([kmg])?$/i.exec(normalized);
  if (!intMatch) return null;

  const sign = intMatch[1] === "-" ? -1n : 1n;
  const digits = intMatch[2]!;
  const suffix = intMatch[3]?.toLowerCase();
  const multiplier =
    suffix === "k" ? 1024n : suffix === "m" ? 1024n * 1024n : suffix === "g" ? 1024n * 1024n * 1024n : 1n;

  try {
    const magnitude = BigInt(digits);
    const total = sign * magnitude * multiplier;
    if (total < INT64_MIN || total > INT64_MAX) return null;
    return total !== 0n;
  } catch {
    return null;
  }
}

interface ParsedGitConfig {
  readonly remoteUrls: readonly string[];
  readonly effectiveSparseCheckout: boolean;
  readonly effectiveSparseCheckoutInvalid: boolean;
  readonly effectiveSparseCheckoutCone: boolean;
  readonly localWorktreeConfig: boolean;
  readonly localWorktreeConfigInvalid: boolean;
  readonly localOtherExtensions: readonly string[];
  readonly localRepoFormatVersion: string | null;
  readonly localCoreBare: boolean;
  readonly localCoreBareInvalid: boolean;
  readonly localCoreWorktreePresent: boolean;
  readonly ignoreCase: boolean;
  readonly worktreeDisabled: boolean;
}

export function parseGitScopedConfigNull(raw: string): ParsedGitConfig {
  const tokens = raw.split("\0");
  const remoteUrls: string[] = [];
  const localOtherExtensions = new Set<string>();
  let effectiveSparseCheckout = false;
  let effectiveSparseCheckoutInvalid = false;
  let effectiveSparseCheckoutCone = false;
  let localWorktreeConfig = false;
  let localWorktreeConfigInvalid = false;
  let localRepoFormatVersion: string | null = null;
  let localCoreBare = false;
  let localCoreBareInvalid = false;
  let localCoreWorktreePresent = false;
  let ignoreCase: boolean | null = null;
  let worktreeDisabled = false;

  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i]!.toLowerCase();
    const entry = tokens[i + 1]!;
    if (!entry) continue;

    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const value = nl === -1 ? null : entry.slice(nl + 1);

    if (
      (scope === "local" || scope === "worktree") &&
      /^remote\..+\.url$/.test(key) &&
      value !== null &&
      value.trim().length > 0
    ) {
      remoteUrls.push(value.trim());
    } else if (key === "core.sparsecheckout") {
      const parsed = parseGitBool(value);
      if (parsed === null) {
        effectiveSparseCheckoutInvalid = true;
      } else {
        effectiveSparseCheckoutInvalid = false;
        effectiveSparseCheckout = parsed;
      }
    } else if (key === "core.sparsecheckoutcone") {
      const parsed = parseGitBool(value);
      if (parsed !== null) effectiveSparseCheckoutCone = parsed;
    } else if (scope === "local" && key === "extensions.worktreeconfig") {
      const parsed = parseGitBool(value);
      if (parsed === null) {
        localWorktreeConfigInvalid = true;
      } else {
        localWorktreeConfigInvalid = false;
        localWorktreeConfig = parsed;
      }
    } else if (scope === "local" && key.startsWith("extensions.")) {
      localOtherExtensions.add(key);
    } else if (scope === "local" && key === "core.repositoryformatversion") {
      localRepoFormatVersion = value?.trim() ?? null;
    } else if (scope === "local" && key === "core.bare") {
      const parsed = parseGitBool(value);
      if (parsed === null) {
        localCoreBareInvalid = true;
      } else {
        localCoreBareInvalid = false;
        localCoreBare = parsed;
      }
    } else if (scope === "local" && key === "core.worktree") {
      localCoreWorktreePresent = true;
    } else if (key === "core.ignorecase") {
      const parsed = parseGitBool(value);
      if (parsed !== null) ignoreCase = parsed;
    } else if (
      (scope === "local" || scope === "worktree") &&
      key === "paseo.reposkillshield.disabled"
    ) {
      const parsed = parseGitBool(value);
      // Fail closed on unparseable opt-out values so a corrupt flag never forces shielding.
      worktreeDisabled = parsed === null ? true : parsed;
    }
  }

  return {
    remoteUrls,
    effectiveSparseCheckout,
    effectiveSparseCheckoutInvalid,
    effectiveSparseCheckoutCone,
    localWorktreeConfig,
    localWorktreeConfigInvalid,
    localOtherExtensions: [...localOtherExtensions],
    localRepoFormatVersion,
    localCoreBare,
    localCoreBareInvalid,
    localCoreWorktreePresent,
    ignoreCase: ignoreCase ?? (process.platform === "darwin" || process.platform === "win32"),
    worktreeDisabled,
  };
}

export interface ParsedPorcelainStatus {
  readonly hasUnmerged: boolean;
  readonly paths: readonly string[];
}

export function parsePorcelainV1Z(raw: string): ParsedPorcelainStatus {
  const tokens = raw.split("\0");
  const paths: string[] = [];
  let hasUnmerged = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    const primaryPath = token.slice(3);

    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      hasUnmerged = true;
    }
    if (primaryPath) {
      paths.push(primaryPath);
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const secondaryPath = tokens[i + 1];
      if (secondaryPath) {
        paths.push(secondaryPath);
      }
      i += 1;
    }
  }

  return { hasUnmerged, paths };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasGitOperationInProgress(gitDir: string): Promise<boolean> {
  for (const sentinel of GIT_IN_PROGRESS_SENTINELS) {
    if (await pathExists(path.join(gitDir, sentinel))) {
      return true;
    }
  }
  return false;
}

/**
 * Safely reads `<git-dir>/info/sparse-checkout` without blocking on FIFOs,
 * following symlinks (including dangling symlinks), or exceeding `MAX_SPARSE_FILE_BYTES`.
 */
async function readSparseFile(
  sparseFilePath: string,
): Promise<{ ok: true; content: string | null } | { ok: false; detail: string }> {
  const infoDir = path.dirname(sparseFilePath);
  try {
    const dirStat = await lstat(infoDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { ok: false, detail: "info directory is not a regular directory" };
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return { ok: true, content: null };
    }
    return { ok: false, detail: e.message || String(err) };
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let handle;
  try {
    handle = await open(sparseFilePath, openFlags);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return { ok: true, content: null };
    }
    return {
      ok: false,
      detail: e.code === "ELOOP" ? "sparse-checkout is a symlink" : e.message || String(err),
    };
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      return { ok: false, detail: "sparse-checkout is not a regular file" };
    }
    if (st.size > MAX_SPARSE_FILE_BYTES) {
      return { ok: false, detail: `sparse-checkout exceeds ${MAX_SPARSE_FILE_BYTES} bytes` };
    }
    const content = await handle.readFile("utf8");
    return { ok: true, content };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { ok: false, detail: e.message || String(err) };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function canonicalPath(filePath: string): Promise<string> {
  return await realpath(filePath).catch(() => path.resolve(filePath));
}

/**
 * Computes the logical repo-relative path of `rawCwd` without dereferencing
 * symlinks inside the repository, while resolving external OS symlinks such as
 * macOS `/var -> /private/var`.
 */
async function resolveLogicalRelCwd(rawCwd: string, canonicalToplevel: string): Promise<string | null> {
  let cur = path.resolve(rawCwd);
  const tail: string[] = [];
  for (let depth = 0; depth < 256; depth += 1) {
    const realCur = await realpath(cur).catch(() => null);
    if (realCur === canonicalToplevel) {
      return tail.reverse().join("/");
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

/**
 * Collects every repo-relative path traversed along `rawPath` including
 * intermediate multi-hop symlink targets inside `canonicalToplevel`.
 */
async function collectIntermediateRepoRelPaths(
  rawPath: string,
  canonicalToplevel: string,
): Promise<string[]> {
  const found = new Set<string>();
  const recordIfInside = (candidateAbs: string) => {
    const rel = path.relative(canonicalToplevel, candidateAbs).split(path.sep).join("/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      found.add(rel);
    }
  };

  const logical = await resolveLogicalRelCwd(rawPath, canonicalToplevel);
  if (logical && !logical.startsWith("..")) {
    found.add(logical);
  }

  let current = logical ? path.join(canonicalToplevel, logical) : path.resolve(rawPath);
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    recordIfInside(current);
    const rel = path.relative(canonicalToplevel, current);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      const real = await realpath(current).catch(() => null);
      if (real) recordIfInside(real);
      break;
    }

    const segments = rel.split(path.sep).filter(Boolean);
    let expanded = false;
    let prefix = canonicalToplevel;
    for (let i = 0; i < segments.length; i += 1) {
      prefix = path.join(prefix, segments[i]!);
      recordIfInside(prefix);
      const st = await lstat(prefix).catch(() => null);
      if (!st) break;
      if (st.isSymbolicLink()) {
        const target = await readlink(prefix).catch(() => null);
        if (!target) break;
        const resolvedLink = path.resolve(path.dirname(prefix), target);
        const rest = segments.slice(i + 1);
        current = rest.length > 0 ? path.join(resolvedLink, ...rest) : resolvedLink;
        const nextLogical = await resolveLogicalRelCwd(current, canonicalToplevel);
        if (nextLogical && !nextLogical.startsWith("..")) {
          current = path.join(canonicalToplevel, nextLogical);
        }
        expanded = true;
        break;
      }
    }
    if (!expanded) break;
  }

  const finalReal = await realpath(rawPath).catch(() => null);
  if (finalReal) recordIfInside(finalReal);

  return [...found];
}

export interface RepoSkillShield {
  ensure(
    cwd: string,
    config: RepoSkillShieldConfig,
    options?: EnsureShieldOptions,
  ): Promise<ShieldOutcome>;
}

export function createRepoSkillShield(): RepoSkillShield {
  const gitDirLocks = new KeyedMutex();
  const commonDirLocks = new KeyedMutex();
  const activeRawCwds = new Map<string, number>();

  function trackActiveRawCwd(absCwd: string): () => void {
    activeRawCwds.set(absCwd, (activeRawCwds.get(absCwd) ?? 0) + 1);
    return () => {
      const next = (activeRawCwds.get(absCwd) ?? 1) - 1;
      if (next <= 0) activeRawCwds.delete(absCwd);
      else activeRawCwds.set(absCwd, next);
    };
  }

  async function collectProtectedRelPathsForRepo(
    toplevel: string,
    extraProtectedCwds?: readonly string[],
  ): Promise<string[]> {
    const rawPaths = new Set<string>(activeRawCwds.keys());
    if (extraProtectedCwds) {
      for (const p of extraProtectedCwds) {
        if (p.trim()) rawPaths.add(path.resolve(p));
      }
    }
    const relPaths = new Set<string>();
    for (const rawPath of rawPaths) {
      for (const rel of await collectIntermediateRepoRelPaths(rawPath, toplevel)) {
        relPaths.add(rel);
      }
    }
    return [...relPaths];
  }

  async function ensureWorktreeConfig(
    toplevel: string,
    commonDir: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; upgraded: boolean } | { ok: false; reason: ShieldSkipReason; detail?: string }> {
    return await commonDirLocks.run(
      commonDir,
      async () => {
        // Include `--includes` so included config files defining core.bare, core.worktree,
        // or extensions.* are never missed.
        const localCfgRes = await runGit(
          toplevel,
          ["config", "--includes", "--local", "--null", "--list"],
          { signal },
        );
        if (localCfgRes.exitCode !== 0) {
          return {
            ok: false,
            reason: "git_command_failed",
            detail: localCfgRes.stderr.trim() || "failed to read local git config",
          };
        }

        const localTokens = localCfgRes.stdout.split("\0").filter((t) => t.length > 0);
        const tagged = localTokens.flatMap((entry) => ["local", entry]).join("\0") + "\0";
        const localCfg = parseGitScopedConfigNull(tagged);

        if (localCfg.localWorktreeConfigInvalid) {
          return {
            ok: false,
            reason: "unsafe_worktree_config_upgrade",
            detail: "extensions.worktreeConfig has an invalid boolean value",
          };
        }
        if (localCfg.localWorktreeConfig) {
          return { ok: true, upgraded: false };
        }

        // Enabling extensions.worktreeConfig when shared config contains core.bare=true
        // or any core.worktree setting breaks linked worktrees per git-worktree(1); fail closed.
        if (localCfg.localCoreBare || localCfg.localCoreBareInvalid) {
          return {
            ok: false,
            reason: "unsafe_worktree_config_upgrade",
            detail: "shared config has core.bare enabled",
          };
        }
        if (localCfg.localCoreWorktreePresent) {
          return {
            ok: false,
            reason: "unsafe_worktree_config_upgrade",
            detail: "shared config sets core.worktree",
          };
        }

        const version = localCfg.localRepoFormatVersion;
        if (version !== null && version !== "" && version !== "0" && version !== "1") {
          return {
            ok: false,
            reason: "unsupported_repo_format_version",
            detail: `core.repositoryformatversion=${version}`,
          };
        }

        // When upgrading repositoryformatversion from 0/unset to 1, previously ignored
        // `extensions.*` entries become active and unknown extensions break every git command.
        if (version !== "1" && localCfg.localOtherExtensions.length > 0) {
          return {
            ok: false,
            reason: "unsafe_worktree_config_upgrade",
            detail: `shared config contains extensions ignored under format 0: ${localCfg.localOtherExtensions.join(", ")}`,
          };
        }

        // Write extensions.worktreeConfig BEFORE flipping repositoryformatversion=1 so
        // an interrupted upgrade never leaves format=1 without worktreeConfig.
        const setExt = await runGit(
          toplevel,
          ["config", "--local", "extensions.worktreeConfig", "true"],
          { timeoutMs: GIT_MUTATE_TIMEOUT_MS },
        );
        if (setExt.exitCode !== 0) {
          return {
            ok: false,
            reason: "git_command_failed",
            detail: setExt.stderr.trim() || "failed to set extensions.worktreeConfig=true",
          };
        }

        if (version !== "1") {
          const setVer = await runGit(
            toplevel,
            ["config", "--local", "core.repositoryformatversion", "1"],
            { timeoutMs: GIT_MUTATE_TIMEOUT_MS },
          );
          if (setVer.exitCode !== 0) {
            return {
              ok: false,
              reason: "git_command_failed",
              detail: setVer.stderr.trim() || "failed to set core.repositoryformatversion=1",
            };
          }
        }

        return { ok: true, upgraded: true };
      },
      signal,
    );
  }

  async function inspectCwdSafety(params: {
    toplevel: string;
    targetBodyLines: readonly string[];
    ignoreCase: boolean;
    ruleId: string;
    protectedCwds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<ShieldOutcome | null> {
    const activeRelPaths = await collectProtectedRelPathsForRepo(
      params.toplevel,
      params.protectedCwds,
    );
    if (activeRelPaths.length === 0) return null;

    for (const relPath of activeRelPaths) {
      if (!relPath || relPath.startsWith("..")) continue;
      if (isPathExcludedByManagedBody(relPath, params.targetBodyLines, params.ignoreCase)) {
        return {
          action: "skipped",
          reason: "cwd_inside_shielded_path",
          ruleId: params.ruleId,
          toplevel: params.toplevel,
          detail: relPath,
        };
      }

      // If `relPath` is an ancestor of an excluded path, verify at least one non-excluded
      // tracked file ACTUALLY EXISTS on disk under `relPath`, so Git will not prune
      // `relPath` empty underneath an opening or active agent.
      if (hasExcludedDescendant(relPath, params.targetBodyLines, params.ignoreCase)) {
        const lsRes = await runGit(
          params.toplevel,
          ["ls-files", "-z", "--", `:(literal)${relPath}`],
          { signal: params.signal },
        );
        if (lsRes.exitCode !== 0) {
          return {
            action: "skipped",
            reason: "git_command_failed",
            ruleId: params.ruleId,
            toplevel: params.toplevel,
            detail: lsRes.stderr.trim() || "git ls-files failed",
          };
        }
        const trackedUnderCwd = lsRes.stdout.split("\0").filter((entry) => entry.length > 0);
        if (trackedUnderCwd.length > 0) {
          let hasSurvivingOnDisk = false;
          for (const file of trackedUnderCwd) {
            if (isPathExcludedByManagedBody(file, params.targetBodyLines, params.ignoreCase)) {
              continue;
            }
            const existsOnDisk = await lstat(path.join(params.toplevel, file)).then(
              () => true,
              () => false,
            );
            if (existsOnDisk) {
              hasSurvivingOnDisk = true;
              break;
            }
          }
          if (!hasSurvivingOnDisk) {
            return {
              action: "skipped",
              reason: "cwd_inside_shielded_path",
              ruleId: params.ruleId,
              toplevel: params.toplevel,
              detail: `${relPath} (would be pruned empty)`,
            };
          }
        }
      }
    }

    return null;
  }

  async function inspectPreMutationSafety(params: {
    toplevel: string;
    gitDir: string;
    ignoreCase: boolean;
    checkBodies: readonly (readonly string[])[];
    signal?: AbortSignal;
    ruleId?: string;
  }): Promise<ShieldOutcome | null> {
    const headRes = await runGit(params.toplevel, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      signal: params.signal,
    });
    if (headRes.exitCode !== 0) {
      return {
        action: "skipped",
        reason: "unborn_head",
        ruleId: params.ruleId,
        toplevel: params.toplevel,
      };
    }

    if (await hasGitOperationInProgress(params.gitDir)) {
      return {
        action: "skipped",
        reason: "git_operation_in_progress",
        ruleId: params.ruleId,
        toplevel: params.toplevel,
      };
    }

    const statusRes = await runGit(
      params.toplevel,
      ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"],
      { signal: params.signal },
    );
    if (statusRes.exitCode !== 0) {
      return {
        action: "skipped",
        reason: "git_command_failed",
        ruleId: params.ruleId,
        toplevel: params.toplevel,
        detail: statusRes.stderr.trim() || "git status failed",
      };
    }

    const parsed = parsePorcelainV1Z(statusRes.stdout);
    if (parsed.hasUnmerged) {
      return {
        action: "skipped",
        reason: "unmerged_index",
        ruleId: params.ruleId,
        toplevel: params.toplevel,
      };
    }

    const dirtyShielded: string[] = [];
    for (const relPath of parsed.paths) {
      if (
        params.checkBodies.some((body) =>
          isPathExcludedByManagedBody(relPath, body, params.ignoreCase),
        )
      ) {
        dirtyShielded.push(relPath);
      }
    }

    if (dirtyShielded.length > 0) {
      return {
        action: "skipped",
        reason: "dirty_shielded_paths",
        ruleId: params.ruleId,
        toplevel: params.toplevel,
        dirtyPaths: dirtyShielded.slice(0, 5),
      };
    }

    return null;
  }

  return {
    async ensure(cwd, config, options) {
      const signal = options?.signal;
      const protectedCwds = options?.protectedCwds;
      if (!cwd.trim()) {
        return { action: "skipped", reason: "empty_cwd" };
      }
      if (signal?.aborted) {
        return { action: "skipped", reason: "aborted" };
      }

      const untrackCwd = trackActiveRawCwd(path.resolve(cwd));
      try {
        let resolvedCwd: string;
        try {
          resolvedCwd = await realpath(cwd);
        } catch {
          return { action: "skipped", reason: "missing_cwd" };
        }

        let revRes: GitExecResult;
        try {
          revRes = await runGit(
            resolvedCwd,
            [
              "rev-parse",
              "--path-format=absolute",
              "--show-toplevel",
              "--git-dir",
              "--git-common-dir",
              "--is-bare-repository",
              "--is-inside-work-tree",
            ],
            { signal },
          );
        } catch {
          return { action: "skipped", reason: "aborted" };
        }

        if (revRes.exitCode !== 0) {
          return { action: "skipped", reason: "not_git_repo" };
        }

        const revLines = revRes.stdout.trimEnd().split(/\r?\n/);
        if (revLines.length < 5) {
          return { action: "skipped", reason: "not_worktree" };
        }
        const [rawToplevel, rawGitDir, rawCommonDir, isBare, isInsideWorkTree] = revLines;
        if (!rawToplevel || !rawGitDir || !rawCommonDir || isBare === "true" || isInsideWorkTree !== "true") {
          return { action: "skipped", reason: "not_worktree" };
        }

        const [toplevel, gitDir, commonDir] = await Promise.all([
          canonicalPath(rawToplevel),
          canonicalPath(rawGitDir),
          canonicalPath(rawCommonDir),
        ]);

        try {
          return await gitDirLocks.run(
            gitDir,
            async (): Promise<ShieldOutcome> => {
              if (signal?.aborted) {
                return { action: "skipped", reason: "aborted", toplevel };
              }

              let cfgRes: GitExecResult;
              try {
                cfgRes = await runGit(toplevel, ["config", "--show-scope", "--null", "--list"], {
                  signal,
                });
              } catch {
                return { action: "skipped", reason: "aborted", toplevel };
              }
              if (cfgRes.exitCode !== 0) {
                return {
                  action: "skipped",
                  reason: "git_command_failed",
                  toplevel,
                  detail: cfgRes.stderr.trim() || "git config --list failed",
                };
              }

              const gitConfig = parseGitScopedConfigNull(cfgRes.stdout);
              const sparseFilePath = path.join(gitDir, "info", "sparse-checkout");
              const sparseRead = await readSparseFile(sparseFilePath);
              if (!sparseRead.ok) {
                return {
                  action: "skipped",
                  reason: "sparse_file_unreadable",
                  toplevel,
                  detail: sparseRead.detail,
                };
              }
              const ownership = inspectSparseCheckoutContent(sparseRead.content);
              const matchedRule = gitConfig.worktreeDisabled
                ? null
                : selectMatchingRule(config, gitConfig.remoteUrls);

              if (gitConfig.effectiveSparseCheckoutInvalid) {
                return {
                  action: "skipped",
                  reason: "unmanaged_sparse_checkout",
                  ruleId: matchedRule?.id,
                  toplevel,
                  detail: "core.sparseCheckout has an invalid boolean value",
                };
              }

              if (!matchedRule) {
                if (ownership.kind === "managed" && gitConfig.effectiveSparseCheckout) {
                  if (!gitConfig.localWorktreeConfig || gitConfig.localWorktreeConfigInvalid) {
                    return {
                      action: "skipped",
                      reason: "unmanaged_sparse_checkout",
                      toplevel,
                    };
                  }
                  let safetyBlocker: ShieldOutcome | null;
                  try {
                    safetyBlocker = await inspectPreMutationSafety({
                      toplevel,
                      gitDir,
                      ignoreCase: gitConfig.ignoreCase,
                      checkBodies: [ownership.bodyLines],
                      signal,
                    });
                  } catch {
                    return { action: "skipped", reason: "aborted", toplevel };
                  }
                  if (safetyBlocker) return safetyBlocker;
                  if (signal?.aborted) {
                    return { action: "skipped", reason: "aborted", toplevel };
                  }

                  // Re-verify managed ownership right before disabling; keep the signed
                  // sparse-checkout file on disk (with sparseCheckout=false) rather than
                  // unlinking it to avoid any post-disable delete race.
                  const preDisableRead = await readSparseFile(sparseFilePath);
                  if (
                    !preDisableRead.ok ||
                    inspectSparseCheckoutContent(preDisableRead.content).kind !== "managed"
                  ) {
                    return {
                      action: "skipped",
                      reason: "unmanaged_sparse_checkout",
                      toplevel,
                    };
                  }

                  const disableRes = await runGit(toplevel, ["sparse-checkout", "disable"], {
                    timeoutMs: GIT_MUTATE_TIMEOUT_MS,
                  });
                  if (disableRes.exitCode !== 0) {
                    return {
                      action: "skipped",
                      reason: "git_command_failed",
                      toplevel,
                      detail: disableRes.stderr.trim() || "git sparse-checkout disable failed",
                    };
                  }
                  return { action: "disabled", toplevel };
                }

                return {
                  action: "noop",
                  reason: gitConfig.worktreeDisabled ? "worktree_opted_out" : "not_matched",
                  toplevel,
                };
              }

              const target = compileRuleToSparseSpec(matchedRule);

              // Fail closed if an unmanaged sparse-checkout exists or sparseCheckout is active
              // without worktreeConfig isolation or without our signed managed header.
              if (
                ownership.kind === "unmanaged" ||
                (ownership.kind === "absent" && gitConfig.effectiveSparseCheckout) ||
                (!gitConfig.localWorktreeConfig && gitConfig.effectiveSparseCheckout)
              ) {
                return {
                  action: "skipped",
                  reason: "unmanaged_sparse_checkout",
                  ruleId: matchedRule.id,
                  toplevel,
                };
              }

              if (
                ownership.kind === "managed" &&
                ownership.sha256 === target.sha256 &&
                gitConfig.effectiveSparseCheckout &&
                !gitConfig.effectiveSparseCheckoutCone &&
                gitConfig.localWorktreeConfig
              ) {
                return {
                  action: "noop",
                  reason: "already_applied",
                  ruleId: matchedRule.id,
                  toplevel,
                };
              }

              let cwdBlocker: ShieldOutcome | null;
              try {
                cwdBlocker = await inspectCwdSafety({
                  toplevel,
                  targetBodyLines: target.bodyLines,
                  ignoreCase: gitConfig.ignoreCase,
                  ruleId: matchedRule.id,
                  protectedCwds,
                  signal,
                });
              } catch {
                return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
              }
              if (cwdBlocker) return cwdBlocker;

              const checkBodies: (readonly string[])[] = [target.bodyLines];
              if (ownership.kind === "managed") {
                checkBodies.push(ownership.bodyLines);
              }

              let safetyBlocker: ShieldOutcome | null;
              try {
                safetyBlocker = await inspectPreMutationSafety({
                  toplevel,
                  gitDir,
                  ignoreCase: gitConfig.ignoreCase,
                  checkBodies,
                  signal,
                  ruleId: matchedRule.id,
                });
              } catch {
                return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
              }
              if (safetyBlocker) return safetyBlocker;
              if (signal?.aborted) {
                return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
              }

              let upgradedWorktreeConfig = false;
              if (!gitConfig.localWorktreeConfig || gitConfig.localWorktreeConfigInvalid) {
                let upgrade:
                  | { ok: true; upgraded: boolean }
                  | { ok: false; reason: ShieldSkipReason; detail?: string };
                try {
                  upgrade = await ensureWorktreeConfig(toplevel, commonDir, signal);
                } catch {
                  return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
                }
                if (!upgrade.ok) {
                  return {
                    action: "skipped",
                    reason: upgrade.reason,
                    ruleId: matchedRule.id,
                    toplevel,
                    detail: upgrade.detail,
                  };
                }
                upgradedWorktreeConfig = upgrade.upgraded;
              }

              if (upgradedWorktreeConfig) {
                let recheckBlocker: ShieldOutcome | null;
                try {
                  recheckBlocker = await inspectPreMutationSafety({
                    toplevel,
                    gitDir,
                    ignoreCase: gitConfig.ignoreCase,
                    checkBodies,
                    signal,
                    ruleId: matchedRule.id,
                  });
                } catch {
                  return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
                }
                if (recheckBlocker) return recheckBlocker;
              }

              // Re-verify protected cwds before the final ownership check.
              let finalCwdBlocker: ShieldOutcome | null;
              try {
                finalCwdBlocker = await inspectCwdSafety({
                  toplevel,
                  targetBodyLines: target.bodyLines,
                  ignoreCase: gitConfig.ignoreCase,
                  ruleId: matchedRule.id,
                  protectedCwds,
                  signal,
                });
              } catch {
                return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
              }
              if (finalCwdBlocker) return finalCwdBlocker;

              // Final ownership check immediately before spawning `git sparse-checkout set`
              // so no async checks remain between ownership verification and spawn.
              // External manual `git` CLI mutations during the sub-millisecond spawn window
              // remain bounded by Git's own `index.lock` subprocess lock model.
              const preApplyRead = await readSparseFile(sparseFilePath);
              if (!preApplyRead.ok) {
                return {
                  action: "skipped",
                  reason: "sparse_file_unreadable",
                  ruleId: matchedRule.id,
                  toplevel,
                  detail: preApplyRead.detail,
                };
              }
              if (inspectSparseCheckoutContent(preApplyRead.content).kind === "unmanaged") {
                return {
                  action: "skipped",
                  reason: "unmanaged_sparse_checkout",
                  ruleId: matchedRule.id,
                  toplevel,
                };
              }

              if (signal?.aborted) {
                return { action: "skipped", reason: "aborted", ruleId: matchedRule.id, toplevel };
              }

              if (await pathExists(path.join(gitDir, "index.lock"))) {
                return {
                  action: "skipped",
                  reason: "git_operation_in_progress",
                  ruleId: matchedRule.id,
                  toplevel,
                  detail: "index.lock exists",
                };
              }

              const applyRes = await runGitWithStdin(
                toplevel,
                ["sparse-checkout", "set", "--no-cone", "--stdin"],
                target.content,
                GIT_MUTATE_TIMEOUT_MS,
              );
              if (applyRes.exitCode !== 0) {
                // `git sparse-checkout set` writes `core.sparseCheckout=true` to `config.worktree`
                // before locking `index.lock`; roll back those stranded keys if a fresh apply fails
                // without creating `info/sparse-checkout` so future runs are not locked out.
                if (ownership.kind === "absent" && !gitConfig.effectiveSparseCheckout) {
                  const postFailRead = await readSparseFile(sparseFilePath);
                  if (postFailRead.ok && postFailRead.content === null) {
                    await runGit(toplevel, ["config", "--worktree", "--unset", "core.sparseCheckout"], {
                      timeoutMs: GIT_READ_TIMEOUT_MS,
                    }).catch(() => {});
                    await runGit(
                      toplevel,
                      ["config", "--worktree", "--unset", "core.sparseCheckoutCone"],
                      { timeoutMs: GIT_READ_TIMEOUT_MS },
                    ).catch(() => {});
                  }
                }
                return {
                  action: "skipped",
                  reason: "git_command_failed",
                  ruleId: matchedRule.id,
                  toplevel,
                  detail: applyRes.stderr.trim() || "git sparse-checkout set failed",
                };
              }

              return {
                action:
                  ownership.kind === "managed" && gitConfig.effectiveSparseCheckout
                    ? "updated"
                    : "applied",
                ruleId: matchedRule.id,
                sha256: target.sha256,
                toplevel,
              };
            },
            signal,
          );
        } catch {
          return { action: "skipped", reason: "aborted", toplevel };
        }
      } finally {
        untrackCwd();
      }
    },
  };
}
