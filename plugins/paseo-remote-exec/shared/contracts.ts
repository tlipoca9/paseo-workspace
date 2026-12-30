import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const REMOTE_EXEC_PLUGIN_ID = "paseo-remote-exec";
export const REMOTE_EXEC_PLUGIN_VERSION = "0.1.0";
export const REMOTE_EXEC_PROTOCOL_VERSION = 1;
export const SUPERVISOR_PROTOCOL_VERSION = 1;

export const MAX_PATCH_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_PATCH_CHUNKS = 4;
export const MAX_PATCH_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_PATCH_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_UNTRACKED_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_JOB_LOG_BYTES = 10 * 1024 * 1024;
export const MAX_QUEUED_JOBS = 64;
export const MAX_HISTORY_JOBS = 100;
export const MAX_SUBMIT_RECEIPTS = 500;
export const SUBMIT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TERMINAL_LOG_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_PATCH_CACHE_BYTES = 256 * 1024 * 1024;
export const UNPINNED_PATCH_TTL_MS = 60 * 60 * 1000;
export const STAGING_UPLOAD_TTL_MS = 5 * 60 * 1000;
export const MAX_STAGING_UPLOADS = 8;

export const JobIdSchema = z.string().regex(/^[a-z0-9_-]{8,64}$/);
export const SubmitIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/);
export const UploadIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/);
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
export const ObjectFormatSchema = z.enum(["sha1", "sha256"]);

export const RunnerErrorCodeSchema = z.enum([
  "runner_unavailable",
  "invalid_settings",
  "queue_full",
  "patch_missing",
  "patch_expired",
  "patch_too_large",
  "patch_corrupted",
  "patch_cache_full",
  "chunk_out_of_order",
  "idempotency_conflict",
  "submit_fenced",
  "cwd_not_allowed",
  "cwd_not_found",
  "cwd_quarantined",
  "job_not_found",
  "base_commit_not_found",
  "patch_apply_failed",
  "invalid_input",
]);
export type RunnerErrorCode = z.infer<typeof RunnerErrorCodeSchema>;

export const JobStatusSchema = z.enum([
  "queued",
  "starting",
  "syncing",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "canceled",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export function isTerminalJobStatus(status: JobStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "canceled"
  );
}

export const JobOwnerSchema = z.object({
  clientServerId: z.string().max(128).nullable(),
  clientLabel: z.string().max(256).nullable(),
  agentId: z.string().max(128).nullable(),
  agentTitle: z.string().max(256).nullable(),
  workspaceId: z.string().max(128).nullable(),
  workspaceTitle: z.string().max(256).nullable(),
});
export type JobOwner = z.infer<typeof JobOwnerSchema>;

export const RemoteJobSnapshotSchema = z.object({
  jobId: JobIdSchema,
  submitId: SubmitIdSchema,
  name: z.string().max(256),
  command: z.string().max(16_384),
  syncMode: z.enum(["git-patch", "branch", "none"]),
  repoKey: z.string().max(64).nullable(),
  repoName: z.string().max(256).nullable(),
  cwd: z.string().max(4096).nullable(),
  slotId: z.number().int().min(0).nullable(),
  status: JobStatusSchema,
  queuePosition: z.number().int().min(1).nullable(),
  owner: JobOwnerSchema,
  enqueuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().min(0),
  exitCode: z.number().int().nullable(),
  signal: z.string().max(64).nullable(),
  error: z.string().max(2048).nullable(),
  logBytes: z.number().int().min(0),
  logTruncated: z.boolean(),
  logEvicted: z.boolean(),
});
export type RemoteJobSnapshot = z.infer<typeof RemoteJobSnapshotSchema>;

export const ToolchainInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
  path: z.string(),
});
export type ToolchainInfo = z.infer<typeof ToolchainInfoSchema>;

export const CachedRepoInfoSchema = z.object({
  repoKey: z.string(),
  repoName: z.string(),
  objectFormat: ObjectFormatSchema,
  remoteUrlSanitized: z.string(),
  lastFetchedAt: z.string().nullable(),
  worktreeSlots: z.number().int().min(0),
});
export type CachedRepoInfo = z.infer<typeof CachedRepoInfoSchema>;

