import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  DEFAULT_SANDSTORM_KEEP_SKILLS,
  REPO_SKILL_SHIELD_DEFAULTS,
  repoSkillShieldSettingsSchema,
} from "./policy.ts";
import { createRepoSkillShield, parseGitBool, parsePorcelainV1Z } from "./shield.ts";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function createFixtureRepo(options?: { remoteUrl?: string }): {
  tmpDir: string;
  mainDir: string;
  wt1Dir: string;
  wt2Dir: string;
  cleanup: () => void;
} {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "repo-skill-shield-test-"));
  const mainDir = path.join(tmpDir, "main");
  const wt1Dir = path.join(tmpDir, "wt1");
  const wt2Dir = path.join(tmpDir, "wt2");

  execFileSync("git", ["init", "-b", "main", mainDir]);
  git(mainDir, ["config", "user.email", "test@example.com"]);
  git(mainDir, ["config", "user.name", "Test"]);
  git(mainDir, [
    "remote",
    "add",
    "origin",
    options?.remoteUrl ?? "git@git.woa.com:agentrun/sandstorm.git",
  ]);

  for (const keep of DEFAULT_SANDSTORM_KEEP_SKILLS) {
    mkdirSync(path.join(mainDir, ".agents/skills", keep, "references"), { recursive: true });
    writeFileSync(path.join(mainDir, ".agents/skills", keep, "SKILL.md"), `# ${keep}\n`);
    writeFileSync(path.join(mainDir, ".agents/skills", keep, "references/ref.md"), `ref ${keep}\n`);
  }
  for (const blocked of ["kroos", "sandstorm-workflow", "review-ags", "rossi-extra", "_shared"]) {
    mkdirSync(path.join(mainDir, ".agents/skills", blocked), { recursive: true });
    writeFileSync(path.join(mainDir, ".agents/skills", blocked, "SKILL.md"), `# ${blocked}\n`);
  }

  mkdirSync(path.join(mainDir, ".agents/commands/coding"), { recursive: true });
  writeFileSync(path.join(mainDir, ".agents/commands/coding/commit.md"), "# commit\n");
  mkdirSync(path.join(mainDir, ".claude/agents"), { recursive: true });
  writeFileSync(path.join(mainDir, ".claude/agents/sandstorm-code-reviewer.md"), "# reviewer\n");
  symlinkSync("../.agents/skills", path.join(mainDir, ".claude/skills"));
  symlinkSync("../.agents/commands", path.join(mainDir, ".claude/commands"));
  symlinkSync(".agents", path.join(mainDir, ".codex"));

  mkdirSync(path.join(mainDir, "web/.agents/skills/developing-ags-web"), { recursive: true });
  writeFileSync(path.join(mainDir, "web/.agents/skills/developing-ags-web/SKILL.md"), "# web\n");
  mkdirSync(path.join(mainDir, "web/.claude"), { recursive: true });
  symlinkSync("../.agents/skills", path.join(mainDir, "web/.claude/skills"));
  writeFileSync(path.join(mainDir, "web/AGENTS.md"), "# web agents\n");
  writeFileSync(path.join(mainDir, "web/package.json"), '{"name":"web"}\n');

  writeFileSync(path.join(mainDir, "AGENTS.md"), "# root agents\n");
  symlinkSync("AGENTS.md", path.join(mainDir, "CLAUDE.md"));
  mkdirSync(path.join(mainDir, "sandhub"), { recursive: true });
  writeFileSync(path.join(mainDir, "sandhub/main.go"), "package main\n");

  git(mainDir, ["add", ".agents", ".claude", ".codex", "web", "AGENTS.md", "CLAUDE.md", "sandhub"]);
  git(mainDir, ["commit", "-m", "initial fixture"]);
  git(mainDir, ["worktree", "add", "-b", "wt1", wt1Dir]);
  git(mainDir, ["worktree", "add", "-b", "wt2", wt2Dir]);

  return {
    tmpDir,
    mainDir,
    wt1Dir,
    wt2Dir,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}

