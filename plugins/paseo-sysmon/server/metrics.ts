import { execFile } from "node:child_process";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Metrics } from "../shared/metrics.ts";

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
    const sample = promisify(execFile)("ps", ["-x", "-o", columns], {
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
  async function collect(): Promise<Metrics> {
    const start = cpuTicks();
    const [processes] = await Promise.all([readProcesses(), delay(150)]);
    const end = cpuTicks();
    const total = os.totalmem();
    const used = Math.max(0, Math.min(total, total - os.freemem()));
    return {
      cores: end.cores, cpu: cpuPercent(start, end), load: os.loadavg()[0] ?? 0,
      used, total, processes,
    };
  }
  return () => pending ??= collect().finally(() => { pending = undefined; });
}
