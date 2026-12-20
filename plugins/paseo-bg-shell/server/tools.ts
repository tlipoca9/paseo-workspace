import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  deliverTerminalNotification,
  MAX_LOG_READ_BYTES,
  runShellBatch,
  type BackgroundTaskManager,
} from "./manager.ts";

export function createBgShellTools(
  manager: BackgroundTaskManager,
  onPaseo?: (paseo: PaseoApi) => void,
): AgentToolDefinition[] {
  const shellBatch = defineAgentTool({
    name: "shell_batch",
    title: "Run Parallel Shell Commands",
    description:
      "Run 2-16 independent short non-interactive shell commands concurrently in one call and return all results together. Ideal for parallel typecheck, lint, test, or read-only queries.",
    input: z.object({
      commands: z
        .array(
          z.object({
            label: z.string().optional().describe("Short label for this command."),
            command: z.string().min(1).describe("Self-contained shell command safe to run in parallel."),
            cwd: z.string().optional().describe("Optional working directory override."),
          }),
        )
        .min(2)
        .max(16),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(300)
        .optional()
        .describe("Per-command timeout in seconds (default 60)."),
      outputMode: z
        .enum(["compact", "full"])
        .optional()
        .describe('Output mode: "compact" (default, concise on exit 0, full on failure) or "full".'),
    }),
    async execute(input, { agent, paseo, signal }) {
      onPaseo?.(paseo);
      const agentWithWs = agent as typeof agent & { workspaceId?: string | null };
      const outcome = await runShellBatch(input.commands, {
        cwd: agent.cwd,
        agentId: agent.id,
        workspaceId: agentWithWs.workspaceId ?? null,
        timeoutSeconds: input.timeoutSeconds,
        outputMode: input.outputMode,
        signal,
      });
      return {
        ...(outcome.anyFailed ? { isError: true } : {}),
        text: outcome.text,
        structuredContent: {
          anyFailed: outcome.anyFailed,
          results: outcome.results.map((r) => ({
            label: r.label,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            durationMs: r.durationMs,
          })),
        },
      };
    },
  });

  const bgRun = defineAgentTool({
    name: "bg_run",
    title: "Run Background Shell Task",
    description:
      "Start a named long-running shell command in the background and return immediately with taskId and logPath. Tasks survive Paseo/plugin restarts and deliver a completion notification automatically when done; do not poll in a loop.",
    input: z.object({
      name: z.string().min(1).describe("Concise 2-6 word label for this background task."),
      command: z.string().min(1).describe("Shell command to execute in the background."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(7200)
        .optional()
        .describe("Optional timeout in seconds; task is killed when exceeded."),
      notifyOnCompletion: z
        .boolean()
        .optional()
        .describe("Automatically wake this agent with a terminal notification on finish (default true)."),
    }),
    async execute(input, { agent, paseo }) {
      onPaseo?.(paseo);
      const agentWithWs = agent as typeof agent & { workspaceId?: string | null };
      let workspaceId: string | null = agentWithWs.workspaceId ?? null;
      if (!workspaceId) {
        try {
          const snapshot = await paseo.agents.ref(agent.id).refresh();
          workspaceId = snapshot?.agent?.workspaceId ?? null;
        } catch {
          // Best-effort workspace association for sidebar badge.
        }
      }
      const task = await manager.start({
        agentId: agent.id,
        workspaceId,
        cwd: agent.cwd,
        name: input.name,
        command: input.command,
        timeoutSeconds: input.timeoutSeconds,
        notifyOnCompletion: input.notifyOnCompletion,
        onTerminal: async (finished) => {
          await deliverTerminalNotification(paseo, finished);
        },
      });

      return {
        text: `Started background task "${task.name}" (taskId: ${task.id}, pid: ${task.pid ?? "unknown"}, logPath: ${task.logPath}).`,
        structuredContent: { ...task },
      };
    },
  });

  const bgStatus = defineAgentTool({
    name: "bg_status",
    title: "Inspect Background Tasks",
    description:
      "Inspect point-in-time status of one background task or list all tasks for this agent. Do not poll in a wait loop.",
    input: z.object({
      taskId: z.string().optional().describe("Optional taskId or unambiguous prefix."),
    }),
    execute(input, { agent, paseo }) {
      onPaseo?.(paseo);
      try {
        const tasks = manager.getStatus(agent.id, input.taskId);
        if (tasks.length === 0) {
          return { text: "No background tasks for this agent.", structuredContent: { tasks: [] } };
        }
        const lines = tasks.map(
          (t) =>
            `- ${t.id} | ${t.name} | ${t.status} | exit=${t.exitCode ?? "-"} | ${t.durationMs}ms | ${t.logPath}`,
        );
        return {
          text: lines.join("\n"),
          structuredContent: { tasks },
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  const bgLogs = defineAgentTool({
    name: "bg_logs",
    title: "Read Background Task Logs",
    description:
      "Read bounded output from a background task log file (default tail 16KB, max 50KB).",
    input: z.object({
      taskId: z.string().min(1).describe("Task ID or unambiguous prefix."),
      maxBytes: z
        .number()
        .int()
        .min(256)
        .max(MAX_LOG_READ_BYTES)
        .optional()
        .describe("Maximum bytes to read (default 16384, max 51200)."),
      tail: z.boolean().optional().describe("Read tail when true (default), head when false."),
    }),
    async execute(input, { agent, paseo }) {
      onPaseo?.(paseo);
      try {
        const res = await manager.readLogs(agent.id, input.taskId, {
          maxBytes: input.maxBytes,
          tail: input.tail,
        });
        const header = `[${res.task.id}] ${res.task.name} (${res.task.status}, ${res.totalBytes} bytes${res.truncated ? ", truncated" : ""})`;
        return {
          text: `${header}\n\n${res.content || "(empty log)"}`,
          structuredContent: {
            taskId: res.task.id,
            status: res.task.status,
            totalBytes: res.totalBytes,
            truncated: res.truncated,
            logPath: res.task.logPath,
          },
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  const bgKill = defineAgentTool({
    name: "bg_kill",
    title: "Stop Background Task",
    description: "Stop a running background task by ID or unambiguous prefix.",
    input: z.object({
      taskId: z.string().min(1).describe("Task ID or unambiguous prefix to stop."),
    }),
    execute(input, { agent, paseo }) {
      onPaseo?.(paseo);
      try {
        const task = manager.kill(agent.id, input.taskId);
        return {
          text: `Sent SIGTERM to background task "${task.name}" (${task.id}).`,
          structuredContent: { ...task },
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  return [shellBatch, bgRun, bgStatus, bgLogs, bgKill];
}
