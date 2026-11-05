import { taskCwd } from "./task-workspace.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Team, TaskUpdate } from "../shared/contracts.ts";
import type {
  ArtifactSnapshot,
  ArtifactFreshness,
  Delivery,
} from "../shared/artifacts.ts";

type Task = Team["tasks"][number];
const exec = promisify(execFile);
const writes = (task: Task) =>
  ["implementation", "repair", "integration"].includes(task.kind);
const matches = (path: string, scope: string) =>
  scope.endsWith("/") ? path.startsWith(scope) : path === scope;
const valid = (path: string) =>
  !path.includes("\\") &&
  !path.includes("\0") &&
  !/^[A-Za-z]:/.test(path) &&
  path
    .replace(/\/$/, "")
    .split("/")
    .every((p) => p && ![".", "..", "~"].includes(p));
const excluded = (path: string) =>
  path
    .split("/")
    .some(
      (p) =>
        [".git", "node_modules", ".env", "secrets"].includes(p) ||
        p.startsWith(".env.") ||
        p.startsWith("id_rsa")
    );

function related(team: Team, task: Task, visited = new Set<string>()): Task[] {
  if (visited.has(task.id)) return [];
  visited.add(task.id);
  return [
    task,
    ...[...task.dependencies, task.sourceTaskId, task.reviewedTaskId].flatMap(
      (id) => {
        const item = team.tasks.find((t) => t.id === id);
        return item ? related(team, item, visited) : [];
      }
    ),
  ];
}
function scopesFor(team: Team, task: Task) {
  const tasks = ["review", "verification", "integration", "repair"].includes(
    task.kind
  )
    ? related(team, task)
    : [task];
  return [...new Set(tasks.flatMap((item) => item.inScope ?? []))].sort();
}