export const QuarantineInfoSchema = z.object({
  resourceKey: z.string(),
  slotId: z.number().int().min(0).nullable(),
  path: z.string(),
  jobId: z.string(),
  quarantinedAt: z.string(),
});
export type QuarantineInfo = z.infer<typeof QuarantineInfoSchema>;

export const RunnerInfoSchema = z.object({
  protocolVersion: z.number().int().min(1),
  pluginVersion: z.string(),
  runnerStatus: z.enum(["ready", "unavailable"]),
  settingsStatus: z.enum(["ready", "invalid"]),
  settingsError: z.string().nullable(),
  machine: z.object({
    hostname: z.string(),
    platform: z.string(),
    arch: z.string(),
    normalizedArch: z.string(),
    release: z.string(),
    uptimeSec: z.number().int().min(0),
  }),
  cpu: z.object({
    cores: z.number().int().min(1),
    model: z.string(),
    loadAvg1m: z.number(),
    loadAvg5m: z.number(),
    loadAvg15m: z.number(),
  }),
  memory: z.object({
    totalBytes: z.number().int().min(0),
    availableBytes: z.number().int().min(0),
    freeBytes: z.number().int().min(0),
    usedPct: z.number().min(0).max(100),
  }),
  disk: z
    .object({
      path: z.string(),
      totalBytes: z.number().int().min(0),
      availableBytes: z.number().int().min(0),
    })
    .nullable(),
  toolchains: z.array(ToolchainInfoSchema),
  toolchainsProbedAt: z.string().nullable(),
  toolchainsProbing: z.boolean(),
  limits: z.object({
    maxHostConcurrency: z.number().int().min(1),
    maxRepoConcurrency: z.number().int().min(1),
    runningCount: z.number().int().min(0),
    queuedCount: z.number().int().min(0),
  }),
  occupancy: z.object({
    running: z.array(RemoteJobSnapshotSchema),
    queued: z.array(RemoteJobSnapshotSchema),
  }),
  cachedRepos: z.array(CachedRepoInfoSchema),
  quarantinedResources: z.array(QuarantineInfoSchema),
});
export type RunnerInfo = z.infer<typeof RunnerInfoSchema>;

export const remoteExecSettingsSchema = z.object({
  maxHostConcurrency: z.number().int().min(1).max(32).default(2),
  maxRepoConcurrency: z.number().int().min(1).max(8).default(1),
  maxRepoCacheRepos: z.number().int().min(1).max(100).default(20),
  maxCacheBytes: z
    .number()
    .int()
    .min(256 * 1024 * 1024)
    .default(4 * 1024 * 1024 * 1024),
  defaultTimeoutSeconds: z.number().int().min(10).max(7200).default(900),
  maxTimeoutSeconds: z.number().int().min(10).max(14400).default(3600),
  gitUrlRewrites: z
    .array(z.object({ prefix: z.string().min(1), replacement: z.string() }))
    .default([]),
  extraToolchains: z
    .array(
      z.object({
        name: z.string().min(1).max(64),
        command: z.string().min(1).max(128),
        args: z.array(z.string().max(128)).max(8).default(["--version"]),
      }),
    )
    .default([]),
  env: z.record(z.string(), z.string()).default({}),
  allowedCwdRoots: z.array(z.string().min(1)).default([]),
});
export type RemoteExecSettings = z.infer<typeof remoteExecSettingsSchema>;

export const remoteExecSettings = defineSettings({
  id: "remote-exec",
  scope: "host",
  version: 1,
  schema: remoteExecSettingsSchema,
});

function rpcResultSchema<T extends z.ZodRawShape>(shape: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), ...shape }),
    z.object({ ok: z.literal(false), code: RunnerErrorCodeSchema, message: z.string() }),
  ]);
}

export const EnvMapSchema = z
  .record(z.string().min(1).max(128), z.string().max(4096))
  .refine((value) => Object.keys(value).length <= 64, "At most 64 environment variables allowed");

