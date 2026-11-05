import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Team } from "../shared/contracts.ts";

type Task = Team["tasks"][number];
const exec = promisify(execFile);

export function taskWorkspaceBinding(team: Team, task: Task, visited = new Set<string>()): string | undefined {
  if (visited.has(task.id)) throw new Error(`Task ${task.id}: workspace inheritance contains a cycle.`);
  visited.add(task.id);
  if (task.workspaceId) return task.workspaceId;
  const source = team.tasks.find((item) => item.id === (task.reviewedTaskId ?? task.sourceTaskId));
  return source ? taskWorkspaceBinding(team, source, visited) : undefined;
}

export function taskWorkspaceId(team: Team, task: Task): string {
  return taskWorkspaceBinding(team, task) ?? team.workspaceId;
}

export function taskCwd(team: Team, task: Task): string {
  return task.attempt?.cwd ?? team.cwd;
}

export async function resolveTaskWorkspace(team: Team, task: Task, paseo: AgentToolContext["paseo"]) {
  const workspaceId = taskWorkspaceId(team, task);
  if (workspaceId === team.workspaceId) return { workspaceId, cwd: team.cwd };
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.archivingAt)
    throw new Error(`Task ${task.id}: workspace ${workspaceId} is unavailable.`);
  const cwd = workspace.workspaceDirectory;
  const common = async (path: string) => realpath((await exec("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 5000 })).stdout.trim());
  if (await common(cwd) !== await common(team.cwd))
    throw new Error(`Task ${task.id}: workspace must belong to the captain's Git repository.`);
  return { workspaceId, cwd };
}

export async function validateTaskWorkspaces(team: Team, paseo: AgentToolContext["paseo"]) {
  for (const task of team.tasks) await resolveTaskWorkspace(team, task, paseo);
}
