import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SANDSTORM_KEEP_SKILLS,
  REPO_SKILL_SHIELD_DEFAULTS,
  compileRuleToSparseSpec,
  hasExcludedDescendant,
  inspectSparseCheckoutContent,
  isPathExcludedByManagedBody,
  matchesRemotePattern,
  normalizeRemoteToSegments,
  repoSkillShieldSettingsSchema,
  sanitizeRemoteForLog,
  selectMatchingRule,
} from "./policy.ts";

test("normalizeRemoteToSegments normalizes SSH, HTTPS, credentials, ports, file URLs, and slugs", () => {
  assert.deepEqual(
    normalizeRemoteToSegments("git@git.woa.com:agentrun/sandstorm.git"),
    ["git.woa.com", "agentrun", "sandstorm"],
  );
  assert.deepEqual(
    normalizeRemoteToSegments("ssh://git@git.woa.com:22/agentrun/sandstorm.git/"),
    ["git.woa.com", "agentrun", "sandstorm"],
  );
  assert.deepEqual(
    normalizeRemoteToSegments("https://oauth2:super-secret@git.woa.com/AgentRun/Sandstorm.git?foo=1#bar"),
    ["git.woa.com", "agentrun", "sandstorm"],
  );
  assert.deepEqual(
    normalizeRemoteToSegments("https://git.woa.com/agentrun/sandstorm"),
    ["git.woa.com", "agentrun", "sandstorm"],
  );
  assert.deepEqual(
    normalizeRemoteToSegments("file:///tmp/repos/sandstorm.git"),
    ["tmp", "repos", "sandstorm"],
  );
  assert.deepEqual(
    normalizeRemoteToSegments("/tmp/repos/sandstorm.git"),
    ["tmp", "repos", "sandstorm"],
  );
  assert.deepEqual(normalizeRemoteToSegments("sandstorm"), ["sandstorm"]);
  assert.deepEqual(normalizeRemoteToSegments("agentrun/sandstorm"), ["agentrun", "sandstorm"]);

  // Invalid / traversal / empty inputs fail closed
  assert.equal(normalizeRemoteToSegments(""), null);
  assert.equal(normalizeRemoteToSegments("   "), null);
  assert.equal(normalizeRemoteToSegments("https://git.woa.com/.git"), null);
  assert.equal(normalizeRemoteToSegments("../sandstorm"), null);
  assert.equal(normalizeRemoteToSegments("agentrun/sandstorm extra"), null);
});

test("matchesRemotePattern enforces path-segment suffix matching with zero false positives", () => {
  assert.equal(matchesRemotePattern("git@git.woa.com:agentrun/sandstorm.git", "sandstorm"), true);
  assert.equal(matchesRemotePattern("https://git.woa.com/tlipoca9/sandstorm", "sandstorm"), true);
  assert.equal(matchesRemotePattern("git@git.woa.com:tke/agentrun/sandstorm.git", "agentrun/sandstorm"), true);
  assert.equal(matchesRemotePattern("https://git.woa.com/agentrun/sandstorm.git", "git.woa.com/agentrun/sandstorm"), true);

  // Must NOT match prefix/substring lookalikes or unrelated owners
  assert.equal(matchesRemotePattern("git@git.woa.com:agentrun/sandstorm-docs.git", "sandstorm"), false);
  assert.equal(matchesRemotePattern("git@git.woa.com:agentrun/my-sandstorm.git", "sandstorm"), false);
  assert.equal(matchesRemotePattern("git@git.woa.com:agentrun/sandstorm/extra.git", "sandstorm"), false);
  assert.equal(matchesRemotePattern("git@git.woa.com:otherorg/sandstorm.git", "agentrun/sandstorm"), false);
  assert.equal(matchesRemotePattern("git@github.com:agentrun/sandstorm.git", "git.woa.com/agentrun/sandstorm"), false);
});

test("sanitizeRemoteForLog strips embedded credentials", () => {
  assert.equal(
    sanitizeRemoteForLog("https://user:topsecret@git.woa.com/agentrun/sandstorm.git"),
    "git.woa.com/agentrun/sandstorm",
  );
  assert.equal(sanitizeRemoteForLog("   "), "<redacted>");
});

