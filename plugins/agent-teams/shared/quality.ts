import { z } from "zod";
import { artifactStateShape } from "./artifacts.ts";

const text = z.string().trim().min(1);
export const taskContractSchema = z
  .object({
    objective: text.optional(),
    acceptance: z.array(text).optional(),
    inScope: z.array(text).optional(),
    outOfScope: z.array(text).optional(),
    verify: z.array(text).optional()
  })
  .strict();
export const reviseTaskSchema = z
  .object({
    taskId: text,
    expectedContractVersion: z.number().int().positive(),
    reason: text,
    contract: taskContractSchema
  })
  .strict();
export type TaskRevision = z.infer<typeof reviseTaskSchema>;
export const qualityTaskShape = {
  kind: z
    .enum([
      "work",
      "requirements",
      "implementation",
      "verification",
      "review",
      "repair",
      "integration"
    ])
    .default("work"),
  ...taskContractSchema.shape,
  reviewedTaskId: text.optional(),
  sourceTaskId: text.optional(),
  sourceFindingIds: z.array(text).optional(),
  round: z.number().int().positive().optional(),
  coverageOf: z.array(text).optional()
};

export const qualityEvidenceShape = {
  contractVersion: z.number().int().positive().optional(),
  reviewedAttemptId: text.optional(),
  verdict: z.enum(["pass", "needs_revision", "reject"]).optional(),
  findings: z
    .array(
      z
        .object({
          id: text,
          severity: z.enum(["low", "medium", "high", "blocker"]),
          file: text.optional(),
          line: z.number().int().positive().optional(),
          problem: text,
          requiredFix: text,
          resolved: z.boolean().optional()
        })
        .strict()
    )
    .optional(),
  acceptanceResults: z
    .array(
      z
        .object({
          criterion: text,
          status: z.enum(["passed", "failed"]),
          evidence: text
        })
        .strict()
    )
    .optional(),
  commandsRun: z
    .array(
      z
        .object({
          command: text,
          status: z.enum(["passed", "failed"]),
          exitCode: z.number().int(),
          evidence: text
        })
        .strict()
    )
    .optional(),
  changedPaths: z.array(text).optional(),
  scopeEvidence: text.optional()
};

export const qualityStateShape = {
  ...artifactStateShape,
  ...qualityEvidenceShape,
  qualityFailure: z
    .object({
      reason: text,
      at: text,
      attemptId: text,
      evidence: z.object(qualityEvidenceShape)
    })
    .optional(),
  contractVersion: z.number().int().positive().default(1),
  evidenceContractVersion: z.number().int().positive().optional(),
  contractRevisions: z
    .array(
      z.object({
        version: z.number().int().positive(),
        agentId: text,
        reason: text,
        at: text,
        before: taskContractSchema,
        after: taskContractSchema
      })
    )
    .optional(),
  authorAgentIds: z.array(text).optional(),
  frozenByReviews: z
    .array(
      z.object({
        taskId: text,
        attemptId: text,
        reviewerAgentId: text,
        contractVersion: z.number().int().positive()
      })
    )
    .optional(),
  scopeAudit: z
    .object({
      source: z.enum(["member_report", "workspace_snapshot"]),
      status: z.enum(["passed", "failed"]),
      paths: z.array(text),
      declaredPaths: z.array(text).optional(),
      otherTaskPaths: z.array(text).optional(),
      observationGaps: z.array(z.object({ path: text, reason: text })).optional(),
      evidence: text
    })
    .optional()
};
