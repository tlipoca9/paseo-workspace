import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  extractDevelRevShortHash,
  extractGoPseudoVersionShortHash,
  isTerminalJobStatus,
  safeEnvMapSchema,
  type HostInventoryEntry,
  type RemoteJobSnapshot,
  type ToolchainInfo,
} from "../shared/contracts.ts";
import {
  createGitBranchSnapshot,
  createGitPatchSnapshot,
  GitSyncError,
  isInsideGitWorkTree,
} from "./git-sync.ts";
import {
  formatBytesCompact,
  formatCommandPreview,
  formatDurationCompact,
  type NotificationPaseoApi,
  type RemoteExecManager,
} from "./manager.ts";

export interface CreateRemoteExecToolsOptions {
  manager: RemoteExecManager;
}

const DEFAULT_LOGS_MAX_BYTES = 16_384;

function formatError(code: string, message: string): string {
  return `Error [${code}]: ${message}`;
}

function formatGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0.0";
  return (bytes / (1024 ** 3)).toFixed(1);
}

function shortToolchainVersion(tc: ToolchainInfo): string {
  const pseudoHash = extractGoPseudoVersionShortHash(tc.version);
  if (pseudoHash) return `${tc.name} ${pseudoHash}`;
  const develRev = extractDevelRevShortHash(tc.version);
  if (develRev) return `${tc.name} ${develRev}`;
  const m = /(?:^|[^0-9])v?(\d+\.\d+(?:\.\d+)?)/.exec(tc.version);
  if (m?.[1]) return `${tc.name} ${m[1]}`;
  const compact = tc.version.replace(/\s+/g, " ").trim();
  return compact ? `${tc.name} ${compact.slice(0, 20)}` : tc.name;
}

function formatJobDuration(job: {
  startedAt: string | null;
  finishedAt?: string | null;
  enqueuedAt: string;
}): string {
  const start = Date.parse(job.startedAt ?? job.enqueuedAt);
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "0s";
  return formatDurationCompact(Math.max(0, end - start));
}

function formatSyncTarget(job: {
  syncMode: string;
  repoName: string | null;
  cwd: string | null;
}): string {
  if (job.repoName) return `${job.syncMode} (${job.repoName})`;
  if (job.cwd) return `${job.syncMode} (${job.cwd})`;
  return job.syncMode;
}

function formatHostsCompact(hosts: HostInventoryEntry[], hint?: string): string {
  if (hosts.length === 0) {
    return hint ?? "No SSH hosts configured.";
  }

  let onlineCount = 0;
  let usedSlots = 0;
  let totalSlots = 0;
  let queuedSlots = 0;
  let totalCpus = 0;
  let totalMemBytes = 0;
  for (const h of hosts) {
    if (h.status === "online") onlineCount += 1;
    usedSlots += h.capacity.runningCount;
    totalSlots += h.capacity.maxConcurrency;
    queuedSlots += h.capacity.queuedCount;
    if (h.machine) {
      totalCpus += h.machine.cpus;
      totalMemBytes += h.machine.memoryTotalBytes;
    }
  }

  const lines: string[] = [
    `Remote Hosts (${onlineCount}/${hosts.length} online | slots ${usedSlots}/${totalSlots} running, ${queuedSlots} queued | ${totalCpus} vCPU | ${formatGb(totalMemBytes)} GB RAM)`,
  ];

  for (const h of hosts) {
    if (h.status !== "online") {
      lines.push(`- ${h.name} (${h.sshTarget}) | ${h.status} | ${h.error ?? "unreachable"}`);
      continue;
    }
    const m = h.machine;
    const slotText = `${h.capacity.runningCount}/${h.capacity.maxConcurrency} slots${
      h.capacity.queuedCount > 0 ? ` (+${h.capacity.queuedCount} queued)` : ""
    }`;
    const hwText = m
      ? m.cpuUsedCores != null && Number.isFinite(m.cpuUsedCores)
        ? `${m.cpuUsedCores.toFixed(1)}/${m.cpus}c ${formatGb(m.memoryFreeBytes)}/${formatGb(m.memoryTotalBytes)}GB free | host load ${m.loadAvg[0].toFixed(1)}${
            m.diskFreeBytes !== null ? ` | disk ${formatGb(m.diskFreeBytes)}GB` : ""
          }`
        : `${m.cpus}c ${formatGb(m.memoryFreeBytes)}/${formatGb(m.memoryTotalBytes)}GB free | load ${m.loadAvg[0].toFixed(1)}${
            m.diskFreeBytes !== null ? ` | disk ${formatGb(m.diskFreeBytes)}GB` : ""
          }`
      : "metrics n/a";
    const shownTc = h.toolchains.slice(0, 6).map(shortToolchainVersion);
    const extraTc = h.toolchains.length > 6 ? ` (+${h.toolchains.length - 6})` : "";
    const tcText = shownTc.length > 0 ? `${shownTc.join(", ")}${extraTc}` : "no toolchains";
    lines.push(`- ${h.name} | online | ${slotText} | ${hwText} | ${tcText}`);

    if (h.activeJobs.length > 0) {
      const activeParts = h.activeJobs.map((j) => {
        const target = j.repoName ?? j.cwd ?? j.syncMode;
        const slot = j.slotId !== null ? `/slot-${j.slotId}` : "";
        const owner = j.owner.agentTitle ? ` by ${j.owner.agentTitle}` : "";
        return `${j.jobId} "${j.name}" (${j.status}, ${formatJobDuration(j)}, ${target}${slot}${owner})`;
      });
      lines.push(`  active: ${activeParts.join("; ")}`);
    }
    if (h.quarantinedResources.length > 0) {
      const qParts = h.quarantinedResources.map(
        (q) => `${q.resourceKey}${q.slotId !== null ? `#${q.slotId}` : ""} (${q.reason})`,
      );
      lines.push(`  quarantined: ${qParts.join("; ")}`);
    }
  }

  lines.push(
    'Tip: omit `host` in remote_run to auto-pick an idle online host (optionally with requireToolchains), or pass host="<name>" / verbose=true here for full details.',
  );
  return lines.join("\n");
}

