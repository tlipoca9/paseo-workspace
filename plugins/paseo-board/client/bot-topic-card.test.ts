import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInitialBoardState } from "../server/board-store.ts";
import type { BoardTopicCardData } from "../shared/contracts.ts";
import type { BoardWorkspaceInput } from "./board-model.ts";
import { resolveBotTopicCardView } from "./bot-topic-card.tsx";

function fakeWorkspace(
  overrides: Partial<BoardWorkspaceInput> & { id: string },
): BoardWorkspaceInput {
  return {
    projectId: "proj-1",
    projectDisplayName: "paseo-workspace",
    projectRootPath: "/repo/paseo-workspace",
    projectKind: "git",
    name: overrides.id,
    title: overrides.id,
    branch: "feat/bot",
    status: "done",
    pinnedAt: null,
    background: false,
    archivingAt: null,
    createdAt: "2026-12-27T08:00:00.000Z",
    activityAt: "2026-12-27T08:05:00.000Z",
    statusEnteredAt: "2026-12-27T08:05:00.000Z",
    lastUserMessageAt: "2026-12-27T08:05:00.000Z",
    diffStat: null,
    ...overrides,
  };
}

describe("resolveBotTopicCardView", () => {
  it("live-hydrates title, column, indicator, workspaceId, and summary from BoardClientStore snapshot", () => {
    const state = createInitialBoardState("2026-12-27T08:00:00.000Z");
    state.topics.push({
      id: "topic_1",
      title: "Bot 会话管理（已更新）",
      columnId: "review",
      order: 0,
      note: "# 目标\n完成 Bot 卡片实时状态同步",
      dueDate: null,
      defaultProjectPath: "/repo/paseo-workspace",
      workspaceIds: ["ws-worker-1"],
      archived: false,
      createdAt: "2026-12-27T08:00:00.000Z",
      updatedAt: "2026-12-27T08:10:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: { status: "dispatched", token: null, updatedAt: "2026-12-27T08:05:00.000Z" },
      armedWorkspaceIds: [],
    });

    const data: BoardTopicCardData = {
      topicId: "topic_1",
      title: "旧标题",
      columnId: "backlog",
      columnTitle: "待办",
      workspaceId: null,
      status: "done",
      eventKind: "triage",
    };

    const view = resolveBotTopicCardView(data, {
      state,
      workspaces: [
        fakeWorkspace({ id: "ws-worker-1", status: "running", branch: "feat/bot-card" }),
      ],
    });

    assert.equal(view.title, "Bot 会话管理（已更新）");
    assert.equal(view.columnId, "review");
    assert.equal(view.columnTitle, "待 Review");
    assert.equal(view.columnColor, "amber");
    assert.equal(view.indicator, "running");
    assert.equal(view.workspaceId, "ws-worker-1");
    assert.equal(view.summary, "paseo-workspace · feat/bot-card");
    assert.equal(view.archived, false);
    assert.equal(view.deleted, false);
  });

  it("preserves explicit card summary over derived workspace metadata", () => {
    const state = createInitialBoardState("2026-12-27T08:00:00.000Z");
    state.topics.push({
      id: "topic_2",
      title: "修复模型路由",
      columnId: "waiting",
      order: 0,
      note: "检查 subagent-guard",
      dueDate: null,
      defaultProjectPath: "/repo/paseo-workspace",
      workspaceIds: ["ws-worker-2"],
      archived: false,
      createdAt: "2026-12-27T08:00:00.000Z",
      updatedAt: "2026-12-27T08:10:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: { status: "dispatched", token: null, updatedAt: "2026-12-27T08:05:00.000Z" },
      armedWorkspaceIds: ["ws-worker-2"],
    });

    const view = resolveBotTopicCardView(
      {
        topicId: "topic_2",
        title: "修复模型路由",
        columnId: "active",
        workspaceId: "ws-worker-2",
        summary: "Worker 请求执行 npm test 权限",
        eventKind: "permission",
      },
      {
        state,
        workspaces: [fakeWorkspace({ id: "ws-worker-2", status: "needs_input" })],
      },
    );

    assert.equal(view.indicator, "needs_input");
    assert.equal(view.columnTitle, "等待反馈");
    assert.equal(view.summary, "Worker 请求执行 npm test 权限");
    assert.equal(view.eventLabel, "等待确认");
  });

  it("falls back gracefully to snapshot fields when topic is archived or deleted", () => {
    const state = createInitialBoardState("2026-12-27T08:00:00.000Z");

    // Deleted topic (state loaded, topic absent)
    const deletedView = resolveBotTopicCardView(
      {
        topicId: "topic_deleted",
        title: "已删除的主题",
        columnId: "done",
        columnTitle: "已完成",
        workspaceId: "ws-old",
        summary: "最后一次汇报摘要",
        eventKind: "turn",
      },
      { state, workspaces: [] },
    );

    assert.equal(deletedView.title, "已删除的主题");
    assert.equal(deletedView.columnTitle, "已完成");
    assert.equal(deletedView.workspaceId, "ws-old");
    assert.equal(deletedView.summary, "最后一次汇报摘要");
    assert.equal(deletedView.deleted, true);
    assert.equal(deletedView.archived, false);
    assert.equal(deletedView.fallbackStatusLabel, "已删除");

    // Archived topic
    state.topics.push({
      id: "topic_archived",
      title: "归档主题",
      columnId: "done",
      order: 0,
      note: "归档笔记",
      dueDate: null,
      defaultProjectPath: null,
      workspaceIds: ["ws-arch"],
      archived: true,
      createdAt: "2026-12-27T08:00:00.000Z",
      updatedAt: "2026-12-27T08:10:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: null,
      armedWorkspaceIds: [],
    });

    const archivedView = resolveBotTopicCardView(
      {
        topicId: "topic_archived",
        title: "快照标题",
        columnId: "active",
        workspaceId: null,
        eventKind: "turn",
      },
      { state, workspaces: [] },
    );

    assert.equal(archivedView.title, "归档主题");
    assert.equal(archivedView.columnTitle, "已完成");
    assert.equal(archivedView.archived, true);
    assert.equal(archivedView.deleted, false);
    assert.equal(archivedView.fallbackStatusLabel, "已归档");
    assert.equal(archivedView.summary, "归档笔记");
  });

  it("shows needs_clarification state when topic awaits user clarification", () => {
    const state = createInitialBoardState("2026-12-27T08:00:00.000Z");
    state.topics.push({
      id: "topic_clarify",
      title: "优化日志格式",
      columnId: "active",
      order: 0,
      note: "",
      dueDate: null,
      defaultProjectPath: null,
      workspaceIds: [],
      archived: false,
      createdAt: "2026-12-27T08:00:00.000Z",
      updatedAt: "2026-12-27T08:10:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: { status: "needs_clarification", token: null, updatedAt: "2026-12-27T08:10:00.000Z" },
      armedWorkspaceIds: [],
    });

    const view = resolveBotTopicCardView(
      {
        topicId: "topic_clarify",
        title: "优化日志格式",
        columnId: "active",
        workspaceId: null,
        eventKind: "clarification",
      },
      { state, workspaces: [] },
    );

    assert.equal(view.needsClarification, true);
    assert.equal(view.indicator, "empty");
    assert.equal(view.fallbackStatusLabel, "待澄清");
    assert.equal(view.workspaceId, null);
  });
});
