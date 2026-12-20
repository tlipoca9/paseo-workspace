import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BG_TASKS_PANEL_ID = "tasks";

export const bgTaskStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "killed",
  "timed_out",
  "interrupted",
]);
export type BgTaskStatus = z.infer<typeof bgTaskStatusSchema>;

export const bgTaskSnapshotSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  name: z.string(),
  command: z.string(),
  cwd: z.string(),
  status: bgTaskStatusSchema,
  pid: z.number().nullable(),
  runnerPid: z.number().nullable().optional(),
  timeoutSeconds: z.number().nullable().optional(),
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMs: z.number(),
  logPath: z.string(),
  notifyOnCompletion: z.boolean(),
  notificationDelivered: z.boolean().optional(),
  reattached: z.boolean().optional(),
  note: z.string().nullable(),
});
export type BgTaskSnapshot = z.infer<typeof bgTaskSnapshotSchema>;

export const bgTasksStateSchema = z.object({
  tasks: z.array(bgTaskSnapshotSchema),
});
export type BgTasksState = z.infer<typeof bgTasksStateSchema>;

export const bgTasksSubscribe = defineSubscription({
  name: "bg.tasks.subscribe",
  input: z.object({}),
  event: bgTasksStateSchema,
});

export const bgTaskLogsRpc = defineRpc({
  name: "bg.task.logs",
  input: z.object({
    taskId: z.string().min(1),
    maxBytes: z.number().int().min(256).max(50 * 1024).optional(),
    tail: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: bgTaskSnapshotSchema.nullable(),
    content: z.string(),
    truncated: z.boolean(),
    totalBytes: z.number(),
    error: z.string().nullable(),
  }),
});

export const bgTaskKillRpc = defineRpc({
  name: "bg.task.kill",
  input: z.object({
    taskId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    task: bgTaskSnapshotSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const bgTaskRerunRpc = defineRpc({
  name: "bg.task.rerun",
  input: z.object({
    taskId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    task: bgTaskSnapshotSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const bgTaskDismissRpc = defineRpc({
  name: "bg.task.dismiss",
  input: z.object({
    taskId: z.string().optional(),
    agentId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    removed: z.number(),
  }),
});
