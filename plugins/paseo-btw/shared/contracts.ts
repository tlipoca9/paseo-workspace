import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const settings = z.object({
  defaultMode: z.string().default(""),
  defaultTarget: z.string().default(""),
  defaultThinking: z.string().default(""),
  idleArchiveMinutes: z.number().int().min(1).max(120).default(10),
  contextTurns: z.number().int().min(2).max(24).default(10),
});
export const btwSettings = defineSettings({ id: "btw", scope: "host", version: 1, schema: settings });
export type Settings = z.infer<typeof settings>;
export const defaults = settings.parse({});

const agent = z.object({ agentId: z.string().trim().min(1) });
const options = agent.extend({ target: z.string().optional(), thinkingOptionId: z.string().optional() });
const tone = z.enum(["concise", "balanced", "detailed"]);
export type Tone = z.infer<typeof tone>;
const request = z.discriminatedUnion("kind", [
  options.extend({ kind: z.literal("ask"), question: z.string().trim().min(1).max(16000), mode: z.string().optional() }),
  options.extend({ kind: z.literal("suggest"), tone }),
  options.extend({ kind: z.literal("optimize"), tone, draft: z.string().trim().min(1).max(16000) }),
]);
export type SidePrompt = z.infer<typeof request>;
export const candidate = z.object({
  title: z.string(), prompt: z.string().trim().min(1), rationale: z.string().nullish(),
});
const turn = z.object({
  id: z.string(),
  kind: z.enum(["ask", "optimize", "suggest"]),
  question: z.string(),
  status: z.enum(["running", "done", "error", "canceled"]),
  answer: z.string(),
  candidates: z.array(candidate),
  activity: z.string(),
  error: z.string().optional(),
  model: z.string().optional(),
  mode: z.string().optional(),
  thinking: z.string().optional(),
  cache: z.enum(["warm", "cold"]).optional(),
});
export type Turn = z.infer<typeof turn>;
const snapshot = agent.extend({ turns: z.array(turn), assist: turn.optional() });
export type Snapshot = z.infer<typeof snapshot>;
export const btwSubscribe = defineSubscription({ name: "btw.subscribe", input: agent, event: snapshot });

function result<T extends z.ZodType>(schema: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data: schema, error: z.null() }),
    z.object({ ok: z.literal(false), data: z.null(), error: z.string() }),
  ]);
}
export const runRpc = defineRpc({ name: "btw.run", input: request, output: result(z.string()) });
const control = agent.extend({
  action: z.enum(["cancel", "clear"]), channel: z.enum(["ask", "assist"]), turnId: z.string().optional(),
});
export type Control = z.infer<typeof control>;
export const controlRpc = defineRpc({ name: "btw.control", input: control, output: result(z.boolean()) });

const option = z.object({ id: z.string(), label: z.string() });
const catalog = z.array(z.object({
  provider: z.string(),
  modes: z.array(option),
  models: z.array(option.extend({ thinkingOptions: z.array(option), isDefault: z.boolean() })),
}));
export type Catalog = z.infer<typeof catalog>;
export const modelsRpc = defineRpc({ name: "btw.models", input: z.object({}), output: result(catalog) });
