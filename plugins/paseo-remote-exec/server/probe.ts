import { spawn } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import type { RemoteExecSettings, ToolchainInfo } from "../shared/contracts.ts";
import { isEsrch } from "./process-utils.ts";

export interface ToolchainProbeSpec {
  name: string;
  command: string;
  args: string[];
}

const BUILTIN_TOOLCHAINS: readonly ToolchainProbeSpec[] = [
  { name: "go", command: "go", args: ["version"] },
  { name: "golangci-lint", command: "golangci-lint", args: ["--version"] },
  { name: "git", command: "git", args: ["--version"] },
  { name: "node", command: "node", args: ["--version"] },
  { name: "npm", command: "npm", args: ["--version"] },
  { name: "pnpm", command: "pnpm", args: ["--version"] },
  { name: "bun", command: "bun", args: ["--version"] },
  { name: "python3", command: "python3", args: ["--version"] },
  { name: "uv", command: "uv", args: ["--version"] },
  { name: "rustc", command: "rustc", args: ["--version"] },
  { name: "cargo", command: "cargo", args: ["--version"] },
  { name: "make", command: "make", args: ["--version"] },
  { name: "gcc", command: "gcc", args: ["--version"] },
  { name: "docker", command: "docker", args: ["--version"] },
  { name: "kubectl", command: "kubectl", args: ["version", "--client", "--short"] },
  { name: "protoc", command: "protoc", args: ["--version"] },
];

const PROBE_TIMEOUT_MS = 1_500;
const PROBE_CACHE_TTL_MS = 5 * 60 * 1_000;
const INFO_AWAIT_BUDGET_MS = 2_500;

function normalizeArch(arch: string): string {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  return arch;
}

function runDetachedProbe(
  command: string,
  args: string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    let child;
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch {
      resolve({ stdout: "", stderr: "", exitCode: null });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const MAX_OUT = 8192;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
      });
    };

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (err) {
        if (!isEsrch(err)) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    };

    const timer = setTimeout(() => {
      killGroup();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < MAX_OUT) {
        const take = chunk.subarray(0, MAX_OUT - stdoutBytes);
        stdoutChunks.push(take);
        stdoutBytes += take.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_OUT) {
        const take = chunk.subarray(0, MAX_OUT - stderrBytes);
        stderrChunks.push(take);
        stderrBytes += take.byteLength;
      }
    });
    let exitCode: number | null = null;
    child.on("error", () => finish(null));
    child.on("exit", (code) => {
      exitCode = code;
      killGroup();
    });
    child.on("close", (code) => {
      finish(code ?? exitCode);
    });
  });
}

async function resolveExecutablePath(command: string): Promise<string | null> {
  if (command.includes("/")) return command;
  const which = await runDetachedProbe("which", [command], 1_000);
  if (which.exitCode !== 0) return null;
  const line = which.stdout.trim().split(/\r?\n/)[0]?.trim();
  return line || null;
}

async function probeSingleToolchain(spec: ToolchainProbeSpec): Promise<ToolchainInfo | null> {
  const resolvedPath = await resolveExecutablePath(spec.command);
  if (!resolvedPath) return null;
  let result = await runDetachedProbe(resolvedPath, spec.args);
  // kubectl >=1.28 removed --short; fall back to `kubectl version --client`
  if (result.exitCode !== 0 && spec.name === "kubectl") {
    result = await runDetachedProbe(resolvedPath, ["version", "--client"]);
  }
  if (result.exitCode !== 0) return null;
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!firstLine) return null;
  return {
    name: spec.name,
    version: firstLine.slice(0, 200),
    path: resolvedPath,
  };
}

