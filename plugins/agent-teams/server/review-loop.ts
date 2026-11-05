import { randomUUID } from "node:crypto";
import type { Team } from "../shared/contracts.ts";
import { taskContractSchema } from "../shared/quality.ts";
import { reviewPolicySchema } from "../shared/review-policy.ts";
import { sourceAuthors, pathFailure, independentReviewer } from "./quality.ts";

type Task = Team["tasks"][number];

function activeMember(member: Team["members"][number]) {
  return !member.removedAt && !member.removalHandoffId &&
    member.id !== "captain" && member.id !== "broadcast";
}

function contract(task: Task) {
  return { workspaceId: task.workspaceId, ...taskContractSchema.parse(
    Object.fromEntries(
      Object.keys(taskContractSchema.shape).map((key) => [
        key,
        task[key as keyof Task],
      ])
    )
  ) };
}

function appendFollowUp(
  team: Team,
  gate: Task,
  created: Task[],
  finalGate: Task,
  repair?: Task,
  replacements = new Map<string, string>()
) {
  replacements.set(gate.id, finalGate.id);
  const affected = new Set(replacements.keys());
  for (let size = -1; size !== affected.size; ) {
    size = affected.size;
    for (const task of team.tasks) {
      if (
        task.status === "pending" &&
        !task.attempt &&
        task.dependencies.some((id) => affected.has(id))
      )
        affected.add(task.id);
    }
  }
  for (const task of team.tasks) {
    if (task.status === "pending" && !task.attempt) {
      task.dependencies = task.dependencies.map(
        (id) => replacements.get(id) ?? id
      );
      if (repair && affected.has(task.id)) {
        if (task.reviewedTaskId === repair.sourceTaskId)
          task.reviewedTaskId = repair.id;
        if (
          task.kind === "verification" &&
          task.sourceTaskId === repair.sourceTaskId
        )
          task.sourceTaskId = repair.id;
        task.dependencies = task.dependencies.map((id) =>
          id === repair.sourceTaskId ? repair.id : id
        );
        if (task.kind === "review" || task.kind === "verification") {
          task.round = Math.max(task.round ?? 1, repair.round ?? 1);
          task.repairAttempts = Math.max(
            task.repairAttempts ?? 0,
            repair.repairAttempts ?? 0
          );
          task.loopRootTaskId ??= repair.loopRootTaskId;
        }
      }
    }
  }
  gate.followUpTaskIds = created.map((task) => task.id);
  team.tasks.push(...created);
  team.version += 1;
}

function implementationTarget(team: Team, gate: Task): Task | undefined {
  const explicit = gate.reviewedTaskId ?? gate.sourceTaskId;
  if (explicit) return team.tasks.find((task) => task.id === explicit);
  const seen = new Set<string>();
  const targets = new Map<string, Task>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const task = team.tasks.find((task) => task.id === id);
    if (!task) return;
    if (["implementation", "repair", "integration"].includes(task.kind))
      targets.set(task.id, task);
    else for (const dependency of task.dependencies) visit(dependency);
  };
  for (const id of gate.dependencies) visit(id);
  return targets.size === 1 ? [...targets.values()][0] : undefined;
}

function repairFindings(gate: Task): NonNullable<Task["findings"]> {
  const findings = gate.findings?.filter((finding) => !finding.resolved) ?? [];
  if (findings.length || gate.kind !== "verification") return findings;
  return [
    ...(gate.commandsRun ?? [])
      .filter(
        (command) => command.status === "failed" || command.exitCode !== 0
      )
      .map((command, index) => ({
        id: `verification-command-${index + 1}`,
        severity: "high" as const,
        problem: command.evidence,
        requiredFix: `Make verification pass: ${command.command}`,
      })),
    ...(gate.acceptanceResults ?? [])
      .filter((result) => result.status === "failed")
      .map((result, index) => ({
        id: `verification-acceptance-${index + 1}`,
        severity: "high" as const,
        problem: result.evidence,
        requiredFix: result.criterion,
      })),
  ];
}

