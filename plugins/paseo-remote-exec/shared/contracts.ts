import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const REMOTE_EXEC_PLUGIN_ID = "paseo-remote-exec";
export const REMOTE_HOSTS_SCREEN_ID = "remote-hosts";

// Hard safety & memory bounds
export const MAX_COMMAND_CHARS = 65_536;
export const MAX_ENV_KEYS = 64;
export const MAX_ENV_VALUE_CHARS = 16_384;
export const MAX_PATCH_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_PATCH_COMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_UNTRACKED_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UNTRACKED_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAX_JOB_LOG_BYTES = 10 * 1024 * 1024;
export const MAX_TERMINAL_LOG_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_REMOTE_CACHE_BYTES = 500_000_000_000;
export const MAX_QUEUED_JOBS = 100;
export const MAX_HISTORY_JOBS = 100;
export const PROBE_CACHE_TTL_MS = 5 * 60 * 1_000;
export const PROBE_TIMEOUT_MS = 8_000;
export const IDLE_PRUNE_MIN_INTERVAL_MS = 5 * 60 * 1_000;
export const DEVCLOUD_DEFAULT_PORT = 36_000;
export const DEVCLOUD_AUTO_REMOTE_CACHE_DIR = "@devcloud-auto";

const DANGEROUS_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "IFS",
  "GIT_EXEC_PATH",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
]);

const DANGEROUS_ENV_PREFIXES = [
  "_PASEO_RE_",
  "LD_",
  "DYLD_",
  "GIT_CONFIG",
  "GIT_SSH",
  "SSH_",
];

export function isSafeEnvKey(key: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) return false;
  if (DANGEROUS_ENV_EXACT.has(key)) return false;
  for (const prefix of DANGEROUS_ENV_PREFIXES) {
    if (key.startsWith(prefix)) return false;
  }
  return true;
}

export function isSafeEnvValue(value: string): boolean {
  return value.length <= MAX_ENV_VALUE_CHARS && !value.includes("\0");
}

export function isSafeSshTarget(target: string): boolean {
  if (!target || target.length > 255) return false;
  if (target.startsWith("-")) return false;
  return /^[A-Za-z0-9._@:+-]+$/.test(target);
}

export function isSafeSshUser(user: string): boolean {
  if (!user || user.length > 64) return false;
  if (user.startsWith("-")) return false;
  return /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/.test(user);
}

export function extractSshHostname(sshTarget: string): string {
  const atIdx = sshTarget.lastIndexOf("@");
  const rawHost = atIdx >= 0 ? sshTarget.slice(atIdx + 1) : sshTarget;
  return rawHost.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

export function isDevCloudTarget(sshTarget: string): boolean {
  const host = extractSshHostname(sshTarget);
  return host.length > ".devcloud.woa.com".length && host.endsWith(".devcloud.woa.com");
}

export function isSafePathInput(p: string): boolean {
  if (!p || p.length > 512) return false;
  if (p.startsWith("-")) return false;
  return !/[\0\r\n]/.test(p);
}

export function hasDotDotSegment(p: string): boolean {
  return p.split("/").some((seg) => seg === "..");
}

export function isSafeAbsoluteOrHomePath(p: string): boolean {
  if (!isSafePathInput(p)) return false;
  if (!p.startsWith("/") && !p.startsWith("~/")) return false;
  if (hasDotDotSegment(p)) return false;
  return true;
}

function normalizePosixPath(p: string): string {
  const isAbs = p.startsWith("/");
  const segments = p.split("/");
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!isAbs) {
        out.push("..");
      }
    } else {
      out.push(seg);
    }
  }
  const joined = out.join("/");
  if (isAbs) return `/${joined}`;
  return joined || ".";
}

export function isSafeRemoteCacheDir(p: string): boolean {
  if (!isSafeAbsoluteOrHomePath(p)) return false;
  if (p.startsWith("/")) {
    const norm = normalizePosixPath(p);
    return norm !== "/" && norm.length > 1;
  }
  // Starts with "~/"
  const rest = p.slice(2);
  if (!rest) return false;
  const normRest = normalizePosixPath(rest);
  return normRest !== "." && normRest !== "/" && !normRest.startsWith("..");
}

export function isSafeRemotePathEntry(p: string): boolean {
  if (!isSafeAbsoluteOrHomePath(p)) return false;
  return !p.includes(":");
}

