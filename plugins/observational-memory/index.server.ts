import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  OM_SETTINGS_DEFAULTS,
  observationalMemorySettingsDefinition,
  omGetStatusRpc,
  omGetViewRpc,
  omListModelsRpc,
  omPinNoteRpc,
  omSubscribeAgent,
  omTriggerActionRpc,
  type ObservationalMemorySettings,
} from "./shared/om-contracts.ts";
import { createObservationalMemoryRuntime } from "./server/runtime.ts";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(observationalMemorySettingsDefinition);
  let currentSettings: ObservationalMemorySettings = OM_SETTINGS_DEFAULTS;

  const applySettingsState = (
    state: Awaited<ReturnType<typeof settingsHandle.read>>,
  ): void => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  };

  void settingsHandle.read().then(applySettingsState).catch(() => {});
  const removeSettingsSub = settingsHandle.subscribe(applySettingsState);

  const runtime = createObservationalMemoryRuntime({
    getSettings: () => currentSettings,
    log: (msg) => console.log(msg),
  });

  // Start the loopback IPC bridge in the background (idempotent, fail-open).
  void runtime.start().catch((err) => {
    console.error("[observational-memory] failed to start IPC bridge:", err);
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const patch = await runtime.handleSessionOpenBefore(request, paseo);
    if (!patch) return;
    return { ...request, ...patch };
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (event, { paseo }) => {
    await runtime.handleTurnAfter(
      {
        agentId: event.agent.id,
        workspaceId: event.agent.workspaceId,
        provider: event.agent.provider,
        cwd: event.agent.cwd,
        background: event.agent.background,
        outcomeKind: event.outcome.kind,
      },
      paseo,
    );
  });

  const removeHandoffHook = server.addHook("agent.handoff.before", async ({ request }, { paseo }) => {
    const patch = await runtime.handleHandoffBefore(request, paseo);
    if (!patch) return;
    return { ...request, ...patch };
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async (event) => {
    runtime.handleArchiveAfter(event.agent.id);
  });

  server.handle(omGetStatusRpc, ({ agentId }, { paseo }) => runtime.getStatus(agentId, paseo));

  server.handle(omGetViewRpc, ({ agentId, mode }, { paseo }) => {
    runtime.bindPaseo(paseo);
    return runtime.getView(agentId, mode);
  });

  server.handle(omListModelsRpc, (_input, { paseo }) => runtime.listModels(paseo));

  server.handle(omTriggerActionRpc, ({ agentId, action }, { paseo }) =>
    runtime.triggerAction(agentId, action, paseo),
  );

  server.handle(omPinNoteRpc, (input, { paseo }) => {
    runtime.bindPaseo(paseo);
    return runtime.pinNote(input);
  });

  server.handle(omSubscribeAgent, ({ agentId }, ctx) => {
    runtime.bindPaseo(ctx.paseo);
    const unsubscribe = runtime.subscribe(agentId, (snapshot) => {
      if (ctx.signal.aborted) return;
      void ctx.push(snapshot).catch(() => {});
    });
    ctx.signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    removeSettingsSub();
    removeArchiveHook();
    removeHandoffHook();
    removeTurnAfterHook();
    removeOpenHook();
    void runtime.dispose();
  };
}