export function advanceQualityLoop(team: Team, gate: Task) {
  if (gate.followUpTaskIds || gate.escalation || !gate.attempt) return;
  if (team.status !== "running" || team.approvedVersion === undefined) return;
  if (
    !["review", "verification", "requirements"].includes(gate.kind) ||
    !["completed", "failed"].includes(gate.status)
  )
    return;
  if (gate.kind === "verification" && gate.status !== "failed") return;
  const escalate = (
    code: NonNullable<Task["escalation"]>["code"],
    reason: string
  ) => {
    gate.escalation = {
      code,
      reason,
      at: new Date().toISOString(),
      attemptId: gate.attempt!.id,
    };
  };
  if (gate.verdict === "reject")
    return escalate(
      "rejected",
      "The reviewer rejected this work. The captain must inspect the findings and decide how to proceed."
    );
  const policy = reviewPolicySchema.parse(team.reviewPolicy ?? {});
  if (gate.kind === "requirements") {
    if (gate.status === "completed" && (gate.round ?? 1) >= policy.minRounds)
      return;
    if (gate.status === "failed" && gate.verdict !== "needs_revision") return;
    const round = (gate.round ?? 1) + 1;
    if (round > policy.maxRounds)
      return escalate(
        "max_rounds",
        `Requirements reached the ${policy.maxRounds}-round limit. The captain must inspect the unresolved requirements.`
      );
    const findings = repairFindings(gate);
    const next: Task = {
      ...contract(gate),
      id: randomUUID(),
      kind: "requirements",
      title: `Requirements round ${round}`,
      description: gate.description,
      memberId: gate.attempt.memberId,
      dependencies: [...gate.dependencies],
      acceptance: [
        ...new Set([
          ...(gate.acceptance ?? []),
          ...findings.map((finding) => finding.requiredFix),
        ]),
      ],
      sourceGateTaskId: gate.id,
      sourceFindings: findings,
      sourceAttemptId: gate.attempt.id,
      sourceContractVersion: gate.contractVersion,
      loopRootTaskId: gate.loopRootTaskId ?? gate.id,
      round,
      coverageOf: [...new Set([...(gate.coverageOf ?? []), gate.id])],
      contractVersion: 1,
      status: "pending",
    };
    appendFollowUp(team, gate, [next], next);
    return;
  }
  const source = implementationTarget(team, gate);
  if (
    !source ||
    source.status !== "completed" ||
    !source.attempt ||
    !["implementation", "repair", "integration"].includes(source.kind)
  )
    return escalate(
      "missing_source",
      "The failed gate has no completed implementation to repair. The captain must identify the implementation."
    );
  const currentRound = Math.max(gate.round ?? 1, source.round ?? 1);
  const round = currentRound + 1;
  const repairAttempts =
    Math.max(gate.repairAttempts ?? 0, source.repairAttempts ?? 0) +
    (gate.status === "failed" ? 1 : 0);
  const authors = sourceAuthors(team, source);
  const independent = (member: Team["members"][number]) =>
    activeMember(member) &&
    independentReviewer(team, source, member.id, member.agentId);
  if (gate.status === "completed") {
    const approvals = new Set(
      team.tasks
        .filter(
          (task) =>
            task.kind === "review" &&
            task.status === "completed" &&
            task.verdict === "pass" &&
            task.reviewedTaskId === source.id &&
            task.reviewedAttemptId === source.attempt?.id
        )
        .map((task) => task.attempt?.memberId)
    );
    const missing = policy.requiredReviewerMemberIds.find(
      (id) => !approvals.has(id)
    );
    const reviewRounds = team.tasks.filter(
      (task) =>
        task.kind === "review" &&
        ["completed", "failed"].includes(task.status) &&
        task.verdict &&
        (task.loopRootTaskId ?? task.id) === (gate.loopRootTaskId ?? gate.id)
    ).length;
    if (!missing && reviewRounds >= policy.minRounds) return;
    if (round > policy.maxRounds)
      return escalate(
        "max_rounds",
        `The ${policy.maxRounds}-round limit was reached before all required reviews passed. The captain must inspect the review policy.`
      );
    const reviewer = team.members.find(
      (member) =>
        member.id === (missing ?? gate.attempt?.memberId) && independent(member)
    );
    if (!reviewer)
      return escalate(
        "missing_reviewer",
        `Required reviewer ${
          missing ?? gate.attempt!.memberId
        } cannot independently review this implementation. The captain must resolve the reviewer assignment.`
      );
    const next: Task = {
      ...contract(gate),
      id: randomUUID(),
      kind: "review",
      title: `Review round ${round}: ${source.title}`,
      description: gate.description,
      memberId: reviewer.id,
      dependencies: [source.id],
      reviewedTaskId: source.id,
      sourceGateTaskId: gate.id,
      loopRootTaskId: gate.loopRootTaskId ?? gate.id,
      repairAttempts,
      round,
      contractVersion: 1,
      status: "pending",
    };
    appendFollowUp(team, gate, [next], next);
    return;
  }
  if (gate.kind === "review" && gate.verdict !== "needs_revision") return;
  if (round > policy.maxRounds)
    return escalate(
      "max_rounds",
      `The review reached its ${policy.maxRounds}-round limit. The captain must inspect the unresolved findings.`
    );
  if (repairAttempts > policy.maxRepairAttempts)
    return escalate(
      "max_repairs",
      `The implementation reached its ${policy.maxRepairAttempts}-repair limit. The captain must inspect the unresolved findings.`
    );
  const reviewer =
    team.members.find(
      (member) =>
        member.id === (gate.attempt?.memberId ?? gate.memberId) &&
        independent(member)
    ) ??
    (gate.kind === "verification" ? team.members.find(independent) : undefined);
  if (!reviewer)
    return escalate(
      "missing_reviewer",
      "No independent reviewer is available for the next round. The captain must assign a reviewer who did not author this implementation."
    );
  const findings = repairFindings(gate);
  if (!findings.length)
    return escalate(
      "invalid_repair",
      "The failed gate has no unresolved findings or failed checks. The captain must clarify the repair requirements."
    );
  if (!source.inScope?.length || !source.verify?.length)
    return escalate(
      "invalid_repair",
      "The source contract has no repair scope or verification requirements. The captain must define a repair contract."
    );
  const invalidFinding = findings.find(
    (finding) => finding.file && pathFailure(source, finding.file)
  );
  if (invalidFinding)
    return escalate(
      "invalid_repair",
      `Finding ${invalidFinding.id} names a path outside the source contract: ${invalidFinding.file}. The captain must resolve the scope before repair.`
    );
  const canRepair = (member: Team["members"][number]) =>
    activeMember(member) &&
    member.id !== reviewer.id && !policy.requiredReviewerMemberIds.includes(member.id);
  const authorId = source.attempt.memberId;
  const implementer = team.members.find((member) => member.id === authorId && canRepair(member))
    ?? team.members.find(canRepair);
  if (!implementer)
    return escalate(
      "missing_implementer",
      "No active member can repair this work while preserving independent review. Add an implementer or explicitly reassign the work.",
    );
  const repair: Task = {
    ...contract(source),
    id: randomUUID(),
    kind: "repair",
    title: `Repair round ${round}: ${source.title}`,
    description: `Resolve findings from ${gate.id}: ${gate.result}`,
    acceptance: [
      ...new Set([
        ...(source.acceptance ?? []),
        ...findings.map((finding) => finding.requiredFix),
      ]),
    ],
    verify: [...new Set([...(source.verify ?? []), ...(gate.verify ?? [])])],
    memberId: implementer.id,
    dependencies: [source.id],
    sourceTaskId: source.id,
    sourceFindingIds: findings.map((finding) => finding.id),
    sourceFindings: findings,
    sourceGateTaskId: gate.id,
    sourceAttemptId: source.attempt!.id,
    sourceContractVersion: source.contractVersion,
    loopRootTaskId: gate.loopRootTaskId ?? gate.id,
    authorAgentIds: authors,
    repairAttempts,
    round,
    contractVersion: 1,
    status: "pending",
  };
  const recheck: Task = {
    ...contract(gate),
    id: randomUUID(),
    kind: gate.kind,
    title: `${
      gate.kind === "verification" ? "Verification" : "Review"
    } round ${round}: ${source.title}`,
    description: gate.description,
    memberId: reviewer.id,
    dependencies: [repair.id],
    ...(gate.kind === "review"
      ? { reviewedTaskId: repair.id }
      : { sourceTaskId: repair.id }),
    coverageOf: [...new Set([...(gate.coverageOf ?? []), gate.id])],
    sourceGateTaskId: gate.id,
    loopRootTaskId: gate.loopRootTaskId ?? gate.id,
    repairAttempts,
    round,
    contractVersion: 1,
    status: "pending",
  };
  const replacements = new Map<string, string>();
  const verifications: Task[] = [];
  if (gate.kind === "review") {
    for (const previous of team.tasks) {
      if (
        previous.kind !== "verification" ||
        previous.status !== "completed" ||
        implementationTarget(team, previous)?.id !== source.id
      )
        continue;
      const previousVerifierId = previous.attempt?.memberId ?? previous.memberId;
      const verifier = team.members.find((member) => member.id === previousVerifierId && activeMember(member));
      const verification: Task = {
        ...contract(previous),
        id: randomUUID(),
        kind: "verification",
        title: `Verification round ${round}: ${previous.title}`,
        description: previous.description,
        memberId: verifier?.id,
        dependencies: [repair.id],
        sourceTaskId: repair.id,
        sourceGateTaskId: gate.id,
        loopRootTaskId: gate.loopRootTaskId ?? gate.id,
        repairAttempts,
        round,
        coverageOf: [...new Set([...(previous.coverageOf ?? []), previous.id])],
        contractVersion: 1,
        status: "pending",
      };
      replacements.set(previous.id, verification.id);
      verifications.push(verification);
    }
    recheck.dependencies.push(...verifications.map((task) => task.id));
  }
  appendFollowUp(
    team,
    gate,
    [repair, ...verifications, recheck],
    recheck,
    repair,
    replacements
  );
}

export function qualityWorkCompleted(team: Team) {
  const satisfied = (task: Task, seen = new Set<string>()): boolean => {
    if (seen.has(task.id) || task.escalation) return false;
    seen.add(task.id);
    if (task.followUpTaskIds?.length)
      return task.followUpTaskIds.every((id) => {
        const next = team.tasks.find((item) => item.id === id);
        return next && satisfied(next, new Set(seen));
      });
    return task.status === "completed";
  };
  return team.tasks.every((task) => satisfied(task));
}