export function isSafeRemoteCwd(p: string): boolean {
  if (!isSafePathInput(p)) return false;
  if (!p.startsWith("/")) return false;
  return !hasDotDotSegment(p);
}

export function normalizeRemoteCwd(p: string): string {
  return normalizePosixPath(p);
}

export function isSafeToolchainCommand(cmd: string): boolean {
  if (!cmd || cmd.length > 256) return false;
  if (cmd.startsWith("-")) return false;
  return !/[\0\r\n\t ]/.test(cmd);
}

export function isSafeNoControl(value: string): boolean {
  if (!value || value.length > 128) return false;
  return !/[\0\r\n]/.test(value);
}

export function isSafeCloneUrl(url: string): boolean {
  if (!url || url.length > 2048) return false;
  if (url.startsWith("-")) return false;
  return !/[\0\r\n]/.test(url);
}

/**
 * Validate a Git ref / commit-ish input against option injection and malformed characters.
 */
export function isSafeGitRefInput(ref: string): boolean {
  if (!ref || ref.length > 256) return false;
  if (ref.startsWith("-")) return false;
  if (/[\x00-\x1f\x7f ~^:?*\[\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".") || ref.endsWith("/")) {
    return false;
  }
  if (ref.startsWith("/") || ref.includes("//")) return false;
  return true;
}

/**
 * Strip embedded userinfo credentials from HTTP/HTTPS/SSH/Git URLs before persisting or logging.
 * Preserves SCP-style SSH URLs (e.g. `git@github.com:org/repo.git`).
 */
export function sanitizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
      }
      return parsed.toString();
    } catch {
      return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/, "$1");
    }
  }
  return trimmed;
}

export function deriveRepoName(remoteUrl: string): string {
  const clean = sanitizeRemoteUrl(remoteUrl).replace(/\/+$/, "");
  const last = clean.split(/[/:]/).filter(Boolean).pop() ?? "repo";
  return last.replace(/\.git$/i, "") || "repo";
}

/**
 * Extract the 7-char short commit hash from any official Go module pseudo-version
 * (`vX.0.0-YYYYMMDDHHMMSS-12hex`, `vX.Y.Z-0.YYYYMMDDHHMMSS-12hex`, or
 * `vX.Y.Z-pre.0.YYYYMMDDHHMMSS-12hex`), or null when not a pseudo-version.
 */
export function extractGoPseudoVersionShortHash(rawVersion: string): string | null {
  const m = /\bv?(?:\d+\.0\.0-|\d+\.\d+\.\d+-(?:[A-Za-z0-9.-]+\.)?0\.)\d{14}-([0-9a-f]{12})\b/.exec(
    rawVersion,
  );
  return m?.[1] ? m[1].slice(0, 7) : null;
}

/**
 * Extract the 7-char short commit hash from a `go version -m` `(devel)` fallback
 * marker (`<module> rev-<hex>`), or null when not present.
 */
export function extractDevelRevShortHash(rawVersion: string): string | null {
  const m = /\brev-([0-9a-f]{7,12})\b/.exec(rawVersion);
  return m?.[1] ? m[1].slice(0, 7) : null;
}

// ---------- Zod Schemas ----------

export const safeEnvKeySchema = z.string().refine(isSafeEnvKey, {
  message: "Unsafe or invalid environment variable name",
});

export const safeEnvMapSchema = z
  .record(
    safeEnvKeySchema,
    z.string().refine(isSafeEnvValue, {
      message: `Environment value must be <= ${MAX_ENV_VALUE_CHARS} chars with no NUL bytes`,
    }),
  )
  .refine((m) => Object.keys(m).length <= MAX_ENV_KEYS, {
    message: `At most ${MAX_ENV_KEYS} environment variables are allowed`,
  });

export const gitUrlRewriteSchema = z.object({
  prefix: z.string().min(1).max(512).refine((s) => !/[\0\r\n]/.test(s)),
  replacement: z
    .string()
    .min(1)
    .max(512)
    .refine((s) => !s.startsWith("-") && !/[\0\r\n]/.test(s), {
      message: "Replacement URL cannot start with '-' or contain control characters",
    }),
});

