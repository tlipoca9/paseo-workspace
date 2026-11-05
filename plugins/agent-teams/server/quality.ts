import { teamAgentSessions } from "./team-context.ts";
import type { Plan, Team, TaskUpdate } from "../shared/contracts.ts";
import { prepareArtifactEvidence } from "./artifacts.ts";
import {
  qualityTaskShape,
  qualityEvidenceShape,
  qualityStateShape,
  taskContractSchema,
  type TaskRevision
} from "../shared/quality.ts";

type Task = Team["tasks"][number];

function validPath(path: string) {
  const pieces = path.replace(/\/$/, "").split("/");
  return (
    !path.includes("\\") &&
    !path.includes("\0") &&
    !/^[A-Za-z]:/.test(path) &&
    pieces.every(
      (piece) =>
        piece !== "" && piece !== "." && piece !== ".." && piece !== "~"
    )
  );
}

function pathMatches(path: string, scope: string) {
  return scope.endsWith("/") ? path.startsWith(scope) : path === scope;
}

export function pathFailure(task: Pick<Task, "inScope" | "outOfScope">, path: string) {
  if (!validPath(path)) return `Invalid workspace-relative path: ${path}`;
  if (
    path
      .split("/")
      .some(
        (part) =>
          part === ".git" ||
          part === ".env" ||
          part.startsWith(".env.") ||
          part === "secrets" ||
          part.startsWith("id_rsa")
      )
  )
    return `Protected path is outside scope: ${path}`;
  if (task.outOfScope?.some((scope) => pathMatches(path, scope)))
    return `Path is out of scope: ${path}`;
  if (!task.inScope?.some((scope) => pathMatches(path, scope)))
    return `Path is outside inScope: ${path}`;
}

export function validateQualityPlan(tasks: Plan["tasks"]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const dependsOn = (
    task: Plan["tasks"][number],
    target: string,
    visited = new Set<string>()
  ): boolean => {
    if (visited.has(task.id)) return false;
    visited.add(task.id);
    return task.dependencies.some(
      (id) =>
        id === target ||
        (byId.has(id) && dependsOn(byId.get(id)!, target, visited))
    );
  };
  for (const task of tasks) {
    if (task.kind === "work") continue;
    if (!task.objective) throw new Error(`Task ${task.id} requires objective.`);
    if (!task.acceptance?.length)
      throw new Error(`Task ${task.id} requires acceptance.`);
    if (task.kind === "implementation" || task.kind === "repair") {
      if (!task.inScope?.length)
        throw new Error(`Task ${task.id} requires inScope.`);
      if (!task.verify?.length)
        throw new Error(`Task ${task.id} requires verify.`);
    }
    for (const scope of [...(task.inScope ?? []), ...(task.outOfScope ?? [])]) {
      if (!validPath(scope))
        throw new Error(`Task ${task.id} has an invalid scope path: ${scope}`);
    }
    for (const [name, values] of [
      ["acceptance", task.acceptance],
      ["verify", task.verify]
    ] as const) {
      if (values && new Set(values).size !== values.length)
        throw new Error(`Task ${task.id} has duplicate ${name} entries.`);
    }
    if (task.kind === "review" || task.kind === "repair") {
      const field = task.kind === "review" ? "reviewedTaskId" : "sourceTaskId";
      const targetId = task[field];
      if (!targetId) throw new Error(`Task ${task.id} requires ${field}.`);
      const target = byId.get(targetId);
      if (!target || target.id === task.id || !writeKind(target))
        throw new Error(
          `Task ${task.id} requires an implementation, repair or integration target for ${field}.`
        );
      if (!dependsOn(task, targetId))
        throw new Error(
          `Task ${task.id} must depend on its ${field} through the dependency chain.`
        );
      if (task.kind === "repair" && !task.sourceFindingIds?.length)
        throw new Error(`Task ${task.id} requires sourceFindingIds.`);
    }
  }
}

function writeKind(task: Pick<Task, "kind">) {
  return ["implementation", "repair", "integration"].includes(task.kind);
}

