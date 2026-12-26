import React, { useEffect, useState, type ReactNode } from "react";
import { Badge, Button, Card, EmptyState, SearchField, SegmentedControl, Select } from "@getpaseo/plugin/client/ui";
import type { BoardState, SessionSearchHit } from "../shared/contracts.ts";
import type { BoardClientStore } from "./board-store.ts";
import {
  formatRelativeActivity, groupByHistoryDateBucket, matchSessions, pickerCandidates,
  type BoardFilterMode, type BoardProjection, type BoardProjectInfo, type WorkspaceCardItem,
} from "./board-model.ts";
import { SessionStatus, StatusFilter } from "./controls.tsx";

export interface SessionContext {
  board: BoardProjection;
  state: BoardState;
  store: BoardClientStore;
  projects: BoardProjectInfo[];
  more: boolean;
  openWorkspace?: (id: string) => void;
  close(): void;
}

export function SessionRow({ ws, hit, owner, openWorkspace, children }: {
  ws: WorkspaceCardItem; hit?: SessionSearchHit; owner?: string;
  openWorkspace?: (id: string) => void; children: ReactNode;
}) {
  const meta = [ws.projectDisplayName, ws.branch, formatRelativeActivity(ws.lastActivityMs)];
  const preview = hit?.snippet || hit?.recap;
  return <Card>
    <div className="pb-stack">
      <div className="pb-row">
        <strong className="pb-grow">{ws.title}</strong>
        <SessionStatus indicator={ws.indicator} />
      </div>
      <div className="pb-row">
        <span className="pb-meta">{meta.filter(Boolean).join(" · ")}</span>
        {ws.diffStat && <span>+{ws.diffStat.additions} −{ws.diffStat.deletions}</span>}
        {owner && <Badge label={owner} tone="accent" />}
      </div>
      {preview && <div className="pb-preview" title={preview}>{preview}</div>}
      <div className="pb-row">
        {openWorkspace && <Button size="sm" variant="ghost" icon="ArrowUpRight"
          onPress={() => openWorkspace(ws.id)}>打开</Button>}
        {children}
      </div>
    </div>
  </Card>;
}

interface PickerProps extends SessionContext {
  topicId?: string;
  actions(ws: WorkspaceCardItem): ReactNode;
}

export function SessionPickerList({ store, projects, board, topicId, more, openWorkspace, actions }: PickerProps) {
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
  const candidates = pickerCandidates(board, topicId, scope === "temporary", project, status);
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
      } catch (error) {
        if (current) {
          setProjectError(String(error));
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
      } catch (error) {
        if (current) {
          setError(error instanceof Error ? error.message : String(error));
          setNextHits(() => () => load(request));
        }
      } finally {
        if (current) setBusy(false);
      }
    }
    const timer = setTimeout(() => load(() => store.searchSessions(term, JSON.parse(ids))), term ? 180 : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [term, ids, store]);
  useEffect(() => setLimit(50), [term, status, project, scope]);

  const older = project ? nextProject : more ? store.loadPage : undefined;
  const partial = !!older || !!nextHits;
  const matches = matchSessions(candidates, term, hits);
  const groups = groupByHistoryDateBucket(matches.slice(0, limit), item => item.ws.lastActivityMs);
  return <div className="pb-stack">
    <SearchField placeholder="搜索标题、仓库、分支或聊天内容" value={query} fullWidth
      accessibilityLabel="搜索会话" onChangeText={s => setQuery(s.slice(0, 200))} />
    <div className="pb-row">
      <Select icon="Folder" title="筛选项目" value={project} onValueChange={e => setProject(e.value)}
        options={[{ value: "", label: "全部项目" },
          ...projects.map(p => ({ value: p.projectId, label: p.displayName, description: p.rootPath }))]} />
      {topicId && <SegmentedControl size="sm" value={scope} onValueChange={setScope} options={[
        { value: "all", label: "所有会话" }, { value: "temporary", label: "仅临时会话" },
      ]} />}
      <StatusFilter value={status} onChange={setStatus} />
    </div>
    <span className="pb-meta" role="status">{busy || projectBusy ? "正在搜索…" :
      `${partial ? "已加载" : "匹配"} ${matches.length} 个会话`}</span>
    {error && <span role="alert">全文搜索失败，已显示本地匹配项。{error}</span>}
    {projectError && <span role="alert">项目会话加载失败。{projectError}</span>}
    {!busy && !projectBusy && !matches.length && <EmptyState icon="Search"
      title={partial ? "已加载的会话中暂无匹配项" : "没有匹配的会话"} />}
    {groups.map(group => <React.Fragment key={group.label}>
      <strong>{group.label}</strong>
      {group.items.map(({ ws, hit }) => {
        const owner = board.byId.get(board.owners.get(ws.id) ?? "");
        return <SessionRow key={ws.id} ws={ws} hit={hit} openWorkspace={openWorkspace}
          owner={owner && (owner.archived ? "已归档 · " : "") + owner.title}>
          {actions(ws)}
        </SessionRow>;
      })}
    </React.Fragment>)}
    {matches.length > limit &&
      <Button variant="outline" onPress={() => setLimit(limit + 50)}>显示更多</Button>}
    {nextHits && <Button variant="outline" disabled={busy} onPress={nextHits}>
      {error ? "重试搜索" : term ? "继续搜索全文" : "加载更多摘要"}
    </Button>}
    {older && <Button variant="outline" disabled={projectBusy} onPress={older}>加载更早的会话</Button>}
  </div>;
}