test("applies per-worktree sparse-checkout allowlist on fresh repo without touching main or sibling worktrees", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();
    const res = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(res.action, "applied");
    assert.equal(res.ruleId, "sandstorm");

    // 7 whitelisted skills remain visible (including through .claude/skills and .codex/skills symlinks)
    for (const keep of DEFAULT_SANDSTORM_KEEP_SKILLS) {
      assert.equal(existsSync(path.join(fx.wt1Dir, ".agents/skills", keep, "SKILL.md")), true);
      assert.equal(existsSync(path.join(fx.wt1Dir, ".claude/skills", keep, "SKILL.md")), true);
      assert.equal(existsSync(path.join(fx.wt1Dir, ".codex/skills", keep, "SKILL.md")), true);
    }

    // Blocked skills, _shared, commands, reviewer agent, web skills, AGENTS/CLAUDE are hidden
    for (const hidden of [
      ".agents/skills/kroos",
      ".agents/skills/sandstorm-workflow",
      ".agents/skills/review-ags",
      ".agents/skills/rossi-extra",
      ".agents/skills/_shared",
      ".agents/commands",
      ".claude/commands",
      ".claude/agents/sandstorm-code-reviewer.md",
      "web/.agents/skills",
      "web/.claude/skills",
      "AGENTS.md",
      "CLAUDE.md",
      "web/AGENTS.md",
    ]) {
      assert.throws(() => lstatSync(path.join(fx.wt1Dir, hidden)), `Expected ${hidden} to be hidden`);
    }

    // Regular code remains intact and git status/diff stay completely clean
    assert.equal(existsSync(path.join(fx.wt1Dir, "sandhub/main.go")), true);
    assert.equal(existsSync(path.join(fx.wt1Dir, "web/package.json")), true);
    assert.equal(git(fx.wt1Dir, ["status", "--porcelain"]), "");
    assert.equal(git(fx.wt1Dir, ["diff"]), "");

    // Main checkout and sibling wt2 remain completely unaffected
    assert.equal(existsSync(path.join(fx.mainDir, ".agents/skills/kroos/SKILL.md")), true);
    assert.equal(existsSync(path.join(fx.mainDir, "AGENTS.md")), true);
    assert.equal(existsSync(path.join(fx.wt2Dir, ".agents/skills/kroos/SKILL.md")), true);
    assert.equal(existsSync(path.join(fx.wt2Dir, "AGENTS.md")), true);

    // Second call hits fast-path no-op
    const second = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.deepEqual(second, {
      action: "noop",
      reason: "already_applied",
      ruleId: "sandstorm",
      toplevel: second.toplevel,
    });
  } finally {
    fx.cleanup();
  }
});

test("works when invoked from a non-shielded subdirectory and fails closed when cwd is inside a shielded path", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();

    // cwd inside blocked skill -> fail closed without deleting cwd
    const insideBlocked = path.join(fx.wt1Dir, ".agents/skills/kroos");
    const blockedRes = await shield.ensure(insideBlocked, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(blockedRes.action, "skipped");
    if (blockedRes.action === "skipped") {
      assert.equal(blockedRes.reason, "cwd_inside_shielded_path");
    }
    assert.equal(existsSync(path.join(insideBlocked, "SKILL.md")), true);

    // cwd inside web/ -> succeeds and hides web/.agents/skills + web/AGENTS.md while keeping web/
    const webRes = await shield.ensure(path.join(fx.wt1Dir, "web"), REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(webRes.action, "applied");
    assert.equal(existsSync(path.join(fx.wt1Dir, "web/package.json")), true);
    assert.equal(existsSync(path.join(fx.wt1Dir, "web/AGENTS.md")), false);
  } finally {
    fx.cleanup();
  }
});

