import type { PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { metricsRpc } from "./shared/metrics.ts";
import { createSampler } from "./server/metrics.ts";

export default function contribute(server: PluginServerContext) {
  server.handle(metricsRpc, wrapRpc(createSampler()));
}
