import { useId, useState, useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Button, EmptyState } from "@getpaseo/plugin/client/ui";
import { createSubscriptionStore } from "@paseo-ws/kit/client";
import { formatBytes, formatDuration } from "@paseo-ws/kit/shared";
import sysmonCss from "./client/sysmon.css";
import {
  MAX_CPU_HISTORY,
  METRICS_INTERVAL_MS,
  metricsRpc,
  metricsSubscribe,
  type Metrics,
} from "./shared/metrics.ts";

const panelId = "monitor";

type Tone = "calm" | "warn" | "danger";
type MetricsStore = ReturnType<typeof createMetricsStore>;

function createMetricsStore(client: PluginClientContext) {
  return createSubscriptionStore<Metrics | null>(null, (publish) =>
    client.subscribe(metricsSubscribe, {}, (snapshot) => publish(snapshot)),
  );
}

function pctTone(percent: number): Tone {
  return percent >= 90 ? "danger" : percent >= 75 ? "warn" : "calm";
}

function toneColorVar(tone: Tone, base = "var(--paseo-accent)"): string {
  return tone === "danger"
    ? "var(--paseo-status-danger)"
    : tone === "warn"
      ? "var(--paseo-status-warning)"
      : base;
}

function Sparkline({ values, tone }: { values: readonly number[]; tone: Tone }) {
  const gradId = useId();
  const color = toneColorVar(tone, "var(--paseo-status-info)");
  const w = 100;
  const h = 24;
  const pad = 2.5;
  const raw = values.length > 0 ? values : [0];
  const samples = raw.length === 1 ? [raw[0]!, raw[0]!] : raw;
  const slots = Math.max(samples.length - 1, MAX_CPU_HISTORY - 1);
  const stepX = w / slots;
  const startOffset = (slots - (samples.length - 1)) * stepX;
  const pts = samples.map((v, i) => {
    const clamped = Math.max(0, Math.min(100, v));
    return {
      x: Math.min(w, startOffset + i * stepX),
      y: h - pad - (clamped / 100) * (h - pad * 2),
    };
  });
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const first = pts[0] ?? { x: 0, y: h / 2 };
  const last = pts.at(-1) ?? { x: w, y: h / 2 };
  const area = `${line} L${last.x.toFixed(1)},${h} L${first.x.toFixed(1)},${h} Z`;

  return (
    <div className="sm-spark-wrap" aria-hidden>
      <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ display: "block" }}>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.28} />
            <stop offset="100%" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradId})`} />
        <path
          d={line}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span
        className="sm-spark-dot"
        style={{ left: `${last.x}%`, top: `${last.y}px`, background: color }}
      />
    </div>
  );
}

function MeterBar({ percent, tone, kind }: { percent: number; tone: Tone; kind?: "memory" | "disk" }) {
  const clamped = Math.max(2, Math.min(100, percent));
  return (
    <div className="sm-bar-track">
      <div className="sm-bar-fill" data-tone={tone} data-kind={kind} style={{ width: `${clamped}%` }} />
    </div>
  );
}

function ProcessTable({ processes }: Pick<Metrics, "processes">) {
  if ("unavailable" in processes) {
    return (
      <div className="sm-proc-panel">
        <div className="sm-empty">{processes.unavailable}</div>
      </div>
    );
  }
  const { daemon, services } = processes;
  const managedCount = services.reduce((sum, item) => sum + item.count, 0);
  const totalManagedRss = services.reduce((sum, item) => sum + item.rss, daemon.rss);
  const maxRss = Math.max(1, ...services.map((item) => item.rss));

  return (
    <section className="sm-proc-panel" aria-label="Paseo daemon processes">
      <div className="sm-daemon-row">
        <span className="sm-daemon-id">
          <span className="sm-dot" />
          <span>Paseo Daemon</span>
          <span className="sm-count-chip">PID {daemon.pid}</span>
        </span>
        <div className="sm-daemon-stats">
          <span>up {formatDuration(daemon.uptimeMs)}</span>
          <span>{daemon.cpu.toFixed(1)}% CPU</span>
          <span>{formatBytes(daemon.rss)} RSS</span>
          <span>{managedCount} managed · {formatBytes(totalManagedRss)} total</span>
        </div>
      </div>
      <div className="sm-table-scroll">
        {services.length === 0 ? (
          <div className="sm-empty">No child processes managed by Paseo daemon</div>
        ) : (
          <table className="sm-table">
            <thead>
              <tr>
                <th>Process</th>
                <th className="sm-num">PID</th>
                <th className="sm-num">Uptime</th>
                <th className="sm-num">CPU</th>
                <th className="sm-num">Memory (RSS)</th>
              </tr>
            </thead>
            <tbody>
              {services.map((service) => (
                <tr key={service.pid}>
                  <td>
                    <span className="sm-proc-name">
                      <span title={service.name}>{service.name}</span>
                      {service.count > 1 && <span className="sm-count-chip">×{service.count}</span>}
                    </span>
                  </td>
                  <td className="sm-num sm-muted">{service.pid}</td>
                  <td className="sm-num sm-muted">{formatDuration(service.uptimeMs)}</td>
                  <td className="sm-num">{service.cpu.toFixed(1)}%</td>
                  <td className="sm-num">
                    <span
                      className="sm-rss-cell"
                      title={`${Math.round((service.rss / Math.max(1, totalManagedRss)) * 100)}% of managed memory`}
                    >
                      <span>{formatBytes(service.rss)}</span>
                      <span className="sm-mini-bar" aria-hidden>
                        <span
                          className="sm-mini-fill"
                          style={{ width: `${Math.max(4, Math.round((service.rss / maxRss) * 100))}%` }}
                        />
                      </span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

function Monitor({ client, store }: { client: PluginClientContext; store: MetricsStore }) {
  const data = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await client.rpc(metricsRpc, {});
      if (!result.ok) throw new Error(result.error);
      store.setSnapshot(result.data);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const cpuPct = data?.cpu ?? 0;
  const memPct = data && data.total > 0 ? Math.round((data.used / data.total) * 100) : 0;
  const diskPct = data?.disk && data.disk.total > 0 ? Math.round((data.disk.used / data.disk.total) * 100) : 0;
  const cpuTone = pctTone(cpuPct);
  const memTone = pctTone(memPct);
  const diskTone = data?.disk
    ? data.disk.free < 5 * 1024 ** 3 || diskPct >= 95
      ? "danger"
      : data.disk.free < 15 * 1024 ** 3 || diskPct >= 88
        ? "warn"
        : "calm"
    : "calm";
  const history = data?.cpuHistory.length ? data.cpuHistory : data?.cpu != null ? [data.cpu] : [];

  return (
    <div className="sm-root">
      <header className="sm-bar">
        <div className="sm-bar-left">
          <span className="sm-live-pill">
            <span className="sm-dot" data-tone={error !== undefined ? "warn" : undefined} />
            <span>{error !== undefined ? "Unavailable" : `Live · ${formatDuration(METRICS_INTERVAL_MS)}`}</span>
          </span>
          {data && (
            <span className="sm-daemon-tag">
              {data.cores} cores · load {data.load.toFixed(2)}
            </span>
          )}
        </div>
        <div className="sm-bar-right">
          <Button variant="ghost" size="sm" icon="RefreshCw" disabled={busy} onPress={() => void refresh()}>
            Refresh
          </Button>
        </div>
      </header>

      {error !== undefined || !data ? (
        <EmptyState
          title={error !== undefined ? "Cannot read host metrics" : "Sampling host…"}
          description={error}
        />
      ) : (
        <div className="sm-grid">
          <div className="sm-vitals">
            <section className="sm-metric-card" data-kind="cpu" aria-label="CPU usage">
              <div className="sm-metric-head">
                <span className="sm-metric-label">CPU</span>
                <span className="sm-metric-value" data-tone={cpuTone}>
                  {data.cpu === null ? "—" : `${data.cpu}%`}
                </span>
              </div>
              <Sparkline values={history} tone={cpuTone} />
              <div className="sm-metric-sub">
                <span>{data.cores} cores</span>
                <span>load 1m {data.load.toFixed(2)}</span>
              </div>
            </section>

            <section className="sm-metric-card" data-kind="memory" aria-label="Memory usage">
              <div className="sm-metric-head">
                <span className="sm-metric-label">Memory</span>
                <span className="sm-metric-value" data-tone={memTone}>{memPct}%</span>
              </div>
              <MeterBar percent={memPct} tone={memTone} kind="memory" />
              <div className="sm-metric-sub">
                <span>{formatBytes(data.used)} used</span>
                <span>{formatBytes(data.total)} total</span>
              </div>
            </section>

            {data.disk && (
              <section className="sm-metric-card" data-kind="disk" aria-label="Disk usage">
                <div className="sm-metric-head">
                  <span className="sm-metric-label">Disk ({data.disk.mount})</span>
                  <span className="sm-metric-value" data-tone={diskTone}>{diskPct}%</span>
                </div>
                <MeterBar percent={diskPct} tone={diskTone} kind="disk" />
                <div className="sm-metric-sub">
                  <span>{formatBytes(data.disk.free)} free</span>
                  <span>{formatBytes(data.disk.total)} total</span>
                </div>
              </section>
            )}
          </div>

          <ProcessTable processes={data.processes} />
        </div>
      )}
    </div>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("sysmon", sysmonCss);
  const store = createMetricsStore(client);
  const removePanel = client.addAgentPanel({
    id: panelId,
    title: "System Monitor",
    icon: "Activity",
    locations: ["drawer"],
    Component: () => <Monitor client={client} store={store} />,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-monitor",
    context: "agent",
    title: "Open System Monitor",
    icon: "Activity",
    keywords: ["cpu", "memory", "processes", "系统监控"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open({ panelId: `paseo-sysmon/${panelId}`, params: { agentId: agent.id } });
    },
  });
  return () => {
    removeCommand();
    removePanel();
    store.dispose();
  };
}