test("default sandstorm config matches approved 7-skill allowlist, web skills, and AGENTS/CLAUDE", () => {
  assert.equal(REPO_SKILL_SHIELD_DEFAULTS.enabled, true);
  assert.equal(REPO_SKILL_SHIELD_DEFAULTS.rules.length, 1);
  const sandstorm = REPO_SKILL_SHIELD_DEFAULTS.rules[0]!;
  assert.equal(sandstorm.id, "sandstorm");
  assert.deepEqual(sandstorm.remotes, ["sandstorm"]);

  const rootSkills = sandstorm.skillDirs.find((d) => d.dir === ".agents/skills");
  assert.ok(rootSkills);
  assert.deepEqual(rootSkills.keepSkills, [...DEFAULT_SANDSTORM_KEEP_SKILLS]);
  assert.equal(rootSkills.keepSkills.length, 7);
  assert.deepEqual(rootSkills.companionSymlinks, [".claude/skills"]);

  const webSkills = sandstorm.skillDirs.find((d) => d.dir === "web/.agents/skills");
  assert.ok(webSkills);
  assert.deepEqual(webSkills.keepSkills, []);
  assert.deepEqual(webSkills.companionSymlinks, ["web/.claude/skills"]);

  assert.deepEqual(sandstorm.excludePaths, [
    ".agents/commands",
    ".claude/agents/sandstorm-code-reviewer.md",
    ".claude/commands",
    "AGENTS.md",
    "CLAUDE.md",
    "web/AGENTS.md",
    "web/CLAUDE.md",
  ]);
});

test("settings schema rejects unsafe paths, wildcards, traversal, overlaps, and duplicate rule IDs", () => {
  const reject = (input: unknown) => {
    const res = repoSkillShieldSettingsSchema.safeParse(input);
    assert.equal(res.success, false, `Expected schema to reject: ${JSON.stringify(input)}`);
  };

  reject({
    rules: [
      { id: "bad-traversal", remotes: ["sandstorm"], excludePaths: ["../AGENTS.md"] },
    ],
  });
  reject({
    rules: [
      { id: "bad-wildcard", remotes: ["sandstorm"], excludePaths: ["*.md"] },
    ],
  });
  reject({
    rules: [
      { id: "bad-git", remotes: ["sandstorm"], excludePaths: [".git/config"] },
    ],
  });
  reject({
    rules: [
      { id: "bad-newline", remotes: ["sandstorm"], excludePaths: ["AGENTS.md\n/*"] },
    ],
  });
  reject({
    rules: [
      { id: "empty-rule", remotes: ["sandstorm"], skillDirs: [], excludePaths: [] },
    ],
  });
  reject({
    rules: [
      {
        id: "overlap-skill-dirs",
        remotes: ["sandstorm"],
        skillDirs: [
          { dir: ".agents/skills", keepSkills: ["rossi"] },
          { dir: ".agents/skills/nested", keepSkills: [] },
        ],
      },
    ],
  });
  reject({
    rules: [
      {
        id: "overlap-exclude-and-skilldir",
        remotes: ["sandstorm"],
        skillDirs: [{ dir: ".agents/skills", keepSkills: ["rossi"] }],
        excludePaths: [".agents/skills"],
      },
    ],
  });
  reject({
    rules: [
      {
        id: "conflict-companion-symlink",
        remotes: ["sandstorm"],
        skillDirs: [
          { dir: ".agents/skills", keepSkills: ["rossi"], companionSymlinks: [".claude/skills"] },
        ],
        excludePaths: [".claude/skills"],
      },
    ],
  });
  reject({
    rules: [
      { id: "dup", remotes: ["a"], excludePaths: ["AGENTS.md"] },
      { id: "dup", remotes: ["b"], excludePaths: ["AGENTS.md"] },
    ],
  });

  // Strict object schemas reject misspelled keys instead of silently applying defaults
  reject({ enable: false });
  reject({
    rules: [
      { id: "typo-rule", remotes: ["sandstorm"], exclude_paths: ["AGENTS.md"] },
    ],
  });
  reject({
    rules: [
      {
        id: "typo-skilldir",
        remotes: ["sandstorm"],
        skillDirs: [{ dir: ".agents/skills", keep_skills: ["rossi"] }],
      },
    ],
  });

  // Nested .git segments, overlapping excludePaths, and conflicting companionSymlinks are rejected
  reject({
    rules: [{ id: "nested-git", remotes: ["sandstorm"], excludePaths: ["sub/.git/config"] }],
  });
  reject({
    rules: [{ id: "overlap-exclude", remotes: ["sandstorm"], excludePaths: ["web", "web/AGENTS.md"] }],
  });
  reject({
    rules: [
      {
        id: "conflict-companions",
        remotes: ["sandstorm"],
        skillDirs: [
          { dir: ".agents/skills", keepSkills: ["rossi"], companionSymlinks: [".claude/skills"] },
          { dir: "web/.agents/skills", keepSkills: [], companionSymlinks: [".claude"] },
        ],
      },
    ],
  });

  // Oversized rule exceeding MAX_SPARSE_FILE_BYTES is rejected so it can never brick recovery
  const hugeExcludePaths = Array.from({ length: 40_000 }, (_, i) => `dir-${i}/nested-file-${i}.md`);
  reject({
    rules: [{ id: "too-large", remotes: ["sandstorm"], excludePaths: hugeExcludePaths }],
  });
});

