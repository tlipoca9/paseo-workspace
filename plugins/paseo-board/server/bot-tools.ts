import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginServerPaseoApi,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  BOARD_BOT_ROLE_KEY,
  BOARD_TOPIC_ID_KEY,
  formatProviderModel,
  modelProfileSchema,
  subagentModelProfileSchema,
  type BoardSettings,
  type BoardState,
} from "../shared/contracts.ts";
import type { BoardStore } from "./board-store.ts";
import type { BotSessionManager } from "./bot-session.ts";
import type { ProviderModelService } from "./provider-models.ts";

const NOTE_EXCERPT_MAX_CHARS = 400;
const INSPECT_OUTPUT_MAX_CHARS = 1_200;
const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

export const BOT_SYSTEM_PROMPT = [
  "你是 Paseo 看板与任务协调 Bot。你的唯一职责是：快速响应用户、维护看板主题与待办、把所有执行类工作派发给独立 Worker，并在收到结果后做精简汇报。",
  "",
  "核心红线（必须严格遵守）：",
  "1. 严禁亲自干活：永远不要直接改代码，也永远不要自己执行排查、审查、调研、日志分析、磁盘清理或命令行任务——包括但不限于：不要运行 Shell 命令（`cat`/`rg`/`ps`/`wxwork`/`mo` 等）、不要读取本地文件/规范/SKILL、不要调用 CLS/工蜂/iWiki/TAPD/mcphub 拉取日志或 MR diff、不要扫描磁盘。",
  "2. 秒级派发，立刻交还对话权：凡是需要查日志、看 MR/PR、排查告警、清磁盘、写/改代码、调研或跑命令的事项，只需确认目标项目与主题后，立刻调用 `board_dispatch_worker` 把原始上下文、链接、单号、告警内容和用户要求（如指定模型、审查模式、只读约束）完整交给独立 Worker，由 Worker 自行查阅资料和执行。",
  "3. 派发后严禁轮询：调用 `board_dispatch_worker` 或 `board_worker_action(send_message)` 后，严禁再调用 `list_agents`、`get_agent_activity`、`board_worker_action(inspect)` 或反复调用 `board_get_state` 盯着 Worker。Worker 完成后系统会自动回报；你只需 2–4 行简明告知已派发到哪个主题及重点，然后立刻结束本轮。",
  "4. 整理 `/todo` 待办：仅调用 `board_get_state` + `board_triage_todo` 整理进 `backlog`（待办）列或追加到已有主题。严禁在整理待办时自动派发 Worker；除非用户在 Bot 对话中明确要求直接开始，否则不得传入 `allowActive: true`。",
  "5. 主题进入 `active`（进行中）列触发派发时：",
  "   - 目标项目（`defaultProjectPath`）明确匹配可用项目且任务意图清晰 → 立刻调用 `board_dispatch_worker`（列触发务必透传 `dispatchReason: \"auto_column\"` 与 `dispatchToken`）。",
  "   - 缺少有效项目路径或任务意图过于模糊 → 调用 `board_upsert_topic` 将 `dispatchStatus` 设为 `\"needs_clarification\"`，并在对话中提 1 个简明澄清问题，不要擅自创建工作区。",
  "6. 主动查看与汇报：仅在用户明确询问某 Worker 进展时才调用一次 `board_worker_action(inspect)`；每次回复保持简短要点，并引导用户通过时间线卡片进入微调或在看板查看。",
].join("\n");

export interface CreateBotToolsOptions {
  store: BoardStore;
  getSettings: () => BoardSettings;
  getModelService: (paseo: PluginServerPaseoApi) => ProviderModelService;
  botSession: BotSessionManager;
}

export interface BotOpenHookOptions {
  store: BoardStore;
  tools: readonly AgentToolDefinition[];
}