export const toolchainSpecSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/),
  command: z.string().refine(isSafeToolchainCommand, {
    message: "Invalid toolchain command",
  }),
  args: z
    .array(z.string().refine(isSafeNoControl, { message: "Invalid toolchain arg" }))
    .max(8)
    .default(["--version"]),
});
export type ToolchainSpec = z.infer<typeof toolchainSpecSchema>;

export const hostPresetSchema = z.enum(["ssh", "devcloud"]);
export type HostPreset = z.infer<typeof hostPresetSchema>;

export const hostConfigSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    sshTarget: z.string().refine(isSafeSshTarget, {
      message: "Invalid sshTarget (must not start with '-' or contain whitespace/metacharacters)",
    }),
    preset: hostPresetSchema.optional(),
    user: z
      .string()
      .refine(isSafeSshUser, {
        message: "Invalid SSH user (must be a safe POSIX username)",
      })
      .optional(),
    port: z.number().int().min(1).max(65535).optional(),
    identityFile: z.string().refine(isSafePathInput, { message: "Invalid identityFile" }).optional(),
    forwardAgent: z.boolean().default(false),
    remoteCacheDir: z
      .string()
      .refine(isSafeRemoteCacheDir, {
        message: "remoteCacheDir must be a safe absolute or ~/ path (not '/', '~', or '..')",
      })
      .optional(),
    extraPath: z
      .array(z.string().refine(isSafeRemotePathEntry, { message: "Invalid extraPath entry" }))
      .max(16)
      .optional(),
    maxConcurrency: z.number().int().min(1).max(16).optional(),
    maxRepoConcurrency: z.number().int().min(1).max(8).optional(),
    defaultTimeoutSeconds: z.number().int().min(10).max(14400).optional(),
    maxTimeoutSeconds: z.number().int().min(10).max(14400).optional(),
    allowedCwdRoots: z
      .array(z.string().refine(isSafeAbsoluteOrHomePath, { message: "Invalid allowedCwdRoots entry" }))
      .max(32)
      .optional(),
    gitUrlRewrites: z.array(gitUrlRewriteSchema).max(32).optional(),
    extraToolchains: z.array(toolchainSpecSchema).max(16).optional(),
    env: safeEnvMapSchema.optional(),
  })
  .superRefine((host, ctx) => {
    if (host.user !== undefined && host.sshTarget.includes("@")) {
      ctx.addIssue({
        code: "custom",
        path: ["user"],
        message: "Specify either host.user or user@host in sshTarget, not both",
      });
    }
    if (
      host.defaultTimeoutSeconds !== undefined &&
      host.maxTimeoutSeconds !== undefined &&
      host.defaultTimeoutSeconds > host.maxTimeoutSeconds
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultTimeoutSeconds"],
        message: "defaultTimeoutSeconds cannot exceed maxTimeoutSeconds",
      });
    }
  });
export type HostConfig = z.infer<typeof hostConfigSchema>;

export function isDevCloudHost(host: Pick<HostConfig, "preset" | "sshTarget">): boolean {
  if (host.preset === "devcloud") return true;
  if (host.preset === "ssh") return false;
  return isDevCloudTarget(host.sshTarget);
}

export const remoteExecSettingsSchema = z
  .object({
    hosts: z.array(hostConfigSchema).max(64).default([]),
    defaultMaxConcurrency: z.number().int().min(1).max(16).default(2),
    defaultMaxRepoConcurrency: z.number().int().min(1).max(8).default(2),
    defaultTimeoutSeconds: z.number().int().min(10).max(14400).default(600),
    maxTimeoutSeconds: z.number().int().min(10).max(14400).default(3600),
    maxRepoCacheRepos: z.number().int().min(1).max(64).default(8),
    maxCacheBytes: z.number().int().min(100_000_000).max(MAX_REMOTE_CACHE_BYTES).default(10_000_000_000),
    gitUrlRewrites: z.array(gitUrlRewriteSchema).max(32).default([]),
    extraToolchains: z.array(toolchainSpecSchema).max(16).default([]),
    env: safeEnvMapSchema.default({}),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.hosts.length; i++) {
      const name = val.hosts[i]!.name;
      if (seen.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["hosts", i, "name"],
          message: `Duplicate host name: ${name}`,
        });
      }
      seen.add(name);
    }
    if (val.defaultTimeoutSeconds > val.maxTimeoutSeconds) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultTimeoutSeconds"],
        message: "defaultTimeoutSeconds cannot exceed maxTimeoutSeconds",
      });
    }
  });
