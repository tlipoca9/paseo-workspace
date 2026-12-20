import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SNAPSHOT_TIMEOUT_MS = 1500;

async function safeGit(args: string[], cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    return stdout.trimEnd();
  } catch {
    return null;
  }
}

export async function buildWorkspaceSnapshot(cwd: string): Promise<string | null> {
  const [branch, status, entries] = await Promise.all([
    safeGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
    safeGit(["status", "--short"], cwd),
    readdir(cwd, { withFileTypes: true }).catch(() => null),
  ]);

  const lines: string[] = [];
  if (branch) {
    lines.push(`git branch: ${branch}`);
  }
  if (status !== null) {
    const statusLines = status ? status.split(/\r?\n/) : [];
    if (statusLines.length === 0) {
      lines.push("git status: clean");
    } else {
      const shown = statusLines.slice(0, 12);
      const extra = statusLines.length > 12 ? ` (+${statusLines.length - 12} more)` : "";
      lines.push(`git status (${statusLines.length} changed${extra}):\n${shown.join("\n")}`);
    }
  }
  if (entries && entries.length > 0) {
    const names = entries
      .filter((e) => e.name !== ".git" && e.name !== "node_modules")
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 25);
    if (names.length > 0) {
      lines.push(`top-level: ${names.join(", ")}`);
    }
  }

  if (lines.length === 0) return null;
  return `[Paseo Workspace Snapshot]\n${lines.join("\n")}`;
}
