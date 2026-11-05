import { z } from "zod";

export const reviewPolicySchema = z
  .object({
    minRounds: z.number().int().min(1).max(20).default(1),
    maxRounds: z.number().int().min(1).max(20).default(3),
    maxRepairAttempts: z.number().int().min(1).max(20).default(2),
    requiredReviewerMemberIds: z
      .array(z.string().trim().min(1).max(80))
      .default([]),
  })
  .strict()
  .refine(
    (policy) => policy.minRounds <= policy.maxRounds,
    "minRounds cannot exceed maxRounds."
  )
  .refine(
    (policy) =>
      new Set(policy.requiredReviewerMemberIds).size ===
      policy.requiredReviewerMemberIds.length,
    "Required reviewers must be unique."
  )
  .refine(
    (policy) => policy.requiredReviewerMemberIds.length <= policy.maxRounds,
    "maxRounds must allow every required reviewer."
  );
