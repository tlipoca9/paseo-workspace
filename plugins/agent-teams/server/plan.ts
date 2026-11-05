import { memberIdSchema, type Plan } from "../shared/contracts.ts";
import { validateQualityPlan } from "./quality.ts";

export function validatePlan(plan: Pick<Plan, "members" | "tasks" | "reviewPolicy">, maxMembers = 8) {
  validateQualityPlan(plan.tasks);
  const activeMembers = plan.members.filter((member) => !("removedAt" in member && member.removedAt));
  if (activeMembers.length < 1 || activeMembers.length > maxMembers)
    throw new Error(`A team needs between 1 and ${maxMembers} members.`);
  const members = new Set(plan.members.map((member) => member.id));
  for (const member of plan.members) memberIdSchema.parse(member.id);
  for (const reviewer of plan.reviewPolicy?.requiredReviewerMemberIds ?? []) {
    if (!members.has(reviewer)) throw new Error(`Required reviewer ${reviewer} is not a team member.`);
  }
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  if (members.size !== plan.members.length || tasks.size !== plan.tasks.length)
    throw new Error("Member and task IDs must be unique.");
  for (const task of plan.tasks) {
    if (task.memberId && !members.has(task.memberId))
      throw new Error(`Task ${task.id} refers to an unknown member.`);
    if (task.dependencies.some((id) => !tasks.has(id)))
      throw new Error(`Task ${task.id} refers to an unknown dependency.`);
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error("Task dependencies contain a cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of tasks.get(id)!.dependencies) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of tasks.keys()) visit(id);
}