test("compileRuleToSparseSpec and inspectSparseCheckoutContent verify managed signature and detect tampering", () => {
  const rule = REPO_SKILL_SHIELD_DEFAULTS.rules[0]!;
  const compiled = compileRuleToSparseSpec(rule);

  const inspected = inspectSparseCheckoutContent(compiled.content);
  assert.equal(inspected.kind, "managed");
  if (inspected.kind === "managed") {
    assert.equal(inspected.sha256, compiled.sha256);
    assert.deepEqual(inspected.bodyLines, compiled.bodyLines);
  }

  // Tampering with body breaks integrity -> unmanaged (fail closed)
  const tampered = `${compiled.content}!/extra-user-path\n`;
  assert.equal(inspectSparseCheckoutContent(tampered).kind, "unmanaged");

  // Missing header -> unmanaged
  assert.equal(inspectSparseCheckoutContent("/*\n!/AGENTS.md\n").kind, "unmanaged");
  assert.equal(inspectSparseCheckoutContent(null).kind, "absent");
});

test("isPathExcludedByManagedBody matches compiled patterns accurately including prefix boundaries and case sensitivity", () => {
  const compiled = compileRuleToSparseSpec(REPO_SKILL_SHIELD_DEFAULTS.rules[0]!);

  // Kept skills stay visible
  assert.equal(isPathExcludedByManagedBody(".agents/skills/rossi/SKILL.md", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/developing-sandhub/references/testing.md", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody(".agents/skills", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody(".claude/skills", compiled.bodyLines, false), false);

  // Non-whitelisted skills, lookalike prefixes, _shared, and top-level files inside .agents/skills are shielded
  assert.equal(isPathExcludedByManagedBody(".agents/skills/kroos/SKILL.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/rossi-extra/SKILL.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/_shared/review.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/README.md", compiled.bodyLines, false), true);

  // Web skills + companion symlink + commands/reviewer + AGENTS/CLAUDE are shielded
  assert.equal(isPathExcludedByManagedBody("web/.agents/skills", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody("web/.agents/skills/developing-ags-web/SKILL.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody("web/.claude/skills", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".agents/commands/coding/commit.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".claude/commands", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".claude/agents/sandstorm-code-reviewer.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody("AGENTS.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody("CLAUDE.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody("web/AGENTS.md", compiled.bodyLines, false), true);

  // Regular source files & prefix lookalikes stay visible
  assert.equal(isPathExcludedByManagedBody("AGENTS.md.bak", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody("web", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody("web/package.json", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody("sandhub/main.go", compiled.bodyLines, false), false);

  // Case sensitivity toggle (macOS ignoreCase vs Linux case-sensitive)
  assert.equal(isPathExcludedByManagedBody("agents.md", compiled.bodyLines, false), false);
  assert.equal(isPathExcludedByManagedBody("agents.md", compiled.bodyLines, true), true);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/ROSSI/SKILL.md", compiled.bodyLines, true), false);

  // Backslash in POSIX filenames is literal and must NOT be treated as a path separator
  assert.equal(isPathExcludedByManagedBody(".agents/skills/rossi\\x/SKILL.md", compiled.bodyLines, false), true);
  assert.equal(isPathExcludedByManagedBody(".agents/skills/rossi\\x/SKILL.md", compiled.bodyLines, true), true);

  // Ancestor detection for empty-parent pruning checks
  assert.equal(hasExcludedDescendant("web", compiled.bodyLines, false), true);
  assert.equal(hasExcludedDescendant("web/.agents", compiled.bodyLines, false), true);
  assert.equal(hasExcludedDescendant(".agents/skills", compiled.bodyLines, false), true);
  assert.equal(hasExcludedDescendant("sandhub", compiled.bodyLines, false), false);
});

test("selectMatchingRule respects enabled flags and first-match priority", () => {
  const config = repoSkillShieldSettingsSchema.parse({
    enabled: true,
    rules: [
      { id: "disabled-first", enabled: false, remotes: ["sandstorm"], excludePaths: ["AGENTS.md"] },
      { id: "specific", enabled: true, remotes: ["agentrun/sandstorm"], excludePaths: ["CLAUDE.md"] },
      { id: "generic", enabled: true, remotes: ["sandstorm"], excludePaths: ["AGENTS.md"] },
    ],
  });

  assert.equal(selectMatchingRule(config, ["git@git.woa.com:agentrun/sandstorm.git"])?.id, "specific");
  assert.equal(selectMatchingRule(config, ["git@git.woa.com:tlipoca9/sandstorm.git"])?.id, "generic");
  assert.equal(selectMatchingRule(config, ["git@git.woa.com:agentrun/other.git"]), null);
  assert.equal(
    selectMatchingRule({ ...config, enabled: false }, ["git@git.woa.com:agentrun/sandstorm.git"]),
    null,
  );
});