export async function readMemoryStats(): Promise<{
  totalBytes: number;
  availableBytes: number;
  freeBytes: number;
  usedPct: number;
}> {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  let availableBytes = freeBytes;

  if (process.platform === "linux") {
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (match?.[1]) {
        availableBytes = Number.parseInt(match[1], 10) * 1024;
      }
    } catch {
      // Fall back to os.freemem()
    }
  }

  const clampedAvail = Math.max(0, Math.min(totalBytes, availableBytes));
  const usedPct =
    totalBytes > 0 ? Math.round(((totalBytes - clampedAvail) / totalBytes) * 1000) / 10 : 0;

  return {
    totalBytes,
    availableBytes: clampedAvail,
    freeBytes,
    usedPct,
  };
}

export async function readDiskStats(
  targetPath: string,
): Promise<{ path: string; totalBytes: number; availableBytes: number } | null> {
  try {
    const stats = await statfs(targetPath);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(totalBytes) || !Number.isFinite(availableBytes)) return null;
    return {
      path: targetPath,
      totalBytes: Math.max(0, Math.floor(totalBytes)),
      availableBytes: Math.max(0, Math.floor(availableBytes)),
    };
  } catch {
    return null;
  }
}

export function readMachineAndCpuStats() {
  const cpus = os.cpus();
  const [l1 = 0, l5 = 0, l15 = 0] = os.loadavg();
  return {
    machine: {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      normalizedArch: normalizeArch(os.arch()),
      release: os.release(),
      uptimeSec: Math.max(0, Math.floor(os.uptime())),
    },
    cpu: {
      cores: Math.max(1, cpus.length),
      model: cpus[0]?.model?.trim() || "unknown",
      loadAvg1m: Math.round(l1 * 100) / 100,
      loadAvg5m: Math.round(l5 * 100) / 100,
      loadAvg15m: Math.round(l15 * 100) / 100,
    },
  };
}

export class ToolchainProber {
  private cached: ToolchainInfo[] = [];
  private probedAt: string | null = null;
  private probedAtMs = 0;
  private inFlight: Promise<ToolchainInfo[]> | null = null;
  private extraSignature = "";

  async getToolchains(
    extraToolchains: RemoteExecSettings["extraToolchains"],
    options?: { refresh?: boolean; awaitBudgetMs?: number },
  ): Promise<{ toolchains: ToolchainInfo[]; probedAt: string | null; probing: boolean }> {
    const sig = JSON.stringify(extraToolchains);
    const expired =
      this.probedAtMs === 0 ||
      Date.now() - this.probedAtMs > PROBE_CACHE_TTL_MS ||
      sig !== this.extraSignature;

    if (options?.refresh || expired) {
      this.extraSignature = sig;
      this.startProbe(extraToolchains);
    }

    if (!this.inFlight) {
      return { toolchains: this.cached, probedAt: this.probedAt, probing: false };
    }

    const budget = options?.awaitBudgetMs ?? INFO_AWAIT_BUDGET_MS;
    const completed = await Promise.race([
      this.inFlight.then(() => true),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), budget);
        t.unref?.();
      }),
    ]);

    return {
      toolchains: this.cached,
      probedAt: this.probedAt,
      probing: !completed && this.inFlight !== null,
    };
  }

  private startProbe(extraToolchains: RemoteExecSettings["extraToolchains"]): void {
    if (this.inFlight) return;
    const specs: ToolchainProbeSpec[] = [...BUILTIN_TOOLCHAINS];
    const seen = new Set(specs.map((s) => s.name));
    for (const extra of extraToolchains) {
      if (seen.has(extra.name)) continue;
      seen.add(extra.name);
      specs.push({ name: extra.name, command: extra.command, args: extra.args });
    }

    const run = (async () => {
      const results = await Promise.all(specs.map((spec) => probeSingleToolchain(spec)));
      const found = results.filter((item): item is ToolchainInfo => item !== null);
      this.cached = found;
      this.probedAtMs = Date.now();
      this.probedAt = new Date(this.probedAtMs).toISOString();
      return found;
    })();

    this.inFlight = run;
    void run
      .finally(() => {
        if (this.inFlight === run) this.inFlight = null;
      })
      .catch(() => undefined);
  }
}
