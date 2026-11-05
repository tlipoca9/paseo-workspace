import { z } from "zod";
import { qualityEvidenceShape } from "./quality.ts";

const text = z.string().min(1);
export const reviewLoopShape = {
  loopRootTaskId: text.optional(),
  sourceGateTaskId: text.optional(),
  sourceAttemptId: text.optional(),
  sourceContractVersion: z.number().int().positive().optional(),
  sourceFindings: qualityEvidenceShape.findings,
  repairAttempts: z.number().int().nonnegative().optional(),
  followUpTaskIds: z.array(text).optional(),
  escalation: z
    .object({
      code: z.enum([
        "rejected",
        "max_rounds",
        "max_repairs",
        "missing_source",
        "missing_reviewer",
        "missing_implementer",
        "invalid_repair",
      ]),
      reason: text,
      at: text,
      attemptId: text,
    })
    .optional(),
};
