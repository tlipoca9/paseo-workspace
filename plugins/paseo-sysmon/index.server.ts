import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { metricsRpc, metricsSubscribe, type Metrics } from "./shared/metrics.ts";
import { createMetricsMonitor } from "./server/metrics.ts";

export default function contribute(server: PluginServerContext) {
  const monitor = createMetricsMonitor();
  server.handle(metricsRpc, wrapRpc(() => monitor.refresh()));
  server.handle(metricsSubscribe, (_, { push, signal }) => {
    if (signal.aborted) return;
    const send = (snapshot: Metrics) => {
      void push(snapshot).catch((error) => {
        if (!signal.aborted) console.warn("Sysmon update failed", error);
      });
    };
    const unsubscribe = monitor.subscribe(send);
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  return () => monitor.dispose();
}