export const JobSyncSpecSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("git-patch"),
    remoteUrl: z.string().min(1).max(2048),
    repoName: z.string().min(1).max(256),
    objectFormat: ObjectFormatSchema,
    baseSha: CommitShaSchema,
    fetchRef: z.string().min(1).max(256).nullable().optional(),
    subdir: z.string().max(1024).optional(),
    patchSha256: Sha256Schema.nullable().optional(),
  }),
  z.object({
    mode: z.literal("branch"),
    remoteUrl: z.string().min(1).max(2048),
    repoName: z.string().min(1).max(256),
    objectFormat: ObjectFormatSchema.optional(),
    ref: z.string().min(1).max(256),
    subdir: z.string().max(1024).optional(),
  }),
  z.object({
    mode: z.literal("none"),
    cwd: z.string().min(1).max(4096),
  }),
]);
export type JobSyncSpec = z.infer<typeof JobSyncSpecSchema>;

export const runnerInfoRpc = defineRpc({
  name: "runner.info",
  input: z.object({ refreshToolchains: z.boolean().optional() }),
  output: rpcResultSchema({ info: RunnerInfoSchema }),
});

export const patchHasRpc = defineRpc({
  name: "patch.has",
  input: z.object({ sha256: Sha256Schema }),
  output: rpcResultSchema({ exists: z.boolean(), bytes: z.number().int().min(0).optional() }),
});

export const patchUploadChunkRpc = defineRpc({
  name: "patch.upload-chunk",
  input: z.instanceof(Uint8Array),
  output: rpcResultSchema({
    sha256: Sha256Schema,
    receivedChunks: z.number().int().min(1),
    totalChunks: z.number().int().min(1),
    complete: z.boolean(),
    bytes: z.number().int().min(0),
  }),
});

export const jobSubmitRpc = defineRpc({
  name: "job.submit",
  input: z.object({
    submitId: SubmitIdSchema,
    name: z.string().min(1).max(256),
    command: z.string().min(1).max(16_384),
    sync: JobSyncSpecSchema,
    env: EnvMapSchema.optional(),
    timeoutSeconds: z.number().int().min(1).max(14400).optional(),
    owner: JobOwnerSchema,
  }),
  output: rpcResultSchema({ job: RemoteJobSnapshotSchema }),
});

export const jobFenceRpc = defineRpc({
  name: "job.fence",
  input: z.object({ submitId: SubmitIdSchema }),
  output: rpcResultSchema({
    fenced: z.boolean(),
    job: RemoteJobSnapshotSchema.nullable(),
  }),
});

export const jobStatusRpc = defineRpc({
  name: "job.status",
  input: z.object({
    jobId: JobIdSchema.optional(),
    submitId: SubmitIdSchema.optional(),
    includeRecent: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  output: rpcResultSchema({ jobs: z.array(RemoteJobSnapshotSchema) }),
});

export const jobLogsRpc = defineRpc({
  name: "job.logs",
  input: z.object({
    jobId: JobIdSchema,
    tail: z.boolean().optional(),
    maxBytes: z.number().int().min(256).max(51200).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  output: rpcResultSchema({
    job: RemoteJobSnapshotSchema,
    content: z.string(),
    offset: z.number().int().min(0),
    totalBytes: z.number().int().min(0),
    truncated: z.boolean(),
  }),
});

export const jobKillRpc = defineRpc({
  name: "job.kill",
  input: z.object({ jobId: JobIdSchema }),
  output: rpcResultSchema({ job: RemoteJobSnapshotSchema }),
});

export const runnerClearQuarantineRpc = defineRpc({
  name: "runner.clear-quarantine",
  input: z.object({ resourceKey: z.string().min(1).max(4096).optional() }),
  output: rpcResultSchema({
    cleared: z.number().int().min(0),
    remaining: z.number().int().min(0),
  }),
});

export const JobWatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), jobs: z.array(RemoteJobSnapshotSchema) }),
  z.object({ type: z.literal("job.updated"), job: RemoteJobSnapshotSchema }),
]);
export type JobWatchEvent = z.infer<typeof JobWatchEventSchema>;

export const jobWatchSubscription = defineSubscription({
  name: "job.watch",
  input: z.object({ jobIds: z.array(JobIdSchema).max(100).optional() }),
  event: JobWatchEventSchema,
});

