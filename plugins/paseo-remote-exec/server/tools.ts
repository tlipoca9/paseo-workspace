import { randomUUID } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  encodePatchChunk,
  EnvMapSchema,
  isTerminalJobStatus,
  type JobOwner,
  MAX_PATCH_CHUNK_BYTES,
  REMOTE_EXEC_PLUGIN_ID,
  REMOTE_EXEC_PROTOCOL_VERSION,
  type RemoteJobSnapshot,
  type RunnerInfo,
} from "../shared/contracts.ts";
import {
  createGitBranchSnapshot,
  createGitPatchSnapshot,
  GitSyncError,
  isInsideGitWorkTree,
} from "./git-sync.ts";
import {
  HostClientPool,
  HostConnectTimeoutError,
  RouteBudgetError,
  type SchedulerPaseoApi,
} from "./host-pool.ts";
import type { LocalJobTracker } from "./local-tracker.ts";
import { sleep } from "./process-utils.ts";

const DISCOVERY_DEADLINE_MS = 20_000;
const DISCOVERY_CONCURRENCY = 4;
const PER_HOST_PROBE_TIMEOUT_MS = 5_000;

export type HostRunnerStatus =
  | "ready"
  | "unavailable"
  | "permission_denied"
  | "plugin_missing"
  | "rpc_error"
  | "route_budget_exhausted"
  | "offline"
  | "unreachable";

export function classifyRemoteError(err: unknown): {
  runnerStatus: HostRunnerStatus;
  error: string;
} {
  if (err instanceof RouteBudgetError) {
    return { runnerStatus: "route_budget_exhausted", error: err.message };
  }
  if (err instanceof HostConnectTimeoutError) {
    return { runnerStatus: "unreachable", error: err.message };
  }
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  const msg = err instanceof Error ? err.message : String(err);

  if (code === "access_denied" || code === "permission_denied") {
    return { runnerStatus: "permission_denied", error: msg };
  }
  if (code === "resource_limit") {
    return { runnerStatus: "route_budget_exhausted", error: msg };
  }
  if (code === "host_offline") {
    return { runnerStatus: "offline", error: msg };
  }
  if (code === "handler_error") {
    if (/Plugin is not available|does not contribute RPC/i.test(msg)) {
      return { runnerStatus: "plugin_missing", error: msg };
    }
    return { runnerStatus: "rpc_error", error: msg };
  }
  return { runnerStatus: "unreachable", error: msg };
}

interface HostListRecord {
  serverId: string | null;
  label: string;
  status: string;
}

async function listConnectedHosts(paseo: SchedulerPaseoApi): Promise<{
  selfServerId: string | null;
  selfLabel: string | null;
  hosts: HostListRecord[];
}> {
  const listed = (await paseo.hosts.list()) as {
    self?: { serverId?: string | null; label?: string | null };
    hosts?: Array<{ serverId?: string | null; label?: string; status?: string }>;
  };
  return {
    selfServerId: listed.self?.serverId ?? null,
    selfLabel: listed.self?.label ?? null,
    hosts: (listed.hosts ?? []).map((h) => ({
      serverId: h.serverId ?? null,
      label: h.label ?? h.serverId ?? "unknown",
      status: h.status ?? "unknown",
    })),
  };
}

