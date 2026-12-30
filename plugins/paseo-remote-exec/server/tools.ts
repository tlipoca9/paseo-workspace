import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isTerminalJobStatus, safeEnvMapSchema } from "../shared/contracts.ts";
import {
  createGitBranchSnapshot,
  createGitPatchSnapshot,
  GitSyncError,
  isInsideGitWorkTree,
} from "./git-sync.ts";
import type { NotificationPaseoApi, RemoteExecManager } from "./manager.ts";

export interface CreateRemoteExecToolsOptions {
  manager: RemoteExecManager;
}

export function createRemoteExecTools(options: CreateRemoteExecToolsOptions) {
  const { manager } = options;

  const remoteHostsTool = defineAgentTool({
    name: "remote_hosts",
    description:
      "Inspect configured remote SSH hosts: live connectivity, hardware (arch, CPUs, memory, load, free disk), installed toolchains and versions (go, golangci-lint, git, node, etc.), concurrency capacity, active/queued jobs and occupying agents, and quarantined resources.",
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe("Bypass the 5-minute probe cache and re-probe SSH hosts immediately."),
    }),
    execute: async (input, ctx) => {
      manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);
      const res = await manager.listHosts({ refresh: input.refresh });
      if (!res.ok) {
        return {
          isError: true,
          text: JSON.stringify({ error: res.code, message: res.message }, null, 2),
        };
      }
      return {
        isError: false,
        text: JSON.stringify(
          {
            hosts: res.hosts,
            ...(res.hint ? { hint: res.hint } : {}),
          },
          null,
          2,
        ),
      };
    },
  });

  const remoteRunTool = defineAgentTool({
    name: "remote_run",
    description:
      "Run a shell command on an authorized remote SSH host with optional zero-push Git working-tree sync (git-patch), branch checkout, or raw remote directory execution, subject to per-host and per-repo concurrency queuing.",
    input: z.object({
      host: z.string().min(1).describe("Configured remote host name (or unique sshTarget)."),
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
            text: JSON.stringify({
              error: "sync_required",
              message:
                "Current directory is not inside a Git repository. Specify sync='branch' (with repoUrl) or sync='none' (with absolute remote cwd).",
            }),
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
              text: JSON.stringify({
                error: "invalid_input",
                message: "sync='git-patch' requires a local Git repository working directory",
              }),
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
              text: JSON.stringify({
                error: "invalid_input",
                message: "sync='none' requires an explicit absolute remote cwd",
              }),
            };
          }
          syncSpec = { mode: "none", cwd: input.cwd };
        }
      } catch (err) {
        if (err instanceof GitSyncError) {
          return {
            isError: true,
            text: JSON.stringify({ error: err.code, message: err.message }),
          };
        }
        return {
          isError: true,
          text: JSON.stringify({
            error: "git_sync_failed",
            message: err instanceof Error ? err.message : String(err),
          }),
        };
      }

      const jobName = input.name ?? input.command.slice(0, 80);
      const submitRes = await manager.submitJob({
        host: input.host,
        name: jobName,
        command: input.command,
        sync: syncSpec,
        patchGz,
        env: input.env,
        timeoutSeconds: input.timeoutSeconds,
        notifyOnCompletion,
        owner: {
          agentId: ctx.agent.id,
          agentTitle: (ctx.agent as { title?: string | null }).title ?? null,
          workspaceId: (ctx.agent as { workspaceId?: string | null }).workspaceId ?? null,
        },
      });

      if (!submitRes.ok) {
        return {
          isError: true,
          text: JSON.stringify({ error: submitRes.code, message: submitRes.message }),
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
            maxBytes: 16_384,
          });
          if (notifyOnCompletion) {
            await manager.claimSynchronously(finalJob.jobId);
          }
          handled = true;
          return {
            isError: finalJob.status !== "succeeded",
            text: JSON.stringify(
              {
                host: host.name,
                sshTarget: host.sshTarget,
                job: finalJob,
                output: logsRes.ok ? logsRes.content : "",
                outputTruncated: logsRes.ok ? logsRes.truncated : false,
              },
              null,
              2,
            ),
          };
        }

        if (notifyOnCompletion) {
          await manager.promoteToBackground(finalJob.jobId);
        }
        handled = true;
        return {
          isError: false,
          text: JSON.stringify(
            {
              host: host.name,
              sshTarget: host.sshTarget,
              job: finalJob,
              notifyOnCompletion,
            },
            null,
            2,
          ),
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
      "Inspect, read bounded logs, kill, list, or clear quarantined slots for remote SSH jobs.",
    input: z.object({
      action: z.enum(["status", "logs", "kill", "list", "clear-quarantine"]),
      jobId: z.string().min(1).optional().describe("Job ID (required for status, logs, kill)."),
      host: z
        .string()
        .min(1)
        .optional()
        .describe("Optional host name filter (used with list and clear-quarantine)."),
      offset: z.number().int().min(0).optional().describe("Byte offset for logs."),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(262_144)
        .optional()
        .describe("Maximum log bytes to return (default 65536)."),
      tail: z.boolean().optional().describe("Read from the end of the log."),
      force: z
        .boolean()
        .optional()
        .describe("For clear-quarantine: clear quarantine even if remote process termination could not be verified."),
    }),
    execute: async (input, ctx) => {
      manager.bindPaseo(ctx.paseo as NotificationPaseoApi | undefined);

      if (input.action === "list") {
        const list = await manager.listJobs({ hostName: input.host });
        return {
          isError: false,
          text: JSON.stringify(list, null, 2),
        };
      }

      if (input.action === "clear-quarantine") {
        const res = await manager.clearQuarantine({
          hostName: input.host,
          force: input.force === true,
        });
        if (!res.ok) {
          return {
            isError: true,
            text: JSON.stringify({ error: res.code, message: res.message }),
          };
        }
        return {
          isError: false,
          text: JSON.stringify(res, null, 2),
        };
      }

      if (!input.jobId) {
        return {
          isError: true,
          text: JSON.stringify({
            error: "invalid_input",
            message: `action='${input.action}' requires jobId`,
          }),
        };
      }

      if (input.action === "status") {
        const res = await manager.getJobStatus(input.jobId);
        if (!res.ok) {
          return {
            isError: true,
            text: JSON.stringify({ error: res.code, message: res.message }),
          };
        }
        return { isError: false, text: JSON.stringify(res.job, null, 2) };
      }

      if (input.action === "logs") {
        const res = await manager.getJobLogs({
          jobId: input.jobId,
          offset: input.offset,
          maxBytes: input.maxBytes,
          tail: input.tail,
        });
        if (!res.ok) {
          return {
            isError: true,
            text: JSON.stringify({ error: res.code, message: res.message }),
          };
        }
        return { isError: false, text: JSON.stringify(res, null, 2) };
      }

      const res = await manager.killJob(input.jobId);
      if (!res.ok) {
        return {
          isError: true,
          text: JSON.stringify({ error: res.code, message: res.message }),
        };
      }
      return { isError: false, text: JSON.stringify(res.job, null, 2) };
    },
  });

  return [remoteHostsTool, remoteRunTool, remoteJobTool];
}
