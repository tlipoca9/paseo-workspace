import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInitialBoardState } from "../server/board-store.ts";
import {
  aggregateIndicator,
  cardSessionDisplayMeta,
  countBoardSidebarAttention,
  formatCompactDiffCount,
  formatDueDate,
  formatRelativeActivity,
  groupByHistoryDateBucket,
  indicatorStatusLabel,
  inlineSessionRepoLabel,
  isBotProject,
  isBotWorkspace,
  mergeColumnOrderKeys,
  miniSessionLabel,
  projectBoard,
  pickerCandidates,
  matchSessions,
  sessionMetaParts,
  toPluginButtonId,
  toWorkspaceCardItem,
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
      workerModel: null,
      subagentModel: null,
      dispatch: null,
      armedWorkspaceIds: [],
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
        id: "ws-sub",
        title: "subagent worktree",
        status: "running",
        parentWorkspaceId: "ws-3",
      }),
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
    workerModel: null, subagentModel: null, dispatch: null, armedWorkspaceIds: [],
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

it("keeps notePreview strictly from topic notes and avoids duplicating repo in miniSessionLabel", () => {
  const named = toWorkspaceCardItem(fakeWorkspace({ id: "w1", title: "调研 RFC", projectDisplayName: "sandstorm", branch: "feat/rfc" }));
  const repoNamed = toWorkspaceCardItem(fakeWorkspace({ id: "w2", title: null, name: "", projectDisplayName: "coding-storm-workspace", branch: "master" }));
  assert.equal(miniSessionLabel(named), "调研 RFC");
  assert.equal(miniSessionLabel(repoNamed), "master");

  const state = createInitialBoardState();
  state.topics = [
    {
      id: "t1", title: "No Note Topic", note: "", order: 0, columnId: "active", dueDate: null,
      defaultProjectPath: null, archived: false, createdAt: state.updatedAt, updatedAt: state.updatedAt,
      workspaceIds: ["w1"],
      workerModel: null, subagentModel: null, dispatch: null, armedWorkspaceIds: [],
    },
    {
      id: "t2", title: "With Note Topic", note: "# Heading note\nSecond line", order: 1, columnId: "active", dueDate: null,
      defaultProjectPath: null, archived: false, createdAt: state.updatedAt, updatedAt: state.updatedAt,
      workspaceIds: ["w2"],
      workerModel: null, subagentModel: null, dispatch: null, armedWorkspaceIds: [],
    },
  ];
  const board = projectBoard({
    state, filter: "all", searchQuery: "",
    workspaces: [
      fakeWorkspace({ id: "w1", title: "调研 RFC" }),
      fakeWorkspace({ id: "w2", title: null, name: "", projectDisplayName: "coding-storm-workspace", branch: "master" }),
    ],
  });
  assert.equal(board.byId.get("t1")?.notePreview, undefined);
  assert.equal(board.byId.get("t2")?.notePreview, "Heading note");
});

it("deduplicates shared repo labels to the card footer and only shows distinct inline repos on multi-repo cards", () => {
  const s1 = toWorkspaceCardItem(fakeWorkspace({ id: "s1", title: "#215", projectDisplayName: "sandstorm" }));
  const s2 = toWorkspaceCardItem(fakeWorkspace({ id: "s2", title: "#216", projectDisplayName: "sandstorm" }));
  const s3 = toWorkspaceCardItem(fakeWorkspace({ id: "s3", title: "#217", projectDisplayName: "sandstorm" }));
  const s4 = toWorkspaceCardItem(fakeWorkspace({ id: "s4", title: "#218", projectDisplayName: "sandstorm" }));
  const singleRepo = cardSessionDisplayMeta([s1, s2, s3, s4], 3);
  assert.equal(singleRepo.sharedRepo, "sandstorm");
  assert.equal(singleRepo.isMultiRepo, false);
  assert.equal(singleRepo.overflowCount, 1);
  assert.equal(inlineSessionRepoLabel(s1, singleRepo.isMultiRepo), undefined);

  const dup = toWorkspaceCardItem(fakeWorkspace({
    id: "dup", title: "coding-storm-workspace", projectDisplayName: "coding-storm-workspace", branch: null,
  }));
  const dupMeta = cardSessionDisplayMeta([dup], 3);
  assert.equal(dupMeta.sharedRepo, undefined);

  const other = toWorkspaceCardItem(fakeWorkspace({ id: "o1", title: "dotfiles", projectDisplayName: "dotfiles", branch: null }));
  const mainWs = toWorkspaceCardItem(fakeWorkspace({ id: "o2", title: "main", projectDisplayName: "paseo-workspace" }));
  const multi = cardSessionDisplayMeta([other, mainWs], 3);
  assert.equal(multi.isMultiRepo, true);
  assert.equal(multi.sharedRepo, undefined);
  assert.equal(inlineSessionRepoLabel(other, true), undefined);
  assert.equal(inlineSessionRepoLabel(mainWs, true), "paseo-workspace");
});

it("formats compact diff counts and deduplicates redundant session metadata", () => {
  assert.equal(formatCompactDiffCount(0), "0");
  assert.equal(formatCompactDiffCount(42), "42");
  assert.equal(formatCompactDiffCount(999), "999");
  assert.equal(formatCompactDiffCount(1000), "1k");
  assert.equal(formatCompactDiffCount(2622), "2.6k");
  assert.equal(formatCompactDiffCount(125400), "125k");
  assert.equal(formatCompactDiffCount(3270739), "3.3M");

  assert.deepEqual(
    sessionMetaParts(toWorkspaceCardItem(fakeWorkspace({
      id: "m1", title: "Investigate ags-bj", projectDisplayName: "paseo-workspace", branch: "main",
    }))),
    ["paseo-workspace", "main"],
  );
  assert.deepEqual(
    sessionMetaParts(toWorkspaceCardItem(fakeWorkspace({
      id: "m2", title: "main", projectDisplayName: "paseo-workspace", branch: "main",
    }))),
    ["paseo-workspace"],
  );
  assert.deepEqual(
    sessionMetaParts(toWorkspaceCardItem(fakeWorkspace({
      id: "m3", title: "Run daily unattended", projectDisplayName: "dotfiles", branch: null,
    }))),
    ["dotfiles"],
  );
});

