import { createHash } from "node:crypto";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MANAGED_HEADER_PREFIX = "# managed-by: paseo-repo-skill-shield v1 sha256=";
const MANAGED_HEADER_RE = /^# managed-by: paseo-repo-skill-shield v1 sha256=([0-9a-f]{64})$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._@-]+$/;
const RULE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** Shared upper bound for both rule compilation and safe reading of `info/sparse-checkout`. */
export const MAX_SPARSE_FILE_BYTES = 1024 * 1024;

export const DEFAULT_SANDSTORM_KEEP_SKILLS = [
  "developing-sandhub",
  "maintaining-go-version",
  "observing-sandhub",
  "polaris-transport",
  "rossi",
  "unified-error-codes",
  "using-devgen",
] as const;

function isValidRepoRelativePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) {
    return false;
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg)) {
      return false;
    }
    if (seg.toLowerCase() === ".git") {
      return false;
    }
  }
  return true;
}

function isValidSkillName(value: string): boolean {
  if (!value || value === "." || value === ".." || value.toLowerCase() === ".git") {
    return false;
  }
  return SAFE_SEGMENT_RE.test(value);
}

/**
 * Normalizes a Git remote URL or pattern into lowercase path segments with
 * protocol, credentials, port, query/fragment, trailing slashes, and `.git`
 * stripped. Returns null for empty, whitespace-containing, or traversal inputs.
 */