export function sourceAuthors(
  team: Team,
  task: Task,
  visited = new Set<string>()
): string[] {
  if (visited.has(task.id)) return [];
  visited.add(task.id);
  const source = team.tasks.find((item) => item.id === task.sourceTaskId);
  return [
    ...new Set([
      ...(task.authorAgentIds ?? []),
      ...(task.attempt ? [task.attempt.agentId] : []),
      ...(source ? sourceAuthors(team, source, visited) : [])
    ])
  ];
}

export function independentReviewer(team: Team, target: Task, memberId: string | undefined, agentId?: string | null) {
  const authors = sourceAuthors(team, target);
  return target.attempt?.memberId !== memberId &&
    !authors.includes(agentId ?? "") &&
    !teamAgentSessions(team).some((session) => session.id === memberId && authors.includes(session.agentId));
}

function freezeReviewedContracts(
  team: Team,
  review: Task,
  target: Task,
  reviewerAgentId: string
) {
  const visited = new Set<string>();
  const freeze = (task: Task) => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    task.frozenByReviews ??= [];
    task.frozenByReviews.push({
      taskId: review.id,
      attemptId: review.attempt!.id,
      reviewerAgentId,
      contractVersion: task.contractVersion
    });
    for (const id of [
      ...task.dependencies,
      ...(task.sourceTaskId ? [task.sourceTaskId] : [])
    ]) {
      const dependency = team.tasks.find((item) => item.id === id);
      if (dependency) freeze(dependency);
    }
  };
  freeze(target);
  freeze(review);
}

