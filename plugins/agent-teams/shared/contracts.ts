import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { qualityTaskShape, qualityEvidenceShape, qualityStateShape } from "./quality.ts";
import { reviewPolicySchema } from "./review-policy.ts";
import { reviewLoopShape } from "./review-loop.ts";
import { deliverySchema } from "./artifacts.ts";

const id = z.string().trim().min(1).max(80);
export const memberIdSchema = id.regex(/^(?!(?:captain|broadcast)$).+$/u, "Member IDs captain and broadcast are reserved.");
export const memberConfigSchema = z
  .object({
    provider: id.optional(),
    model: z.string().trim().min(1).optional(),
    modeId: id.optional(),
    thinkingOptionId: id.optional(),
  })
  .strict();
export const resolvedConfigSchema = z.object({
  provider: z.string(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  options: z.record(z.string(), z.json()).optional(),
});
export const memberPlanSchema = z
  .object({
    id,
    name: z.string().trim().min(1),
    role: z.string().trim().min(1),
    config: memberConfigSchema.optional(),
    toolPolicyId: id.optional(),
  })
  .strict();
export const taskPlanSchema = z
  .object({
    ...qualityTaskShape,
    workspaceId: z.string().trim().min(1).optional(),
    id,
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    memberId: id.optional(),
    dependencies: z.array(id).default([]),
  })
  .strict();
const memberInputSchema = memberPlanSchema.extend({ id: memberIdSchema });
export const planSchema = z
  .object({
    goal: z.string().trim().min(1),
    reviewPolicy: reviewPolicySchema.optional(),
    members: z.array(memberInputSchema).max(8).default([]),
    tasks: z.array(taskPlanSchema).default([]),
    profileId: id.optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict();
export const profileSchema = z
  .object({
    id,
    name: z.string().trim().min(1),
    captainInstructions: z.string().trim().min(1).optional(),
    mode: z.enum(["seed", "captain"]),
    maxMembers: z.number().int().min(1).max(8).default(8),
    members: z.array(memberPlanSchema).min(1).max(8),
    tasks: z.array(taskPlanSchema).default([]),
    reviewPolicy: reviewPolicySchema.optional(),
    toolPolicyId: id.optional(),
  })
  .strict();
export const profileInputSchema = profileSchema.extend({
  members: z.array(memberInputSchema).min(1).max(8),
});
export const taskStatusSchema = z.enum([
  "pending",
  "claimed",
  "in_progress",
  "completed",
  "failed",
  "cancelled",
]);
export const executionSchema = z.object({
  agentId: z.string(),
  runtimeId: z.string(),
  runId: z.string(),
  turnId: z.string().nullable(),
});
export const guidanceSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: z.enum([
    "pending",
    "steered",
    "continued",
    "superseded",
    "unknown",
    "refused",
    "timed_out",
  ]),
  reason: z.string().optional(),
  execution: executionSchema,
});
export const planSourceSchema = z.object({
  kind: z.enum(["panel", "user"]),
  at: z.string(),
  epoch: z.string().optional(),
  userSeq: z.number().optional(),
  messageId: z.string().optional(),
  text: z.string().optional(),
});

export const teamMessageSchema = z.object({
  id: z.string(),
  broadcastId: z.string().optional(),
  senderAgentId: z.string(),
  senderKind: z.enum(["agent", "system"]).default("agent"),
  sourceNotification: z.enum(["finished", "errored"]).optional(),
  recipientAgentId: z.string(),
  recipient: z.string(),
  recipientSessionPending: z.boolean().optional(),
  text: z.string(),
  sourceAttemptId: z.string().optional(),
  targetTaskId: z.string().optional(),
  targetAttemptId: z.string().optional(),
  execution: executionSchema.optional(),
  deliveryScopeId: z.string().optional(),
  status: z.enum(["persisted", "pending", "queued", "delivered", "failed", "unknown", "revoked"]),
  reason: z.string().optional(),
  retryable: z.boolean().optional(),
  createdAt: z.string(),
});
export type TeamMessage = z.infer<typeof teamMessageSchema>;
export const sendTeamMessageSchema = z
  .object({
    recipient: z.string().trim().min(1),
    text: z.string().trim().min(1),
    messageId: z.string().min(1).optional(),
    sourceAttemptId: z.string().min(1).optional(),
    targetTaskId: z.string().min(1).optional(),
    targetAttemptId: z.string().min(1).optional(),
  })
  .strict();
export type TeamMessageInput = z.infer<typeof sendTeamMessageSchema>;
export const teamStopMemberSchema = z.object({
  agentId: z.string(), memberId: z.string(), messageIds: z.array(z.string()),
  executions: z.array(executionSchema),
  confirmedExecutions: z.array(executionSchema).optional(),
  status: z.enum(["pending", "stopped", "unknown", "refused", "timed_out", "superseded"]),
  reason: z.string().optional(),
});
export const teamStopSchema = z.object({
  id: z.string(), reason: z.string(), source: planSourceSchema.extend({ kind: z.enum(["panel", "user", "captain"]) }),
  scopeIds: z.array(z.string()),
  revocation: z.enum(["pending", "revoked", "unknown"]),
  error: z.string().optional(),
  members: z.array(teamStopMemberSchema),
});
export const taskAttemptSchema = z.object({
  id: z.string(), memberId: z.string(), agentId: z.string(),
  workspaceId: z.string().optional(), cwd: z.string().optional(),
  assignmentMessageId: z.string().optional(), deliveryScopeId: z.string().optional(),
  turnId: z.string().nullable().optional(), turnEnded: z.boolean().optional(),
  execution: executionSchema.optional(), revokedAt: z.string().optional(),
});
export const handoffSchema = z.object({
  id: z.string(),
  kind: z.enum(["reassign", "remove", "release", "recovery"]),
  taskIds: z.array(z.string()),
  fromMemberId: z.string().optional(),
  toMemberId: z.string().optional(),
  reason: z.string(),
  source: planSourceSchema.extend({ kind: z.enum(["panel", "user", "recovery"]) }),
  scopeIds: z.array(z.string()),
  revocation: z.enum(["pending", "revoked", "unknown"]),
  members: z.array(teamStopMemberSchema), status: z.enum(["pending", "completed"]),
  error: z.string().optional(), takeoverExecution: executionSchema.optional(), takeoverEndedAt: z.string().optional(),
});
export const teamSchema = z.object({
  archive: z
    .object({
      at: z.string(),
      byAgentId: z.string(),
      source: z.enum(["captain", "panel"]),
      previousStatus: z.enum(["running", "completed", "stopped"]),
    })
    .optional(),
  recovery: z
    .object({
      status: z.enum(["pending", "ready"]),
      handoffIds: z.array(z.string()),
      control: handoffSchema,
      cancelledAt: z.string().optional(),
      reason: z.string().optional(),
    })
    .optional(),
  handoffs: z.array(handoffSchema).optional(),
  captainExecutions: z.array(executionSchema).optional(),
  deliveryScopeId: z.string().optional(),
  stop: teamStopSchema.optional(),
  resumes: z.array(z.object({ stopId: z.string(), reason: z.string(), source: planSourceSchema })).default([]),
  id,
  serverId: z.string(),
  workspaceId: z.string(),
  cwd: z.string(),
  captainAgentId: z.string(),
  goal: z.string(),
  version: z.number().int().positive(),
  status: z.enum(["staged", "revision_requested", "discarded", "running", "completed", "stopped", "archived"]),
  model: resolvedConfigSchema,
  proposal: z.object({
    execution: executionSchema.optional(),
    messageId: z.string().optional(),
    epoch: z.string(),
    userSeq: z.number(),
    turnId: z.string().nullable(),
  }),
  planningStop: z
    .object({
      id: z.string(),
      status: z.enum(["pending", "stopped", "failed"]),
      messageId: z.string().optional(),
      execution: executionSchema.nullable().optional(),
      reason: z.string().optional(),
    })
    .optional(),
  executionAuthorization: planSourceSchema.optional(),
  approval: z
    .object({
      purpose: z.enum(["review", "immediate"]),
      source: planSourceSchema,
    })
    .optional(),
  discarded: z.object({ source: planSourceSchema }).optional(),
  revision: z
    .object({
      source: planSourceSchema,
      requirements: z.string().optional(),
      requirementsSource: planSourceSchema.optional(),
    })
    .optional(),
  revisions: z
    .array(
      z.object({
        version: z.number(),
        goal: z.string(),
        members: z.array(memberPlanSchema),
        tasks: z.array(taskPlanSchema),
        reviewPolicy: reviewPolicySchema.optional(),
        requirements: z.string(),
        source: planSourceSchema,
      })
    )
    .optional(),
  approvedVersion: z.number().optional(),
  messages: z.array(teamMessageSchema).default([]),
  delivery: deliverySchema.optional(),
  profile: profileSchema.optional(),
  reviewPolicy: reviewPolicySchema.optional(),
  members: z.array(
    memberPlanSchema.extend({
      agentId: z.string().nullable(),
      workspaceId: z.string().optional(),
      removalHandoffId: z.string().optional(),
      removedAt: z.string().optional(),
      resolvedConfig: resolvedConfigSchema.optional(),
    })
  ),
  tasks: z.array(
    taskPlanSchema.extend({
      ...qualityStateShape,
      ...reviewLoopShape,
      status: taskStatusSchema,
      result: z.string().optional(),
      error: z.string().optional(),
      guidance: guidanceSchema.optional(),
      handoffId: z.string().optional(),
      attemptHistory: z.array(taskAttemptSchema.extend({
        ...qualityStateShape, status: taskStatusSchema,
        result: z.string().optional(), error: z.string().optional(),
      })).optional(),
      attempt: taskAttemptSchema.optional(),
    })
  ),
});
export type Plan = z.infer<typeof planSchema>;
export type Team = z.infer<typeof teamSchema>;
export const extendTeamSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    members: z.array(memberInputSchema).default([]),
    tasks: z.array(taskPlanSchema).default([]),
    edits: z.array(taskPlanSchema).default([]),
  })
  .strict();
