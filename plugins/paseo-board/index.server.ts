import type { PluginServerContext, PluginServerPaseoApi } from "@getpaseo/plugin/server";
import { wrapRpc } from "@paseo-ws/kit/server";
import { BoardStore } from "./server/board-store.ts";
import { createBotEventCoordinator } from "./server/bot-events.ts";
import { createBotSessionManager } from "./server/bot-session.ts";
import { BOT_SYSTEM_PROMPT, createBotOpenHook, createBotTools } from "./server/bot-tools.ts";
import { createProviderModelService, type ProviderModelService } from "./server/provider-models.ts";
import { searchBoardSessions } from "./server/session-search.ts";
import { createSubagentRoutingHook } from "./server/subagent-routing.ts";
import {
  BOARD_SETTINGS_DEFAULTS,
  boardBotOpenRpc,
  boardModelsCatalogRpc,
  boardMutateRpc,
  boardSearchSessionsRpc,
  boardSettings,
  boardSubscribe,
  boardTodoAddRpc,
  boardTodoRetryRpc,
  type BoardSettings,
  type BoardState,
} from "./shared/contracts.ts";

export default function contribute(server: PluginServerContext) {
  const store = new BoardStore();
  const settingsHandle = server.registerSettings(boardSettings);
  let currentSettings: BoardSettings = BOARD_SETTINGS_DEFAULTS;
  let settingsUpdated = false;
  const applySettings = (state: { status: string; values?: BoardSettings }) => {
    currentSettings = state.status === "ready" && state.values ? state.values : BOARD_SETTINGS_DEFAULTS;
  };
  const unsubscribeSettings = settingsHandle.subscribe(state => {
    settingsUpdated = true;
    applySettings(state);
  });
  void settingsHandle.read().then(state => {
    if (!settingsUpdated) applySettings(state);
  }).catch(error => console.warn("Failed to read Board & Bot settings", error));

  const modelServices = new WeakMap<object, ProviderModelService>();
  function getModelService(paseo: PluginServerPaseoApi): ProviderModelService {
    let service = modelServices.get(paseo);
    if (!service) {
      service = createProviderModelService(paseo);
      modelServices.set(paseo, service);
    }
    return service;
  }

  const getSettings = () => currentSettings;
  const botSession = createBotSessionManager({
    store,
    getSettings,
    getModelService,
    getSystemPrompt: () => BOT_SYSTEM_PROMPT,
  });
  const botTools = createBotTools({ store, getSettings, getModelService, botSession });
  const botEvents = createBotEventCoordinator({ store, getSettings, botSession });

  server.handle(boardSubscribe, (_, { push, signal }) => {
    if (signal.aborted) return;
    const send = (state: BoardState) => {
      void push({ state }).catch(error => {
        if (!signal.aborted) console.warn("Board update failed", error);
      });
    };
    const unsubscribe = store.subscribe(send);
    signal.addEventListener("abort", unsubscribe, { once: true });
    send(store.getState());
  });
  server.handle(boardMutateRpc, wrapRpc((input, { paseo }) => {
    const before = store.getState();
    const res = store.mutate(input);
    botEvents.onBoardMutation({ before, after: res.state, action: input, paseo });
    return res;
  }));
  server.handle(boardSearchSessionsRpc, wrapRpc((input, { paseo }) => searchBoardSessions(paseo, input)));
  server.handle(boardModelsCatalogRpc, wrapRpc((_, { paseo }) => getModelService(paseo).getModelCatalog()));
  server.handle(boardBotOpenRpc, wrapRpc((input, { paseo }) => botSession.ensureBotSession(paseo, input)));
  server.handle(boardTodoAddRpc, wrapRpc((input, { paseo }) => botEvents.handleTodoAdd(input, paseo)));
  server.handle(boardTodoRetryRpc, wrapRpc((input, { paseo }) => botEvents.handleTodoRetry(input, paseo)));

  const removeCreateHook = server.addHook(
    "agent.create.before",
    createSubagentRoutingHook({ store, getSettings, getModelService }),
  );
  const botOpenHook = createBotOpenHook({ store, tools: botTools });
  const removeOpenHook = server.addHook(
    "agent.open.before",
    async (payload) => botOpenHook(payload),
  );
  const removePermissionHook = server.addHook(
    "agent.permission.before",
    async (payload, { paseo }) => {
      await botEvents.handleWorkerPermissionBefore(payload, paseo);
    },
  );
  const removeTurnHook = server.addHook(
    "agent.turn.after",
    async (payload, { paseo }) => {
      await botEvents.handleWorkerTurnAfter(payload, paseo);
    },
  );
  const removeArchiveHook = server.addHook(
    "workspace.archive.after",
    async (payload) => {
      botEvents.handleWorkspaceArchiveAfter(payload);
    },
  );

  return () => {
    removeArchiveHook();
    removeTurnHook();
    removePermissionHook();
    removeOpenHook();
    removeCreateHook();
    unsubscribeSettings();
    botEvents.dispose();
  };
}
