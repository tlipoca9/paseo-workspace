import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BG_TASKS_PANEL_ID = "tasks";
const status = z.enum(["running", "completed", "failed", "killed", "timed_out", "interrupted"]);
export type BgTaskStatus = z.infer<typeof status>;
const errorCode = z.enum([
  "unknownTask", "ambiguousTask", "alreadyFinished", "operationFailed",
  "missingFile", "permissionDenied", "diskFull", "ioFailed",
]);
export type TaskErrorCode = z.infer<typeof errorCode>;

const pid = z.number().int().positive().nullable();
export const bgTaskSnapshotSchema = z.object({
  id: z.string().regex(/^[\w-]+$/), agentId: z.string().min(1), workspaceId: z.string().nullable(),
  name: z.string(), command: z.string(), cwd: z.string(), status,
  pid, runnerPid: pid.optional(), timeoutSeconds: z.number().nullable().optional(),
  exitCode: z.number().nullable(), signal: z.string().nullable(),
  startedAt: z.string(), endedAt: z.string().nullable(), durationMs: z.number(),
  logPath: z.string(), notifyOnCompletion: z.boolean(),
  notificationDelivered: z.boolean().optional(),
  notificationAbandoned: z.boolean().optional(),
  reattached: z.boolean().optional(),
  note: z.enum(["unexpectedExit", "timeout", "spawnFailed"]).nullable(),
});
export type BgTaskSnapshot = z.infer<typeof bgTaskSnapshotSchema>;
export const bgTasksSubscribe = defineSubscription({
  name: "bg.tasks.subscribe", input: z.object({}),
  event: z.object({ tasks: z.array(bgTaskSnapshotSchema) }),
});

const taskInput = z.object({ taskId: z.string().min(1) });
const failure = z.object({ ok: z.literal(false), error: errorCode, path: z.string().optional() });
const success = z.object({ ok: z.literal(true), task: bgTaskSnapshotSchema });
const output = z.discriminatedUnion("ok", [success, failure]);
export const bgTaskKillRpc = defineRpc({ name: "bg.task.kill", input: taskInput, output });
export const bgTaskRerunRpc = defineRpc({ name: "bg.task.rerun", input: taskInput, output });
export const bgTaskLogsRpc = defineRpc({
  name: "bg.task.logs",
  input: taskInput.extend({
    maxBytes: z.number().int().min(256).max(50 * 1024).optional(), tail: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("ok", [failure, success.extend({
    content: z.string(), truncated: z.boolean(), totalBytes: z.number(),
  })]),
});
export const bgTaskDismissRpc = defineRpc({
  name: "bg.task.dismiss",
  input: z.object({ taskId: z.string().optional(), agentId: z.string().optional() }),
  output: z.object({ ok: z.boolean(), removed: z.number() }),
});
