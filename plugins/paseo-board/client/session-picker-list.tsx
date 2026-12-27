import React, { useEffect, useState, type ReactNode } from "react";
import { Badge, Button, EmptyState, Icon, SearchField, SegmentedControl, Select } from "@getpaseo/plugin/client/ui";
import type { BoardState, SessionSearchHit } from "../shared/contracts.ts";
import type { BoardClientStore } from "./board-store.ts";
import {
  formatCompactDiffCount, formatRelativeActivity, groupByHistoryDateBucket,
  indicatorStatusLabel, isAttentionIndicator, matchSessions, pickerCandidates, sessionMetaParts,
  type BoardFilterMode, type BoardProjection, type BoardProjectInfo, type WorkspaceCardItem,
} from "./board-model.ts";
import { StatusFilter, trackPointerGlow } from "./controls.tsx";

export interface SessionContext {
  board: BoardProjection;
  state: BoardState;
  store: BoardClientStore;
  projects: BoardProjectInfo[];
  more: boolean;
  openWorkspace?: (id: string) => void;
  close(): void;
}

export function SessionRow({
  ws, hit, showSnippet, owner, openWorkspace, hoverActions, actionsOpen, expanded, children,
}: {
  ws: WorkspaceCardItem;
  hit?: SessionSearchHit;
  showSnippet?: boolean;
  owner?: string;
  openWorkspace?: (id: string) => void;
  hoverActions?: boolean;
  actionsOpen?: boolean;
  expanded?: ReactNode;
  children?: ReactNode;
}) {
  const metaText = sessionMetaParts(ws).join(" · ");
  const timeLabel = formatRelativeActivity(ws.lastActivityMs);
  const snippet = showSnippet ? (hit?.snippet || hit?.recap) : undefined;
  const clickable = Boolean(openWorkspace);
  const hasDiff = Boolean(ws.diffStat && (ws.diffStat.additions > 0 || ws.diffStat.deletions > 0));
  const showState = ws.indicator !== "done";
  const activate = () => openWorkspace?.(ws.id);

  return <div
    className="pb-session-item"
    data-expanded={expanded ? "true" : undefined}
    data-actions-open={actionsOpen ? "true" : undefined}
  >
    <div
      className="pb-session-row"
      data-clickable={clickable ? "true" : undefined}
      data-hover-actions={hoverActions ? "true" : undefined}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? `打开会话「${ws.title}」` : undefined}
      onClick={clickable ? activate : undefined}
      onPointerMove={clickable ? trackPointerGlow : undefined}
      onKeyDown={clickable ? event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      } : undefined}
    >
      <div className="pb-session-main">
        <div className="pb-session-top">
          <span className="pb-mini-slot" aria-hidden>
            <span className="pb-mini-dot" data-status={ws.indicator} />
          </span>
          <span className="pb-session-title" title={ws.title}>{ws.title}</span>
          {owner && <Badge size="xs" label={owner} tone="accent" />}
          {timeLabel && <span className="pb-session-time">{timeLabel}</span>}
        </div>
        {(metaText || showState || hasDiff) && (
          <div className="pb-session-meta">
            {metaText && <span className="pb-session-meta-text" title={metaText}>{metaText}</span>}
            {showState && (
              <span className="pb-session-state" data-status={ws.indicator}>
                {indicatorStatusLabel(ws.indicator)}
              </span>
            )}
            {hasDiff && ws.diffStat && (
              <span
                className="pb-session-diff"
                title={`+${ws.diffStat.additions.toLocaleString()} −${ws.diffStat.deletions.toLocaleString()}`}
              >
                <span className="pb-diff-add">+{formatCompactDiffCount(ws.diffStat.additions)}</span>
                <span className="pb-diff-del">−{formatCompactDiffCount(ws.diffStat.deletions)}</span>
              </span>
            )}
          </div>
        )}
        {snippet && <div className="pb-session-snippet" title={snippet}>{snippet}</div>}
      </div>
      {(children || (clickable && !hoverActions)) && (
        <div className="pb-session-actions" onClick={event => event.stopPropagation()}>
          {children}
          {clickable && !hoverActions && (
            <span className="pb-session-arrow" aria-hidden>
              <Icon name="ArrowUpRight" size={14} />
            </span>
          )}
        </div>
      )}
    </div>
    {expanded && (
      <div className="pb-session-expanded" onClick={event => event.stopPropagation()}>
        {expanded}
      </div>
    )}
  </div>;
}