it("excludes Bot workspace and project from board sessions, temporary list, and pickers", () => {
  const state = createInitialBoardState("2026-12-27T00:00:00.000Z");
  state.bot = { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" };

  const botWs = fakeWorkspace({
    id: "ws-bot", projectId: "proj-bot", projectDisplayName: "bot",
    projectRootPath: "/Users/test/.paseo/plugins/paseo-board/bot", title: "Bot", status: "needs_input",
  });
  const dirMatchWs = fakeWorkspace({
    id: "ws-bot-old", projectId: "proj-bot-old", projectDisplayName: "bot",
    projectRootPath: "/Users/test/.paseo/plugins/paseo-board/bot/", title: "Old Bot",
  });
  const normalWs = fakeWorkspace({ id: "ws-user", projectId: "proj-1", title: "Feature" });

  assert.equal(isBotWorkspace(botWs, { botWorkspaceId: "ws-bot" }), true);
  assert.equal(isBotWorkspace(dirMatchWs, { botDir: "/Users/test/.paseo/plugins/paseo-board/bot" }), true);
  assert.equal(isBotWorkspace(normalWs, { botWorkspaceId: "ws-bot", botProjectId: "proj-bot" }), false);

  assert.equal(
    isBotProject({ projectId: "proj-bot", rootPath: "/any" }, { botProjectId: "proj-bot" }),
    true,
  );
  assert.equal(
    isBotProject(
      { projectId: "other", rootPath: "/Users/test/.paseo/plugins/paseo-board/bot/" },
      { botDir: "/Users/test/.paseo/plugins/paseo-board/bot" },
    ),
    true,
  );

  const board = projectBoard({
    state,
    workspaces: [botWs, dirMatchWs, normalWs],
    filter: "all",
    searchQuery: "",
    botDir: "/Users/test/.paseo/plugins/paseo-board/bot",
  });
  assert.deepEqual(board.sessions.map(w => w.id), ["ws-user"]);
  assert.deepEqual(board.unassignedWorkspaces.map(w => w.id), ["ws-user"]);
  assert.equal(board.counts.temporary, 1);
  assert.equal(board.counts.temporaryNeedsAttention, 0);
});

it("countBoardSidebarAttention only counts non-archived topic root workspaces while keeping finished-unread attention", () => {
  const state = createInitialBoardState("2026-12-27T00:00:00.000Z");
  state.bot = { workspaceId: "ws-bot", agentId: "ag-bot", projectId: "proj-bot" };
  state.topics.push(
    {
      id: "t-active",
      title: "Active Topic",
      columnId: "active",
      order: 0,
      note: "",
      dueDate: null,
      defaultProjectPath: null,
      workspaceIds: ["ws-topic-attention", "ws-topic-needs", "ws-topic-done", "ws-topic-child", "ws-bot"],
      archived: false,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: null,
      armedWorkspaceIds: [],
    },
    {
      id: "t-archived",
      title: "Archived Topic",
      columnId: "done",
      order: 10,
      note: "",
      dueDate: null,
      defaultProjectPath: null,
      workspaceIds: ["ws-archived-topic"],
      archived: true,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
      workerModel: null,
      subagentModel: null,
      dispatch: null,
      armedWorkspaceIds: [],
    },
  );

  const workspaces = [
    { id: "ws-topic-attention", projectId: "p1", indicator: "attention" as const },
    { id: "ws-topic-needs", projectId: "p1", indicator: "needs_input" as const },
    { id: "ws-topic-done", projectId: "p1", indicator: "done" as const },
    { id: "ws-topic-child", projectId: "p1", parentWorkspace: { id: "ws-topic-done" }, indicator: "attention" as const },
    { id: "ws-bot", projectId: "proj-bot", indicator: "needs_input" as const },
    { id: "ws-archived-topic", projectId: "p1", indicator: "failed" as const },
    { id: "ws-unassigned-cron", projectId: "p1", indicator: "attention" as const },
  ];

  assert.equal(countBoardSidebarAttention({ state: null, workspaces }), 0);
  assert.equal(countBoardSidebarAttention({ state, workspaces }), 2);
});

it("toPluginButtonId encodes arbitrary ids into valid collision-free Paseo button ids", () => {
  const validPattern = /^[a-z][a-z0-9-]*$/;
  const rawIds = [
    "backlog",
    "col_e72175fb958e",
    "col-e72175fb958e",
    "col-5f-e72175fb958e",
    "col_E72175FB958E",
    "col--e72175fb958e",
    "topic_61b022b4962e",
    "wks_6e59c7b5052d6c64",
    "",
    "123_ABC 中文🚀",
  ];
  const generated = rawIds.map(rawId => toPluginButtonId("promote", rawId));
  for (const id of generated) {
    assert.match(id, validPattern, `expected valid Paseo button id, got: ${id}`);
  }
  assert.equal(new Set(generated).size, rawIds.length);
  assert.equal(toPluginButtonId("promote", "backlog"), "promote-backlog");
  assert.equal(toPluginButtonId("sib", "wks_6e59c7b5052d6c64"), "sib-wks-5f-6e59c7b5052d6c64");
  assert.match(toPluginButtonId("123_BadPrefix", "col_1"), validPattern);
});
