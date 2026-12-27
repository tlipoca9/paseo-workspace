import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { MAX_CPU_HISTORY, METRICS_INTERVAL_MS, type Metrics } from "../shared/metrics.ts";

const execFileAsync = promisify(execFile);

function cpuTicks() {
  const cores = os.cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.sys + times.nice + times.irq + times.idle;
  }
  return { cores: cores.length, idle, total };
}

export function cpuPercent(start: ReturnType<typeof cpuTicks>, end: ReturnType<typeof cpuTicks>) {
  const total = end.total - start.total;
  const idle = end.idle - start.idle;
  if (total <= 0 || idle < 0 || idle > total || start.cores !== end.cores) return null;
  return Math.round(100 * (total - idle) / total);
}

// macOS os.freemem() excludes inactive/purgeable cache; vm_stat active+wired+compressed reflects real pressure.
export function parseMacVmStatUsedBytes(stdout: string): number | null {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label: string) => {
    const match = new RegExp(`${label}:\\s+(\\d+)\\.`, "i").exec(stdout);
    return match ? Number(match[1]) : 0;
  };
  const usedPages =
    readPages("Pages active") +
    readPages("Pages wired down") +
    readPages("Pages occupied by compressor");
  return usedPages > 0 ? usedPages * pageSize : null;
}

async function sampleUsedMemory(total: number): Promise<number> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("vm_stat", [], { timeout: 800, maxBuffer: 64 * 1024 });
      const used = parseMacVmStatUsedBytes(stdout);
      if (used !== null) return Math.max(0, Math.min(total, used));
    } catch {
      // Fallback to os.freemem below.
    }
  }
  return Math.max(0, Math.min(total, total - os.freemem()));
}

async function sampleDisk(): Promise<NonNullable<Metrics["disk"]> | null> {
  try {
    const mount = "/";
    const stats = await statfs(mount);
    const total = Number(stats.blocks) * Number(stats.bsize);
    const free = Math.max(0, Number(stats.bavail) * Number(stats.bsize));
    if (!Number.isFinite(total) || total <= 0) return null;
    return { mount, used: Math.max(0, total - free), free, total };
  } catch {
    return null;
  }
}

// BSD and procps both print elapsed time as [[days-]hh:]mm:ss.
function parseProcess(line: string) {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(line);
  if (!match) return null;
  const [, pid, parent, cpu, rss, days, hours, minutes, seconds, command] = match;
  const elapsedHours = Number(days ?? 0) * 24 + Number(hours ?? 0);
  const uptimeMs = ((elapsedHours * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
  return {
    parent: Number(parent),
    usage: {
      pid: Number(pid), name: command!.trim().split("/").pop()!,
      cpu: Number(cpu!.replace(",", ".")), rss: Number(rss) * 1024, uptimeMs, count: 1,
    },
  };
}

export function processOverview(stdout: string, samplerPid?: number): Metrics["processes"] {
  type Usage = NonNullable<ReturnType<typeof parseProcess>>["usage"];
  const children = new Map<number, Usage[]>();
  const daemons: Usage[] = [];
  for (const line of stdout.split("\n")) {
    const row = parseProcess(line);
    if (!row || row.usage.pid === samplerPid) continue;
    const { parent, usage } = row;
    if (/^paseo[ -]daemon$/i.test(usage.name)) daemons.push(usage);
    const siblings = children.get(parent) ?? [];
    siblings.push(usage);
    children.set(parent, siblings);
  }
  if (!daemons.length) return { unavailable: "Paseo daemon not identified" };
  if (daemons.length !== 1) return { unavailable: "Multiple Paseo daemons found" };
  const daemon = daemons[0]!;
  const visited = new Set([daemon.pid]);
  const services = (children.get(daemon.pid) ?? []).map(root => {
    const group = { ...root, count: 0, cpu: 0, rss: 0 };
    const queue = [root];
    for (const child of queue) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      group.count++;
      group.cpu += child.cpu;
      group.rss += child.rss;
      queue.push(...(children.get(child.pid) ?? []));
    }
    return group;
  });
  return { daemon, services: services.sort((a, b) => b.rss - a.rss) };
}

async function sampleProcesses(): Promise<Metrics["processes"]> {
  try {
    // Limit output to the current user. Never request command arguments or environment.
    const columns = "pid=,ppid=,pcpu=,rss=,etime=,comm=";
    const sample = execFileAsync("ps", ["-x", "-o", columns], {
      timeout: 1500, maxBuffer: 1024 * 1024,
    });
    const { stdout } = await sample;
    return processOverview(stdout, sample.child.pid);
  } catch {
    return { unavailable: "Process sampling unavailable (ps)" };
  }
}

export function createSampler(readProcesses = sampleProcesses) {
  let pending: Promise<Metrics> | undefined;
  let lastTicks: ReturnType<typeof cpuTicks> | undefined;
  let lastSampleAt = 0;

  async function collect(): Promise<Metrics> {
    const now = Date.now();
    const reuseTicks = lastTicks && now - lastSampleAt >= 400;
    const start = reuseTicks ? lastTicks! : cpuTicks();
    const total = os.totalmem();
    const [processes, used, disk] = await Promise.all([
      readProcesses(),
      sampleUsedMemory(total),
      sampleDisk(),
      reuseTicks ? Promise.resolve() : delay(150),
    ]);
    const end = cpuTicks();
    lastTicks = end;
    lastSampleAt = Date.now();
    const cpu = cpuPercent(start, end);
    return {
      cores: end.cores,
      cpu,
      cpuHistory: cpu === null ? [] : [cpu],
      load: os.loadavg()[0] ?? 0,
      used,
      total,
      disk,
      processes,
    };
  }
  return () => pending ??= collect().finally(() => { pending = undefined; });
}

export function createMetricsMonitor(options?: {
  sample?: () => Promise<Metrics>;
  intervalMs?: number;
  maxHistory?: number;
}) {
  const sample = options?.sample ?? createSampler();
  const intervalMs = options?.intervalMs ?? METRICS_INTERVAL_MS;
  const maxHistory = options?.maxHistory ?? MAX_CPU_HISTORY;
  const listeners = new Set<(snapshot: Metrics) => void>();
  let history: number[] = [];
  let latest: Metrics | null = null;
  let inFlight: Promise<Metrics> | undefined;
  let disposed = false;

  async function runSample(): Promise<Metrics> {
    const raw = await sample();
    if (disposed) return raw;
    if (raw.cpu !== null) {
      history = [...history.slice(-(maxHistory - 1)), raw.cpu];
    }
    const snapshot: Metrics = { ...raw, cpuHistory: history };
    latest = snapshot;
    for (const listener of listeners) listener(snapshot);
    return snapshot;
  }

  function refresh(): Promise<Metrics> {
    return (inFlight ??= runSample().finally(() => {
      inFlight = undefined;
    }));
  }

  void refresh().catch(() => {});
  const timer = setInterval(() => {
    if (!disposed && !inFlight) void refresh().catch(() => {});
  }, intervalMs);
  timer.unref?.();

  return {
    refresh,
    getSnapshot: () => latest,
    subscribe(listener: (snapshot: Metrics) => void) {
      listeners.add(listener);
      if (latest) listener(latest);
      else if (!disposed) void refresh().catch(() => {});
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      listeners.clear();
    },
  };
}