export type RemoteExecSettings = z.infer<typeof remoteExecSettingsSchema>;

/**
 * Migrate legacy v1 (Relay) settings cleanly into JSON-safe v2 (SSH) settings.
 * Explicitly omits undefined keys so Paseo's PluginSettingsStore `z.json().parse()` always succeeds.
 */
export function migrateRemoteExecSettings(
  raw: unknown,
  _fromVersion: number,
): Record<string, unknown> {
  const input =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const out: Record<string, unknown> = { hosts: [] };

  const clampInt = (v: unknown, min: number, max: number): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    const n = Math.trunc(v);
    return Math.min(max, Math.max(min, n));
  };

  const maxConc = clampInt(input.maxHostConcurrency ?? input.defaultMaxConcurrency, 1, 16);
  if (maxConc !== null) out.defaultMaxConcurrency = maxConc;

  const maxRepoConc = clampInt(input.maxRepoConcurrency ?? input.defaultMaxRepoConcurrency, 1, 8);
  if (maxRepoConc !== null) out.defaultMaxRepoConcurrency = maxRepoConc;

  const maxTimeout = clampInt(input.maxTimeoutSeconds, 10, 14400);
  if (maxTimeout !== null) out.maxTimeoutSeconds = maxTimeout;

  const defTimeout = clampInt(input.defaultTimeoutSeconds, 10, maxTimeout ?? 3600);
  if (defTimeout !== null) {
    out.defaultTimeoutSeconds = defTimeout;
  } else if (maxTimeout !== null && maxTimeout < 600) {
    out.defaultTimeoutSeconds = maxTimeout;
  }

  const maxRepos = clampInt(input.maxRepoCacheRepos, 1, 64);
  if (maxRepos !== null) out.maxRepoCacheRepos = maxRepos;

  const maxCache = clampInt(input.maxCacheBytes, 100_000_000, MAX_REMOTE_CACHE_BYTES);
  if (maxCache !== null) out.maxCacheBytes = maxCache;

  if (Array.isArray(input.gitUrlRewrites)) {
    const validRewrites: Array<{ prefix: string; replacement: string }> = [];
    for (const item of input.gitUrlRewrites) {
      const parsed = gitUrlRewriteSchema.safeParse(item);
      if (parsed.success && validRewrites.length < 32) {
        validRewrites.push(parsed.data);
      }
    }
    out.gitUrlRewrites = validRewrites;
  }

  if (Array.isArray(input.extraToolchains)) {
    const validToolchains: ToolchainSpec[] = [];
    for (const item of input.extraToolchains) {
      const parsed = toolchainSpecSchema.safeParse(item);
      if (parsed.success && validToolchains.length < 16) {
        validToolchains.push(parsed.data);
      }
    }
    out.extraToolchains = validToolchains;
  }

  if (input.env && typeof input.env === "object" && !Array.isArray(input.env)) {
    const cleanEnv: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(input.env as Record<string, unknown>)) {
      if (count >= MAX_ENV_KEYS) break;
      if (typeof v === "string" && isSafeEnvKey(k) && isSafeEnvValue(v)) {
        cleanEnv[k] = v;
        count += 1;
      }
    }
    out.env = cleanEnv;
  }

  return out;
}

export const remoteExecSettings = defineSettings({
  id: "remote-exec",
  scope: "host",
  version: 2,
  schema: remoteExecSettingsSchema,
  migrate: migrateRemoteExecSettings,
});

// ---------- Domain Types ----------

export type JobStatus =
  | "queued"
  | "syncing"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "canceled";

export function isTerminalJobStatus(status: JobStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "canceled"
  );
}

export interface JobOwner {
  agentId: string | null;
  agentTitle: string | null;
  workspaceId: string | null;
}

export interface MachineInfo {
  hostname: string;
  platform: string;
  arch: string;
  cpus: number;
  cpuUsedCores?: number | null;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  loadAvg: [number, number, number];
  diskFreeBytes: number | null;
}

export interface ToolchainInfo {
  name: string;
  version: string;
  path: string;
}