interface PickerProps extends SessionContext {
  topicId?: string;
  inboxLayout?: boolean;
  hoverActions?: boolean;
  isRowActionsOpen?(ws: WorkspaceCardItem): boolean;
  expandedRow?(ws: WorkspaceCardItem): ReactNode;
  actions(ws: WorkspaceCardItem): ReactNode;
}

export function SessionPickerList({
  store, projects, board, topicId, more, openWorkspace,
  inboxLayout, hoverActions, isRowActionsOpen, expandedRow, actions,
}: PickerProps) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<BoardFilterMode>("all");
  const [project, setProject] = useState("");
  const [scope, setScope] = useState(topicId ? "all" : "temporary");
  const [limit, setLimit] = useState(50);
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [nextHits, setNextHits] = useState<() => void>();
  const [nextProject, setNextProject] = useState<() => void>();
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const ungroupedOnly = scope === "temporary";
  const scopedAll = pickerCandidates(board, topicId, ungroupedOnly, project, "all");
  const scopedAttention = scopedAll.filter(ws => isAttentionIndicator(ws.indicator)).length;
  const scopedRunning = scopedAll.filter(ws => ws.indicator === "running").length;
  const candidates = status === "all"
    ? scopedAll
    : pickerCandidates(board, topicId, ungroupedOnly, project, status);
  const term = query.trim();
  const ids = JSON.stringify(candidates.map(ws => ws.id).sort());

  useEffect(() => {
    setNextProject(undefined);
    setProjectError("");
    setProjectBusy(false);
    if (!more || !project) return;
    let current = true;
    async function load(cursor?: string) {
      setProjectBusy(true);
      setProjectError("");
      try {
        const next = await store.loadProject(project, cursor);
        if (current) setNextProject(next ? () => () => load(next) : undefined);
      } catch (err) {
        if (current) {
          setProjectError(String(err));
          setNextProject(() => () => load(cursor));
        }
      } finally {
        if (current) setProjectBusy(false);
      }
    }
    void load();
    return () => { current = false; };
  }, [more, project, store]);

  useEffect(() => {
    if (!more || !term || project) return;
    const timer = setTimeout(() => { void store.discoverSessions(term); }, 180);
    return () => clearTimeout(timer);
  }, [term, more, project, store]);

  useEffect(() => {
    setHits([]);
    setNextHits(undefined);
    setError("");
    if (!term) {
      setBusy(false);
      return;
    }
    setBusy(true);
    let current = true;
    async function load(request: () => ReturnType<BoardClientStore["searchSessions"]>) {
      setBusy(true);
      setError("");
      try {
        const { items, next } = await request();
        if (current) {
          setHits(previous => [...previous, ...items]);
          setNextHits(next ? () => () => load(next) : undefined);
        }
      } catch (err) {
        if (current) {
          setError(err instanceof Error ? err.message : String(err));
          setNextHits(() => () => load(request));
        }
      } finally {
        if (current) setBusy(false);
      }
    }
    const timer = setTimeout(() => load(() => store.searchSessions(term, JSON.parse(ids))), 180);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [term, ids, store]);

  useEffect(() => setLimit(50), [term, status, project, scope]);

  const older = project ? nextProject : more ? store.loadPage : undefined;
  const partial = Boolean(older || nextHits);
  const matches = matchSessions(candidates, term, hits);
  const groups = groupByHistoryDateBucket(matches.slice(0, limit), item => item.ws.lastActivityMs);
  const showStatusLine = busy || projectBusy || Boolean(term) || Boolean(error) || Boolean(projectError);

  const controls = <>
    <SearchField
      placeholder="搜索标题、仓库、分支或聊天内容"
      value={query}
      fullWidth
      clearOnEscape
      accessibilityLabel="搜索会话"
      onChangeText={s => setQuery(s.slice(0, 200))}
    />
    <div className="pb-inbox-filters">
      <Select
        icon="Folder"
        title="筛选项目"
        value={project}
        onValueChange={e => setProject(e.value)}
        options={[
          { value: "", label: "全部项目" },
          ...projects.map(p => ({ value: p.projectId, label: p.displayName, description: p.rootPath })),
        ]}
      />
      {topicId && (
        <SegmentedControl
          size="sm"
          value={scope}
          onValueChange={setScope}
          options={[
            { value: "all", label: "所有会话" },
            { value: "temporary", label: "仅临时" },
          ]}
        />
      )}
      <StatusFilter
        value={status}
        onChange={setStatus}
        total={scopedAll.length}
        attention={scopedAttention || undefined}
        running={scopedRunning || undefined}
      />
    </div>
    {showStatusLine && (
      <div className="pb-inbox-status">
        {(busy || projectBusy) ? (
          <span className="pb-meta" role="status">正在搜索…</span>
        ) : term ? (
          <span className="pb-meta" role="status">
            {partial ? `已匹配 ${matches.length} 个会话（可继续加载更早历史）` : `匹配 ${matches.length} 个会话`}
          </span>
        ) : null}
        {error && <span className="pb-inbox-err" role="alert">全文搜索失败，已显示本地匹配项。{error}</span>}
        {projectError && <span className="pb-inbox-err" role="alert">项目会话加载失败。{projectError}</span>}
      </div>
    )}
  </>;

  const body = <>
    {!busy && !projectBusy && !matches.length && (
      <EmptyState
        icon={term || project || status !== "all" ? "Search" : "Inbox"}
        title={
          term || project || status !== "all"
            ? (partial ? "已加载的会话中暂无匹配项" : "没有匹配的会话")
            : "暂无临时会话"
        }
      />
    )}
    {groups.map(group => (
      <section className="pb-inbox-group" key={group.label}>
        <div className="pb-group-head">
          <span className="pb-group-label">{group.label}</span>
          <span className="pb-group-count">{group.items.length}</span>
        </div>
        <div className="pb-session-list">
          {group.items.map(({ ws, hit }) => {
            const owner = board.byId.get(board.owners.get(ws.id) ?? "");
            return (
              <SessionRow
                key={ws.id}
                ws={ws}
                hit={hit}
                showSnippet={Boolean(term)}
                openWorkspace={openWorkspace}
                hoverActions={hoverActions}
                actionsOpen={isRowActionsOpen?.(ws)}
                expanded={expandedRow?.(ws)}
                owner={owner && (owner.archived ? "已归档 · " : "") + owner.title}
              >
                {actions(ws)}
              </SessionRow>
            );
          })}
        </div>
      </section>
    ))}
    {(matches.length > limit || nextHits || older) && (
      <div className="pb-inbox-more">
        {matches.length > limit && (
          <Button size="sm" variant="outline" onPress={() => setLimit(limit + 50)}>
            显示更多 ({matches.length - limit})
          </Button>
        )}
        {nextHits && (
          <Button size="sm" variant="outline" disabled={busy} onPress={nextHits}>
            {error ? "重试搜索" : "继续搜索全文"}
          </Button>
        )}
        {older && (
          <Button size="sm" variant="ghost" disabled={projectBusy} onPress={older}>
            加载更早的会话
          </Button>
        )}
      </div>
    )}
  </>;

  if (inboxLayout) {
    return (
      <div className="pb-inbox-shell">
        <div className="pb-inbox-head">{controls}</div>
        <div className="pb-inbox-scroll">{body}</div>
      </div>
    );
  }

  return <div className="pb-stack">{controls}{body}</div>;
}