test("updates managed rules, restores cleanly on disable, and inherits ownership across worktree creation from shielded main", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();

    // Shield main, then create wt3 from shielded main (git copies info/sparse-checkout with managed header)
    const mainRes = await shield.ensure(fx.mainDir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(mainRes.action, "applied");

    const wt3Dir = path.join(fx.tmpDir, "wt3");
    git(fx.mainDir, ["worktree", "add", "-b", "wt3", wt3Dir]);

    // wt3 inherits managed sparse-checkout -> already_applied fast path
    const wt3Initial = await shield.ensure(wt3Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(wt3Initial.action, "noop");
    if (wt3Initial.action === "noop") {
      assert.equal(wt3Initial.reason, "already_applied");
    }

    // Update rule to also allow "kroos" -> updates wt3 cleanly
    const updatedConfig = repoSkillShieldSettingsSchema.parse({
      enabled: true,
      rules: [
        {
          ...REPO_SKILL_SHIELD_DEFAULTS.rules[0]!,
          skillDirs: [
            {
              dir: ".agents/skills",
              keepSkills: [...DEFAULT_SANDSTORM_KEEP_SKILLS, "kroos"],
              companionSymlinks: [".claude/skills"],
            },
            {
              dir: "web/.agents/skills",
              keepSkills: [],
              companionSymlinks: ["web/.claude/skills"],
            },
          ],
        },
      ],
    });
    const updated = await shield.ensure(wt3Dir, updatedConfig);
    assert.equal(updated.action, "updated");
    assert.equal(existsSync(path.join(wt3Dir, ".agents/skills/kroos/SKILL.md")), true);
    assert.equal(existsSync(path.join(wt3Dir, ".agents/skills/review-ags/SKILL.md")), false);

    // Disable plugin -> restores all files in wt3 and turns sparseCheckout off (keeping signed file)
    const disabled = await shield.ensure(wt3Dir, { ...updatedConfig, enabled: false });
    assert.equal(disabled.action, "disabled");
    assert.equal(existsSync(path.join(wt3Dir, ".agents/skills/review-ags/SKILL.md")), true);
    assert.equal(existsSync(path.join(wt3Dir, "AGENTS.md")), true);
    assert.equal(existsSync(path.join(wt3Dir, "web/.agents/skills/developing-ags-web/SKILL.md")), true);
    assert.equal(git(wt3Dir, ["config", "--worktree", "--bool", "--get", "core.sparseCheckout"]).trim(), "false");

    // Re-enabling cleanly re-applies sparse-checkout
    const reapplied = await shield.ensure(wt3Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(reapplied.action, "applied");
    assert.equal(existsSync(path.join(wt3Dir, "AGENTS.md")), false);
  } finally {
    fx.cleanup();
  }
});

test("fails closed on dirty/untracked shielded files, manual sparse-checkout, tampered file, git ops, and opt-out", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();

    // 1. Unrelated code edits do NOT block shielding
    writeFileSync(path.join(fx.wt1Dir, "sandhub/main.go"), "package main\n// dirty unrelated\n");
    const dirtyUnrelatedRes = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(dirtyUnrelatedRes.action, "applied");
    assert.equal(existsSync(path.join(fx.wt1Dir, "AGENTS.md")), false);

    // 2. Modified shielded file blocks shielding on wt2
    writeFileSync(path.join(fx.wt2Dir, "AGENTS.md"), "# local edit\n");
    const dirtyShieldedRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(dirtyShieldedRes.action, "skipped");
    if (dirtyShieldedRes.action === "skipped") {
      assert.equal(dirtyShieldedRes.reason, "dirty_shielded_paths");
      assert.ok(dirtyShieldedRes.dirtyPaths?.includes("AGENTS.md"));
    }

    // 3. Untracked file inside blocked skill also blocks shielding
    git(fx.wt2Dir, ["checkout", "--", "AGENTS.md"]);
    writeFileSync(path.join(fx.wt2Dir, ".agents/skills/kroos/local-note.md"), "wip\n");
    const untrackedRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(untrackedRes.action, "skipped");
    if (untrackedRes.action === "skipped") {
      assert.equal(untrackedRes.reason, "dirty_shielded_paths");
    }
    rmSync(path.join(fx.wt2Dir, ".agents/skills/kroos/local-note.md"));

    // 4. Git operation in progress (MERGE_HEAD sentinel) blocks shielding
    const wt2GitDir = git(fx.wt2Dir, ["rev-parse", "--path-format=absolute", "--git-dir"]).trim();
    writeFileSync(path.join(wt2GitDir, "MERGE_HEAD"), "0000000000000000000000000000000000000000\n");
    const inProgressRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(inProgressRes.action, "skipped");
    if (inProgressRes.action === "skipped") {
      assert.equal(inProgressRes.reason, "git_operation_in_progress");
    }
    rmSync(path.join(wt2GitDir, "MERGE_HEAD"));

    // 5. Per-worktree opt-out skips cleanly
    git(fx.wt2Dir, ["config", "--worktree", "paseo.repoSkillShield.disabled", "true"]);
    const optOutRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(optOutRes.action, "noop");
    if (optOutRes.action === "noop") {
      assert.equal(optOutRes.reason, "worktree_opted_out");
    }
    git(fx.wt2Dir, ["config", "--worktree", "--unset", "paseo.repoSkillShield.disabled"]);

    // 6. User-managed sparse-checkout is never overwritten
    git(fx.wt2Dir, ["sparse-checkout", "set", "--no-cone", "--stdin"], "/*\n!/sandhub/\n");
    const unmanagedRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(unmanagedRes.action, "skipped");
    if (unmanagedRes.action === "skipped") {
      assert.equal(unmanagedRes.reason, "unmanaged_sparse_checkout");
    }

    // 7. Hand-editing a managed sparse-checkout file causes fail-closed skip
    const wt1GitDir = git(fx.wt1Dir, ["rev-parse", "--path-format=absolute", "--git-dir"]).trim();
    const sparsePath = path.join(wt1GitDir, "info/sparse-checkout");
    writeFileSync(sparsePath, `${readFileSync(sparsePath, "utf8")}!/custom\n`);
    const tamperedRes = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(tamperedRes.action, "skipped");
    if (tamperedRes.action === "skipped") {
      assert.equal(tamperedRes.reason, "unmanaged_sparse_checkout");
    }
  } finally {
    fx.cleanup();
  }
});