async function probeHostRunner(
  pool: HostClientPool,
  host: HostListRecord,
  refreshToolchains: boolean,
  deadlineMs: number,
): Promise<{
  serverId: string | null;
  label: string;
  connectionStatus: string;
  runnerStatus: HostRunnerStatus;
  error: string | null;
  info: RunnerInfo | null;
}> {
  if (!host.serverId || host.status !== "online") {
    return {
      serverId: host.serverId,
      label: host.label,
      connectionStatus: host.status,
      runnerStatus: "offline",
      error: host.serverId ? `Host status is ${host.status}` : "Host has no resolved serverId",
      info: null,
    };
  }

  try {
    const res = await pool.withEphemeralClient(
      host.serverId,
      deadlineMs,
      async (client, remainingMs) => {
        const timeout = Math.min(PER_HOST_PROBE_TIMEOUT_MS, remainingMs);
        return (await client.plugins.invokeRpc(
          REMOTE_EXEC_PLUGIN_ID,
          "runner.info",
          { refreshToolchains },
          { timeout },
        )) as
          | { ok: true; info: RunnerInfo }
          | { ok: false; code: string; message: string };
      },
    );
    if (!res.ok) {
      return {
        serverId: host.serverId,
        label: host.label,
        connectionStatus: host.status,
        runnerStatus: res.code === "runner_unavailable" ? "unavailable" : "rpc_error",
        error: `${res.code}: ${res.message}`,
        info: null,
      };
    }
    pool.setCachedProtocolVersion(host.serverId, res.info.protocolVersion);
    return {
      serverId: host.serverId,
      label: host.label,
      connectionStatus: host.status,
      runnerStatus: res.info.runnerStatus === "ready" ? "ready" : "unavailable",
      error: res.info.settingsStatus === "invalid" ? res.info.settingsError : null,
      info: res.info,
    };
  } catch (err) {
    const classified = classifyRemoteError(err);
    return {
      serverId: host.serverId,
      label: host.label,
      connectionStatus: host.status,
      runnerStatus: classified.runnerStatus,
      error: classified.error,
      info: null,
    };
  }
}