export type HostProbeStatus = "online" | "offline" | "auth_failed" | "timeout";
export type HostDisplayStatus = HostProbeStatus | "probing";

export interface HostProbeResult {
  status: HostProbeStatus;
  machine: MachineInfo | null;
  toolchains: ToolchainInfo[];
  probedAt: string;
  error: string | null;
}

export interface QuarantinedResource {
  hostName: string;
  resourceKey: string;
  slotId: number | null;
  jobId: string;
  remoteCacheDir: string;
  reason: string;
  quarantinedAt: string;
}

export interface RemoteJobSnapshot {
  jobId: string;
  hostName: string;
  sshTarget: string;
  name: string;
  command: string;
  syncMode: "git-patch" | "branch" | "none";
  repoKey: string | null;
  repoName: string | null;
  cwd: string | null;
  slotId: number | null;
  status: JobStatus;
  queuePosition: number | null;
  owner: JobOwner;
  notifyOnCompletion: boolean;
  waitMode: "short_wait" | "background";
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  logBytes: number;
  logTruncated: boolean;
  logEvicted: boolean;
}

export interface HostActiveJobSummary {
  jobId: string;
  name: string;
  command: string;
  syncMode: "git-patch" | "branch" | "none";
  cwd: string | null;
  status: JobStatus;
  queuePosition: number | null;
  repoName: string | null;
  slotId: number | null;
  owner: JobOwner;
  notifyOnCompletion: boolean;
  waitMode: "short_wait" | "background";
  enqueuedAt: string;
  startedAt: string | null;
}

export interface HostInventoryEntry {
  name: string;
  sshTarget: string;
  status: HostProbeStatus;
  probedAt: string;
  error: string | null;
  machine: MachineInfo | null;
  toolchains: ToolchainInfo[];
  capacity: {
    maxConcurrency: number;
    maxRepoConcurrency: number;
    runningCount: number;
    queuedCount: number;
  };
  activeJobs: HostActiveJobSummary[];
  quarantinedResources: QuarantinedResource[];
}

export interface DashboardHostEntry extends Omit<HostInventoryEntry, "status" | "probedAt"> {
  status: HostDisplayStatus;
  probedAt: string | null;
}

export interface RemoteDashboardSnapshot {
  updatedAt: string;
  runnerAvailable: boolean;
  settingsError: string | null;
  hosts: DashboardHostEntry[];
  activeJobs: RemoteJobSnapshot[];
  historyJobs: RemoteJobSnapshot[];
  quarantined: QuarantinedResource[];
}

export type ManagerErrorCode =
  | "runner_unavailable"
  | "invalid_settings"
  | "host_not_found"
  | "no_eligible_host"
  | "queue_full"
  | "repo_quarantined"
  | "cwd_quarantined"
  | "job_not_found"
  | "ambiguous_job_id"
  | "invalid_input";

// ---------- Client Dashboard RPC & Subscription Contracts ----------

const jobStatusSchema = z.enum([
  "queued",
  "syncing",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "canceled",
]);

const jobOwnerSchema = z.object({
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  workspaceId: z.string().nullable(),
});

const machineInfoSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  arch: z.string(),
  cpus: z.number(),
  cpuUsedCores: z.number().nullable().optional(),
  memoryTotalBytes: z.number(),
  memoryFreeBytes: z.number(),
  loadAvg: z.tuple([z.number(), z.number(), z.number()]),
  diskFreeBytes: z.number().nullable(),
});

const toolchainInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
  path: z.string(),
});

const quarantinedResourceSchema = z.object({
  hostName: z.string(),
  resourceKey: z.string(),
  slotId: z.number().int().nullable(),
  jobId: z.string(),
  remoteCacheDir: z.string(),
  reason: z.string(),
  quarantinedAt: z.string(),
});

const remoteJobSnapshotSchema: z.ZodType<RemoteJobSnapshot> = z.object({
  jobId: z.string(),
  hostName: z.string(),
  sshTarget: z.string(),
  name: z.string(),
  command: z.string(),
  syncMode: z.enum(["git-patch", "branch", "none"]),
  repoKey: z.string().nullable(),
  repoName: z.string().nullable(),
  cwd: z.string().nullable(),
  slotId: z.number().int().nullable(),
  status: jobStatusSchema,
  queuePosition: z.number().int().nullable(),
  owner: jobOwnerSchema,
  notifyOnCompletion: z.boolean(),
  waitMode: z.enum(["short_wait", "background"]),
  enqueuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  logBytes: z.number(),
  logTruncated: z.boolean(),
  logEvicted: z.boolean(),
});