test("handles concurrent ensure calls on the same worktree and sibling worktrees without git lock races", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();
    const results = await Promise.all([
      shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS),
      shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS),
      shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS),
      shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS),
    ]);

    for (const res of results) {
      assert.ok(
        res.action === "applied" || (res.action === "noop" && res.reason === "already_applied"),
        `Unexpected concurrent outcome: ${JSON.stringify(res)}`,
      );
    }
    assert.equal(existsSync(path.join(fx.wt1Dir, "AGENTS.md")), false);
    assert.equal(existsSync(path.join(fx.wt2Dir, "AGENTS.md")), false);
  } finally {
    fx.cleanup();
  }
});

test("skips non-matching repos, non-git directories, and unborn HEAD safely", async () => {
  const fx = createFixtureRepo({ remoteUrl: "git@git.woa.com:agentrun/other-repo.git" });
  const nonGitDir = mkdtempSync(path.join(os.tmpdir(), "repo-skill-shield-nongit-"));
  const unbornDir = mkdtempSync(path.join(os.tmpdir(), "repo-skill-shield-unborn-"));
  try {
    const shield = createRepoSkillShield();

    const nonMatch = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(nonMatch.action, "noop");
    if (nonMatch.action === "noop") assert.equal(nonMatch.reason, "not_matched");

    const nonGit = await shield.ensure(nonGitDir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(nonGit.action, "skipped");
    if (nonGit.action === "skipped") assert.equal(nonGit.reason, "not_git_repo");

    execFileSync("git", ["init", "-b", "main", unbornDir]);
    git(unbornDir, ["remote", "add", "origin", "git@git.woa.com:agentrun/sandstorm.git"]);
    const unborn = await shield.ensure(unbornDir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(unborn.action, "skipped");
    if (unborn.action === "skipped") assert.equal(unborn.reason, "unborn_head");
  } finally {
    fx.cleanup();
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(unbornDir, { recursive: true, force: true });
  }
});

test("parsePorcelainV1Z handles renames and unmerged states", () => {
  const rename = parsePorcelainV1Z("R  docs/new.md\0AGENTS.md\0 M src/a.go\0");
  assert.equal(rename.hasUnmerged, false);
  assert.deepEqual(rename.paths, ["docs/new.md", "AGENTS.md", "src/a.go"]);

  const conflict = parsePorcelainV1Z("UU sandhub/a.go\0");
  assert.equal(conflict.hasUnmerged, true);
  assert.deepEqual(conflict.paths, ["sandhub/a.go"]);
});

test("parseGitBool matches Git numeric boolean rules and opt-out/sparseCheckout respect numeric values", async () => {
  assert.equal(parseGitBool(null), true);
  assert.equal(parseGitBool("2"), true);
  assert.equal(parseGitBool("-1"), true);
  assert.equal(parseGitBool("1k"), true);
  assert.equal(parseGitBool("0x10"), true);
  assert.equal(parseGitBool("0"), false);
  assert.equal(parseGitBool("00"), false);
  assert.equal(parseGitBool("0k"), false);
  assert.equal(parseGitBool("0x0"), false);
  assert.equal(parseGitBool(""), false);
  assert.equal(parseGitBool("not-a-bool"), null);

  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();
    git(fx.wt1Dir, ["config", "core.repositoryformatversion", "1"]);
    git(fx.wt1Dir, ["config", "extensions.worktreeConfig", "true"]);

    // Numeric Git truthy `2` opts out cleanly
    git(fx.wt1Dir, ["config", "--worktree", "paseo.repoSkillShield.disabled", "2"]);
    const optOut = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(optOut.action, "noop");
    if (optOut.action === "noop") assert.equal(optOut.reason, "worktree_opted_out");
    git(fx.wt1Dir, ["config", "--worktree", "--unset", "paseo.repoSkillShield.disabled"]);

    // Numeric Git truthy `2` on core.sparseCheckout without our header fails closed
    git(fx.wt1Dir, ["config", "--worktree", "core.sparseCheckout", "2"]);
    const unmanaged = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(unmanaged.action, "skipped");
    if (unmanaged.action === "skipped") assert.equal(unmanaged.reason, "unmanaged_sparse_checkout");
  } finally {
    fx.cleanup();
  }
});

test("protects parent dirs that would be pruned empty (including deleted kept files), multi-hop symlinks, and protectedCwds", async () => {
  const fx = createFixtureRepo();
  try {
    const shield = createRepoSkillShield();

    // 1. web/.agents only contains tracked web/.agents/skills/ -> would be pruned empty by Git
    const webAgentsDir = path.join(fx.wt1Dir, "web/.agents");
    const pruneRes = await shield.ensure(webAgentsDir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(pruneRes.action, "skipped");
    if (pruneRes.action === "skipped") {
      assert.equal(pruneRes.reason, "cwd_inside_shielded_path");
    }
    assert.equal(existsSync(webAgentsDir), true);

    // 1b. Kept file tracked in index under web/.agents/agents/keep.md, but deleted on disk:
    // Git would still prune web/.agents empty when hiding web/.agents/skills/!
    mkdirSync(path.join(fx.wt1Dir, "web/.agents/agents"), { recursive: true });
    writeFileSync(path.join(fx.wt1Dir, "web/.agents/agents/keep.md"), "keep\n");
    git(fx.wt1Dir, ["add", "web/.agents/agents/keep.md"]);
    git(fx.wt1Dir, ["commit", "-m", "add kept file under web/.agents"]);
    rmSync(path.join(fx.wt1Dir, "web/.agents/agents/keep.md"));
    rmSync(path.join(fx.wt1Dir, "web/.agents/agents"), { recursive: true, force: true });
    const deletedKeptPruneRes = await shield.ensure(webAgentsDir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(deletedKeptPruneRes.action, "skipped");
    if (deletedKeptPruneRes.action === "skipped") {
      assert.equal(deletedKeptPruneRes.reason, "cwd_inside_shielded_path");
    }
    assert.equal(existsSync(webAgentsDir), true);

    // 2. Symlink cwd pointing to a shielded dir (web/.claude/skills -> ../.agents/skills)
    const symToShielded = path.join(fx.wt1Dir, "web/.claude/skills");
    const symRes1 = await shield.ensure(symToShielded, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(symRes1.action, "skipped");
    if (symRes1.action === "skipped") assert.equal(symRes1.reason, "cwd_inside_shielded_path");

    // 3. Multi-hop symlink: dirA/link1 -> ../excluded-link -> sandhub (excluded-link is excluded)
    mkdirSync(path.join(fx.wt2Dir, "dirA"), { recursive: true });
    symlinkSync("sandhub", path.join(fx.wt2Dir, "excluded-link"));
    symlinkSync("../excluded-link", path.join(fx.wt2Dir, "dirA/link1"));
    git(fx.wt2Dir, ["add", "excluded-link", "dirA/link1"]);
    git(fx.wt2Dir, ["commit", "-m", "add multi-hop symlink"]);
    const customConfig = repoSkillShieldSettingsSchema.parse({
      enabled: true,
      rules: [
        {
          id: "sandstorm",
          enabled: true,
          remotes: ["sandstorm"],
          excludePaths: ["excluded-link"],
        },
      ],
    });
    const symRes2 = await shield.ensure(path.join(fx.wt2Dir, "dirA/link1"), customConfig);
    assert.equal(symRes2.action, "skipped");
    if (symRes2.action === "skipped") assert.equal(symRes2.reason, "cwd_inside_shielded_path");
    assert.ok(lstatSync(path.join(fx.wt2Dir, "excluded-link")).isSymbolicLink());

    // 4. Deterministic protection of another active agent's cwd via protectedCwds (even under concurrency)
    const [safeRes, unsafeRes] = await Promise.all([
      shield.ensure(path.join(fx.wt1Dir, "sandhub"), REPO_SKILL_SHIELD_DEFAULTS, {
        protectedCwds: [webAgentsDir],
      }),
      shield.ensure(webAgentsDir, REPO_SKILL_SHIELD_DEFAULTS, {
        protectedCwds: [webAgentsDir],
      }),
    ]);
    assert.equal(safeRes.action, "skipped");
    assert.equal(unsafeRes.action, "skipped");
    assert.equal(existsSync(webAgentsDir), true);
  } finally {
    fx.cleanup();
  }
});

test("fails closed on core.bare=true, included config, empty core.worktree, unknown format-0 extensions, sequencer, FIFO/dangling sparse-checkout, and backslash filenames", async () => {
  const fx = createFixtureRepo();
  const extraTmp = mkdtempSync(path.join(os.tmpdir(), "repo-skill-shield-extra-"));
  try {
    const shield = createRepoSkillShield();

    // 1a. Bare repo with linked worktree (shared config has core.bare=true, no worktreeConfig)
    const bareDir = path.join(extraTmp, "bare.git");
    const bareWt = path.join(extraTmp, "bare-wt");
    execFileSync("git", ["clone", "--bare", fx.mainDir, bareDir]);
    git(bareDir, ["remote", "set-url", "origin", "git@git.woa.com:agentrun/sandstorm.git"]);
    git(bareDir, ["worktree", "add", "-b", "bwt", bareWt]);
    const bareRes = await shield.ensure(bareWt, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(bareRes.action, "skipped");
    if (bareRes.action === "skipped") {
      assert.equal(bareRes.reason, "unsafe_worktree_config_upgrade");
    }
    assert.throws(() => git(bareDir, ["config", "--local", "--get", "extensions.worktreeConfig"]));

    // 1b. Linked worktree whose shared config sets empty core.worktree
    const emptyWtRepo = path.join(extraTmp, "empty-wt-cfg");
    const emptyWtLinked = path.join(extraTmp, "empty-wt-linked");
    execFileSync("git", ["clone", fx.mainDir, emptyWtRepo]);
    git(emptyWtRepo, ["remote", "set-url", "origin", "git@git.woa.com:agentrun/sandstorm.git"]);
    git(emptyWtRepo, ["worktree", "add", "-b", "ewt", emptyWtLinked]);
    git(emptyWtRepo, ["config", "--local", "core.worktree", ""]);
    const emptyWtCfgRes = await shield.ensure(emptyWtLinked, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(emptyWtCfgRes.action, "skipped");
    if (emptyWtCfgRes.action === "skipped") {
      assert.equal(emptyWtCfgRes.reason, "unsafe_worktree_config_upgrade");
    }
    assert.throws(() => git(emptyWtLinked, ["config", "--local", "--get", "extensions.worktreeConfig"]));

    // 1c. Linked worktree whose shared config includes core.bare = true via [include]
    const incRepo = path.join(extraTmp, "inc-repo");
    const incLinked = path.join(extraTmp, "inc-linked");
    const incFile = path.join(extraTmp, "included.gitconfig");
    writeFileSync(incFile, "[core]\n\tbare = true\n");
    execFileSync("git", ["clone", fx.mainDir, incRepo]);
    git(incRepo, ["remote", "set-url", "origin", "git@git.woa.com:agentrun/sandstorm.git"]);
    git(incRepo, ["worktree", "add", "-b", "iwt", incLinked]);
    git(incRepo, ["config", "--local", "include.path", incFile]);
    const incRes = await shield.ensure(incLinked, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(incRes.action, "skipped");
    if (incRes.action === "skipped") {
      assert.equal(incRes.reason, "unsafe_worktree_config_upgrade");
    }
    assert.throws(() => git(incLinked, ["config", "--local", "--get", "extensions.worktreeConfig"]));

    // 1d. Format-0 repo with an unknown extensions.customExt entry: must fail closed and keep `git status` working
    const extRepo = path.join(extraTmp, "ext-repo");
    execFileSync("git", ["clone", fx.mainDir, extRepo]);
    git(extRepo, ["remote", "set-url", "origin", "git@git.woa.com:agentrun/sandstorm.git"]);
    git(extRepo, ["config", "--local", "extensions.customExt", "true"]);
    const extRes = await shield.ensure(extRepo, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(extRes.action, "skipped");
    if (extRes.action === "skipped") {
      assert.equal(extRes.reason, "unsafe_worktree_config_upgrade");
    }
    assert.equal(git(extRepo, ["status", "--porcelain"]), "");
  } finally {
    rmSync(extraTmp, { recursive: true, force: true });
  }

  try {
    const shield = createRepoSkillShield();

    // 2. Staged file with literal backslash inside .agents/skills/rossi\x/SKILL.md must NOT bypass dirty check
    mkdirSync(path.join(fx.wt1Dir, ".agents/skills/rossi\\x"), { recursive: true });
    writeFileSync(path.join(fx.wt1Dir, ".agents/skills/rossi\\x/SKILL.md"), "staged\n");
    git(fx.wt1Dir, ["add", ".agents/skills/rossi\\x/SKILL.md"]);
    const bsRes = await shield.ensure(fx.wt1Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(bsRes.action, "skipped");
    if (bsRes.action === "skipped") {
      assert.equal(bsRes.reason, "dirty_shielded_paths");
    }

    // 3. Multi-commit cherry-pick/revert paused with sequencer directory present
    const wt2GitDir = git(fx.wt2Dir, ["rev-parse", "--path-format=absolute", "--git-dir"]).trim();
    mkdirSync(path.join(wt2GitDir, "sequencer"), { recursive: true });
    writeFileSync(path.join(wt2GitDir, "sequencer/todo"), "pick deadbeef\n");
    const seqRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(seqRes.action, "skipped");
    if (seqRes.action === "skipped") {
      assert.equal(seqRes.reason, "git_operation_in_progress");
    }
    rmSync(path.join(wt2GitDir, "sequencer"), { recursive: true, force: true });

    // 3b. Existing index.lock skips cleanly without stranding core.sparseCheckout=true,
    // and recovers cleanly once index.lock is gone.
    const wt2Lock = path.join(wt2GitDir, "index.lock");
    writeFileSync(wt2Lock, "");
    const lockRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(lockRes.action, "skipped");
    if (lockRes.action === "skipped") {
      assert.equal(lockRes.reason, "git_operation_in_progress");
    }
    rmSync(wt2Lock);
    const afterLockRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(afterLockRes.action, "applied");
    assert.equal(existsSync(path.join(fx.wt2Dir, "AGENTS.md")), false);
    // Restore wt2 for subsequent sparse-checkout special-file tests below
    await shield.ensure(fx.wt2Dir, { ...REPO_SKILL_SHIELD_DEFAULTS, enabled: false });
    rmSync(path.join(wt2GitDir, "info/sparse-checkout"), { force: true });

    // 4. FIFO at info/sparse-checkout fails closed without blocking
    mkdirSync(path.join(wt2GitDir, "info"), { recursive: true });
    const sparsePath = path.join(wt2GitDir, "info/sparse-checkout");
    execFileSync("mkfifo", [sparsePath]);
    const fifoRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(fifoRes.action, "skipped");
    if (fifoRes.action === "skipped") {
      assert.equal(fifoRes.reason, "sparse_file_unreadable");
    }
    rmSync(sparsePath);

    // 5. Dangling symlink at info/sparse-checkout fails closed without following or clobbering
    symlinkSync(path.join(fx.tmpDir, "outside-target"), sparsePath);
    const linkRes = await shield.ensure(fx.wt2Dir, REPO_SKILL_SHIELD_DEFAULTS);
    assert.equal(linkRes.action, "skipped");
    if (linkRes.action === "skipped") {
      assert.equal(linkRes.reason, "sparse_file_unreadable");
    }
    assert.equal(existsSync(path.join(fx.tmpDir, "outside-target")), false);
  } finally {
    fx.cleanup();
  }
});

test("server entry wires lifecycle hooks, tracks open agent cwds until close, ignores history opens, and guards settings ordering", async () => {
  const fx = createFixtureRepo();
  try {
    type SettingsEvent = { status: string; values?: unknown; error?: string };
    const hooks = new Map<string, (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>>();
    const subscribers = new Set<(state: SettingsEvent) => void>();
    const emitSettings = (state: SettingsEvent) => {
      for (const listener of subscribers) listener(state);
    };
    let resolveInitialRead!: (state: SettingsEvent) => void;
    const initialReadPromise = new Promise<SettingsEvent>((resolve) => {
      resolveInitialRead = resolve;
    });

    const cleanup = contribute({
      registerSettings() {
        return {
          read: () => initialReadPromise,
          subscribe(listener: (state: SettingsEvent) => void) {
            subscribers.add(listener);
            return () => {
              subscribers.delete(listener);
            };
          },
        };
      },
      addHook(name: string, handler: (payload: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>) {
        hooks.set(name, handler);
        return () => {
          hooks.delete(name);
        };
      },
    } as never);

    try {
      const openHook = hooks.get("agent.open.before");
      const closeHook = hooks.get("agent.close.after");
      const workspaceHook = hooks.get("workspace.create.after");
      assert.ok(openHook && closeHook && workspaceHook);
      assert.equal(hooks.has("worktree.create.after"), false);
      assert.equal(subscribers.size, 1);

      // Deliver a live subscription update (invalid settings) BEFORE initial read resolves.
      emitSettings({ status: "invalid", error: "broken json" });
      resolveInitialRead({ status: "ready", values: REPO_SKILL_SHIELD_DEFAULTS });

      // Because subscription won over stale initial read, invalid settings must fail closed.
      await openHook(
        { request: { agentId: "ag-0", cwd: fx.wt1Dir, purpose: "interactive" } },
        { signal: new AbortController().signal },
      );
      assert.equal(existsSync(path.join(fx.wt1Dir, "AGENTS.md")), true);

      // Switch to valid settings -> purpose: "history" must still be ignored.
      emitSettings({ status: "ready", values: REPO_SKILL_SHIELD_DEFAULTS });
      await openHook(
        { request: { agentId: "ag-h", cwd: fx.wt1Dir, purpose: "history" } },
        { signal: new AbortController().signal },
      );
      assert.equal(existsSync(path.join(fx.wt1Dir, "AGENTS.md")), true);

      // Open an interactive agent inside web/.agents on wt2 -> protects web/.agents even if
      // another agent opens in wt2/sandhub until ag-web closes!
      const wt2WebAgents = path.join(fx.wt2Dir, "web/.agents");
      await openHook(
        { request: { agentId: "ag-web", cwd: wt2WebAgents, purpose: "interactive" } },
        { signal: new AbortController().signal },
      );
      await openHook(
        { request: { agentId: "ag-sand", cwd: path.join(fx.wt2Dir, "sandhub"), purpose: "interactive" } },
        { signal: new AbortController().signal },
      );
      assert.equal(existsSync(wt2WebAgents), true);
      assert.equal(existsSync(path.join(fx.wt2Dir, "AGENTS.md")), true);

      // Once ag-web closes, the next open in wt2/sandhub shields wt2 cleanly.
      await closeHook(
        { agent: { id: "ag-web", cwd: wt2WebAgents } },
        { signal: new AbortController().signal },
      );
      const hookResult = await openHook(
        { request: { agentId: "ag-sand", cwd: path.join(fx.wt2Dir, "sandhub"), purpose: "interactive" } },
        { signal: new AbortController().signal },
      );
      assert.equal(hookResult, undefined);
      assert.equal(existsSync(path.join(fx.wt2Dir, "AGENTS.md")), false);

      // workspace.create.after shields wt1 cleanly using exact workspace.cwd.
      await workspaceHook(
        { workspace: { id: "ws1", projectId: "p1", cwd: fx.wt1Dir, name: null, archivedAt: null, untrusted: false, metadata: {} } },
        { signal: new AbortController().signal },
      );
      assert.equal(existsSync(path.join(fx.wt1Dir, "AGENTS.md")), false);
      assert.equal(existsSync(path.join(fx.wt1Dir, ".agents/skills/rossi/SKILL.md")), true);
    } finally {
      cleanup();
      assert.equal(hooks.size, 0);
      assert.equal(subscribers.size, 0);
    }
  } finally {
    fx.cleanup();
  }
});