async function discoverAllHosts(
  paseo: SchedulerPaseoApi,
  pool: HostClientPool,
  refreshToolchains: boolean,
) {
  const { hosts } = await listConnectedHosts(paseo);
  const deadlineMs = Date.now() + DISCOVERY_DEADLINE_MS;
  const results = new Array<Awaited<ReturnType<typeof probeHostRunner>>>(hosts.length);
  let nextIdx = 0;

  const workers = Array.from(
    { length: Math.min(DISCOVERY_CONCURRENCY, Math.max(1, hosts.length)) },
    async () => {
      while (nextIdx < hosts.length) {
        const idx = nextIdx++;
        if (Date.now() >= deadlineMs) {
          const h = hosts[idx]!;
          results[idx] = {
            serverId: h.serverId,
            label: h.label,
            connectionStatus: h.status,
            runnerStatus: "unreachable",
            error: "Global host discovery deadline (20s) exceeded",
            info: null,
          };
          continue;
        }
        results[idx] = await probeHostRunner(pool, hosts[idx]!, refreshToolchains, deadlineMs);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

async function resolveTargetHost(
  paseo: SchedulerPaseoApi,
  pool: HostClientPool,
  hostQuery?: string,
): Promise<
  | { ok: true; serverId: string; label: string; selfServerId: string | null; selfLabel: string | null }
  | { ok: false; message: string }
> {
  const { selfServerId, selfLabel, hosts } = await listConnectedHosts(paseo);
  const onlineHosts = hosts.filter((h): h is HostListRecord & { serverId: string } => Boolean(h.serverId));

  if (hostQuery && hostQuery.trim()) {
    const q = hostQuery.trim();
    const byId = onlineHosts.find((h) => h.serverId === q);
    if (byId) {
      return { ok: true, serverId: byId.serverId, label: byId.label, selfServerId, selfLabel };
    }
    const lower = q.toLowerCase();
    const byLabel = onlineHosts.filter((h) => h.label.toLowerCase() === lower);
    if (byLabel.length === 1) {
      return {
        ok: true,
        serverId: byLabel[0]!.serverId,
        label: byLabel[0]!.label,
        selfServerId,
        selfLabel,
      };
    }
    if (byLabel.length > 1) {
      return {
        ok: false,
        message: `Ambiguous host label "${q}". Matching serverIds: ${byLabel.map((h) => h.serverId).join(", ")}`,
      };
    }
    const available = onlineHosts.map((h) => `${h.label} (${h.serverId}, ${h.status})`).join(", ");
    return {
      ok: false,
      message: `Unknown host "${q}". Connected hosts: ${available || "none"}`,
    };
  }

  // Omitted host: select sole ready remote runner; otherwise fail closed listing candidates
  const discovered = await discoverAllHosts(paseo, pool, false);
  const ready = discovered.filter(
    (h): h is typeof h & { serverId: string } => h.runnerStatus === "ready" && Boolean(h.serverId),
  );
  if (ready.length === 1) {
    return {
      ok: true,
      serverId: ready[0]!.serverId,
      label: ready[0]!.label,
      selfServerId,
      selfLabel,
    };
  }
  const summary = discovered
    .map((h) => `${h.label} (${h.serverId ?? "no-id"}: ${h.runnerStatus})`)
    .join(", ");
  return {
    ok: false,
    message:
      ready.length === 0
        ? `No ready remote runner hosts found. Hosts: ${summary || "none"}`
        : `Multiple ready remote hosts found; specify "host" explicitly. Ready: ${ready.map((h) => `${h.label} (${h.serverId})`).join(", ")}`,
  };
}

async function verifyRemoteProtocolVersion(
  pool: HostClientPool,
  serverId: string,
  client: SchedulerPaseoApi,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const cached = pool.getCachedProtocolVersion(serverId);
  if (cached !== null) {
    if (cached !== REMOTE_EXEC_PROTOCOL_VERSION) {
      return {
        ok: false,
        message: `protocol_version_mismatch: remote runner protocolVersion=${cached}, local scheduler expects ${REMOTE_EXEC_PROTOCOL_VERSION}`,
      };
    }
    return { ok: true };
  }

  const res = (await client.plugins.invokeRpc(
    REMOTE_EXEC_PLUGIN_ID,
    "runner.info",
    { refreshToolchains: false },
    { timeout: PER_HOST_PROBE_TIMEOUT_MS },
  )) as
    | { ok: true; info: RunnerInfo }
    | { ok: false; code: string; message: string };

  if (!res.ok) {
    return { ok: false, message: `${res.code}: ${res.message}` };
  }
  pool.setCachedProtocolVersion(serverId, res.info.protocolVersion);
  if (res.info.protocolVersion !== REMOTE_EXEC_PROTOCOL_VERSION) {
    return {
      ok: false,
      message: `protocol_version_mismatch: remote runner protocolVersion=${res.info.protocolVersion}, local scheduler expects ${REMOTE_EXEC_PROTOCOL_VERSION}`,
    };
  }
  if (res.info.runnerStatus !== "ready") {
    return {
      ok: false,
      message: `runner_unavailable: target runner is unavailable (${res.info.settingsError ?? "locked"})`,
    };
  }
  return { ok: true };
}

async function uploadPatchIfNeeded(
  client: SchedulerPaseoApi,
  sha256: string,
  gzBytes: Buffer,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const hasRes = (await client.plugins.invokeRpc(
    REMOTE_EXEC_PLUGIN_ID,
    "patch.has",
    { sha256 },
    { timeout: 10_000 },
  )) as { ok: true; exists: boolean } | { ok: false; code: string; message: string };

  if (!hasRes.ok) return hasRes;
  if (hasRes.exists) return { ok: true };

  const uploadId = `upl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const totalChunks = Math.max(1, Math.ceil(gzBytes.byteLength / MAX_PATCH_CHUNK_BYTES));
  for (let i = 0; i < totalChunks; i++) {
    const start = i * MAX_PATCH_CHUNK_BYTES;
    const end = Math.min(gzBytes.byteLength, start + MAX_PATCH_CHUNK_BYTES);
    const slice = new Uint8Array(gzBytes.buffer, gzBytes.byteOffset + start, end - start);
    const frame = encodePatchChunk(
      { uploadId, sha256, index: i, total: totalChunks },
      slice,
    );
    const res = (await client.plugins.invokeRpc(
      REMOTE_EXEC_PLUGIN_ID,
      "patch.upload-chunk",
      frame,
      { timeout: 25_000 },
    )) as { ok: true; complete: boolean } | { ok: false; code: string; message: string };
    if (!res.ok) return res;
  }
  return { ok: true };
}

async function fetchTailLogsBestEffort(
  client: SchedulerPaseoApi,
  jobId: string,
  maxBytes = 16384,
): Promise<{ content: string; truncated: boolean; totalBytes: number }> {
  try {
    const res = (await client.plugins.invokeRpc(
      REMOTE_EXEC_PLUGIN_ID,
      "job.logs",
      { jobId, tail: true, maxBytes },
      { timeout: 10_000 },
    )) as
      | { ok: true; content: string; truncated: boolean; totalBytes: number }
      | { ok: false };
    if (res.ok) {
      return { content: res.content, truncated: res.truncated, totalBytes: res.totalBytes };
    }
  } catch {
    // Best-effort
  }
  return { content: "", truncated: false, totalBytes: 0 };
}

async function waitInMemoryWithoutPersistence(
  client: SchedulerPaseoApi,
  jobId: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<RemoteJobSnapshot | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !signal.aborted) {
    try {
      const res = (await client.plugins.invokeRpc(
        REMOTE_EXEC_PLUGIN_ID,
        "job.status",
        { jobId },
        { timeout: Math.min(5_000, Math.max(500, deadline - Date.now())) },
      )) as { ok: true; jobs: RemoteJobSnapshot[] } | { ok: false };
      if (res.ok && res.jobs[0] && isTerminalJobStatus(res.jobs[0].status)) {
        return res.jobs[0];
      }
    } catch {
      // Retry within wait budget
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(1_000, remaining), signal);
  }
  return null;
}

export function createRemoteExecTools(deps: {
  paseo: SchedulerPaseoApi;
  pool: HostClientPool;
  tracker: LocalJobTracker;
  isStateLockHeld: () => boolean;
}): AgentToolDefinition[] {
  const { paseo, pool, tracker, isStateLockHeld } = deps;

  const remoteHostsTool = defineAgentTool({
    name: "remote_hosts",
    description:
      "Inspect connected Paseo hosts and their remote-exec runner status, machine hardware (OS/arch/CPU/memory/disk), detected toolchains & versions, cached repos, quarantined resources, and live running/queued job occupancy.",
    input: z.object({
      refreshToolchains: z
        .boolean()
        .optional()
        .describe("Force a fresh toolchain version probe on each ready host instead of using the 5-minute cache."),
    }),
    async execute(input) {
      const hosts = await discoverAllHosts(paseo, pool, input.refreshToolchains === true);
      return {
        isError: false,
        text: JSON.stringify({ hosts }, null, 2),
      };
    },
  });

  const remoteRunTool = defineAgentTool({
    name: "remote_run",
    description:
      'Execute a shell command on a connected remote Paseo host. Supports zero-push Git working-tree sync ("git-patch", default when inside a Git repo), remote branch checkout ("branch"), or direct remote directory execution ("none"). Queues cleanly under per-host and per-repo concurrency limits.',
    input: z.object({
      host: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe("Target host serverId or unique label. Omit only when exactly one remote host is ready."),
      command: z.string().min(1).max(16_384).describe("Shell command to execute on the remote host."),
      name: z.string().min(1).max(256).optional().describe("Short label for the remote job."),
      cwd: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe('Local directory for Git sync, or remote directory path when sync="none".'),
      sync: z
        .enum(["auto", "git-patch", "branch", "none"])
        .optional()
        .describe('Code synchronization mode (default "auto": "git-patch" inside a Git worktree, else "none").'),
      repoUrl: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe('Explicit repository URL for sync="branch" when running outside a local clone.'),
      ref: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('Branch, tag, or ref for sync="branch".'),
      env: EnvMapSchema.optional().describe("Transient per-job environment variables (never persisted in runner state)."),
      timeoutSeconds: z.number().int().min(1).max(14400).optional().describe("Command timeout in seconds."),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(60)
        .optional()
        .describe("Seconds to wait synchronously for fast completion before returning (default 15, 0..60)."),
      notifyOnCompletion: z
        .boolean()
        .optional()
        .describe("Send a queued completion notification back to this agent if the job continues in background (default true)."),
    }),
    async execute(input, ctx) {
      const notifyOnCompletion = input.notifyOnCompletion ?? true;
      const waitSeconds = input.waitSeconds ?? 15;

      if (notifyOnCompletion && !isStateLockHeld()) {
        return {
          isError: true,
          text: JSON.stringify({
            error: "runner_unavailable",
            message: "Local remote-exec state lock is unavailable; cannot safely persist tracked job state.",
          }),
        };
      }

      const resolvedHost = await resolveTargetHost(paseo, pool, input.host);
      if (!resolvedHost.ok) {
        return { isError: true, text: JSON.stringify({ error: "host_resolution_failed", message: resolvedHost.message }) };
      }

      // 1. Determine sync mode and prepare snapshot locally BEFORE persisting tracker intent
      const requestedSync = input.sync ?? "auto";
      const localCwd = input.cwd ?? ctx.agent.cwd;
      let effectiveSync: "git-patch" | "branch" | "none";
      if (requestedSync === "auto") {
        effectiveSync = localCwd && (await isInsideGitWorkTree(localCwd)) ? "git-patch" : "none";
      } else {
        effectiveSync = requestedSync;
      }

      let syncPayload:
        | {
            mode: "git-patch";
            remoteUrl: string;
            repoName: string;
            objectFormat: "sha1" | "sha256";
            baseSha: string;
            fetchRef: string | null;
            subdir: string;
            patchSha256: string | null;
          }
        | {
            mode: "branch";
            remoteUrl: string;
            repoName: string;
            objectFormat: "sha1" | "sha256";
            ref: string;
            subdir: string;
          }
        | { mode: "none"; cwd: string };
      let patchGz: Buffer | null = null;

      try {
        if (effectiveSync === "git-patch") {
          if (!localCwd) {
            return {
              isError: true,
              text: JSON.stringify({ error: "invalid_input", message: "No local working directory available for git-patch sync" }),
            };
          }
          const snap = await createGitPatchSnapshot(localCwd);
          patchGz = snap.patchGz;
          syncPayload = {
            mode: "git-patch",
            remoteUrl: snap.remoteUrl,
            repoName: snap.repoName,
            objectFormat: snap.objectFormat,
            baseSha: snap.baseSha,
            fetchRef: snap.fetchRef,
            subdir: snap.subdir,
            patchSha256: snap.patchSha256,
          };
        } else if (effectiveSync === "branch") {
          const snap = await createGitBranchSnapshot({
            cwd: localCwd,
            repoUrl: input.repoUrl,
            ref: input.ref,
          });
          syncPayload = {
            mode: "branch",
            remoteUrl: snap.remoteUrl,
            repoName: snap.repoName,
            objectFormat: snap.objectFormat,
            ref: snap.ref,
            subdir: snap.subdir,
          };
        } else {
          if (!input.cwd) {
            return {
              isError: true,
              text: JSON.stringify({
                error: "invalid_input",
                message: 'sync="none" requires an explicit remote "cwd" path (will not guess from local cwd)',
              }),
            };
          }
          syncPayload = { mode: "none", cwd: input.cwd };
        }
      } catch (err) {
        if (err instanceof GitSyncError) {
          return { isError: true, text: JSON.stringify({ error: err.code, message: err.message }) };
        }
        return {
          isError: true,
          text: JSON.stringify({ error: "git_sync_failed", message: err instanceof Error ? err.message : String(err) }),
        };
      }

      const handle = await pool.acquirePooled(resolvedHost.serverId).catch((err) => {
        const classified = classifyRemoteError(err);
        return { error: classified };
      });
      if ("error" in handle) {
        return {
          isError: true,
          text: JSON.stringify({ error: handle.error.runnerStatus, message: handle.error.error }),
        };
      }

      try {
        // 2. Verify runner protocolVersion before upload/submit (fail fast!)
        const protoCheck = await verifyRemoteProtocolVersion(
          pool,
          resolvedHost.serverId,
          handle.client,
        );
        if (!protoCheck.ok) {
          return {
            isError: true,
            text: JSON.stringify({ error: "protocol_check_failed", message: protoCheck.message }),
          };
        }

        // 3. Upload patch BEFORE creating submitting tracker entry
        if (syncPayload.mode === "git-patch" && syncPayload.patchSha256 && patchGz) {
          const uploadRes = await uploadPatchIfNeeded(handle.client, syncPayload.patchSha256, patchGz);
          if (!uploadRes.ok) {
            return {
              isError: true,
              text: JSON.stringify({ error: uploadRes.code, message: uploadRes.message }),
            };
          }
        }

        const submitId = `sub_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
        const jobName = input.name ?? input.command.slice(0, 80);
        const owner: JobOwner = {
          clientServerId: resolvedHost.selfServerId,
          clientLabel: resolvedHost.selfLabel,
          agentId: ctx.agent.id,
          agentTitle: (ctx.agent as { title?: string | null }).title ?? null,
          workspaceId: (ctx.agent as { workspaceId?: string | null }).workspaceId ?? null,
          workspaceTitle: null,
        };

        // 4. Persist "submitting" intent immediately before job.submit (only when notifyOnCompletion: true).
        // Always start in "short_wait" while the synchronous remote_run call is still in-flight so no
        // concurrent watch/fence event can emit a duplicate async notification before we hand off to background.
        let beganSubmit = false;
        let trackerHandled = false;
        let alreadyAttached = false;
        if (notifyOnCompletion) {
          await tracker.beginSubmit({
            submitId,
            serverId: resolvedHost.serverId,
            hostLabel: resolvedHost.label,
            agentId: ctx.agent.id,
            name: jobName,
            waitMode: "short_wait",
          });
          beganSubmit = true;
        }

        try {
          const invokeSubmit = async () =>
            (await handle.client.plugins.invokeRpc(
              REMOTE_EXEC_PLUGIN_ID,
              "job.submit",
              {
                submitId,
                name: jobName,
                command: input.command,
                sync: syncPayload,
                ...(input.env ? { env: input.env } : {}),
                ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
                owner,
              },
              { timeout: 25_000 },
            )) as
              | { ok: true; job: RemoteJobSnapshot }
              | { ok: false; code: string; message: string };

          let submitRes:
            | { ok: true; job: RemoteJobSnapshot }
            | { ok: false; code: string; message: string };

          try {
            submitRes = await invokeSubmit();
            // Auto-retry once if patch was evicted between patch.has/upload and job.submit
            if (
              !submitRes.ok &&
              submitRes.code === "patch_missing" &&
              syncPayload.mode === "git-patch" &&
              syncPayload.patchSha256 &&
              patchGz
            ) {
              const reupload = await uploadPatchIfNeeded(handle.client, syncPayload.patchSha256, patchGz);
              if (reupload.ok) {
                submitRes = await invokeSubmit();
              }
            }
          } catch (err) {
            // Transport/timeout uncertainty: run deterministic job.fence synchronously if reachable
            if (notifyOnCompletion) {
              const reconciled = await tracker.reconcileSubmitting(submitId, { synchronousCaller: true });
              if (reconciled.outcome === "attached") {
                alreadyAttached = true;
                submitRes = { ok: true, job: reconciled.job };
              } else if (reconciled.outcome === "fenced") {
                trackerHandled = true;
                return {
                  isError: true,
                  text: JSON.stringify({
                    error: "not_submitted",
                    submitId,
                    message: `Submission timed out or disconnected and was fenced on runner (${err instanceof Error ? err.message : String(err)}); safe to retry.`,
                  }),
                };
              } else {
                await tracker.promoteToBackground(submitId);
                trackerHandled = true;
                return {
                  isError: false,
                  text: JSON.stringify({
                    status: "submitting_reconciling",
                    host: resolvedHost.label,
                    serverId: resolvedHost.serverId,
                    submitId,
                    message: `Submission outcome is pending reconciliation (${err instanceof Error ? err.message : String(err)}). Background tracker will reconcile via job.fence and notify when resolved.`,
                  }),
                };
              }
            } else {
              return {
                isError: true,
                text: JSON.stringify({
                  status: "outcome_unknown",
                  host: resolvedHost.label,
                  serverId: resolvedHost.serverId,
                  submitId,
                  error: err instanceof Error ? err.message : String(err),
                  message: `Submission timed out or disconnected; inspect via remote_job({ host: "${resolvedHost.serverId}", submitId: "${submitId}", action: "status" }).`,
                }),
              };
            }
          }

          if (!submitRes.ok) {
            if (notifyOnCompletion) {
              await tracker.markRejected(submitId);
              trackerHandled = true;
            }
            return {
              isError: true,
              text: JSON.stringify({ error: submitRes.code, message: submitRes.message }),
            };
          }

          let job = submitRes.job;

          if (notifyOnCompletion) {
            if (isTerminalJobStatus(job.status)) {
              const logs = await fetchTailLogsBestEffort(handle.client, job.jobId, 16384);
              await tracker.claimSynchronously(submitId);
              trackerHandled = true;
              return {
                isError: job.status !== "succeeded",
                text: JSON.stringify({
                  host: resolvedHost.label,
                  serverId: resolvedHost.serverId,
                  job,
                  output: logs.content,
                  outputTruncated: logs.truncated,
                }, null, 2),
              };
            }

            if (!alreadyAttached) {
              await tracker.markSubmitted(submitId, job);
            }

            if (waitSeconds > 0) {
              const settled = await tracker.waitForShortSettlement(
                submitId,
                waitSeconds * 1_000,
                ctx.signal,
              );
              if (settled) {
                const logs = await fetchTailLogsBestEffort(handle.client, settled.jobId, 16384);
                await tracker.claimSynchronously(submitId);
                trackerHandled = true;
                return {
                  isError: settled.status !== "succeeded",
                  text: JSON.stringify({
                    host: resolvedHost.label,
                    serverId: resolvedHost.serverId,
                    job: settled,
                    output: logs.content,
                    outputTruncated: logs.truncated,
                  }, null, 2),
                };
              }
            }

            await tracker.promoteToBackground(submitId);
            trackerHandled = true;

            return {
              isError: false,
              text: JSON.stringify({
                host: resolvedHost.label,
                serverId: resolvedHost.serverId,
                job,
                notifyOnCompletion: true,
              }, null, 2),
            };
          }

          // notifyOnCompletion === false: zero tracker persistence; optional in-memory short wait
          if (!isTerminalJobStatus(job.status) && waitSeconds > 0) {
            const settled = await waitInMemoryWithoutPersistence(
              handle.client,
              job.jobId,
              waitSeconds * 1_000,
              ctx.signal,
            );
            if (settled) job = settled;
          }
          if (isTerminalJobStatus(job.status)) {
            const logs = await fetchTailLogsBestEffort(handle.client, job.jobId, 16384);
            return {
              isError: job.status !== "succeeded",
              text: JSON.stringify({
                host: resolvedHost.label,
                serverId: resolvedHost.serverId,
                job,
                output: logs.content,
                outputTruncated: logs.truncated,
              }, null, 2),
            };
          }
          return {
            isError: false,
            text: JSON.stringify({
              host: resolvedHost.label,
              serverId: resolvedHost.serverId,
              job,
              notifyOnCompletion: false,
            }, null, 2),
          };
        } finally {
          if (beganSubmit && !trackerHandled) {
            await tracker.promoteToBackground(submitId).catch(() => undefined);
          }
        }
      } finally {
        handle.release();
      }
    },
  });

  const remoteJobTool = defineAgentTool({
    name: "remote_job",
    description:
      'Inspect status, fetch bounded logs, or cancel/kill a remote job on a connected Paseo host by jobId or submitId.',
    input: z.object({
      host: z.string().min(1).max(256).describe("Target host serverId or unique label."),
      jobId: z.string().min(1).max(64).optional().describe("Remote jobId (required for logs and kill)."),
      submitId: z.string().min(1).max(64).optional().describe("Remote submitId (supported for status lookup)."),
      action: z.enum(["status", "logs", "kill"]),
      tail: z.boolean().optional().describe("Read from end of log when action is logs (default true)."),
      maxBytes: z.number().int().min(256).max(51200).optional().describe("Max log bytes to return (default 16384)."),
      offset: z.number().int().min(0).optional().describe("Byte offset for forward log pagination."),
    }),
    async execute(input) {
      const resolvedHost = await resolveTargetHost(paseo, pool, input.host);
      if (!resolvedHost.ok) {
        return { isError: true, text: JSON.stringify({ error: "host_resolution_failed", message: resolvedHost.message }) };
      }

      const handle = await pool.acquirePooled(resolvedHost.serverId).catch((err) => {
        const classified = classifyRemoteError(err);
        return { error: classified };
      });
      if ("error" in handle) {
        return {
          isError: true,
          text: JSON.stringify({ error: handle.error.runnerStatus, message: handle.error.error }),
        };
      }

      try {
        if (input.action === "status") {
          const res = (await handle.client.plugins.invokeRpc(
            REMOTE_EXEC_PLUGIN_ID,
            "job.status",
            {
              ...(input.jobId ? { jobId: input.jobId } : {}),
              ...(input.submitId ? { submitId: input.submitId } : {}),
              includeRecent: !input.jobId && !input.submitId,
            },
            { timeout: 10_000 },
          )) as { ok: true; jobs: RemoteJobSnapshot[] } | { ok: false; code: string; message: string };
          if (!res.ok) {
            return { isError: true, text: JSON.stringify({ error: res.code, message: res.message }) };
          }
          return {
            isError: false,
            text: JSON.stringify({
              host: resolvedHost.label,
              serverId: resolvedHost.serverId,
              jobs: res.jobs,
            }, null, 2),
          };
        }

        if (!input.jobId) {
          return {
            isError: true,
            text: JSON.stringify({ error: "invalid_input", message: `action="${input.action}" requires jobId` }),
          };
        }

        if (input.action === "logs") {
          const res = (await handle.client.plugins.invokeRpc(
            REMOTE_EXEC_PLUGIN_ID,
            "job.logs",
            {
              jobId: input.jobId,
              ...(input.tail !== undefined ? { tail: input.tail } : {}),
              ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
            },
            { timeout: 15_000 },
          )) as
            | {
                ok: true;
                job: RemoteJobSnapshot;
                content: string;
                offset: number;
                totalBytes: number;
                truncated: boolean;
              }
            | { ok: false; code: string; message: string };
          if (!res.ok) {
            return { isError: true, text: JSON.stringify({ error: res.code, message: res.message }) };
          }
          return {
            isError: false,
            text: JSON.stringify({
              host: resolvedHost.label,
              serverId: resolvedHost.serverId,
              ...res,
            }, null, 2),
          };
        }

        const res = (await handle.client.plugins.invokeRpc(
          REMOTE_EXEC_PLUGIN_ID,
          "job.kill",
          { jobId: input.jobId },
          { timeout: 15_000 },
        )) as { ok: true; job: RemoteJobSnapshot } | { ok: false; code: string; message: string };
        if (!res.ok) {
          return { isError: true, text: JSON.stringify({ error: res.code, message: res.message }) };
        }
        return {
          isError: false,
          text: JSON.stringify({
            host: resolvedHost.label,
            serverId: resolvedHost.serverId,
            job: res.job,
          }, null, 2),
        };
      } catch (err) {
        const classified = classifyRemoteError(err);
        return {
          isError: true,
          text: JSON.stringify({ error: classified.runnerStatus, message: classified.error }),
        };
      } finally {
        handle.release();
      }
    },
  });

  return [remoteHostsTool, remoteRunTool, remoteJobTool];
}
