import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  BOARD_BOT_ROLE_KEY,
  BOARD_TOPIC_CARD_KIND,
  formatProviderModel,
  type BoardSettings,
  type BoardTopicCardData,
} from "../shared/contracts.ts";
import { resolveDefaultBotDir, type BoardStore } from "./board-store.ts";
import type { ProviderModelService } from "./provider-models.ts";

const CLAUDE_BOT_DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
] as const;

export function buildBotProviderGuardConfig(provider: string): {
  options?: Record<string, unknown>;
} {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "codex") {
    // Do NOT override `sandbox_mode` here: forcing `read-only` overrides the user's
    // `full-access` mode preset while leaving `approval_policy: "never"`, which makes
    // Codex CLI reject every Paseo `board_*` MCP call with "requires approval".
    return {
      options: {
        web_search: "disabled",
      },
    };
  }
  if (normalized === "claude") {
    return {
      options: {
        disallowedTools: [...CLAUDE_BOT_DISALLOWED_TOOLS],
      },
    };
  }
  return {};
}

export interface BotSessionResult {
  workspaceId: string;
  agentId: string;
  projectId: string | null;
  created: boolean;
}

export interface EnsureBotSessionOptions {
  reset?: boolean;
}

export interface BotSessionManagerOptions {
  store: BoardStore;
  getSettings: () => BoardSettings;
  getModelService: (paseo: PluginServerPaseoApi) => ProviderModelService;
  getSystemPrompt: () => string;
  botDir?: string | (() => string);
}

export function createBotSessionManager(options: BotSessionManagerOptions) {
  const { store, getSettings, getModelService, getSystemPrompt } = options;
  let inFlightEnsure: Promise<BotSessionResult> | null = null;
  let inFlightReset: Promise<BotSessionResult> | null = null;

  function resolveBotDir(): string {
    if (typeof options.botDir === "function") return options.botDir();
    if (typeof options.botDir === "string" && options.botDir.trim()) return options.botDir.trim();
    return resolveDefaultBotDir();
  }

  async function runEnsure(
    paseo: PluginServerPaseoApi,
    reset: boolean,
  ): Promise<BotSessionResult> {
    const dir = resolveBotDir();
    mkdirSync(dir, { recursive: true });

    const prevBot = store.getState().bot;
    const existingWs = prevBot
      ? await paseo.workspaces.ref(prevBot.workspaceId).refresh().catch(() => null)
      : null;
    const wsHealthy = existingWs != null && existingWs.archivingAt == null;

    if (!reset && prevBot && wsHealthy) {
      const existingAgent = await paseo.agents.ref(prevBot.agentId).refresh().catch(() => null);
      if (existingAgent != null && existingAgent.agent.archivedAt == null) {
        return {
          workspaceId: prevBot.workspaceId,
          agentId: prevBot.agentId,
          projectId: prevBot.projectId ?? existingWs.projectId ?? null,
          created: false,
        };
      }
    }

    let workspaceId: string;
    let projectId: string | null;
    let wsHandle: ReturnType<PluginServerPaseoApi["workspaces"]["ref"]>;

    if (reset && prevBot && wsHealthy) {
      wsHandle = paseo.workspaces.ref(prevBot.workspaceId);
      workspaceId = prevBot.workspaceId;
      projectId = existingWs.projectId ?? prevBot.projectId ?? null;
    } else {
      wsHandle = await paseo.workspaces.open({ cwd: dir });
      workspaceId = wsHandle.id;
      await wsHandle.setTitle("Bot").catch(() => {});
      await wsHandle.setMetadata({ [BOARD_BOT_ROLE_KEY]: "bot" }).catch(() => {});
      projectId = wsHandle.projectId
        ?? (await wsHandle.refresh().catch(() => null))?.projectId
        ?? null;
    }

    const modelService = getModelService(paseo);
    const model = await modelService.resolveColdStartModel(getSettings().botModel, dir);
    const agentId = randomUUID();
    const providerGuard = buildBotProviderGuardConfig(model.provider);

    await wsHandle.agents.create({
      agentId,
      config: {
        provider: formatProviderModel(model),
        ...(model.thinkingOptionId ? { thinkingOptionId: model.thinkingOptionId } : {}),
        ...(providerGuard.options ? { options: providerGuard.options } : {}),
        systemPrompt: getSystemPrompt(),
      },
      title: "Bot",
      labels: { "paseo.board.role": "bot" },
      metadata: { [BOARD_BOT_ROLE_KEY]: "bot" },
    });

    store.mutate({
      type: "setBotSession",
      bot: { workspaceId, agentId, projectId },
    });

    if (reset && prevBot?.agentId && prevBot.agentId !== agentId) {
      await paseo.agents.ref(prevBot.agentId).archive().catch(() => {});
    }

    return { workspaceId, agentId, projectId, created: true };
  }

  function ensureBotSession(
    paseo: PluginServerPaseoApi,
    opts?: EnsureBotSessionOptions,
  ): Promise<BotSessionResult> {
    const reset = opts?.reset === true;
    if (reset) {
      if (inFlightReset) return inFlightReset;
      const priorEnsure = inFlightEnsure;
      const task = (priorEnsure ? priorEnsure.catch(() => null) : Promise.resolve(null))
        .then(() => runEnsure(paseo, true))
        .finally(() => {
          if (inFlightReset === task) inFlightReset = null;
        });
      inFlightReset = task;
      return task;
    }

    if (inFlightReset) return inFlightReset;
    if (inFlightEnsure) return inFlightEnsure;

    const task = runEnsure(paseo, false).finally(() => {
      if (inFlightEnsure === task) inFlightEnsure = null;
    });
    inFlightEnsure = task;
    return task;
  }

  async function sendToBot(
    paseo: PluginServerPaseoApi,
    text: string,
  ): Promise<BotSessionResult> {
    const bot = await ensureBotSession(paseo);
    await paseo.agents.ref(bot.agentId).send(text, { activeTurnBehavior: "queue" });
    return bot;
  }

  async function appendBotCard(
    paseo: PluginServerPaseoApi,
    cardId: string,
    data: BoardTopicCardData,
    botAgentId?: string,
  ): Promise<void> {
    const targetAgentId = botAgentId ?? store.getState().bot?.agentId;
    if (!targetAgentId) return;
    try {
      await paseo.agents.ref(targetAgentId).timeline.append({
        type: "plugin",
        id: cardId,
        kind: BOARD_TOPIC_CARD_KIND,
        version: 1,
        data,
      });
    } catch (error) {
      console.warn("Failed to append board-topic-card to Bot timeline", cardId, error);
    }
  }

  return {
    ensureBotSession,
    sendToBot,
    appendBotCard,
    resolveBotDir,
  };
}

export type BotSessionManager = ReturnType<typeof createBotSessionManager>;