export async function applyQualityUpdate(
  team: Team,
  task: Task,
  update: TaskUpdate,
  agentId: string
) {
  if (task.kind === "work") return;
  if (
    (update.status !== "in_progress" || update.contractVersion !== undefined) &&
    update.contractVersion !== task.contractVersion
  )
    throw new Error(
      "The contract version is missing or stale; read the current task and submit evidence for its contractVersion."
    );
  const target = team.tasks.find((item) => item.id === task.reviewedTaskId);
  if (task.kind === "review" && update.verdict) {
    if (
      !target ||
      !writeKind(target) ||
      target.status !== "completed" ||
      !target.attempt
    )
      throw new Error(
        "Review requires a completed implementation, repair or integration target."
      );
    if (!independentReviewer(team, target, task.attempt?.memberId, agentId))
      throw new Error(
        "An implementation author cannot approve or review their own work; use an independent reviewer."
      );
    if (update.reviewedAttemptId !== target.attempt.id)
      throw new Error(
        "The reviewedAttemptId is missing or stale; inspect the target's current completed attempt."
      );
  }
  if (task.kind === "requirements" || task.kind === "review") {
    if (update.status === "completed" && update.verdict !== "pass")
      throw new Error(
        `${task.kind} completion requires verdict=pass; needs_revision or reject must use failed.`
      );
    if (update.verdict === "needs_revision" || update.verdict === "reject") {
      if (update.status !== "failed")
        throw new Error(`${update.verdict} must use failed status.`);
      if (!update.findings?.length)
        throw new Error(`${update.verdict} requires at least one finding.`);
    }
    if (update.verdict === "pass" && update.status !== "completed")
      throw new Error(
        "A pass verdict must be submitted with completed status and its evidence."
      );
  } else if (update.verdict) {
    throw new Error("Only requirements and review tasks accept a verdict.");
  }
  if (
    update.findings &&
    new Set(update.findings.map((finding) => finding.id)).size !==
      update.findings.length
  )
    throw new Error("Finding IDs must be unique.");
  if (update.status === "completed") {
    if (!update.acceptanceResults)
      throw new Error("Completion requires acceptanceResults evidence.");
    const accepted = new Map(
      update.acceptanceResults.map((item) => [item.criterion, item])
    );
    if (
      accepted.size !== update.acceptanceResults.length ||
      update.acceptanceResults.some(
        (item) =>
          item.status !== "passed" || !task.acceptance?.includes(item.criterion)
      ) ||
      task.acceptance?.some(
        (criterion) => accepted.get(criterion)?.status !== "passed"
      )
    )
      throw new Error(
        "Completion requires passed acceptanceResults for every exact acceptance criterion."
      );
    if (!update.commandsRun)
      throw new Error(
        "Completion requires commandsRun evidence (an empty list when no verify commands apply)."
      );
    const commands = new Map(
      update.commandsRun.map((item) => [item.command, item])
    );
    if (
      commands.size !== update.commandsRun.length ||
      update.commandsRun.some(
        (item) => item.status !== "passed" || item.exitCode !== 0
      ) ||
      task.verify?.some((command) => commands.get(command)?.status !== "passed")
    )
      throw new Error(
        "Completion requires passing commandsRun for every exact verify command; failed verification must be reported as failed."
      );
    if (!update.findings)
      throw new Error(
        "Completion requires findings (an empty list when none remain)."
      );
    if (
      update.findings.some(
        (finding) =>
          !finding.resolved && ["high", "blocker"].includes(finding.severity)
      )
    )
      throw new Error(
        "Unresolved high or blocker findings prevent completion."
      );
    if (!update.changedPaths)
      throw new Error("Completion requires changedPaths declarations.");
    if (!update.scopeEvidence)
      throw new Error(
        "Completion requires scopeEvidence describing how declared changes were checked."
      );
    for (const path of update.changedPaths) {
      const failure = pathFailure(task, path);
      if (failure) throw new Error(failure);
    }
  }
  const artifacts = await prepareArtifactEvidence(team, task, update);
  for (const field of Object.keys(
    qualityEvidenceShape
  ) as (keyof typeof qualityEvidenceShape)[]) {
    if (update[field] !== undefined)
      Object.assign(task, { [field]: structuredClone(update[field]) });
  }
  if (
    Object.keys(qualityEvidenceShape).some(
      (field) =>
        field !== "contractVersion" &&
        update[field as keyof TaskUpdate] !== undefined
    )
  )
    task.evidenceContractVersion = task.contractVersion;
  if (update.changedPaths && update.scopeEvidence) {
    task.scopeAudit = {
      source: "member_report",
      paths: update.changedPaths,
      evidence: update.scopeEvidence,
      status: update.changedPaths.some((path) => pathFailure(task, path))
        ? "failed"
        : "passed"
    };
  }
  if (writeKind(task)) {
    task.authorAgentIds = [
      ...new Set([...(task.authorAgentIds ?? []), agentId])
    ];
  }
  if (artifacts?.snapshot) task.artifactSnapshot = artifacts.snapshot;
  if (artifacts?.audit) task.scopeAudit = artifacts.audit;
  if (task.kind === "review" && update.status === "completed" && target) {
    freezeReviewedContracts(team, task, target, agentId);
  }
  delete task.qualityFailure;
}

export function recordQualityFailure(
  task: Task,
  update: TaskUpdate,
  error: unknown
) {
  const reason = error instanceof Error ? error.message : String(error);
  task.qualityFailure = qualityStateShape.qualityFailure.parse({
    reason,
    at: new Date().toISOString(),
    attemptId: update.attemptId,
    evidence: update
  });
  return reason;
}

export function reviseQualityContract(
  team: Team,
  input: TaskRevision,
  agentId: string
) {
  const task = team.tasks.find((task) => task.id === input.taskId);
  if (!task || task.kind === "work")
    throw new Error("Only a quality task has a revisable contract.");
  if (task.frozenByReviews?.length)
    throw new Error("This contract is frozen by a passed review.");
  if (["completed", "failed", "cancelled"].includes(task.status))
    throw new Error("A terminal task's contract cannot be revised.");
  if (task.contractVersion !== input.expectedContractVersion)
    throw new Error("The contract version is stale.");
  const before = taskContractSchema.parse(
    Object.fromEntries(
      Object.keys(taskContractSchema.shape).map((key) => [
        key,
        task[key as keyof Task]
      ])
    )
  );
  const next = {
    ...task,
    ...Object.fromEntries(
      Object.keys(taskContractSchema.shape).map((key) => [key, undefined])
    ),
    ...input.contract
  } as Task;
  validateQualityPlan(
    team.tasks.map((item) => (item.id === task.id ? next : item))
  );
  if (JSON.stringify(before) === JSON.stringify(input.contract))
    throw new Error("The revised contract must change at least one field.");
  Object.assign(task, next);
  task.contractVersion += 1;
  task.contractRevisions ??= [];
  task.contractRevisions.push({
    version: task.contractVersion,
    agentId,
    reason: input.reason,
    at: new Date().toISOString(),
    before,
    after: input.contract
  });
  team.version += 1;
  return task;
}