const hostActiveJobSummarySchema: z.ZodType<HostActiveJobSummary> = z.object({
  jobId: z.string(),
  name: z.string(),
  command: z.string(),
  syncMode: z.enum(["git-patch", "branch", "none"]),
  cwd: z.string().nullable(),
  status: jobStatusSchema,
  queuePosition: z.number().int().nullable(),
  repoName: z.string().nullable(),
  slotId: z.number().int().nullable(),
  owner: jobOwnerSchema,
  notifyOnCompletion: z.boolean(),
  waitMode: z.enum(["short_wait", "background"]),
  enqueuedAt: z.string(),
  startedAt: z.string().nullable(),
});

const dashboardHostEntrySchema: z.ZodType<DashboardHostEntry> = z.object({
  name: z.string(),
  sshTarget: z.string(),
  status: z.enum(["online", "offline", "auth_failed", "timeout", "probing"]),
  probedAt: z.string().nullable(),
  error: z.string().nullable(),
  machine: machineInfoSchema.nullable(),
  toolchains: z.array(toolchainInfoSchema),
  capacity: z.object({
    maxConcurrency: z.number().int(),
    maxRepoConcurrency: z.number().int(),
    runningCount: z.number().int(),
    queuedCount: z.number().int(),
  }),
  activeJobs: z.array(hostActiveJobSummarySchema),
  quarantinedResources: z.array(quarantinedResourceSchema),
});

export const remoteDashboardSnapshotSchema: z.ZodType<RemoteDashboardSnapshot> = z.object({
  updatedAt: z.string(),
  runnerAvailable: z.boolean(),
  settingsError: z.string().nullable(),
  hosts: z.array(dashboardHostEntrySchema),
  activeJobs: z.array(remoteJobSnapshotSchema),
  historyJobs: z.array(remoteJobSnapshotSchema),
  quarantined: z.array(quarantinedResourceSchema),
});

const managerErrorCodeSchema = z.enum([
  "runner_unavailable",
  "invalid_settings",
  "host_not_found",
  "no_eligible_host",
  "queue_full",
  "repo_quarantined",
  "cwd_quarantined",
  "job_not_found",
  "ambiguous_job_id",
  "invalid_input",
]);

export const remoteExecSubscribe = defineSubscription({
  name: "remote-exec.subscribe",
  input: z.object({}),
  event: remoteDashboardSnapshotSchema,
});

export const remoteExecRefreshRpc = defineRpc({
  name: "remote-exec.refresh",
  input: z.object({}),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), snapshot: remoteDashboardSnapshotSchema }),
    z.object({ ok: z.literal(false), code: managerErrorCodeSchema, message: z.string() }),
  ]),
});

export const remoteExecKillRpc = defineRpc({
  name: "remote-exec.kill",
  input: z.object({ jobId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), job: remoteJobSnapshotSchema }),
    z.object({ ok: z.literal(false), code: managerErrorCodeSchema, message: z.string() }),
  ]),
});

export const remoteExecLogsRpc = defineRpc({
  name: "remote-exec.logs",
  input: z.object({
    jobId: z.string().min(1),
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(256).max(262_144).optional(),
    tail: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      job: remoteJobSnapshotSchema,
      content: z.string(),
      offset: z.number().int(),
      totalBytes: z.number().int(),
      truncated: z.boolean(),
      windowBytes: z.number().int().optional(),
    }),
    z.object({ ok: z.literal(false), code: managerErrorCodeSchema, message: z.string() }),
  ]),
});

export const remoteExecClearQuarantineRpc = defineRpc({
  name: "remote-exec.clear-quarantine",
  input: z.object({
    hostName: z.string().min(1).optional(),
    force: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      cleared: z.number().int(),
      remaining: z.number().int(),
      details: z.array(
        z.object({
          jobId: z.string(),
          hostName: z.string(),
          outcome: z.string(),
        }),
      ),
    }),
    z.object({ ok: z.literal(false), code: managerErrorCodeSchema, message: z.string() }),
  ]),
});
