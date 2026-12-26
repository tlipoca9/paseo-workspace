import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { SidePromptRunner } from "./server/side-runner.ts";
import {
  btwSettings, btwSubscribe, controlRpc, defaults, modelsRpc, runRpc, type Control, type SidePrompt,
} from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(btwSettings);
  let runner: SidePromptRunner | undefined;
  let values = defaults;
  let changed = false;
  const off = settings.subscribe(state => {
    changed = true;
    values = state.status === "ready" ? state.values : defaults;
    if (runner) runner.settings = values;
  });
  const ready = settings.read().then(state => {
    if (changed || state.status !== "ready") return;
    values = state.values;
    if (runner) runner.settings = values;
  }).catch(error => console.warn("Could not read BTW settings", error));

  function get({ paseo }: PluginHandlerContext) {
    if (!runner) {
      runner = new SidePromptRunner(paseo, ready);
      runner.settings = values;
    }
    return runner;
  }

  server.handle(runRpc, wrapRpc((input: SidePrompt, ctx: PluginHandlerContext) => get(ctx).start(input)));
  server.handle(controlRpc, wrapRpc((input: Control, ctx: PluginHandlerContext) => get(ctx).control(input)));
  server.handle(modelsRpc, wrapRpc((_, ctx: PluginHandlerContext) => get(ctx).catalog()));
  server.handle(btwSubscribe, ({ agentId }, ctx) => {
    if (ctx.signal.aborted) return;
    const unsubscribe = get(ctx).store.subscribe(agentId, state => {
      void ctx.push(state).catch(error => {
        if (!ctx.signal.aborted) console.warn("Could not publish side session", error);
      });
    });
    ctx.signal.addEventListener("abort", unsubscribe, { once: true });
  });
  return () => {
    off();
    runner?.dispose();
  };
}
