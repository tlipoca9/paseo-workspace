import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInitialBoardState } from "../server/board-store.ts";
import {
  aggregateIndicator,
  formatDueDate,
  formatRelativeActivity,
  groupByHistoryDateBucket,
  indicatorStatusLabel,
  mergeColumnOrderKeys,
  projectBoard,
  pickerCandidates,
  matchSessions,
  type BoardWorkspaceInput,
} from "./board-model.ts";

function fakeWorkspace(
  overrides: Partial<BoardWorkspaceInput> & { id: string },
): BoardWorkspaceInput {
  return {
    projectId: "proj-1",
    projectDisplayName: "sandstorm",
    projectRootPath: "/repo/sandstorm",
    projectKind: "git",
    name: overrides.id,
    title: overrides.id,
    branch: "main",
    status: "done",
    pinnedAt: null,
    background: false,
    archivingAt: null,
    createdAt: "2026-12-21T10:00:00.000Z",
    activityAt: "2026-12-21T12:00:00.000Z",
    statusEnteredAt: "2026-12-21T12:00:00.000Z",
    lastUserMessageAt: "2026-12-21T12:00:00.000Z",
    diffStat: null,
    ...overrides,
  };
}

describe("board-model", () => {
  it("prioritizes indicator severity: needs_input > failed > running > attention > done > empty", () => {
    assert.equal(aggregateIndicator([]), "empty");
    assert.equal(
      aggregateIndicator([{ indicator: "done" }, { indicator: "attention" }]),
      "attention",
    );
    assert.equal(
      aggregateIndicator([{ indicator: "attention" }, { indicator: "running" }]),
      "running",
    );
    assert.equal(
      aggregateIndicator([{ indicator: "running" }, { indicator: "failed" }]),
      "failed",
    );
    assert.equal(
      aggregateIndicator([{ indicator: "failed" }, { indicator: "needs_input" }]),
      "needs_input",
    );
  });

  it("projects only topics into workflow columns and routes unassigned workspaces to temporary sessions", () => {
    const state = createInitialBoardState("2026-12-21T10:00:00.000Z");
    state.topics.push({
      id: "topic-1",
      title: "给尧民 review 的",
      columnId: "review",
      order: 0,
      note: "包含两个 MR",
      dueDate: "2026-12-22",
      defaultProjectPath: "/repo/sandstorm",
      workspaceIds: ["ws-1", "ws-2"],
      archived: false,
      createdAt: "2026-12-21T09:00:00.000Z",
      updatedAt: "2026-12-21T11:00:00.000Z",
    });

    const workspaces: BoardWorkspaceInput[] = [
      fakeWorkspace({ id: "ws-1", title: "Review ags-platform MR #225", status: "done" }),
      fakeWorkspace({ id: "ws-2", title: "Review zeroproxy !22", status: "needs_input" }),
      fakeWorkspace({
        id: "ws-3",
        title: "paseo 优化",
        status: "running",
        projectDisplayName: "paseo-workspace",
      }),
      fakeWorkspace({
        id: "ws-4",
        title: "临时排查一下日志",
        status: "needs_input",
        projectDisplayName: "sandstorm",
      }),
      fakeWorkspace({ id: "ws-bg", title: "background helper", background: true }),
      fakeWorkspace({
        id: "ws-arch",
        title: "archiving",
        archivingAt: "2026-12-21T12:00:00.000Z",
      }),
    ];

    const projection = projectBoard({
      state,
      workspaces,
      filter: "all",
      searchQuery: "",
      now: new Date(2026, 11, 21),
    });

    // Only explicit topics appear on the Kanban board columns
    assert.equal(projection.counts.total, 1);
    assert.equal(projection.counts.needsAttention, 1);
    assert.equal(projection.counts.running, 0);
    // Unassigned workspaces are tracked separately as temporary sessions
    assert.equal(projection.counts.temporary, 2);
    assert.equal(projection.counts.temporaryNeedsAttention, 1);
    assert.equal(projection.counts.temporaryRunning, 1);
    assert.deepEqual(
      projection.unassignedWorkspaces.map((w) => w.id).sort(),
      ["ws-3", "ws-4"],
    );

    const reviewCol = projection.columns.find((c) => c.column.id === "review");
    assert.equal(reviewCol?.cards.length, 1);
    assert.equal(reviewCol?.cards[0]?.indicator, "needs_input");
    assert.equal(reviewCol?.cards[0]?.dueMeta?.label, "明天截止");
    assert.deepEqual(reviewCol?.cards[0]?.rawWorkspaceIds, ["ws-1", "ws-2"]);

    // Even when a topic references a workspace ID not yet hydrated in workspaces list,
    // rawWorkspaceIds preserves it so link-existing picker excludes it properly.
    const unhydrated = projectBoard({
      state,
      workspaces: [],
      filter: "all",
      searchQuery: "",
      now: new Date(2026, 11, 21),
    });
    const unhydratedCard = unhydrated.columns.find((c) => c.column.id === "review")?.cards[0];
    assert.deepEqual(unhydratedCard?.rawWorkspaceIds, ["ws-1", "ws-2"]);
    assert.equal(unhydratedCard?.missingWorkspaceCount, 2);

    // "进行中" column must NOT be polluted by unassigned temporary workspaces
    const activeCol = projection.columns.find((c) => c.column.id === "active");
    assert.equal(activeCol?.cards.length, 0);

    // Filter by needs_attention
    const filtered = projectBoard({
      state,
      workspaces,
      filter: "needs_attention",
      searchQuery: "",
      now: new Date(2026, 11, 21),
    });
    assert.equal(filtered.columns.find((c) => c.column.id === "review")?.cards.length, 1);
    assert.equal(filtered.columns.find((c) => c.column.id === "active")?.cards.length, 0);

    // Search matches child workspace title inside a topic
    const searched = projectBoard({
      state,
      workspaces,
      filter: "all",
      searchQuery: "zeroproxy",
      now: new Date(2026, 11, 21),
    });
    assert.equal(searched.columns.find((c) => c.column.id === "review")?.cards.length, 1);
    assert.equal(searched.columns.find((c) => c.column.id === "active")?.cards.length, 0);
  });

  it("formats due dates and relative activity cleanly in Chinese", () => {
    const now = new Date(2026, 11, 21, 12, 0, 0);
    assert.deepEqual(formatDueDate("2026-12-19", now), { state: "overdue", label: "逾期 2 天" });
    assert.deepEqual(formatDueDate("2026-12-21", now), { state: "soon", label: "今天截止" });
    assert.deepEqual(formatDueDate("2026-12-22", now), { state: "soon", label: "明天截止" });
    assert.deepEqual(formatDueDate("2026-12-28", now), { state: "normal", label: "12/28" });

    assert.equal(formatRelativeActivity(now.getTime() - 20_000, now.getTime()), "刚刚");
    assert.equal(formatRelativeActivity(now.getTime() - 12 * 60_000, now.getTime()), "12m");
    assert.equal(formatRelativeActivity(now.getTime() - 3 * 3600_000, now.getTime()), "3h");
    assert.equal(formatRelativeActivity(now.getTime() - 4 * 86400_000, now.getTime()), "4d");

    const groups = groupByHistoryDateBucket(
      [
        { id: "a", ts: now.getTime() - 1000 },
        { id: "b", ts: now.getTime() - 26 * 3600_000 },
        { id: "c", ts: now.getTime() - 4 * 86400_000 },
        { id: "d", ts: now.getTime() - 20 * 86400_000 },
      ],
      (item) => item.ts,
      now,
    );
    assert.deepEqual(
      groups.map((g) => g.label),
      ["今天", "昨天", "过去 7 天", "更早"],
    );
  });

  it("omits empty placeholder status text", () => {
    assert.equal(indicatorStatusLabel("empty"), "");
    assert.equal(indicatorStatusLabel("running"), "运行中");
  });

  it("preserves hidden card positions when reordering in a filtered column view", () => {
    const unfiltered = ["topic:a", "topic:hidden", "topic:b", "topic:c"];
    assert.deepEqual(
      mergeColumnOrderKeys({
        unfilteredKeys: unfiltered,
        sourceKey: "topic:c",
        targetCardKey: "topic:b",
        zone: "before",
      }),
      ["topic:a", "topic:hidden", "topic:c", "topic:b"],
    );
    assert.deepEqual(
      mergeColumnOrderKeys({
        unfilteredKeys: unfiltered,
        sourceKey: "topic:x",
        targetCardKey: "topic:a",
        zone: "after",
      }),
      ["topic:a", "topic:x", "topic:hidden", "topic:b", "topic:c"],
    );
    assert.deepEqual(
      mergeColumnOrderKeys({
        unfilteredKeys: unfiltered,
        sourceKey: "topic:x",
      }),
      ["topic:a", "topic:hidden", "topic:b", "topic:c", "topic:x"],
    );
  });
});