export type TeamExtension = z.infer<typeof extendTeamSchema>;
export const snapshotSchema = z.object({
  history: z.array(teamSchema.pick({ id: true, goal: true, status: true })),
  configurationIssues: z.array(z.string()).default([]),
  configurationPreview: z
    .array(z.object({ memberId: z.string(), config: resolvedConfigSchema }))
    .default([]),
  nativeToolsEnabled: z.boolean(),
  team: teamSchema.nullable(),
  nativeMembers: z.array(
    z.object({
      memberId: z.string(),
      agentId: z.string(),
      status: z.string(),
      pendingPermissions: z.number(),
      error: z.string().nullable(),
      provider: z.string().nullable().optional(),
      model: z.string().nullable().optional(),
    })
  ),
});
export const getTeam = defineRpc({
  name: "team.get",
  input: z.object({ agentId: z.string(), teamId: z.string().optional() }).strict(),
  output: snapshotSchema,
});
export const approvalSchema = z.object({ version: z.number().int().positive() }).strict();
export const approveTeam = defineRpc({
  name: "team.approve",
  input: approvalSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});
export const updateTaskSchema = z
  .object({
    ...qualityEvidenceShape,
    taskId: id,
    attemptId: z.string().min(1),
    status: z.enum(["in_progress", "completed", "failed"]),
    result: z.string().trim().min(1).optional(),
  })
  .strict();
