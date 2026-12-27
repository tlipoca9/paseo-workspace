import React, { useSyncExternalStore, type ComponentType, type PointerEvent } from "react";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type {
  BoardState,
  BoardTopicCardData,
  BoardTopicCardEventKind,
  ColumnAccent,
} from "../shared/contracts.ts";
import {
  aggregateIndicator,
  indicatorStatusLabel,
  visible,
  type BoardWorkspaceInput,
  type CardIndicator,
} from "./board-model.ts";
import type { BoardClientStore } from "./board-store.ts";

export interface BotTopicCardSnapshotInput {
  state: BoardState | null;
  workspaces: readonly BoardWorkspaceInput[];
}

export interface BotTopicCardView {
  topicId: string;
  title: string;
  columnId: string;
  columnTitle: string;
  columnColor: ColumnAccent;
  indicator: CardIndicator;
  workspaceId: string | null;
  summary: string | null;
  eventKind: BoardTopicCardEventKind;
  eventLabel: string;
  needsClarification: boolean;
  archived: boolean;
  deleted: boolean;
  fallbackStatusLabel: string | null;
}

const VALID_INDICATORS = new Set<CardIndicator>([
  "needs_input",
  "failed",
  "running",
  "attention",
  "done",
  "empty",
]);

const EVENT_LABELS: Record<BoardTopicCardEventKind, string> = {
  triage: "已整理",
  dispatch: "已派发",
  turn: "执行汇报",
  permission: "等待确认",
  clarification: "待澄清",
};

function trackCardPointerGlow(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--pb-mx", `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty("--pb-my", `${Math.round(event.clientY - rect.top)}px`);
}

function parseIndicator(value?: string): CardIndicator {
  if (value && VALID_INDICATORS.has(value as CardIndicator)) {
    return value as CardIndicator;
  }
  return "empty";
}

function firstNoteLine(note?: string): string | null {
  if (!note) return null;
  const line = note
    .split(/\r?\n/)
    .map(part => part.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return line ?? null;
}

export function resolveBotTopicCardView(
  data: BoardTopicCardData,
  snapshot: BotTopicCardSnapshotInput,
): BotTopicCardView {
  const state = snapshot.state;
  const topic = state?.topics.find(item => item.id === data.topicId);
  const archived = topic?.archived ?? false;
  const deleted = Boolean(state && !topic);

  const title = topic?.title ?? data.title;
  const columnId = topic?.columnId ?? data.columnId;
  const column = state?.columns.find(item => item.id === columnId);
  const columnTitle = column?.title ?? data.columnTitle ?? columnId;
  const columnColor: ColumnAccent = column?.color ?? "neutral";

  const liveById = new Map(
    snapshot.workspaces.filter(visible).map(ws => [ws.id, ws]),
  );
  const preferredWs = data.workspaceId ? liveById.get(data.workspaceId) : undefined;
  const attachedLive = topic && !topic.archived
    ? topic.workspaceIds.flatMap(id => liveById.get(id) ?? [])
    : [];
  const primaryWs = preferredWs ?? attachedLive[0];
  const workspaceId = primaryWs?.id ?? data.workspaceId ?? null;

  let indicator: CardIndicator;
  if (attachedLive.length > 0) {
    indicator = aggregateIndicator(attachedLive.map(ws => ({ indicator: ws.status })));
  } else if (preferredWs) {
    indicator = preferredWs.status;
  } else {
    indicator = parseIndicator(data.status);
  }

  const needsClarification = !archived && (
    topic
      ? topic.dispatch?.status === "needs_clarification"
      : data.eventKind === "clarification"
  );

  let fallbackStatusLabel: string | null = null;
  if (indicator === "empty") {
    if (needsClarification) fallbackStatusLabel = "待澄清";
    else if (archived) fallbackStatusLabel = "已归档";
    else if (deleted) fallbackStatusLabel = "已删除";
  }

  const snapshotSummary = data.summary?.trim() || null;
  const liveMeta = primaryWs
    ? [primaryWs.projectDisplayName.trim(), primaryWs.branch?.trim()].filter(Boolean).join(" · ") || null
    : null;
  const summary = snapshotSummary ?? liveMeta ?? firstNoteLine(topic?.note);

  return {
    topicId: data.topicId,
    title,
    columnId,
    columnTitle,
    columnColor,
    indicator,
    workspaceId,
    summary,
    eventKind: data.eventKind,
    eventLabel: EVENT_LABELS[data.eventKind],
    needsClarification,
    archived,
    deleted,
    fallbackStatusLabel,
  };
}

function ArrowUpRightIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M7 7h10v10" />
      <path d="M7 17 17 7" />
    </svg>
  );
}

function KanbanIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 5v11" />
      <path d="M12 5v6" />
      <path d="M18 5v14" />
    </svg>
  );
}

export function createBotTopicCardRenderer({
  store,
  openBoardTopic,
  openWorkspace,
}: {
  store: Pick<BoardClientStore, "subscribe" | "getSnapshot">;
  openBoardTopic: (topicId: string) => void;
  openWorkspace: (workspaceId: string) => void;
}): ComponentType<PluginTimelineItemProps<BoardTopicCardData>> {
  return function BotTopicCard({ item }: PluginTimelineItemProps<BoardTopicCardData>) {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const view = resolveBotTopicCardView(item.data, snapshot);
    const indicatorLabel = indicatorStatusLabel(view.indicator);

    return (
      <article
        className="pb-bot-card"
        data-status={view.indicator}
        data-clarification={view.needsClarification ? "true" : undefined}
        onPointerMove={trackCardPointerGlow}
        aria-label={view.title}
      >
        <header className="pb-bot-card-head">
          <div className="pb-bot-card-title-row">
            <h4 className="pb-bot-card-title">{view.title}</h4>
          </div>
          <div className="pb-bot-card-meta">
            <span className="pb-bot-card-col">
              <span className="pb-bot-dot" data-color={view.columnColor} aria-hidden />
              <span>{view.columnTitle}</span>
            </span>
            {view.indicator !== "empty" && indicatorLabel ? (
              <span className="pb-bot-status" data-status={view.indicator}>
                <span className="pb-bot-status-dot" data-status={view.indicator} aria-hidden />
                <span className="pb-bot-status-label">{indicatorLabel}</span>
              </span>
            ) : view.fallbackStatusLabel ? (
              <span
                className="pb-bot-card-state"
                data-tone={view.needsClarification ? "warning" : "muted"}
              >
                {view.fallbackStatusLabel}
              </span>
            ) : null}
          </div>
        </header>

        {view.summary ? (
          <div className="pb-bot-card-body">
            <p className="pb-bot-card-summary">{view.summary}</p>
          </div>
        ) : null}

        <footer className="pb-bot-card-foot">
          <span className="pb-bot-card-event">{view.eventLabel}</span>
          <div className="pb-bot-card-actions">
            <button
              type="button"
              className="pb-bot-btn pb-bot-btn-secondary"
              disabled={view.deleted}
              onClick={() => openBoardTopic(view.topicId)}
            >
              <KanbanIcon />
              <span>在看板查看</span>
            </button>
            {view.workspaceId ? (
              <button
                type="button"
                className="pb-bot-btn pb-bot-btn-primary"
                onClick={() => openWorkspace(view.workspaceId!)}
              >
                <span>进入微调</span>
                <ArrowUpRightIcon />
              </button>
            ) : null}
          </div>
        </footer>
      </article>
    );
  };
}