// Every path segment is inspected before traversal; symlinks are coverage gaps, never read targets.
async function capture(
  team: Team,
  task: Task,
  workspace = false,
  cwd = taskCwd(team, task)
): Promise<ArtifactSnapshot> {
  const scopes = scopesFor(team, task);
  const entries: ArtifactSnapshot["entries"] = [];
  const gaps: ArtifactSnapshot["gaps"] = [];
  const gap = (path: string, reason: string) => {
    if (!gaps.some((g) => g.path === path && g.reason === reason))
      gaps.push({ path, reason });
  };
  let root: string;
  try {
    root = await realpath(cwd);
  } catch {
    root = cwd;
    gap(".", "Workspace cannot be resolved");
  }
  let source: ArtifactSnapshot["source"] = "filesystem";
  let gitHead: string | undefined;
  let ignored: string[] = [];
  try {
    await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], {
      timeout: 5000,
    });
    source = "git_filesystem";
    try {
      gitHead = (
        await exec("git", ["-C", root, "rev-parse", "HEAD"], { timeout: 5000 })
      ).stdout.trim();
    } catch {}
    ignored = (
      await exec(
        "git",
        [
          "-C",
          root,
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "-z",
        ],
        { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
      )
    ).stdout
      .split("\0")
      .filter(Boolean);
  } catch (error) {
    if (source === "git_filesystem")
      gap(".", "Git ignored paths cannot be enumerated");
    else if (
      !String((error as { stderr?: string }).stderr).includes(
        "not a git repository"
      )
    )
      gap(
        ".",
        "Git workspace capability is unavailable; ignored-path coverage cannot be determined"
      );
  }
  const seen = new Set<string>();
  let count = 0;
  async function walk(path: string) {
    if (seen.has(path)) return;
    if (count >= 5000) {
      gap(".", "Snapshot exceeds 5000 paths");
      return;
    }
    seen.add(path);
    count += 1;
    if (excluded(path)) {
      gap(
        path,
        "Protected or dependency path is excluded from content capture"
      );
      return;
    }
    if (
      ignored.some((p) => matches(path, p) || path === p.replace(/\/$/, ""))
    ) {
      gap(path, "Git ignored path is outside snapshot coverage");
      return;
    }
    try {
      const parts = path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        const s = await lstat(join(root, prefix));
        if (s.isSymbolicLink()) {
          gap(prefix, "Symlink paths are outside snapshot coverage");
          return;
        }
      }
      const absolute = join(root, path);
      const stats = await lstat(absolute);
      if (stats.isDirectory()) {
        const children = (await readdir(absolute)).sort();
        for (const child of children) await walk(`${path}/${child}`);
        const after = await lstat(absolute);
        if (after.ino !== stats.ino || after.mtimeMs !== stats.mtimeMs)
          gap(path, "Directory changed during snapshot capture");
      } else if (stats.isFile()) {
        if (stats.size > 16 * 1024 * 1024) {
          gap(path, "File exceeds the 16 MiB snapshot limit");
          return;
        }
        const file = await open(
          absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW
        );
        try {
          const before = await file.stat();
          const resolved = relative(root, await realpath(absolute));
          const pathStats = await lstat(absolute);
          if (
            isAbsolute(resolved) ||
            resolved === ".." ||
            resolved.startsWith(`..${sep}`) ||
            pathStats.isSymbolicLink() ||
            pathStats.ino !== before.ino ||
            pathStats.dev !== before.dev
          ) {
            gap(
              path,
              "Path changed or resolved outside the workspace before reading"
            );
            return;
          }
          const hash = createHash("sha256");
          const buffer = Buffer.alloc(64 * 1024);
          let size = 0;
          for (;;) {
            const { bytesRead } = await file.read(
              buffer,
              0,
              buffer.length,
              null
            );
            if (!bytesRead) break;
            size += bytesRead;
            if (size > 16 * 1024 * 1024) {
              gap(path, "File exceeds the 16 MiB snapshot limit");
              return;
            }
            hash.update(buffer.subarray(0, bytesRead));
          }
          const digest = hash.digest("hex");
          const after = await file.stat();
          const current = await lstat(absolute);
          if (
            before.ino !== current.ino ||
            before.dev !== current.dev ||
            before.size !== after.size ||
            before.size !== size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs
          ) {
            gap(path, "File changed during snapshot capture");
            return;
          }
          entries.push({ path, digest, mode: after.mode & 0o777 });
        } finally {
          await file.close();
        }
      } else gap(path, "Path is not a regular file or directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        gap(
          path,
          `Path cannot be read (${
            (error as NodeJS.ErrnoException).code ?? "EIO"
          })`
        );
    }
  }
  const paths = workspace
    ? await readdir(root).catch(() => {
        gap(".", "Workspace cannot be enumerated");
        return [];
      })
    : scopes;
  for (const scope of paths) {
    if (!valid(scope)) {
      gap(scope, "Invalid workspace-relative scope");
      continue;
    }
    await walk(scope.replace(/\/$/, ""));
  }
  if (!scopes.length && task.kind !== "requirements")
    gap(".", "No content scope is defined for this quality task");
  entries.sort((a, b) => a.path.localeCompare(b.path));
  gaps.sort((a, b) => a.path.localeCompare(b.path));
  const content = { scopes, entries, gaps };
  return {
    ...content,
    id: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
    at: new Date().toISOString(),
    source,
    gitHead,
    attemptId: task.attempt!.id,
    contractVersion: task.contractVersion,
  };
}