function formatHostsVerbose(hosts: HostInventoryEntry[], hint?: string): string {
  if (hosts.length === 0) {
    return hint ?? "No SSH hosts configured.";
  }
  const sections: string[] = [];
  for (const h of hosts) {
    const lines: string[] = [
      `## ${h.name} (${h.sshTarget}) — ${h.status} (probed ${h.probedAt})`,
      `capacity: ${h.capacity.runningCount}/${h.capacity.maxConcurrency} running, ${h.capacity.queuedCount} queued, repoMax=${h.capacity.maxRepoConcurrency}`,
    ];
    if (h.error) lines.push(`error: ${h.error}`);
    if (h.machine) {
      const m = h.machine;
      const cpuPart =
        m.cpuUsedCores != null && Number.isFinite(m.cpuUsedCores)
          ? `${m.cpus} vCPU (container ${m.cpuUsedCores.toFixed(2)}c)`
          : `${m.cpus} vCPU`;
      const loadLabel =
        m.cpuUsedCores != null && Number.isFinite(m.cpuUsedCores) ? "host load" : "load";
      lines.push(
        `machine: ${m.hostname} (${m.platform}/${m.arch}) | ${cpuPart} | RAM ${formatGb(m.memoryFreeBytes)}/${formatGb(m.memoryTotalBytes)} GB free | ${loadLabel} ${m.loadAvg.map((x) => x.toFixed(2)).join("/")} | disk ${m.diskFreeBytes !== null ? `${formatGb(m.diskFreeBytes)} GB free` : "n/a"}`,
      );
    }
    if (h.toolchains.length > 0) {
      lines.push(`toolchains (${h.toolchains.length}):`);
      for (const tc of h.toolchains) {
        lines.push(`  - ${tc.name}: ${tc.path} — ${tc.version}`);
      }
    }
    if (h.activeJobs.length > 0) {
      lines.push(`active jobs (${h.activeJobs.length}):`);
      for (const j of h.activeJobs) {
        lines.push(
          `  - ${j.jobId} | ${j.status} | ${formatJobDuration(j)} | ${formatSyncTarget(j)}${j.slotId !== null ? ` slot-${j.slotId}` : ""} | ${j.name} — ${formatCommandPreview(j.command, 80)}`,
        );
      }
    }
    if (h.quarantinedResources.length > 0) {
      lines.push(`quarantined (${h.quarantinedResources.length}):`);
      for (const q of h.quarantinedResources) {
        lines.push(
          `  - ${q.resourceKey}${q.slotId !== null ? `#${q.slotId}` : ""} (job ${q.jobId}, since ${q.quarantinedAt}): ${q.reason}`,
        );
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

function formatJobStatusText(job: RemoteJobSnapshot, logFilePath?: string | null): string {
  const details: string[] = [];
  if (job.exitCode !== null) details.push(`exit ${job.exitCode}`);
  if (job.slotId !== null) details.push(`slot ${job.slotId}`);
  if (job.queuePosition !== null) details.push(`queue #${job.queuePosition}`);
  details.push(formatJobDuration(job));
  details.push(`log ${formatBytesCompact(job.logBytes)}${job.logTruncated ? " capped" : ""}`);

  const lines = [
    `[${job.jobId}] ${job.hostName} · ${job.name} — ${job.status} (${details.join(", ")})`,
    `sync: ${formatSyncTarget(job)} | notify: ${job.notifyOnCompletion ? "on" : "off"}${job.owner.agentTitle ? ` | owner: ${job.owner.agentTitle}` : ""}`,
    `cmd: ${formatCommandPreview(job.command, 120)}`,
  ];
  if (logFilePath && job.logBytes > 0 && !job.logEvicted) {
    lines.push(`logFile: ${logFilePath}`);
  }
  if (job.error) lines.push(`error: ${job.error}`);
  return lines.join("\n");
}

function formatJobOneLine(job: RemoteJobSnapshot): string {
  const statusPart =
    job.exitCode !== null ? `${job.status} (exit ${job.exitCode})` : job.status;
  const target = job.repoName ?? job.cwd ?? job.syncMode;
  const extra =
    job.status === "queued" && job.queuePosition !== null
      ? `q#${job.queuePosition}`
      : formatJobDuration(job);
  return `- ${job.jobId} | ${job.hostName} | ${statusPart} | ${extra} | ${formatBytesCompact(job.logBytes)} | ${target} | ${job.name} — ${formatCommandPreview(job.command, 72)}`;
}

export function createRemoteExecTools(options: CreateRemoteExecToolsOptions) {
  const { manager } = options;

  const remoteHostsTool = defineAgentTool({
    name: "remote_hosts",
    description:
      "Inspect configured remote SSH hosts: connectivity, capacity, hardware metrics, toolchains, active jobs, and quarantined resources. Returns a compact fleet summary by default; pass host or verbose=true for full toolchain paths and details.",
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe("Bypass the 5-minute probe cache and re-probe SSH hosts immediately."),
      host: z
        .string()
        .min(1)
        .optional()
        .describe("Optional host name or sshTarget to inspect in full detail."),
      verbose: z
        .boolean()
        .optional()
        .describe("Return full machine metrics, toolchain paths, and version strings for all hosts."),
    }),
    execute: async (input, ctx) => {
      manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);
      const res = await manager.listHosts({ refresh: input.refresh });
      if (!res.ok) {
        return {
          isError: true,
          text: formatError(res.code, res.message),
        };
      }

      if (input.host) {
        const matched = res.hosts.filter(
          (h) => h.name === input.host || h.sshTarget === input.host,
        );
        if (matched.length === 0) {
          const names = res.hosts.map((h) => h.name).join(", ");
          return {
            isError: true,
            text: formatError(
              "host_not_found",
              names
                ? `Unknown host "${input.host}". Configured hosts: ${names}`
                : `Unknown host "${input.host}". No SSH hosts are configured.`,
            ),
          };
        }
        return {
          isError: false,
          text: formatHostsVerbose(matched, res.hint),
        };
      }

      return {
        isError: false,
        text: input.verbose
          ? formatHostsVerbose(res.hosts, res.hint)
          : formatHostsCompact(res.hosts, res.hint),
      };
    },
  });

  const remoteRunTool = defineAgentTool({
    name: "remote_run",
    description:
      "Run a shell command on a remote SSH host with optional zero-push Git sync (git-patch), branch checkout, or raw remote cwd. Omit host or pass 'auto' to auto-select the best available online host. When a job continues in the background with notifyOnCompletion=true (default), do NOT poll remote_job in a loop — you will be notified automatically when it finishes.",
    input: z.object({
      host: z
        .string()
        .min(1)
        .optional()
        .describe("Configured remote host name (or unique sshTarget). Omit or pass 'auto' to auto-select the best idle online host."),
      requireToolchains: z
        .array(z.string().min(1).max(32))
        .max(16)
        .optional()
        .describe("Required toolchain names when auto-selecting a host (e.g. ['go', 'golangci-lint'])."),
      command: z.string().min(1).describe("Shell command to execute on the remote host."),
      name: z.string().min(1).max(120).optional().describe("Short label for this job."),
      sync: z
        .enum(["git-patch", "branch", "none"])
        .optional()
        .describe(
          "Code sync strategy: 'git-patch' (default inside a Git repo; syncs unpushed commits + uncommitted changes without pushing), 'branch' (remote checkout of a ref), or 'none' (run directly in remote cwd).",
        ),
      cwd: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Local directory for git-patch/branch detection, or required absolute remote directory when sync='none'.",
        ),
      repoUrl: z
        .string()
        .min(1)
        .optional()
        .describe("Explicit Git remote URL (used with sync='branch' outside a local Git repo)."),
      ref: z
        .string()
        .min(1)
        .optional()
        .describe("Git branch, tag, or commit ref for sync='branch'."),
      env: safeEnvMapSchema
        .optional()
        .describe("Extra environment variables exported inside the remote command."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(14400)
        .optional()
        .describe("Command timeout in seconds (clamped to host maxTimeoutSeconds)."),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe("Seconds to wait synchronously for completion before returning (default 15)."),
      notifyOnCompletion: z
        .boolean()
        .optional()
        .describe("Deliver a completion notification to this agent when a background job finishes (default true)."),
    }),
    execute: async (input, ctx) => {
      manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);

      const notifyOnCompletion = input.notifyOnCompletion ?? true;
      const waitSeconds = input.waitSeconds ?? 15;
      const localCwd = input.cwd ?? ctx.agent.cwd;

      // Determine sync mode
      let syncMode = input.sync;
      if (!syncMode) {
        if (localCwd && (await isInsideGitWorkTree(localCwd))) {
          syncMode = "git-patch";
        } else {
          return {
            isError: true,
            text: formatError(
              "sync_required",
              "Current directory is not inside a Git repository. Specify sync='branch' (with repoUrl) or sync='none' (with absolute remote cwd).",
            ),
          };
        }
      }

      let syncSpec:
        | {
            mode: "git-patch";
            remoteUrl: string;
            repoName: string;
            objectFormat: "sha1" | "sha256";
            baseSha: string;
            fetchRef: string | null;
            subdir: string;
            hasPatch: boolean;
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
        if (syncMode === "git-patch") {
          if (!localCwd) {
            return {
              isError: true,
              text: formatError(
                "invalid_input",
                "sync='git-patch' requires a local Git repository working directory",
              ),
            };
          }
          const snap = await createGitPatchSnapshot(localCwd);
          patchGz = snap.patchGz;
          syncSpec = {
            mode: "git-patch",
            remoteUrl: snap.remoteUrl,
            repoName: snap.repoName,
            objectFormat: snap.objectFormat,
            baseSha: snap.baseSha,
            fetchRef: snap.fetchRef,
            subdir: snap.subdir,
            hasPatch: snap.patchGz !== null,
          };
        } else if (syncMode === "branch") {
          const snap = await createGitBranchSnapshot({
            cwd: localCwd,
            repoUrl: input.repoUrl,
            ref: input.ref,
          });
          syncSpec = {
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
              text: formatError(
                "invalid_input",
                "sync='none' requires an explicit absolute remote cwd",
              ),
            };
          }
          syncSpec = { mode: "none", cwd: input.cwd };
        }
      } catch (err) {
        if (err instanceof GitSyncError) {
          return {
            isError: true,
            text: formatError(err.code, err.message),
          };
        }
        return {
          isError: true,
          text: formatError(
            "git_sync_failed",
            err instanceof Error ? err.message : String(err),
          ),
        };
      }

      const jobName = input.name ?? formatCommandPreview(input.command, 80);
      const submitRes = await manager.submitJob({
        host: input.host,
        requireToolchains: input.requireToolchains,
        name: jobName,
        command: input.command,
        sync: syncSpec,
        patchGz,
        env: input.env,
        timeoutSeconds: input.timeoutSeconds,
        notifyOnCompletion,
        owner: {
          agentId: ctx.agent.id,
          agentTitle: ctx.agent.title ?? null,
          workspaceId: ctx.agent.workspaceId ?? null,
        },
      });

      if (!submitRes.ok) {
        return {
          isError: true,
          text: formatError(submitRes.code, submitRes.message),
        };
      }

      const { job: initialJob, host } = submitRes;
      let handled = false;
      try {
        let finalJob = initialJob;

        if (!isTerminalJobStatus(finalJob.status) && waitSeconds > 0) {
          const settled = await manager.waitForShortSettlement(
            finalJob.jobId,
            waitSeconds * 1_000,
            ctx.signal,
          );
          if (settled) finalJob = settled;
        }

        if (isTerminalJobStatus(finalJob.status)) {
          const logsRes = await manager.getJobLogs({
            jobId: finalJob.jobId,
            tail: true,
            maxBytes: DEFAULT_LOGS_MAX_BYTES,
          });
          if (notifyOnCompletion) {
            await manager.claimSynchronously(finalJob.jobId);
          }
          handled = true;
          const exitPart = finalJob.exitCode !== null ? `exit ${finalJob.exitCode}, ` : "";
          const headerLines = [
            `[${finalJob.jobId}] ${host.name} · ${finalJob.name} — ${finalJob.status} (${exitPart}${formatJobDuration(finalJob)}, log ${formatBytesCompact(finalJob.logBytes)})`,
            `sync: ${formatSyncTarget(finalJob)} | cmd: ${formatCommandPreview(finalJob.command, 100)}`,
          ];
          if (finalJob.error) headerLines.push(`error: ${finalJob.error}`);
          const body = logsRes.ok && logsRes.content ? logsRes.content.trimEnd() : "(no output)";
          const logFilePath = manager.getJobLogFilePath(finalJob.jobId);
          const truncLine =
            logsRes.ok && logsRes.truncated
              ? `\n[output truncated: showing tail of ${formatBytesCompact(logsRes.totalBytes)} — local log: ${logFilePath} | remote_job({ action: "logs", jobId: "${finalJob.jobId}", pattern: "..." })]`
              : "";
          // Non-zero command exit (e.g. failing tests or compiler error) is a normal command
          // outcome, not an MCP tool failure; reserve isError=true for timeout, cancellation,
          // or infra/sync errors.
          const isNormalNonZeroExit =
            finalJob.status === "failed" && finalJob.exitCode !== null && !finalJob.error;
          const isToolError = finalJob.status !== "succeeded" && !isNormalNonZeroExit;
          return {
            isError: isToolError,
            text: `${headerLines.join("\n")}\n\n${body}${truncLine}`,
          };
        }

        if (notifyOnCompletion) {
          await manager.promoteToBackground(finalJob.jobId);
        }
        handled = true;
        const pos =
          finalJob.status === "queued" && finalJob.queuePosition !== null
            ? `queue #${finalJob.queuePosition}`
            : finalJob.slotId !== null
              ? `slot ${finalJob.slotId}`
              : finalJob.status;
        const guidance = notifyOnCompletion
          ? "Running in background. Do NOT poll remote_job in a loop; you will be notified automatically when it finishes. End your turn or continue unrelated work."
          : `Running in background (notifyOnCompletion=false; no automatic completion notification will be sent). Check later with remote_job({ action: "status", jobId: "${finalJob.jobId}" }).`;
        return {
          isError: false,
          text: [
            `[${finalJob.jobId}] ${host.name} · ${finalJob.name} — ${finalJob.status} (${pos}, sync: ${formatSyncTarget(finalJob)})`,
            `cmd: ${formatCommandPreview(finalJob.command, 120)}`,
            guidance,
          ].join("\n"),
        };
      } finally {
        if (notifyOnCompletion && !handled) {
          await manager.promoteToBackground(initialJob.jobId).catch(() => undefined);
        }
      }
    },
  });

  const remoteJobTool = defineAgentTool({
    name: "remote_job",
    description:
      "Inspect, wait on (event-driven, zero polling), read bounded logs (default tail 16 KB; full-log substring pattern search when offset is omitted), kill, list, or clear quarantine for remote SSH jobs. Supports unambiguous jobId prefixes with or without the 'rjob_' prefix.",
    input: z.object({
      action: z.enum(["status", "logs", "wait", "kill", "list", "clear-quarantine"]),
      jobId: z
        .string()
        .min(1)
        .optional()
        .describe("Job ID or unambiguous prefix (with or without 'rjob_'; required for status, logs, kill; optional for wait when jobIds is set)."),
      jobIds: z
        .array(z.string().min(1))
        .min(1)
        .max(16)
        .optional()
        .describe("For action='wait': list of 1..16 job IDs or unambiguous prefixes to wait on concurrently."),
      waitSeconds: z
        .number()
        .int()
        .min(1)
        .max(120)
        .optional()
        .describe("For action='wait': max seconds to block waiting for settlement (default 60, max 120)."),
      waitMode: z
        .enum(["any", "all"])
        .optional()
        .describe("For action='wait': 'any' (default, returns as soon as any target job finishes) or 'all' (waits until every target job finishes or timeout)."),
      host: z
        .string()
        .min(1)
        .optional()
        .describe("Optional host name filter (used with list and clear-quarantine)."),
      offset: z.number().int().min(0).optional().describe("Byte offset for logs (disables default tail / full-log pattern scan)."),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Maximum log bytes to return (default 16384; values above 262144 are clamped cleanly)."),
      tail: z
        .boolean()
        .optional()
        .describe("Read from the end of the log (default true when offset and pattern are omitted; false when offset or pattern is provided)."),
      pattern: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe("Case-insensitive substring filter for action='logs'. Scans the entire log file by default (or the requested byte window when offset/tail=true is specified)."),
      scope: z
        .enum(["mine", "all"])
        .optional()
        .describe("For action='list': 'mine' (default, this agent's jobs) or 'all' (fleet-wide)."),
      activeOnly: z
        .boolean()
        .optional()
        .describe("For action='list': show only queued/syncing/running jobs (default false)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("For action='list': max history jobs to return (default 10, max 50)."),
      force: z
        .boolean()
        .optional()
        .describe("For clear-quarantine: clear quarantine even if remote process termination could not be verified."),
    }),
    execute: async (input, ctx) => {
      manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);

      if (input.action === "list") {
        const scope = input.scope ?? "mine";
        const limit = input.limit ?? 10;
        const list = await manager.listJobs({
          hostName: input.host,
          agentId: ctx.agent.id,
          scope,
          activeOnly: input.activeOnly === true,
          limit,
        });
        const lines: string[] = [
          `Remote Jobs (scope=${scope}${input.host ? `, host=${input.host}` : ""} | active: ${list.active.length}, history: ${list.history.length}/${list.totalHistory}, quarantined: ${list.quarantined.length})`,
        ];
        if (list.active.length > 0) {
          lines.push("Active:");
          for (const j of list.active) lines.push(formatJobOneLine(j));
        }
        if (!input.activeOnly && list.history.length > 0) {
          lines.push("History:");
          for (const j of list.history) lines.push(formatJobOneLine(j));
        }
        if (list.active.length === 0 && (input.activeOnly || list.history.length === 0)) {
          lines.push("(no matching jobs)");
        }
        if (list.quarantined.length > 0) {
          lines.push("Quarantined:");
          for (const q of list.quarantined) {
            lines.push(
              `- ${q.hostName} ${q.resourceKey}${q.slotId !== null ? `#${q.slotId}` : ""} (job ${q.jobId}): ${q.reason}`,
            );
          }
        }
        if (scope === "mine" && list.otherAgentsActiveCount > 0) {
          lines.push(
            `(Other agents currently have ${list.otherAgentsActiveCount} active job(s); pass scope="all" to view fleet-wide.)`,
          );
        }
        return { isError: false, text: lines.join("\n") };
      }

      if (input.action === "clear-quarantine") {
        const res = await manager.clearQuarantine({
          hostName: input.host,
          force: input.force === true,
        });
        if (!res.ok) {
          return {
            isError: true,
            text: formatError(res.code, res.message),
          };
        }
        const lines = [
          `Cleared ${res.cleared} quarantined resource(s), ${res.remaining} remaining.`,
          ...res.details.map((d) => `- ${d.hostName} ${d.jobId}: ${d.outcome}`),
        ];
        return { isError: false, text: lines.join("\n") };
      }

      if (input.action === "wait") {
        const ids = [
          ...(input.jobId ? [input.jobId] : []),
          ...(input.jobIds ?? []),
        ];
        if (ids.length === 0) {
          return {
            isError: true,
            text: formatError("invalid_input", "action='wait' requires jobId or jobIds"),
          };
        }
        const waitSeconds = input.waitSeconds ?? 60;
        const waitMode = input.waitMode ?? "any";
        const waitRes = await manager.waitForJobs({
          jobIds: ids,
          waitMs: waitSeconds * 1_000,
          waitMode,
          signal: ctx.signal,
        });
        if (!waitRes.ok) {
          return { isError: true, text: formatError(waitRes.code, waitRes.message) };
        }

        const perJobLogBudget = waitRes.jobs.length === 1 ? DEFAULT_LOGS_MAX_BYTES : 4_096;
        const sections: string[] = [
          `Wait result (mode=${waitMode}, settled=${waitRes.settledCount}/${waitRes.jobs.length}${waitRes.timedOut ? `, timed out after ${waitSeconds}s` : ""})`,
        ];
        for (const job of waitRes.jobs) {
          const logFilePath = manager.getJobLogFilePath(job.jobId);
          if (isTerminalJobStatus(job.status)) {
            if (job.notifyOnCompletion && job.owner.agentId === ctx.agent.id) {
              await manager.claimSynchronously(job.jobId);
            }
            const logsRes = await manager.getJobLogs({
              jobId: job.jobId,
              tail: true,
              maxBytes: perJobLogBudget,
            });
            const body = logsRes.ok && logsRes.content ? logsRes.content.trimEnd() : "(no output)";
            const trunc =
              logsRes.ok && logsRes.truncated
                ? `\n[output truncated: showing tail of ${formatBytesCompact(logsRes.totalBytes)} — local log: ${logFilePath}]`
                : "";
            sections.push(`${formatJobStatusText(job, logFilePath)}\n${body}${trunc}`);
          } else {
            sections.push(formatJobStatusText(job, logFilePath));
          }
        }
        if (waitRes.pendingCount > 0) {
          sections.push(
            `${waitRes.pendingCount} job(s) still running in background; call remote_job({ action: "wait", ... }) again or end your turn to receive completion notifications.`,
          );
        }
        return { isError: false, text: sections.join("\n\n") };
      }

      if (!input.jobId) {
        return {
          isError: true,
          text: formatError("invalid_input", `action='${input.action}' requires jobId`),
        };
      }

      if (input.action === "status") {
        const res = await manager.getJobStatus(input.jobId);
        if (!res.ok) {
          return { isError: true, text: formatError(res.code, res.message) };
        }
        return {
          isError: false,
          text: formatJobStatusText(res.job, manager.getJobLogFilePath(res.job.jobId)),
        };
      }

      if (input.action === "logs") {
        const tail =
          input.tail ?? (input.offset === undefined && input.pattern === undefined);
        const maxBytes = input.maxBytes ?? DEFAULT_LOGS_MAX_BYTES;
        const res = await manager.getJobLogs({
          jobId: input.jobId,
          offset: input.offset,
          maxBytes,
          tail,
          pattern: input.pattern,
        });
        if (!res.ok) {
          return { isError: true, text: formatError(res.code, res.message) };
        }
        const readWindowBytes = res.windowBytes ?? 0;
        const endByte = res.offset + readWindowBytes;
        const logFilePath = manager.getJobLogFilePath(res.job.jobId);
        const logFilePart = res.totalBytes > 0 && !res.job.logEvicted ? `\nlogFile: ${logFilePath}` : "";
        const header =
          input.pattern !== undefined
            ? `[${res.job.jobId}] ${res.job.hostName} · ${res.job.name} (${res.job.status}, pattern="${input.pattern}": ${res.matchedLines ?? 0} match(es) in ${res.scannedLines ?? 0} lines / ${formatBytesCompact(readWindowBytes)} scanned, bytes ${res.offset}..${endByte} of ${res.totalBytes}${res.truncated ? ", truncated" : ""})${logFilePart}`
            : `[${res.job.jobId}] ${res.job.hostName} · ${res.job.name} (${res.job.status}, bytes ${res.offset}..${endByte} of ${res.totalBytes}${tail ? ", tail" : ""}${res.truncated ? ", truncated" : ""})${logFilePart}`;
        const body = res.content
          ? res.content.trimEnd()
          : input.pattern !== undefined
            ? "(no matching lines in scanned range)"
            : "(empty log)";
        return { isError: false, text: `${header}\n\n${body}` };
      }

      const res = await manager.killJob(input.jobId);
      if (!res.ok) {
        return { isError: true, text: formatError(res.code, res.message) };
      }
      return { isError: false, text: formatJobStatusText(res.job) };
    },
  });

  return [remoteHostsTool, remoteRunTool, remoteJobTool];
}
