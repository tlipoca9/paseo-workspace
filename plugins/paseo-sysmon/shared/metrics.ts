import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const METRICS_INTERVAL_MS = 5_000;
export const MAX_CPU_HISTORY = 30;

const processUsage = z.object({
  pid: z.number().int().positive(),
  name: z.string(),
  cpu: z.number().nonnegative(),
  rss: z.number().nonnegative(),
  uptimeMs: z.number().nonnegative(),
  count: z.number().int().positive(),
});

const diskUsage = z.object({
  mount: z.string(),
  used: z.number().nonnegative(),
  free: z.number().nonnegative(),
  total: z.number().positive(),
});

const snapshot = z.object({
  cores: z.number().int().nonnegative(),
  cpu: z.number().min(0).max(100).nullable(),
  cpuHistory: z.array(z.number().min(0).max(100)).default([]),
  load: z.number(),
  used: z.number().nonnegative(),
  total: z.number().nonnegative(),
  disk: diskUsage.nullable().optional(),
  processes: z.union([
    z.object({ daemon: processUsage, services: z.array(processUsage) }),
    z.object({ unavailable: z.string() }),
  ]),
});

export type Metrics = z.infer<typeof snapshot>;

export const metricsSubscribe = defineSubscription({
  name: "system.metrics.subscribe",
  input: z.object({}),
  event: snapshot,
});

export const metricsRpc = defineRpc({
  name: "system.metrics",
  input: z.object({}),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data: snapshot, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: z.string() }),
  ]),
});
