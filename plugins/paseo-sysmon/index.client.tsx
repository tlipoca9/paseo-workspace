import { useEffect, useId, useRef, useState } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Badge, Button, Card, CodeText, EmptyState, PaneToolbar } from "@getpaseo/plugin/client/ui";
import { formatBytes, formatDuration } from "@paseo-ws/kit/shared";
import { metricsRpc, type Metrics } from "./shared/metrics.ts";
import { refreshInterval, startRefresh } from "./client/refresh.ts";

const panelId = "monitor";

function useMetrics(client: PluginClientContext, testId: string) {
  const [data, setData] = useState<Metrics>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    const loop = startRefresh(testId, async signal => {
      setBusy(true);
      try {
        const result = await client.rpc(metricsRpc, {});
        if (signal.aborted) return;
        if (!result.ok) throw new Error(result.error);
        setData(result.data);
        setError(undefined);
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    });
    refresh.current = loop.update;
    return loop.dispose;
  }, [client, testId]);

  return { data, error, busy, refresh: () => refresh.current() };
}

function ProcessList({ processes }: Pick<Metrics, "processes">) {
  const [page, setPage] = useState(0);
  if ("unavailable" in processes) {
    return <CodeText tone="muted">{processes.unavailable}</CodeText>;
  }
  const { daemon, services } = processes;
  const size = 3;
  const pages = Math.max(1, Math.ceil(services.length / size));
  const index = Math.min(page, pages - 1);
  const count = services.reduce((sum, item) => sum + item.count, 0);
  return (
    <Card inset style={{ gap: 5 }}>
      <CodeText>
        Paseo daemon · PID {daemon.pid} · {formatDuration(daemon.uptimeMs)}
      </CodeText>
      <CodeText tone="muted" size="sm">
        {daemon.cpu.toFixed(1)}% CPU · {formatBytes(daemon.rss)} RSS · {count} managed
      </CodeText>
      {services.slice(index * size, (index + 1) * size).map(service => (
        <CodeText key={service.pid} size="sm" numberOfLines={1}>
          {service.name} · {service.pid} {service.count > 1 ? `×${service.count}` : ""}
          {"  "}{service.cpu.toFixed(1)}% · {formatBytes(service.rss)}
        </CodeText>
      ))}
      {pages > 1 && (
        <PaneToolbar>
          <Button size="sm" variant="ghost" disabled={!index} onPress={() => setPage(index - 1)}>
            Previous
          </Button>
          <CodeText tone="muted" size="xs">{index + 1} / {pages}</CodeText>
          <Button size="sm" variant="ghost" disabled={index + 1 === pages} onPress={() => setPage(index + 1)}>
            Next
          </Button>
        </PaneToolbar>
      )}
    </Card>
  );
}

function Monitor({ client }: { client: PluginClientContext }) {
  const testId = `paseo-sysmon-${useId()}`;
  const { data, busy, error, refresh } = useMetrics(client, testId);
  return (
    <Card testID={testId} style={{ gap: 8 }}>
      <PaneToolbar>
        <Badge dot label={error !== undefined ? "Unavailable" : `Auto · ${formatDuration(refreshInterval)}`}
          tone={error !== undefined ? "warning" : "info"} />
        <Button variant="ghost" size="sm" icon="RefreshCw" disabled={busy} onPress={refresh}>
          Refresh
        </Button>
      </PaneToolbar>
      {error !== undefined || !data ? (
        <EmptyState title={error !== undefined ? "Cannot read host metrics" : "Sampling host…"} description={error} />
      ) : (
        <>
          <CodeText>CPU  {data.cpu === null ? "—" : `${data.cpu}%`} · {data.cores} cores · load 1m {data.load.toFixed(2)}</CodeText>
          <CodeText>RAM  {formatBytes(data.used)} / {formatBytes(data.total)}</CodeText>
          <ProcessList processes={data.processes} />
        </>
      )}
    </Card>
  );
}

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addAgentPanel({
    id: panelId, title: "System Monitor", icon: "Activity", locations: ["drawer"],
    Component: () => <Monitor client={client} />,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-monitor", context: "agent", title: "Open System Monitor", icon: "Activity",
    keywords: ["cpu", "memory", "processes", "系统监控"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open({ panelId: `paseo-sysmon/${panelId}`, params: { agentId: agent.id } });
    },
  });
  return () => {
    removeCommand();
    removePanel();
  };
}