export const PatchChunkHeaderSchema = z.object({
  uploadId: UploadIdSchema,
  sha256: Sha256Schema,
  index: z.number().int().min(0).max(MAX_PATCH_CHUNKS - 1),
  total: z.number().int().min(1).max(MAX_PATCH_CHUNKS),
});
export type PatchChunkHeader = z.infer<typeof PatchChunkHeaderSchema>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function encodePatchChunk(header: PatchChunkHeader, chunk: Uint8Array): Uint8Array {
  const validated = PatchChunkHeaderSchema.parse(header);
  if (validated.index >= validated.total) {
    throw new Error("Chunk index must be less than total");
  }
  if (chunk.byteLength > MAX_PATCH_CHUNK_BYTES) {
    throw new Error(`Chunk exceeds ${MAX_PATCH_CHUNK_BYTES} bytes`);
  }
  const headerBytes = textEncoder.encode(JSON.stringify(validated));
  if (headerBytes.byteLength > 0xffff) {
    throw new Error("Patch chunk header exceeds u16 length");
  }
  const out = new Uint8Array(2 + headerBytes.byteLength + chunk.byteLength);
  out[0] = (headerBytes.byteLength >>> 8) & 0xff;
  out[1] = headerBytes.byteLength & 0xff;
  out.set(headerBytes, 2);
  out.set(chunk, 2 + headerBytes.byteLength);
  return out;
}

export function decodePatchChunk(frame: Uint8Array):
  | { ok: true; header: PatchChunkHeader; chunk: Uint8Array }
  | { ok: false; code: RunnerErrorCode; message: string } {
  if (frame.byteLength < 2) {
    return { ok: false, code: "invalid_input", message: "Patch chunk frame is truncated" };
  }
  const headerLen = (frame[0]! << 8) | frame[1]!;
  if (headerLen === 0 || 2 + headerLen > frame.byteLength) {
    return { ok: false, code: "invalid_input", message: "Invalid patch chunk header length" };
  }
  let rawHeader: unknown;
  try {
    rawHeader = JSON.parse(textDecoder.decode(frame.subarray(2, 2 + headerLen)));
  } catch {
    return { ok: false, code: "invalid_input", message: "Malformed patch chunk JSON header" };
  }
  const parsed = PatchChunkHeaderSchema.safeParse(rawHeader);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_input",
      message: `Invalid patch chunk header: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    };
  }
  if (parsed.data.index >= parsed.data.total) {
    return { ok: false, code: "chunk_out_of_order", message: "Chunk index >= total" };
  }
  const chunk = frame.subarray(2 + headerLen);
  if (chunk.byteLength > MAX_PATCH_CHUNK_BYTES) {
    return {
      ok: false,
      code: "patch_too_large",
      message: `Chunk exceeds ${MAX_PATCH_CHUNK_BYTES} bytes`,
    };
  }
  return { ok: true, header: parsed.data, chunk };
}

/**
 * Strips embedded credentials (userinfo / password / query tokens) from HTTP(S)/SSH URLs.
 * Preserves scp-like `git@host:org/repo.git` SSH syntax (no embedded password).
 */
export function sanitizeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        parsed.username = "";
        parsed.password = "";
        parsed.search = "";
        parsed.hash = "";
        return parsed.toString();
      }
      if (parsed.protocol === "ssh:" || parsed.protocol === "git:") {
        parsed.password = "";
        parsed.search = "";
        parsed.hash = "";
        return parsed.toString();
      }
      return trimmed;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function deriveRepoName(remoteUrl: string): string {
  const sanitized = sanitizeRemoteUrl(remoteUrl).replace(/\/+$/, "");
  const tail = sanitized.split(/[/:]/).filter(Boolean).at(-1) ?? "repo";
  return tail.replace(/\.git$/i, "") || "repo";
}

export function isSafeGitRefInput(ref: string): boolean {
  if (!ref || ref.length > 256) return false;
  if (ref.startsWith("-")) return false;
  if (/[\x00-\x1f\x7f\s~^:?*\[\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".") || ref.endsWith("/") || ref.endsWith(".lock")) {
    return false;
  }
  return true;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
