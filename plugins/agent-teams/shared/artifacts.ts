import { z } from "zod";

export const artifactSnapshotSchema = z.object({
  id: z.string(),
  at: z.string(),
  attemptId: z.string(),
  contractVersion: z.number().int().positive(),
  source: z.enum(["filesystem", "git_filesystem"]),
  gitHead: z.string().optional(),
  scopes: z.array(z.string()),
  entries: z.array(
    z.object({ path: z.string(), digest: z.string(), mode: z.number() })
  ),
  gaps: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export const artifactFreshnessSchema = z.object({
  status: z.enum(["current", "stale", "incomplete", "missing"]),
  checkedAt: z.string(),
  changedPaths: z.array(z.string()),
  reasons: z.array(z.string()),
});
export const artifactStateShape = {
  artifactBaseline: artifactSnapshotSchema.optional(),
  workspaceBaseline: artifactSnapshotSchema.optional(),
  artifactSnapshot: artifactSnapshotSchema.optional(),
  artifactFreshness: artifactFreshnessSchema.optional(),
};
export const deliverySchema = z.object({
  status: z.enum(["pending", "blocked", "passed"]),
  checkedAt: z.string(),
  issues: z.array(z.object({ taskId: z.string(), reason: z.string() })),
  tasks: z.array(
    z.object({
      taskId: z.string(),
      status: z.string(),
      result: z.string().optional(),
      evidenceTaskId: z.string().optional(),
      snapshotId: z.string().optional(),
    })
  ),
});
export type ArtifactSnapshot = z.infer<typeof artifactSnapshotSchema>;
export type ArtifactFreshness = z.infer<typeof artifactFreshnessSchema>;
export type Delivery = z.infer<typeof deliverySchema>;