function changed(before: ArtifactSnapshot, after: ArtifactSnapshot) {
  const previous = new Map(
    before.entries.map((e) => [e.path, `${e.digest}:${e.mode}`])
  );
  const current = new Map(
    after.entries.map((e) => [e.path, `${e.digest}:${e.mode}`])
  );
  return [...new Set([...previous.keys(), ...current.keys()])]
    .filter((path) => previous.get(path) !== current.get(path))
    .sort();
}
function freshness(
  task: Task,
  snapshot: ArtifactSnapshot | undefined,
  current: ArtifactSnapshot
): ArtifactFreshness {
  const checkedAt = current.at;
  if (!snapshot)
    return {
      status: "missing",
      checkedAt,
      changedPaths: [],
      reasons: ["No recorded content snapshot"],
    };
  const changedPaths = changed(snapshot, current);
  const reasons = [...snapshot.gaps, ...current.gaps].map(
    (g) => `${g.path}: ${g.reason}`
  );
  if (snapshot.contractVersion !== task.contractVersion)
    reasons.push("Snapshot contract version is stale");
  if (JSON.stringify(snapshot.scopes) !== JSON.stringify(current.scopes))
    reasons.push("Snapshot does not cover the current content scopes");
  return {
    status: reasons.length
      ? "incomplete"
      : changedPaths.length
      ? "stale"
      : "current",
    checkedAt,
    changedPaths,
    reasons: [
      ...new Set([
        ...reasons,
        ...changedPaths.map((path) => `${path}: content changed`),
      ]),
    ],
  };
}

export async function prepareArtifactEvidence(
  team: Team,
  task: Task,
  update: TaskUpdate
) {
  const current = await capture(team, task);
  if (update.status === "in_progress") {
    if (
      !task.artifactBaseline ||
      task.artifactBaseline.attemptId !== task.attempt!.id ||
      task.artifactBaseline.contractVersion !== task.contractVersion
    ) {
      task.artifactBaseline = current;
      if (writes(task))
        task.workspaceBaseline = await capture(team, task, true);
    }
    return;
  }
  const baseline = task.artifactBaseline;
  if (update.status === "completed") {
    if (!baseline)
      throw new Error(
        "Content baseline is missing; begin the task before reporting evidence."
      );
    const state = freshness(task, baseline, current);
    if (state.status === "incomplete")
      throw new Error(
        `Incomplete content coverage: ${state.reasons.join("; ")}`
      );
    if (
      ["review", "verification", "integration"].includes(task.kind) &&
      state.status !== "current"
    )
      throw new Error(
        `Content changed while evaluating this task: ${state.reasons.join(
          "; "
        )}. Run a new task against the current content.`
      );
    const sources = task.kind === "review"
      ? [team.tasks.find((item) => item.id === task.reviewedTaskId)!]
      : task.kind === "verification"
        ? related(team, task).filter((item) => item.id !== task.id && writes(item))
        : [];
    const targets = sources.filter((source) => !sources.some((other) => other.id !== source.id && descended(team, other, source.id)));
    for (const target of targets) {
      const targetState = freshness(
        target,
        target.artifactSnapshot,
        await capture(team, target, false, taskCwd(team, task))
      );
      if (targetState.status !== "current")
        throw new Error(
          `Verification or review target content is not current: ${targetState.reasons.join(
            "; "
          )}. Complete a repair task before reviewing changed content.`
        );
    }
    const actualPaths = changed(baseline, current);
    let otherTaskPaths: string[] = [];
    let observationGaps: ArtifactSnapshot["gaps"] = [];
    const undeclared = actualPaths.filter(
      (path) => !update.changedPaths?.includes(path)
    );
    if (undeclared.length)
      throw new Error(
        `Scope audit found undeclared content changes: ${undeclared.join(", ")}`
      );
    if (writes(task)) {
      const ambiguous = actualPaths.filter((path) =>
        team.tasks.some(
          (other) =>
            other.id !== task.id &&
              taskCwd(team, other) === taskCwd(team, task) &&
            writes(other) &&
            ["claimed", "in_progress"].includes(other.status) &&
            other.inScope?.some((s) => matches(path, s))
        )
      );
      if (ambiguous.length)
        throw new Error(
          `Shared workspace ownership is ambiguous for: ${ambiguous.join(
            ", "
          )}. Resolve overlapping active task scopes before completing.`
        );
      if (!task.workspaceBaseline)
        throw new Error(
          "Workspace scope baseline is missing; begin the task again before completion."
        );
      const workspace = await capture(team, task, true);
      const outside = changed(task.workspaceBaseline, workspace).filter(
        (path) => !current.scopes.some((scope) => matches(path, scope))
      );
      const unattributed = outside.filter(
        (path) =>
          !team.tasks.some(
            (other) =>
              other.id !== task.id &&
              taskCwd(team, other) === taskCwd(team, task) &&
              writes(other) &&
              other.attempt &&
              other.inScope?.some((scope) => matches(path, scope)) &&
              !other.outOfScope?.some((scope) => matches(path, scope))
          )
      );
      if (unattributed.length)
        throw new Error(
          `Scope audit found unattributed outside changes: ${unattributed.join(
            ", "
          )}. Identify their owning task before completion.`
        );
      otherTaskPaths = outside;
      observationGaps = [
        ...task.workspaceBaseline.gaps,
        ...workspace.gaps,
      ].filter(
        (g, index, gaps) =>
          gaps.findIndex(
            (other) => other.path === g.path && other.reason === g.reason
          ) === index
      );
    }
    if (task.kind === "integration") {
      const delivery = await auditDelivery(team, task.id);
      if (delivery.issues.length)
        throw new Error(
          `Current delivery evidence is incomplete: ${delivery.issues
            .map((i) => `${i.taskId}: ${i.reason}`)
            .join("; ")}`
        );
    }
    return {
      snapshot: current,
      audit: {
        source: "workspace_snapshot" as const,
        status: "passed" as const,
        paths: actualPaths,
        declaredPaths: update.changedPaths ?? [],
        otherTaskPaths,
        observationGaps,
        evidence:
          "Compared task-start and completion bytes within the declared content scopes; path ownership is based on task scopes and member declarations.",
      },
    };
  }
  return { snapshot: current };
}