export function validateQualityPlanEdit(
  task: Task,
  edit: Plan["tasks"][number]
) {
  if (task.kind === "work" && edit.kind === "work") return;
  for (const field of Object.keys(
    qualityTaskShape
  ) as (keyof typeof qualityTaskShape)[]) {
    if (JSON.stringify(task[field]) !== JSON.stringify(edit[field]))
      throw new Error(
        "Quality contracts require team_revise with a reason; task kinds and review/source links remain fixed after approval."
      );
  }
}

export function isSameQualityEvidence(task: Task, update: TaskUpdate) {
  return (
    task.kind === "work" ||
    Object.keys(qualityEvidenceShape).every((key) => {
      const field = key as keyof typeof qualityEvidenceShape;
      return JSON.stringify(task[field]) === JSON.stringify(update[field]);
    })
  );
}

export function qualityAssignment(task: Task, team: Team) {
  if (task.kind === "work") return "";
  const target = team.tasks.find((item) => item.id === (task.reviewedTaskId ?? task.sourceTaskId));
  const gate = team.tasks.find((item) => item.id === task.sourceGateTaskId);
  return `\nQuality contract: ${JSON.stringify({
    kind: task.kind,
    contractVersion: task.contractVersion,
    round: task.round,
    objective: task.objective,
    acceptance: task.acceptance,
    inScope: task.inScope,
    outOfScope: task.outOfScope,
    verify: task.verify,
    reviewedTaskId: task.reviewedTaskId,
    sourceTaskId: task.sourceTaskId,
    sourceFindingIds: task.sourceFindingIds,
    sourceFindings: task.sourceFindings,
    sourceGateTaskId: task.sourceGateTaskId,
    sourceAttemptId: task.sourceAttemptId,
    sourceContractVersion: task.sourceContractVersion,
    authorAgentIds: target ? sourceAuthors(team, target) : task.authorAgentIds,
    repairAttempts: task.repairAttempts,
    target: target ? {
      taskId: target.id, attemptId: target.attempt?.id, contractVersion: target.contractVersion,
      result: target.result,
    } : undefined,
    previousGate: gate ? { taskId: gate.id, verdict: gate.verdict, findings: gate.findings, commandsRun: gate.commandsRun, result: gate.result } : undefined,
    reviewPolicy: team.reviewPolicy,
  })}\nComplete with contractVersion, acceptanceResults for each exact criterion, commandsRun with command/status/exitCode/evidence, findings, changedPaths and scopeEvidence. Empty findings, commands and paths must be explicit arrays when none apply. Starting in_progress captures actual content. Declare every observed change within scope. Verification and review must evaluate unchanged content throughout the attempt; changes require a new linked task. Integration requires current evidence for every required quality gate. Scope audit compares actual files and task ownership; native permissions control writes. Requirements and review need verdict=pass. Report needs_revision or reject as failed with findings. Reviews require reviewedAttemptId and an independent author identity. Failed gates open follow-up tasks automatically; do not duplicate repairs or reviews. Repair must rerun every verification command and submit results for its own attempt. Escalation waits for the captain's decision and does not mean the user stopped the team. If the contract is wrong, ask the captain to use team_revise with a reason and reread its new version, then send in_progress with that version to capture the revised scope in the same attempt.`;
}