export function normalizeRemoteToSegments(raw: string): string[] | null {
  const input = raw.trim();
  if (!input || /[\s\0]/.test(input)) return null;

  let host = "";
  let pathPart = input;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      return null;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "file:") {
      host = parsed.hostname.toLowerCase();
    } else if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      host = parsed.hostname.toLowerCase();
    }
    pathPart = parsed.pathname;
  } else {
    const scpMatch = /^(?:[^/@:]+@)?([^/@:]{2,}):(.+)$/.exec(input);
    if (scpMatch) {
      host = scpMatch[1]!.toLowerCase();
      pathPart = scpMatch[2]!;
    }
  }

  pathPart = pathPart.replace(/[?#].*$/, "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!pathPart) return null;

  const rawSegments = pathPart.split("/");
  const segments: string[] = [];
  if (host) {
    if (host === "." || host === "..") return null;
    segments.push(host);
  }

  for (let i = 0; i < rawSegments.length; i += 1) {
    let seg = rawSegments[i]!;
    if (!seg || seg === "." || seg === "..") return null;
    if (i === rawSegments.length - 1 && seg.toLowerCase().endsWith(".git")) {
      seg = seg.slice(0, -4);
      if (!seg || seg === "." || seg === "..") return null;
    }
    segments.push(seg.toLowerCase());
  }

  return segments.length > 0 ? segments : null;
}

export function matchesRemotePattern(remoteUrl: string, pattern: string): boolean {
  const remoteSegments = normalizeRemoteToSegments(remoteUrl);
  const patternSegments = normalizeRemoteToSegments(pattern);
  if (!remoteSegments || !patternSegments) return false;
  if (patternSegments.length > remoteSegments.length) return false;

  const offset = remoteSegments.length - patternSegments.length;
  for (let i = 0; i < patternSegments.length; i += 1) {
    if (remoteSegments[offset + i] !== patternSegments[i]) {
      return false;
    }
  }
  return true;
}

function pathsOverlap(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export const safeRepoRelativePathSchema = z
  .string()
  .refine(isValidRepoRelativePath, "Must be a clean repo-relative POSIX path without wildcards, '..', or '.git'");

export const safeSkillNameSchema = z
  .string()
  .refine(isValidSkillName, "Must be a single safe directory/file name without path separators or wildcards");

export const remotePatternSchema = z
  .string()
  .refine((value) => normalizeRemoteToSegments(value) !== null, "Must be a valid Git remote URL or repo slug");

export const skillDirRuleSchema = z
  .object({
    dir: safeRepoRelativePathSchema,
    keepSkills: z.array(safeSkillNameSchema).default([]),
    companionSymlinks: z.array(safeRepoRelativePathSchema).default([]),
  })
  .strict();

export const repoShieldRuleSchema = z
  .object({
    id: z.string().regex(RULE_ID_RE, "Rule ID must be a lowercase slug"),
    enabled: z.boolean().default(true),
    remotes: z.array(remotePatternSchema).min(1),
    skillDirs: z.array(skillDirRuleSchema).default([]),
    excludePaths: z.array(safeRepoRelativePathSchema).default([]),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.skillDirs.length === 0 && rule.excludePaths.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Rule must declare at least one skillDirs or excludePaths entry",
      });
      return;
    }

    // Check total compiled size first (O(N)) before structural overlap checks so huge
    // configs fail fast and never produce a sparse-checkout file exceeding MAX_SPARSE_FILE_BYTES.
    const compiledBytes = Buffer.byteLength(compileRuleToSparseSpec(rule).content, "utf8");
    if (compiledBytes > MAX_SPARSE_FILE_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Compiled sparse-checkout file (${compiledBytes} bytes) exceeds ${MAX_SPARSE_FILE_BYTES} bytes limit`,
      });
      return;
    }

    for (let i = 0; i < rule.skillDirs.length; i += 1) {
      const current = rule.skillDirs[i]!;
      for (let j = i + 1; j < rule.skillDirs.length; j += 1) {
        const other = rule.skillDirs[j]!;
        if (pathsOverlap(current.dir, other.dir)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["skillDirs", j, "dir"],
            message: `skillDirs entry "${other.dir}" overlaps with "${current.dir}"`,
          });
        }
      }

      for (let k = 0; k < current.companionSymlinks.length; k += 1) {
        const sym = current.companionSymlinks[k]!;
        if (rule.skillDirs.some((entry) => pathsOverlap(entry.dir, sym))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["skillDirs", i, "companionSymlinks", k],
            message: `companionSymlinks entry "${sym}" overlaps with a skillDirs entry`,
          });
        }
        // Reject overlapping companionSymlinks within the same skillDir or across skillDirs
        for (let m = k + 1; m < current.companionSymlinks.length; m += 1) {
          if (pathsOverlap(sym, current.companionSymlinks[m]!)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["skillDirs", i, "companionSymlinks", m],
              message: `companionSymlinks entry "${current.companionSymlinks[m]}" overlaps with "${sym}"`,
            });
          }
        }
        for (let j = i + 1; j < rule.skillDirs.length; j += 1) {
          const other = rule.skillDirs[j]!;
          for (let m = 0; m < other.companionSymlinks.length; m += 1) {
            if (pathsOverlap(sym, other.companionSymlinks[m]!)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["skillDirs", j, "companionSymlinks", m],
                message: `companionSymlinks entry "${other.companionSymlinks[m]}" conflicts with "${sym}"`,
              });
            }
          }
        }
      }
    }

    // O(N * depth) exact/ancestor overlap check across excludePaths
    const excludeSet = new Map<string, string>();
    for (let i = 0; i < rule.excludePaths.length; i += 1) {
      const excluded = rule.excludePaths[i]!;
      const lower = excluded.toLowerCase();
      if (excludeSet.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["excludePaths", i],
          message: `excludePaths entry "${excluded}" duplicates "${excludeSet.get(lower)}"`,
        });
      } else {
        excludeSet.set(lower, excluded);
      }
    }
    for (let i = 0; i < rule.excludePaths.length; i += 1) {
      const excluded = rule.excludePaths[i]!;
      const lower = excluded.toLowerCase();
      let slash = lower.indexOf("/");
      while (slash !== -1) {
        const ancestor = lower.slice(0, slash);
        const existing = excludeSet.get(ancestor);
        if (existing !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["excludePaths", i],
            message: `excludePaths entry "${excluded}" overlaps with "${existing}"`,
          });
          break;
        }
        slash = lower.indexOf("/", slash + 1);
      }
      for (const sd of rule.skillDirs) {
        if (pathsOverlap(sd.dir, excluded)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["excludePaths", i],
            message: `excludePaths entry "${excluded}" overlaps with skillDirs entry "${sd.dir}"`,
          });
        }
        if (sd.companionSymlinks.some((sym) => pathsOverlap(sym, excluded))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["excludePaths", i],
            message: `excludePaths entry "${excluded}" overlaps with companionSymlinks of "${sd.dir}"`,
          });
        }
      }
    }
  });

export type SkillDirRule = z.infer<typeof skillDirRuleSchema>;
export type RepoShieldRule = z.infer<typeof repoShieldRuleSchema>;

export const DEFAULT_SHIELD_RULES: readonly RepoShieldRule[] = [
  {
    id: "sandstorm",
    enabled: true,
    remotes: ["sandstorm"],
    skillDirs: [
      {
        dir: ".agents/skills",
        keepSkills: [...DEFAULT_SANDSTORM_KEEP_SKILLS],
        companionSymlinks: [".claude/skills"],
      },
      {
        dir: "web/.agents/skills",
        keepSkills: [],
        companionSymlinks: ["web/.claude/skills"],
      },
    ],
    excludePaths: [
      ".agents/commands",
      ".claude/agents/sandstorm-code-reviewer.md",
      ".claude/commands",
      "AGENTS.md",
      "CLAUDE.md",
      "web/AGENTS.md",
      "web/CLAUDE.md",
    ],
  },
];

function cloneDefaultRules(): RepoShieldRule[] {
  return DEFAULT_SHIELD_RULES.map((rule) => ({
    ...rule,
    remotes: [...rule.remotes],
    skillDirs: rule.skillDirs.map((sd) => ({
      dir: sd.dir,
      keepSkills: [...sd.keepSkills],
      companionSymlinks: [...sd.companionSymlinks],
    })),
    excludePaths: [...rule.excludePaths],
  }));
}

export const repoSkillShieldSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    rules: z.array(repoShieldRuleSchema).default(() => cloneDefaultRules()),
  })
  .strict()
  .superRefine((settings, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < settings.rules.length; i += 1) {
      const id = settings.rules[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rules", i, "id"],
          message: `Duplicate rule ID "${id}"`,
        });
      }
      seen.add(id);
    }
  });

export type RepoSkillShieldConfig = z.infer<typeof repoSkillShieldSettingsSchema>;

export const REPO_SKILL_SHIELD_DEFAULTS: RepoSkillShieldConfig =
  repoSkillShieldSettingsSchema.parse({});

export const repoSkillShieldSettingsDefinition = defineSettings({
  id: "repo-skill-shield",
  scope: "host",
  version: 1,
  schema: repoSkillShieldSettingsSchema,
});

/**
 * First matching enabled rule wins, preserving explicit rule priority order.
 */
export function selectMatchingRule(
  config: RepoSkillShieldConfig,
  remoteUrls: readonly string[],
): RepoShieldRule | null {
  if (!config.enabled || remoteUrls.length === 0) return null;
  for (const rule of config.rules) {
    if (!rule.enabled) continue;
    for (const pattern of rule.remotes) {
      if (remoteUrls.some((remote) => matchesRemotePattern(remote, pattern))) {
        return rule;
      }
    }
  }
  return null;
}

export interface CompiledSparseSpec {
  readonly sha256: string;
  readonly bodyLines: readonly string[];
  readonly content: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sortUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function compileRuleToSparseSpec(rule: RepoShieldRule): CompiledSparseSpec {
  const bodyLines: string[] = ["/*"];
  const seenExclusions = new Set<string>();
  const pushExclusion = (line: string) => {
    if (seenExclusions.has(line)) return;
    seenExclusions.add(line);
    bodyLines.push(line);
  };

  const sortedSkillDirs = [...rule.skillDirs].sort((a, b) =>
    a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0,
  );
  for (const sd of sortedSkillDirs) {
    const keepSkills = sortUnique(sd.keepSkills);
    if (keepSkills.length === 0) {
      pushExclusion(`!/${sd.dir}`);
      for (const sym of sortUnique(sd.companionSymlinks)) {
        pushExclusion(`!/${sym}`);
      }
    } else {
      pushExclusion(`!/${sd.dir}/*`);
      for (const skill of keepSkills) {
        bodyLines.push(`/${sd.dir}/${skill}`);
        bodyLines.push(`/${sd.dir}/${skill}/`);
      }
    }
  }

  for (const excluded of sortUnique(rule.excludePaths)) {
    pushExclusion(`!/${excluded}`);
  }

  const bodyText = `${bodyLines.join("\n")}\n`;
  const sha256 = sha256Hex(bodyText);
  const content = `${MANAGED_HEADER_PREFIX}${sha256}\n${bodyText}`;
  return { sha256, bodyLines, content };
}

export type SparseCheckoutOwnership =
  | { readonly kind: "absent" }
  | { readonly kind: "managed"; readonly sha256: string; readonly bodyLines: readonly string[] }
  | { readonly kind: "unmanaged" };

export function inspectSparseCheckoutContent(content: string | null): SparseCheckoutOwnership {
  if (content === null) return { kind: "absent" };
  const firstNewline = content.indexOf("\n");
  if (firstNewline === -1) return { kind: "unmanaged" };
  const headerLine = content.slice(0, firstNewline);
  const match = MANAGED_HEADER_RE.exec(headerLine);
  if (!match) return { kind: "unmanaged" };

  const expectedHash = match[1]!;
  const bodyText = content.slice(firstNewline + 1);
  if (!bodyText || sha256Hex(bodyText) !== expectedHash) {
    return { kind: "unmanaged" };
  }

  const bodyLines = bodyText.split("\n").filter((line) => line.length > 0);
  return { kind: "managed", sha256: expectedHash, bodyLines };
}

function normalizePosixRelPath(relPath: string): string {
  // Git status / ls-files always report POSIX '/' separators; backslashes are
  // literal filename characters on POSIX and must never be rewritten into '/'.
  return relPath.replace(/^\/+|\/+$/g, "");
}

function pathMatchesExactOrDescendant(path: string, target: string): boolean {
  return path === target || path.startsWith(`${target}/`);
}

/**
 * Returns true if any exclusion pattern in `bodyLines` targets a descendant
 * strictly underneath `relDir`, meaning Git could prune `relDir` if no other
 * tracked files survive inside it.
 */
export function hasExcludedDescendant(
  relDir: string,
  bodyLines: readonly string[],
  ignoreCase: boolean,
): boolean {
  const normalized = normalizePosixRelPath(relDir);
  if (!normalized) return false;
  const prefix = `${ignoreCase ? normalized.toLowerCase() : normalized}/`;

  for (const rawLine of bodyLines) {
    const line = rawLine.trim();
    if (!line.startsWith("!/")) continue;
    const rawTarget = line.endsWith("/*") ? line.slice(2, -2) : line.slice(2).replace(/\/+$/, "");
    if (!rawTarget) continue;
    const target = ignoreCase ? rawTarget.toLowerCase() : rawTarget;
    if (target.startsWith(prefix) || (line.endsWith("/*") && `${target}/` === prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates a repo-relative path against managed sparse-checkout body lines
 * generated by `compileRuleToSparseSpec`. Returns true when the path is hidden.
 */
export function isPathExcludedByManagedBody(
  relPath: string,
  bodyLines: readonly string[],
  ignoreCase: boolean,
): boolean {
  const normalized = normalizePosixRelPath(relPath);
  if (!normalized) return false;
  const candidate = ignoreCase ? normalized.toLowerCase() : normalized;

  let excluded = false;
  for (const rawLine of bodyLines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "/*") {
      excluded = false;
      continue;
    }

    const isNegated = line.startsWith("!");
    const pattern = isNegated ? line.slice(1) : line;
    if (!pattern.startsWith("/")) continue;

    if (pattern.endsWith("/*")) {
      const dir = pattern.slice(1, -2);
      const target = ignoreCase ? dir.toLowerCase() : dir;
      if (candidate.startsWith(`${target}/`)) {
        excluded = isNegated;
      }
      continue;
    }

    const trimmed = pattern.slice(1).replace(/\/+$/, "");
    if (!trimmed) continue;
    const target = ignoreCase ? trimmed.toLowerCase() : trimmed;
    if (pathMatchesExactOrDescendant(candidate, target)) {
      excluded = isNegated;
    }
  }

  return excluded;
}

/**
 * Strips credentials and query strings before logging a Git remote URL.
 */
export function sanitizeRemoteForLog(raw: string): string {
  const segments = normalizeRemoteToSegments(raw);
  return segments ? segments.join("/") : "<redacted>";
}