it("scopes both pickers before combining local and SDK matches, including archived owners", () => {
  const state = createInitialBoardState();
  const topic = {
    id: "current", title: "Current", note: "", order: 0, columnId: "done", dueDate: null,
    defaultProjectPath: null, archived: false, createdAt: state.updatedAt, updatedAt: state.updatedAt,
    workspaceIds: ["attached", "missing"],
  };
  state.topics = [topic, { ...topic, id: "old", archived: true, workspaceIds: ["archived"] }];
  const board = projectBoard({
    state, filter: "all", searchQuery: "no cards",
    workspaces: [
      fakeWorkspace({ id: "attached" }), fakeWorkspace({ id: "archived" }),
      fakeWorkspace({ id: "content", status: "needs_input" }),
      fakeWorkspace({ id: "other", status: "running", projectId: "proj-2", branch: "review" }),
      fakeWorkspace({ id: "title", title: "Review task" }),
    ],
  });
  const all = pickerCandidates(board, "current", false, "", "all");
  assert.deepEqual(all.map(w => w.id), ["archived", "content", "other", "title"]);
  const temporary = pickerCandidates(board, undefined, true, "", "all");
  assert.deepEqual(temporary.map(w => w.id), ["content", "other", "title"]);
  assert.deepEqual(pickerCandidates(board, undefined, true, "", "needs_attention").map(w => w.id), ["content"]);
  assert.deepEqual(pickerCandidates(board, undefined, true, "proj-2", "running").map(w => w.id), ["other"]);
  const hits = ["content", "archived", "missing", "attached"].map(workspaceId =>
    ({ workspaceId, snippet: "review", matchSource: "timeline" as const, recap: null }));
  assert.deepEqual(matchSessions(temporary, "review", hits).map(r => r.ws.id), ["title", "other", "content"]);
  assert.equal(matchSessions(temporary, "", hits).length, 3);
  assert.deepEqual(matchSessions(temporary, "sandstorm review", []).map(r => r.ws.id), ["other", "title"]);
});
