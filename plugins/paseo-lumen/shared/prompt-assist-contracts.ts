import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { btwCacheStateSchema } from "./btw-contracts";

export const promptAssistKindSchema = z.enum(["suggest", "optimize"]);
export type PromptAssistKind = z.infer<typeof promptAssistKindSchema>;

export const promptAssistToneSchema = z.enum(["balanced", "concise", "detailed"]);
export type PromptAssistTone = z.infer<typeof promptAssistToneSchema>;

export const promptAssistCandidateSchema = z.object({
  title: z.string(),
  prompt: z.string(),
  rationale: z.string().nullable().optional(),
});
export type PromptAssistCandidate = z.infer<typeof promptAssistCandidateSchema>;

export const promptAssistRunRpc = defineRpc({
  name: "prompt_assist.run",
  input: z.object({
    agentId: z.string().min(1),
    /** Current composer draft text; empty triggers next-step suggestions, non-empty triggers prompt optimization. */
    draft: z.string().default(""),
    kind: promptAssistKindSchema.optional(),
    tone: promptAssistToneSchema.optional(),
    /** Optional `"provider/model"` override; empty or omitted follows Lumen /btw settings & main agent. */
    target: z.string().optional(),
    /** Optional thinking override; empty or omitted uses fastest thinking (matching /btw default). */
    thinkingOptionId: z.string().optional(),
  }),
  output: z.object({
    requestId: z.string(),
    kind: promptAssistKindSchema,
    tone: promptAssistToneSchema,
    candidates: z.array(promptAssistCandidateSchema),
    refinedPrompt: z.string().nullable(),
    changeSummary: z.string().nullable(),
    cacheState: btwCacheStateSchema,
    provider: z.string().nullable(),
    model: z.string().nullable(),
    thinkingLabel: z.string().nullable(),
    elapsedMs: z.number(),
  }),
});

export const promptAssistCancelRpc = defineRpc({
  name: "prompt_assist.cancel",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    canceled: z.boolean(),
  }),
});
