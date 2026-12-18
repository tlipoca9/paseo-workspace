import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  ORCHESTRATE_SETTINGS_DEFAULTS,
  orchestrateListCatalogRpc,
  orchestrateSettingsDefinition,
  type OrchestrateSettings,
} from "./shared/contracts.ts";
import { listExecutorCatalog } from "./server/catalog.ts";
import {
  buildOrchestratorSystemPrompt,
  isExecutorAgent,
  isOrchestrateActive,
} from "./server/policy.ts";
import { createExecuteTaskTool } from "./server/tool.ts";

function appendPrompt(existing: string[] | undefined, addition: string): string[] {
  const list = existing ? [...existing] : [];
  if (!list.includes(addition)) list.push(addition);
  return list;
}

export default function contribute(server: PluginServerContext) {
  let settings: OrchestrateSettings = ORCHESTRATE_SETTINGS_DEFAULTS;

  const settingsHandle = server.registerSettings(orchestrateSettingsDefinition);
  const applySettings = (state: { status: string; values?: OrchestrateSettings }) => {
    settings =
      state.status === "ready" && state.values ? state.values : ORCHESTRATE_SETTINGS_DEFAULTS;
  };
  void settingsHandle.read().then(applySettings).catch(() => {});
  const unsubscribeSettings = settingsHandle.subscribe((state) => applySettings(state));

  const executeTaskTool = createExecuteTaskTool(() => settings);

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    // Never inject execute_task into background helpers or delegated executors.
    if (request.background || isExecutorAgent(request.labels)) {
      return;
    }

    const active = isOrchestrateActive(request.metadata, settings);
    const hasTool = request.tools.some((tool) => tool.name === executeTaskTool.name);

    return {
      ...request,
      tools: hasTool ? request.tools : [...request.tools, executeTaskTool],
      ...(active
        ? {
            appendSystemPrompt: appendPrompt(
              request.appendSystemPrompt,
              buildOrchestratorSystemPrompt(settings),
            ),
          }
        : {}),
    };
  });

  server.handle(orchestrateListCatalogRpc, (_input, { paseo }) => {
    return listExecutorCatalog(paseo);
  });

  return () => {
    removeOpenHook();
    unsubscribeSettings();
  };
}