export type TaskUpdate = z.infer<typeof updateTaskSchema>;

export const guideTaskSchema = z
  .object({
    taskId: id,
    attemptId: z.string().min(1),
    text: z.string().trim().min(1),
    messageId: z.string().min(1).optional(),
  })
  .strict();
export type TaskGuidance = z.infer<typeof guideTaskSchema>;
export const guideTeam = defineRpc({
  name: "team.guide",
  input: guideTaskSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});

export const returnPlanSchema = approvalSchema
  .extend({ requirements: z.string().trim().min(1).optional() })
  .strict();
export const returnTeam = defineRpc({
  name: "team.return",
  input: returnPlanSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});

export const discardTeam = defineRpc({
  name: "team.discard",
  input: approvalSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});

export const retryPlanStop = defineRpc({
  name: "team.retry-plan-stop",
  input: approvalSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});

export const sendTeamMessage = defineRpc({
  name: "team.send",
  input: sendTeamMessageSchema.extend({ agentId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});

export const retryTeamMessage = defineRpc({
  name: "team.retry-message",
  input: z.object({ agentId: z.string(), messageId: z.string() }).strict(),
  output: z.object({ team: teamSchema }),
});
export const teamSendToolSchema = sendTeamMessageSchema
  .partial()
  .extend({ retryMessageId: z.string().min(1).optional() })
  .strict();

export const stopTeamInputSchema = z.object({ reason: z.string().trim().min(1) }).strict();
export const stopTeam = defineRpc({ name: "team.stop", input: stopTeamInputSchema.extend({ agentId: z.string() }), output: z.object({ team: teamSchema }) });
export const resumeTeam = defineRpc({ name: "team.resume", input: stopTeamInputSchema.extend({ agentId: z.string() }), output: z.object({ team: teamSchema }) });
export const retryTeamStop = defineRpc({ name: "team.retry-stop", input: z.object({ agentId: z.string() }).strict(), output: z.object({ team: teamSchema }) });

export const archiveTeam = defineRpc({ name: "team.archive", input: z.object({ agentId: z.string() }).strict(), output: z.object({ team: teamSchema }) });
export const retryTeamArchive = defineRpc({ name: "team.retry-archive", input: z.object({ agentId: z.string() }).strict(), output: z.object({ team: teamSchema }) });

export const reassignTaskSchema = z.object({
  taskId: id, memberId: id, reason: z.string().trim().min(1), requestId: id,
}).strict();
export type TaskReassignment = z.infer<typeof reassignTaskSchema>;
export const reassignTask = defineRpc({ name: "team.reassign", input: reassignTaskSchema.extend({ agentId: z.string() }), output: z.object({ team: teamSchema }) });
export const retryHandoff = defineRpc({ name: "team.retry-handoff", input: z.object({ agentId: z.string(), handoffId: id }).strict(), output: z.object({ team: teamSchema }) });
export const removeMemberSchema = z.object({ memberId: id, reason: z.string().trim().min(1), requestId: id }).strict();
export const removeTeamMember = defineRpc({ name: "team.remove-member", input: removeMemberSchema.extend({ agentId: z.string() }), output: z.object({ team: teamSchema }) });
