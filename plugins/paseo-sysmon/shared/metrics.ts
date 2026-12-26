import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const processUsage = z.object({
  pid: z.number().int().positive(),
  name: z.string(),
  cpu: z.number().nonnegative(),
  rss: z.number().nonnegative(),
  uptimeMs: z.number().nonnegative(),
  count: z.number().int().positive(),
});

const snapshot = z.object({
  cores: z.number().int().nonnegative(),
  cpu: z.number().min(0).max(100).nullable(),
  load: z.number(),
  used: z.number().nonnegative(),
  total: z.number().nonnegative(),
  processes: z.union([
    z.object({ daemon: processUsage, services: z.array(processUsage) }),
    z.object({ unavailable: z.string() }),
  ]),
});

export type Metrics = z.infer<typeof snapshot>;
export const metricsRpc = defineRpc({
  name: "system.metrics",
  input: z.object({}),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data: snapshot, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: z.string() }),
  ]),
});