function covers(replacement: Task, original: Task) {
  return (
    original.acceptance?.every((criterion) =>
      replacement.acceptance?.includes(criterion)
    ) &&
    (original.verify ?? []).every((command) =>
      replacement.verify?.includes(command)
    ) &&
    (original.artifactSnapshot?.scopes ?? original.inScope ?? []).every(
      (scope) =>
        replacement.artifactSnapshot?.scopes.some(
          (s) => scope === s || (s.endsWith("/") && scope.startsWith(s))
        )
    )
  );
}
function descended(team: Team, task: Task, targetId: string): boolean {
  const seen = new Set<string>();
  let cursor: Task | undefined = task;
  while (cursor && !seen.has(cursor.id)) {
    if (cursor.id === targetId) return true;
    seen.add(cursor.id);
    cursor = team.tasks.find((t) => t.id === cursor!.sourceTaskId);
  }
  return false;
}
function replacementFor(team: Team, task: Task, candidates: Task[]) {
  return candidates.find((candidate) => {
    if (
      candidate.id === task.id ||
      candidate.status !== "completed" ||
      candidate.artifactFreshness?.status !== "current" ||
      candidate.escalation ||
      !covers(candidate, task)
    )
      return false;
    if (task.kind === "requirements")
      return (
        candidate.kind === "requirements" &&
        candidate.verdict === "pass" &&
        candidate.coverageOf?.includes(task.id)
      );
    if (task.kind === "implementation" || task.kind === "repair")
      return candidate.kind === "repair" && descended(team, candidate, task.id);
    if (task.kind === "verification")
      return (
        candidate.kind === "verification" &&
        candidate.coverageOf?.includes(task.id) &&
        related(team, candidate).some(
          (t) =>
            writes(t) &&
            related(team, task).some(
              (source) => writes(source) && descended(team, t, source.id)
            )
        )
      );
    if (task.kind === "review") {
      const target = team.tasks.find((t) => t.id === candidate.reviewedTaskId);
      return (
        candidate.kind === "review" &&
        candidate.verdict === "pass" &&
        target &&
        task.reviewedTaskId &&
        descended(team, target, task.reviewedTaskId) &&
        (task.findings ?? [])
          .filter((f) => !f.resolved)
          .every((f) =>
            related(team, target).some((t) =>
              t.sourceFindingIds?.includes(f.id)
            )
          )
      );
    }
    return false;
  });
}

