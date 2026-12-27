import assert from "node:assert/strict";
import { test } from "node:test";
import { wrapRpc } from "@paseo-ws/kit/server";
import { metricsRpc } from "../shared/metrics.ts";
import { cpuPercent, createMetricsMonitor, createSampler, parseMacVmStatUsedBytes, processOverview } from "./metrics.ts";

test("CPU uses deltas and skips zero or inconsistent samples", () => {
  const start = { cores: 2, idle: 90, total: 200 };
  assert.equal(cpuPercent(start, { cores: 2, idle: 105, total: 260 }), 75);
  assert.equal(cpuPercent(start, { cores: 2, idle: 150, total: 260 }), 0);
  assert.equal(cpuPercent(start, { cores: 2, idle: 90, total: 260 }), 100);
  assert.equal(cpuPercent(start, start), null);
  assert.equal(cpuPercent(start, { cores: 2, idle: 50, total: 280 }), null);
  assert.equal(cpuPercent(start, { cores: 4, idle: 200, total: 400 }), null);
});

test("groups descendants under direct daemon children, excluding unrelated trees and paths", () => {
  const overview = processOverview([
    "   55 42  0.5   32    01:10 /private/work/helper",
    "   66 1   5.1   4096  02:00 /bin/codex",
    "   77 20  2.0   64    00:14 /bin/agy",
    "invalid row",
    "   20 1   1.5   512   1-03:21:15 Paseo Daemon",
    "   42 20  101,0 48    00:40:03 /Applications/Agent Worker",
    "   56 55  0.0   16    00:01 /bin/node",
  ].join("\n"));
  assert.deepEqual(overview, {
    daemon: {
      pid: 20, name: "Paseo Daemon", cpu: 1.5, rss: 512 * 1024,
      uptimeMs: (27 * 3600 + 21 * 60 + 15) * 1000, count: 1,
    },
    services: [
      { pid: 42, name: "Agent Worker", cpu: 101.5, rss: 96 * 1024, uptimeMs: 2403000, count: 3 },
      { pid: 77, name: "agy", cpu: 2, rss: 64 * 1024, uptimeMs: 14000, count: 1 },
    ],
  });
});

test("no daemon, multiple daemons and an idle daemon are distinct", () => {
  const single = "1 0 0.0 8 00:05 /bin/paseo-daemon";
  assert.deepEqual(processOverview("2 1 0.1 8 00:01 /bin/paseo-daemon-worker"),
    { unavailable: "Paseo daemon not identified" });
  assert.deepEqual(processOverview(single + "\n2 1 0.1 8 00:01 Paseo Daemon"),
    { unavailable: "Multiple Paseo daemons found" });
  const idle = processOverview(single);
  assert.ok("daemon" in idle);
  assert.deepEqual(idle.services, []);
});

test("concurrent callers share one sample and later calls retry after a failure", async () => {
  let calls = 0;
  const sample = createSampler(async () => {
    if (++calls === 1) throw new Error("sample failed");
    return { unavailable: "ps unavailable" };
  });
  const request = wrapRpc(sample);
  const [a, b] = await Promise.all([request(), request()]);
  assert.deepEqual(metricsRpc.output.parse(a), { ok: false, data: null, error: "sample failed" });
  assert.deepEqual(b, a);
  assert.equal(calls, 1);
  const [c, d] = await Promise.all([request(), request()]);
  const result = metricsRpc.output.parse(c);
  assert.ok(result.ok);
  assert.deepEqual(result.data.processes, { unavailable: "ps unavailable" });
  assert.ok(result.data.used <= result.data.total);
  assert.equal(c.data, d.data);
  assert.equal(calls, 2);
});

test("the sampling process is excluded by PID without hiding managed ps commands", () => {
  const output = [
    "20 1 1.5 512 03:21:15 Paseo Daemon",
    "42 20 2.0 48 00:40:03 plugin-host",
    "55 42 1.0 32 00:00 ps",
    "56 42 0.5 16 00:00 ps",
  ].join("\n");
  const overview = processOverview(output, 55);
  assert.ok("services" in overview);
  assert.deepEqual(overview.services, [
    { pid: 42, name: "plugin-host", cpu: 2.5, rss: 64 * 1024, uptimeMs: 2403000, count: 2 },
  ]);
});

test("parseMacVmStatUsedBytes computes active + wired + compressed pages", () => {
  const vmStat = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               10000.",
    "Pages active:                            400000.",
    "Pages inactive:                          300000.",
    "Pages wired down:                        150000.",
    "Pages occupied by compressor:            250000.",
  ].join("\n");
  assert.equal(parseMacVmStatUsedBytes(vmStat), (400000 + 150000 + 250000) * 16384);
  assert.equal(parseMacVmStatUsedBytes("no metrics here"), null);
});

test("createMetricsMonitor keeps a bounded global CPU history and shares updates across subscribers", async () => {
  const cpuValues = [12, 34, 56, 78];
  let index = 0;
  const monitor = createMetricsMonitor({
    intervalMs: 60_000,
    maxHistory: 3,
    sample: async () => ({
      cores: 8,
      cpu: cpuValues[Math.min(index++, cpuValues.length - 1)]!,
      cpuHistory: [],
      load: 1.5,
      used: 1024,
      total: 4096,
      disk: null,
      processes: { unavailable: "test" },
    }),
  });
  try {
    await monitor.refresh();
    await monitor.refresh();
    await monitor.refresh();
    await monitor.refresh();

    const received: number[][] = [];
    const unsubscribe = monitor.subscribe((snapshot) => received.push([...snapshot.cpuHistory]));
    assert.deepEqual(received, [[34, 56, 78]]);

    await monitor.refresh();
    assert.deepEqual(received.at(-1), [56, 78, 78]);
    unsubscribe();
  } finally {
    monitor.dispose();
  }
});