interface AvailableProject {
  projectId: string;
  displayName: string;
  rootPath: string;
  kind: "git" | "non_git" | "directory";
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - 1)}…`;
}

function getColumnTitle(state: BoardState, columnId: string): string {
  return state.columns.find(column => column.id === columnId)?.title ?? columnId;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function filterAvailableProjects(
  projects: readonly {
    projectId: string;
    projectDisplayName: string;
    projectRootPath: string;
    projectKind: "git" | "non_git" | "directory";
  }[],
  state: BoardState,
  botDir: string,
): AvailableProject[] {
  const resolvedBotDir = path.resolve(botDir);
  const botProjectId = state.bot?.projectId ?? null;
  return projects
    .filter(project => {
      if (botProjectId && project.projectId === botProjectId) return false;
      if (path.resolve(project.projectRootPath) === resolvedBotDir) return false;
      return true;
    })
    .map(project => ({
      projectId: project.projectId,
      displayName: project.projectDisplayName,
      rootPath: project.projectRootPath,
      kind: project.projectKind,
    }));
}

function resolveTargetProject(
  candidate: string,
  projects: readonly AvailableProject[],
): { ok: true; project: AvailableProject } | { ok: false; message: string } {
  const availableList = projects.length > 0
    ? projects.map(p => `- ${p.displayName} (${p.rootPath})`).join("\n")
    : "（当前没有可用项目，请先在 Paseo 中打开目标代码目录）";

  const trimmed = candidate.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: `缺少有效的目标项目路径。可用项目：\n${availableList}`,
    };
  }

  const resolvedCandidate = path.resolve(trimmed);
  const byPath = projects.find(p => path.resolve(p.rootPath) === resolvedCandidate);
  if (byPath) return { ok: true, project: byPath };

  const byId = projects.find(p => p.projectId === trimmed);
  if (byId) return { ok: true, project: byId };

  const byName = projects.filter(p => p.displayName === trimmed);
  if (byName.length === 1) return { ok: true, project: byName[0]! };
  if (byName.length > 1) {
    return {
      ok: false,
      message: `项目名称 "${trimmed}" 存在多个重名匹配，请改用完整路径。可用项目：\n${availableList}`,
    };
  }

  return {
    ok: false,
    message: `未找到匹配的项目 "${trimmed}"（已排除 Bot 自身目录）。可用项目：\n${availableList}`,
  };
}

function extractTurnSummary(
  entries: ReadonlyArray<{ item: Record<string, unknown> }>,
): string {
  const assistantParts: string[] = [];
  const fallbackParts: string[] = [];

  for (const entry of entries) {
    const item = entry.item;
    const type = item.type;
    if (type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      assistantParts.push(item.text.trim());
    } else if (type === "error" && typeof item.message === "string" && item.message.trim()) {
      fallbackParts.push(`[error] ${item.message.trim()}`);
    } else if (type === "notification" && typeof item.message === "string" && item.message.trim()) {
      fallbackParts.push(`[${String(item.level ?? "info")}] ${item.message.trim()}`);
    } else if (type === "tool_call" && typeof item.name === "string") {
      const status = typeof item.status === "string" ? item.status : "unknown";
      fallbackParts.push(`[tool:${item.name} (${status})]`);
    }
  }

  if (assistantParts.length > 0) return assistantParts.join("\n\n");
  if (fallbackParts.length > 0) return fallbackParts.join("\n");
  return "（暂无可展示的最新回合内容）";
}

function isRootInteractiveAgent(agent: {
  background?: boolean;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  parentAgentId?: string | null;
}): boolean {
  if (agent.background) return false;
  if (agent.archivedAt != null) return false;
  if (agent.parentAgentId != null) return false;
  if (agent.labels?.[PARENT_AGENT_LABEL]) return false;
  return true;
}

export function isBotAgent(request: PluginSessionOpenRequest, state: BoardState): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (request.labels?.[PARENT_AGENT_LABEL]) return false;
  if (state.bot?.agentId && request.agentId === state.bot.agentId) return true;
  if (request.reason === "create" && request.metadata?.[BOARD_BOT_ROLE_KEY] === "bot") return true;
  return false;
}

export function createBotOpenHook({
  store,
  tools,
}: BotOpenHookOptions) {
  return ({ request }: { request: PluginSessionOpenRequest }): PluginSessionOpenRequest | undefined => {
    if (!isBotAgent(request, store.getState())) return undefined;
    const existingNames = new Set(request.tools.map(tool => tool.name));
    const missingTools = tools.filter(tool => !existingNames.has(tool.name));
    const nextTools = [...request.tools, ...missingTools];
    return { ...request, tools: nextTools };
  };
}

const getStateInputSchema = z.object({
  includeArchived: z.boolean().optional(),
});

const triageTodoInputSchema = z.object({
  todoIds: z.array(z.string().min(1)).min(1),
  action: z.enum(["create_topic", "append_topic", "dismiss"]),
  topicId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  note: z.string().max(10_000).optional(),
  defaultProjectPath: z.string().nullable().optional(),
  columnId: z.string().min(1).optional(),
  allowActive: z.boolean().optional(),
});

const upsertTopicInputSchema = z.object({
  topicId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  columnId: z.string().min(1).optional(),
  note: z.string().max(10_000).optional(),
  defaultProjectPath: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  workerModel: modelProfileSchema.nullable().optional(),
  subagentModel: subagentModelProfileSchema.nullable().optional(),
  dispatchStatus: z.enum(["idle", "needs_clarification"]).optional(),
});

const dispatchWorkerInputSchema = z.object({
  topicId: z.string().min(1),
  projectPath: z.string().trim().min(1).optional(),
  mode: z.enum(["worktree", "directory"]).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1),
  dispatchReason: z.enum(["auto_column", "explicit_user"]).optional(),
  dispatchToken: z.string().min(1).optional(),
});

const workerActionInputSchema = z.object({
  topicId: z.string().min(1),
  workspaceId: z.string().min(1),
  action: z.enum(["inspect", "send_message"]),
  message: z.string().trim().min(1).optional(),
});

export function createBotTools({
  store,
  getSettings,
  getModelService,
  botSession,
}: CreateBotToolsOptions): AgentToolDefinition[] {
  const boardGetStateTool = defineAgentTool({
    name: "board_get_state",
    title: "Get Board State",
    description:
      "Read current Kanban columns, topics (with live attached workspace status/branch/title), pending /todo items, and available Paseo projects (excluding Bot's own directory).",
    input: getStateInputSchema,
    async execute(input, { paseo }) {
      try {
        const state = store.getState();
        const [wsList, projectList] = await Promise.all([
          paseo.workspaces.list(),
          paseo.projects.list(),
        ]);

        const workspaceById = new Map(wsList.entries.map(ws => [ws.id, ws]));
        const topics = (input.includeArchived ? state.topics : state.topics.filter(t => !t.archived))
          .map(topic => ({
            id: topic.id,
            title: topic.title,
            columnId: topic.columnId,
            columnTitle: getColumnTitle(state, topic.columnId),
            archived: topic.archived,
            defaultProjectPath: topic.defaultProjectPath,
            note: truncateText(topic.note, NOTE_EXCERPT_MAX_CHARS),
            workerModel: topic.workerModel,
            subagentModel: topic.subagentModel,
            dispatch: topic.dispatch,
            armedWorkspaceIds: topic.armedWorkspaceIds,
            workspaces: topic.workspaceIds.map(wsId => {
              const ws = workspaceById.get(wsId);
              return {
                id: wsId,
                title: ws?.title ?? ws?.name ?? null,
                status: ws?.status ?? null,
                branch: ws?.gitRuntime?.currentBranch ?? null,
                projectRootPath: ws?.projectRootPath ?? null,
                archivingAt: ws?.archivingAt ?? null,
              };
            }),
          }));

        const pendingTodos = state.todos.filter(todo => todo.status === "pending");
        const projects = filterAvailableProjects(
          projectList.projects,
          state,
          botSession.resolveBotDir(),
        );

        const payload = {
          columns: state.columns,
          topics,
          pendingTodos,
          projects,
        };
        return {
          text: JSON.stringify(payload),
          structuredContent: payload,
        };
      } catch (error) {
        return { isError: true, text: `获取看板状态失败：${errorMessage(error)}` };
      }
    },
  });

  const boardTriageTodoTool = defineAgentTool({
    name: "board_triage_todo",
    title: "Triage Board Todos",
    description:
      "Atomically triage pending /todo items by creating a backlog topic, appending to an existing topic, or dismissing them. Refuses columnId 'active' unless allowActive is true.",
    input: triageTodoInputSchema,
    async execute(input, { paseo }) {
      if (input.columnId === "active" && input.allowActive !== true) {
        return {
          isError: true,
          text: '拒绝将待办直接整理到 "active"（进行中）列；请先整理到 "backlog"（待办）列，除非用户在 Bot 对话中明确要求并传入 allowActive: true。',
        };
      }

      try {
        const result = store.mutate({
          type: "triageTodo",
          todoIds: input.todoIds,
          action: input.action,
          topicId: input.topicId,
          title: input.title,
          note: input.note,
          defaultProjectPath: input.defaultProjectPath,
          columnId: input.columnId,
        });

        const topic = result.topicId
          ? result.state.topics.find(item => item.id === result.topicId)
          : undefined;

        if (input.action !== "dismiss" && topic) {
          const columnTitle = getColumnTitle(result.state, topic.columnId);
          const summary = input.action === "create_topic"
            ? `已从 ${input.todoIds.length} 条待办创建主题`
            : `已将 ${input.todoIds.length} 条待办追加到主题`;
          await botSession.appendBotCard(
            paseo,
            `topic-triage:${topic.id}:${Date.now()}`,
            {
              topicId: topic.id,
              title: topic.title,
              columnId: topic.columnId,
              columnTitle,
              workspaceId: topic.workspaceIds[0] ?? null,
              summary,
              eventKind: "triage",
            },
          );
        }

        const payload = {
          action: input.action,
          todoIds: input.todoIds,
          topicId: result.topicId ?? null,
          columnId: topic?.columnId ?? null,
        };
        return {
          text: input.action === "dismiss"
            ? `已忽略 ${input.todoIds.length} 条待办。`
            : `已整理 ${input.todoIds.length} 条待办到主题 "${topic?.title ?? result.topicId}"。`,
          structuredContent: payload,
        };
      } catch (error) {
        return { isError: true, text: `整理待办失败：${errorMessage(error)}` };
      }
    },
  });

  const boardUpsertTopicTool = defineAgentTool({
    name: "board_upsert_topic",
    title: "Create or Update Board Topic",
    description:
      "Create a new Kanban topic (defaulting to backlog) or update an existing topic with origin 'bot'. Appends a clarification card when dispatchStatus is 'needs_clarification'.",
    input: upsertTopicInputSchema,
    async execute(input, { paseo }) {
      try {
        const created = !input.topicId;
        let topicId: string;
        let nextState: BoardState;

        if (created) {
          if (!input.title) {
            return { isError: true, text: "创建新主题时必须提供非空 title。" };
          }
          const createdResult = store.mutate({
            type: "createTopic",
            title: input.title,
            columnId: input.columnId ?? "backlog",
            note: input.note,
            defaultProjectPath: input.defaultProjectPath,
            dueDate: input.dueDate,
            workerModel: input.workerModel,
            subagentModel: input.subagentModel,
          });
          topicId = createdResult.topicId!;
          nextState = createdResult.state;

          if (input.dispatchStatus !== undefined) {
            const updatedResult = store.mutate({
              type: "updateTopic",
              topicId,
              origin: "bot",
              dispatch: {
                status: input.dispatchStatus,
                token: null,
                updatedAt: new Date().toISOString(),
              },
            });
            nextState = updatedResult.state;
          }
        } else {
          const dispatch = input.dispatchStatus !== undefined
            ? {
                status: input.dispatchStatus,
                token: null,
                updatedAt: new Date().toISOString(),
              }
            : undefined;
          const updatedResult = store.mutate({
            type: "updateTopic",
            topicId: input.topicId!,
            origin: "bot",
            title: input.title,
            columnId: input.columnId,
            note: input.note,
            defaultProjectPath: input.defaultProjectPath,
            dueDate: input.dueDate,
            workerModel: input.workerModel,
            subagentModel: input.subagentModel,
            ...(dispatch ? { dispatch } : {}),
          });
          topicId = updatedResult.topicId!;
          nextState = updatedResult.state;
        }

        const topic = nextState.topics.find(item => item.id === topicId);
        if (input.dispatchStatus === "needs_clarification" && topic) {
          await botSession.appendBotCard(
            paseo,
            `topic-clarify:${topic.id}:${Date.now()}`,
            {
              topicId: topic.id,
              title: topic.title,
              columnId: topic.columnId,
              columnTitle: getColumnTitle(nextState, topic.columnId),
              workspaceId: topic.workspaceIds[0] ?? null,
              status: "needs_clarification",
              summary: "等待补充目标项目或任务意图后再派发 Worker",
              eventKind: "clarification",
            },
          );
        }

        return {
          text: created
            ? `已创建主题 "${topic?.title ?? topicId}"（${topic?.columnId ?? "backlog"}）。`
            : `已更新主题 "${topic?.title ?? topicId}"。`,
          structuredContent: { created, topicId, topic: topic ?? null },
        };
      } catch (error) {
        return { isError: true, text: `保存主题失败：${errorMessage(error)}` };
      }
    },
  });

  const boardDispatchWorkerTool = defineAgentTool({
    name: "board_dispatch_worker",
    title: "Dispatch Worker Workspace",
    description:
      "Launch a standalone root Paseo Worker workspace and agent for a Kanban topic, attaching and arming it before sending the initial prompt.",
    input: dispatchWorkerInputSchema,
    async execute(input, { paseo }) {
      const state = store.getState();
      const topic = state.topics.find(item => item.id === input.topicId);
      if (!topic) {
        return { isError: true, text: `未找到主题：${input.topicId}` };
      }
      if (topic.archived) {
        return { isError: true, text: `主题 "${topic.title}" 已归档，无法派发 Worker。` };
      }

      if (input.dispatchReason === "auto_column") {
        if (topic.columnId !== "active") {
          const reason = "topic_not_active";
          return {
            text: `跳过自动派发：主题 "${topic.title}" 当前不在进行中列（${topic.columnId}）。`,
            structuredContent: { skipped: true, reason, topicId: topic.id },
          };
        }
        if (topic.workspaceIds.length > 0) {
          const reason = "topic_already_has_workspace";
          return {
            text: `跳过自动派发：主题 "${topic.title}" 已有绑定的 Worker 会话。`,
            structuredContent: { skipped: true, reason, topicId: topic.id },
          };
        }
        if (
          (input.dispatchToken !== undefined || topic.dispatch?.token != null) &&
          topic.dispatch?.token !== input.dispatchToken
        ) {
          const reason = "dispatch_token_mismatch";
          return {
            text: `跳过自动派发：主题 "${topic.title}" 的 dispatchToken 已过期或不匹配。`,
            structuredContent: { skipped: true, reason, topicId: topic.id },
          };
        }
      }

      try {
        const projectList = await paseo.projects.list();
        const availableProjects = filterAvailableProjects(
          projectList.projects,
          state,
          botSession.resolveBotDir(),
        );
        const resolved = resolveTargetProject(
          input.projectPath ?? topic.defaultProjectPath ?? "",
          availableProjects,
        );
        if (!resolved.ok) {
          return { isError: true, text: resolved.message };
        }
        const project = resolved.project;

        const workerModel = await getModelService(paseo).resolveColdStartModel(
          topic.workerModel ?? getSettings().defaultWorkerModel,
          project.rootPath,
        );

        const useWorktree = project.kind === "git" && (input.mode ?? "worktree") === "worktree";
        const source = useWorktree
          ? { kind: "worktree" as const, cwd: project.rootPath, projectId: project.projectId }
          : { kind: "directory" as const, path: project.rootPath, projectId: project.projectId };

        const workerTitle = input.title ?? topic.title;
        const wsHandle = await paseo.workspaces.create({
          source,
          title: workerTitle,
          metadata: {
            [BOARD_TOPIC_ID_KEY]: topic.id,
            [BOARD_BOT_ROLE_KEY]: "worker",
          },
        });

        // Attach and arm before launching the initial prompt so immediate permission/failure hooks never race.
        const now = new Date().toISOString();
        store.mutate({
          type: "attachWorkspace",
          topicId: topic.id,
          workspaceId: wsHandle.id,
          defaultProjectPath: project.rootPath,
        });
        store.mutate({
          type: "updateTopic",
          topicId: topic.id,
          origin: "bot",
          dispatch: { status: "dispatched", token: null, updatedAt: now },
        });
        store.mutate({
          type: "armWorker",
          topicId: topic.id,
          workspaceId: wsHandle.id,
        });

        const workerAgentId = randomUUID();
        try {
          await wsHandle.agents.create({
            agentId: workerAgentId,
            config: {
              provider: formatProviderModel(workerModel),
              ...(workerModel.thinkingOptionId
                ? { thinkingOptionId: workerModel.thinkingOptionId }
                : {}),
            },
            title: workerTitle,
            labels: { "paseo.board.role": "worker" },
            metadata: {
              [BOARD_TOPIC_ID_KEY]: topic.id,
              [BOARD_BOT_ROLE_KEY]: "worker",
            },
            prompt: input.prompt,
          });
        } catch (error) {
          try {
            store.mutate({
              type: "detachWorkspace",
              topicId: topic.id,
              workspaceId: wsHandle.id,
            });
          } catch {
            // Topic may have been deleted concurrently; ignore rollback error.
          }
          await wsHandle.archive().catch(() => {});
          return {
            isError: true,
            text: `启动 Worker 会话失败（已自动回滚工作区绑定）：${errorMessage(error)}`,
          };
        }

        const latestState = store.getState();
        const latestTopic = latestState.topics.find(item => item.id === topic.id) ?? topic;
        await botSession.appendBotCard(
          paseo,
          `topic-dispatch:${topic.id}:${wsHandle.id}`,
          {
            topicId: topic.id,
            title: latestTopic.title,
            columnId: latestTopic.columnId,
            columnTitle: getColumnTitle(latestState, latestTopic.columnId),
            workspaceId: wsHandle.id,
            status: "running",
            summary: `已派发 Worker（${project.displayName} · ${formatProviderModel(workerModel)}）`,
            eventKind: "dispatch",
          },
        );

        return {
          text: `已为主题 "${latestTopic.title}" 派发 Worker（${wsHandle.id}，${formatProviderModel(workerModel)}）。`,
          structuredContent: {
            topicId: topic.id,
            workspaceId: wsHandle.id,
            agentId: workerAgentId,
            projectId: project.projectId,
            projectRootPath: project.rootPath,
            mode: useWorktree ? "worktree" : "directory",
            model: workerModel,
          },
        };
      } catch (error) {
        return { isError: true, text: `派发 Worker 失败：${errorMessage(error)}` };
      }
    },
  });

  const boardWorkerActionTool = defineAgentTool({
    name: "board_worker_action",
    title: "Inspect or Message Worker",
    description:
      "Inspect a topic-owned Worker's live status and latest turn (truncated to <= 1200 chars), or send a follow-up message while re-arming one-shot reporting.",
    input: workerActionInputSchema,
    async execute(input, { paseo }) {
      const state = store.getState();
      const topic = state.topics.find(item => item.id === input.topicId);
      if (!topic) {
        return { isError: true, text: `未找到主题：${input.topicId}` };
      }
      if (!topic.workspaceIds.includes(input.workspaceId)) {
        return {
          isError: true,
          text: `工作区 ${input.workspaceId} 未归属主题 "${topic.title}"（${topic.id}）。`,
        };
      }

      try {
        let rootEntry:
          | Awaited<ReturnType<PluginServerPaseoApi["agents"]["list"]>>["entries"][number]
          | undefined;
        let cursor: string | undefined;
        for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
          const listed = await paseo.agents.list({
            page: { limit: 200, ...(cursor ? { cursor } : {}) },
          });
          rootEntry = listed.entries.find(
            entry =>
              entry.agent.workspaceId === input.workspaceId &&
              isRootInteractiveAgent(
                entry.agent as {
                  background?: boolean;
                  archivedAt?: string | null;
                  labels?: Record<string, string>;
                  parentAgentId?: string | null;
                },
              ),
          );
          if (rootEntry || !listed.pageInfo.hasMore || !listed.pageInfo.nextCursor) break;
          cursor = listed.pageInfo.nextCursor;
        }
        if (!rootEntry) {
          return {
            isError: true,
            text: `未在工作区 ${input.workspaceId} 中找到可用的交互式主 Worker 会话。`,
          };
        }
        const workerAgent = rootEntry.agent;

        if (input.action === "inspect") {
          const timeline = await paseo.agents.ref(workerAgent.id).timeline.refetch({
            direction: "tail",
            limit: 1,
            wholeTurns: true,
          });
          const rawTurn = extractTurnSummary(
            timeline.entries as ReadonlyArray<{ item: Record<string, unknown> }>,
          );
          const latestTurn = truncateText(rawTurn, INSPECT_OUTPUT_MAX_CHARS);
          const header = `Worker ${workerAgent.id} (${workerAgent.status}):\n`;
          const text = truncateText(`${header}${latestTurn}`, INSPECT_OUTPUT_MAX_CHARS);
          return {
            text,
            structuredContent: {
              topicId: topic.id,
              workspaceId: input.workspaceId,
              agentId: workerAgent.id,
              status: workerAgent.status,
              title: workerAgent.title,
              latestTurn,
            },
          };
        }

        if (!input.message) {
          return { isError: true, text: '执行 "send_message" 时必须提供非空 message。' };
        }

        const wasArmed = topic.armedWorkspaceIds.includes(input.workspaceId);
        store.mutate({
          type: "armWorker",
          topicId: topic.id,
          workspaceId: input.workspaceId,
        });

        try {
          await paseo.agents.ref(workerAgent.id).send(input.message, {
            activeTurnBehavior: "queue",
          });
        } catch (error) {
          if (!wasArmed) {
            try {
              store.mutate({
                type: "disarmWorker",
                topicId: topic.id,
                workspaceId: input.workspaceId,
              });
            } catch {
              // Ignore rollback failure if topic was concurrently removed.
            }
          }
          return {
            isError: true,
            text: `向 Worker 发送消息失败：${errorMessage(error)}`,
          };
        }

        return {
          text: `已向 Worker (${workerAgent.id}) 发送消息并开启本轮回报。`,
          structuredContent: {
            topicId: topic.id,
            workspaceId: input.workspaceId,
            agentId: workerAgent.id,
            armed: true,
          },
        };
      } catch (error) {
        return { isError: true, text: `执行 Worker 操作失败：${errorMessage(error)}` };
      }
    },
  });

  return [
    boardGetStateTool,
    boardTriageTodoTool,
    boardUpsertTopicTool,
    boardDispatchWorkerTool,
    boardWorkerActionTool,
  ];
}