export async function auditDelivery(
  team: Team,
  integrationId?: string
): Promise<Delivery> {
  const integrationTarget = team.tasks.find((t) => t.id === integrationId) ?? team.tasks.findLast((t) => t.kind === "integration" && t.status === "completed");
  const deliveryCwd = integrationTarget ? taskCwd(team, integrationTarget) : undefined;
  for (const task of team.tasks.filter((t) => t.kind !== "work" && t.attempt)) {
    task.artifactFreshness = freshness(
      task,
      task.artifactSnapshot,
      await capture(team, task, false, deliveryCwd)
    );
  }
  const integration =
    team.tasks.find((t) => t.id === integrationId) ??
    team.tasks.findLast((t) => t.kind === "integration");
  const candidates =
    integration && integrationId
      ? team.tasks.filter(
          (t) =>
            t.id !== integration.id &&
            !related(team, t).some((ancestor) => ancestor.id === integration.id)
        )
      : team.tasks;
  const required = candidates.filter((t) => t.kind !== "work");
  const issues: Delivery["issues"] = [];
  const tasks: Delivery["tasks"] = [];
  const issue = (taskId: string, reason: string) =>
    issues.push({ taskId, reason });
  for (const task of required) {
    if (task.escalation) issue(task.id, task.escalation.reason);
    for (const followUpId of task.followUpTaskIds ?? []) {
      const followUp = team.tasks.find(
        (candidate) => candidate.id === followUpId
      );
      if (
        !followUp ||
        (followUp.status !== "completed" &&
          !replacementFor(team, followUp, candidates))
      )
        issue(
          task.id,
          `Required follow-up ${followUpId} is ${followUp?.status ?? "missing"}`
        );
    }
    const replacement = replacementFor(team, task, candidates);
    const evidence = replacement ?? task;
    tasks.push({
      taskId: task.id,
      status: task.status,
      result: task.result,
      evidenceTaskId: evidence.id,
      snapshotId: evidence.artifactSnapshot?.id,
    });
    if (evidence.status !== "completed")
      issue(task.id, `${evidence.id} is ${evidence.status}`);
    else if (evidence.artifactFreshness?.status !== "current")
      issue(
        task.id,
        `${evidence.id} evidence is ${
          evidence.artifactFreshness?.status ?? "missing"
        }: ${
          evidence.artifactFreshness?.reasons.join("; ") ??
          "No content snapshot"
        }`
      );
    if (
      evidence.status === "completed" &&
      (evidence.evidenceContractVersion !== evidence.contractVersion ||
        evidence.scopeAudit?.status !== "passed")
    )
      issue(task.id, "Current contract and scope evidence are required");
  }
  if (integration) {
    for (const task of required.filter(
      (t) =>
        ["implementation", "repair"].includes(t.kind) &&
        !replacementFor(team, t, candidates)
    )) {
      if (
        !candidates.some(
          (review) =>
            review.kind === "review" &&
            review.status === "completed" &&
            review.verdict === "pass" &&
            review.artifactFreshness?.status === "current" &&
            review.reviewedTaskId === task.id &&
            review.reviewedAttemptId === task.attempt?.id
        )
      )
        issue(task.id, "A current independent passed review is required");
    }
    if (
      !integrationId &&
      integration.status === "completed" &&
      integration.artifactFreshness?.status !== "current"
    )
      issue(
        integration.id,
        "Integrated content changed or snapshot coverage is incomplete"
      );
  }
  return {
    status: issues.length
      ? "blocked"
      : integration?.status === "completed"
      ? "passed"
      : "pending",
    checkedAt: new Date().toISOString(),
    issues,
    tasks,
  };
}
