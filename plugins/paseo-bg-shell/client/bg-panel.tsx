import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { View } from "react-native";
import { useRpc, useTranslation, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import {
  Alert, Badge, Button, CopyButton, EmptyState, IconButton,
  SearchField, SegmentedControl, StatusDot, useToast, type BadgeTone,
} from "@getpaseo/plugin/client/ui";
import type { createSubscriptionStore } from "@paseo-ws/kit/client";
import { formatBytes, formatDuration, formatRelativeTime } from "@paseo-ws/kit/shared";
import {
  bgTaskDismissRpc, bgTaskKillRpc, bgTaskLogsRpc, bgTaskRerunRpc,
  type BgTaskSnapshot as Task, type BgTaskStatus, type TaskErrorCode,
} from "../shared/contracts.ts";
import { bgMessages } from "./bg-i18n.ts";
import { filterLogLines, formatCommandPreview, isIssueStatus, isSplitLayoutWidth, shortPath, stripAnsi } from "./bg-utils.ts";

type Store<T> = ReturnType<typeof createSubscriptionStore<T>>;
type Props = PluginAgentPanelProps & { store: Store<Task[]>; selection: Store<Map<string, string>> };
const tones: Record<BgTaskStatus, BadgeTone> = {
  running: "accent", completed: "success", failed: "danger",
  killed: "neutral", timed_out: "warning", interrupted: "warning",
};
const fill = { flex: 1, minWidth: 0, minHeight: 0 };
const logBytes = 32 * 1024;

function Elapsed({ task }: { task: Task }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (task.status !== "running") return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.status]);
  const ms = task.status === "running" ? now - Date.parse(task.startedAt) : task.durationMs;
  return <span className="bg-task-time">{formatDuration(ms)}</span>;
}

function trackPointerGlow(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--bg-mx", `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty("--bg-my", `${Math.round(event.clientY - rect.top)}px`);
}

function TaskRow({ task, selected, select }: {
  task: Task; selected: boolean; select(): void;
}) {
  const { t } = useTranslation(bgMessages);
  const { status } = task;
  const dot = status === "running" ? "running" : status === "completed" ? "success"
    : status === "failed" ? "danger" : "warning";
  const failedExit = status === "failed" && task.exitCode != null;
  return (
    <button
      type="button"
      className="bg-task-row"
      data-status={status}
      aria-selected={selected}
      onClick={select}
      onPointerMove={trackPointerGlow}
    >
      <div className="bg-task-top">
        <StatusDot status={dot} accessibilityLabel={t(status)} />
        <span className="bg-task-name">{task.name}</span>
        <Elapsed task={task} />
      </div>
      <div className="bg-task-sub">
        <span className="bg-task-cmd" title={task.command}>
          {formatCommandPreview(task.command).firstLine}
        </span>
        {failedExit ? (
          <span className="bg-task-err">{t("exit", { code: task.exitCode! })}</span>
        ) : (
          <span className="bg-task-time">
            {formatRelativeTime(Date.parse(task.startedAt), Date.now(), { justNow: t("justNow") })}
          </span>
        )}
      </div>
    </button>
  );
}

function LogViewport({ task }: { task: Task }) {
  const { t } = useTranslation(bgMessages);
  const read = useRpc(bgTaskLogsRpc);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"head" | "tail">("tail");
  const [follow, setFollow] = useState(true);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState<{ error: TaskErrorCode; path?: string }>();
  const [log, setLog] = useState<{ content: string; totalBytes: number; truncated: boolean }>();
  const viewportRef = useRef<HTMLDivElement>(null);
  const running = task.status === "running";
  const tail = mode === "tail";

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await read({ taskId: task.id, tail, maxBytes: logBytes });
        if (!current) return;
        setError(result.ok ? undefined : result);
        if (result.ok) setLog(result);
      } catch {
        if (current) setError({ error: "operationFailed" });
      }
      if (current && running && follow) timer = setTimeout(load, 1500);
    }
    void load();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [read, task.id, running, tail, follow, revision]);

  const raw = log?.content ?? "";
  const { lines, totalLines, pattern } = useMemo(() => filterLogLines(raw, query), [raw, query]);
  const autoScroll = follow && tail && !pattern;
  useEffect(() => {
    if (autoScroll && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }, [autoScroll, raw]);
  const empty = pattern ? "noMatches" : running || !log ? "waiting" : "emptyLog";
  const digits = Math.max(2, String(totalLines).length);

  return (
    <div className="bg-log-well">
      <div className="bg-log-bar">
        <div className="bg-log-search">
          <SearchField
            size="sm"
            fullWidth
            value={query}
            onChangeText={setQuery}
            placeholder={t("search")}
            accessibilityLabel={t("search")}
            clearAccessibilityLabel={t("reset")}
            clearOnEscape
          />
          {pattern && <Badge size="xs" label={`${lines.length}/${totalLines}`} />}
        </div>
        <div className="bg-log-tools">
          {log && (
            <span className="bg-log-size">
              {log.truncated
                ? t(tail ? "last" : "first", {
                    shown: formatBytes(logBytes),
                    total: formatBytes(log.totalBytes),
                  })
                : formatBytes(log.totalBytes)}
            </span>
          )}
          {log?.truncated && (
            <SegmentedControl
              value={mode}
              size="sm"
              onValueChange={(value: typeof mode) => {
                if (value !== mode) {
                  setLog(undefined);
                  setMode(value);
                }
              }}
              options={[
                { value: "head", label: t("head") },
                { value: "tail", label: t("tail") },
              ]}
            />
          )}
          {running && (
            <IconButton
              size="sm"
              icon="ArrowDownToLine"
              label={t("follow")}
              active={follow}
              onPress={() => setFollow(!follow)}
            />
          )}
          <IconButton
            size="sm"
            icon="RefreshCw"
            label={t("refresh")}
            onPress={() => refresh(n => n + 1)}
          />
          {raw !== "" && (
            <CopyButton size="sm" text={stripAnsi(raw)} accessibilityLabel={t("copyLogs")} />
          )}
        </div>
      </div>
      {error && <Alert tone="error" title={t(error.error)} description={error.path} />}
      <div className="bg-log-viewport" ref={viewportRef}>
        {lines.length === 0 ? (
          !error && <div className="bg-log-empty">{t(empty)}</div>
        ) : (
          lines.map(({ text, lineNo }) => (
            <div key={lineNo} className="bg-log-line">
              <span className="bg-log-lineno" style={{ minWidth: `${digits + 2}ch` }}>
                {lineNo}
              </span>
              <span className="bg-log-text">
                {pattern
                  ? text.split(pattern).map((part, i) =>
                      i % 2 ? (
                        <mark key={i} className="bg-log-mark">
                          {part}
                        </mark>
                      ) : (
                        part
                      ),
                    )
                  : text}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function TaskDetail({ task, back, select, dismiss }: {
  task: Task; back?: () => void; select(id: string): void; dismiss(): void;
}) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const stop = useRpc(bgTaskKillRpc);
  const rerun = useRpc(bgTaskRerunRpc);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const running = task.status === "running";
  const { firstLine, extraLines } = formatCommandPreview(task.command);

  async function act() {
    setBusy(true);
    try {
      const result = await (running ? stop : rerun)({ taskId: task.id });
      if (!result.ok) return toast.error([t(result.error), result.path].filter(Boolean).join(" · "));
      if (!running) select(result.task.id);
      toast.show(t(running ? "stopped" : "restarted"));
    } catch {
      toast.error(t("operationFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="bg-detail-head">
        <div className="bg-title-row">
          {back && <IconButton size="sm" icon="ChevronLeft" label={t("back")} onPress={back} />}
          <div className="bg-title-block">
            <h3 className="bg-title" title={task.name}>{task.name}</h3>
            <div className="bg-meta-line">
              <span>{task.id}</span>
              {task.pid != null && <span>PID {task.pid}</span>}
              {task.exitCode != null && <span>{t("exit", { code: task.exitCode })}</span>}
              {task.signal && <span>{task.signal}</span>}
              <span>{t(task.notifyOnCompletion ? "notify" : "silent")}</span>
              {task.reattached && <span>{t("survived")}</span>}
              <span title={task.cwd}>{shortPath(task.cwd)}</span>
            </div>
          </div>
          <div className="bg-actions">
            <Badge size="xs" tone={tones[task.status]} label={t(task.status)} />
            <Elapsed task={task} />
            <Button
              size="sm"
              variant={running ? "danger-subtle" : "secondary"}
              icon={running ? "Square" : "RotateCcw"}
              loading={busy}
              disabled={busy}
              onPress={act}
            >
              {t(running ? "stop" : "rerun")}
            </Button>
            {!running && (
              <IconButton size="sm" icon="X" label={t("dismiss")} onPress={dismiss} disabled={busy} />
            )}
          </div>
        </div>
        <div className="bg-cmd-bar">
          <span className="bg-cmd-prompt" aria-hidden>$</span>
          <pre
            className="bg-cmd-text"
            data-expanded={expanded ? "true" : undefined}
            title={expanded ? undefined : task.command}
          >
            {expanded ? task.command : firstLine}
          </pre>
          <div className="bg-actions">
            {extraLines > 0 && (
              <Button size="sm" variant="ghost" onPress={() => setExpanded(!expanded)}>
                {expanded ? t("collapse") : t("more", { count: extraLines })}
              </Button>
            )}
            <CopyButton size="sm" text={task.command} accessibilityLabel={t("copyCommand")} />
          </div>
        </div>
        {task.note && <Alert tone="warning" title={t(task.note)} />}
      </header>
      <LogViewport task={task} />
    </>
  );
}

export function BgPanel({ params: { agentId }, store, selection }: Props) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const dismiss = useRpc(bgTaskDismissRpc);
  const tasks = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const selected = useSyncExternalStore(selection.subscribe, selection.getSnapshot).get(agentId);
  const [scope, setScope] = useState<"session" | "all">("session");
  const [filter, setFilter] = useState<"all" | "running" | "issues">("all");
  const [split, setSplit] = useState(true);
  const [detail, setDetail] = useState(!!selected);
  const sessionCount = tasks.filter(item => item.agentId === agentId).length;
  const scoped = scope === "all" ? tasks : tasks.filter(t => t.agentId === agentId);
  const runningCount = scoped.filter(t => t.status === "running").length;
  const issueCount = scoped.filter(t => isIssueStatus(t.status)).length;
  const hasFinished = scoped.some(t => t.status !== "running");
  const visible = scoped.filter(t => filter === "all" ||
    (filter === "running" ? t.status === "running" : isIssueStatus(t.status)));
  const active = visible.find(t => t.id === selected) ?? visible[0];
  const showList = split || !detail || !active;
  const canSwitchAll = scope === "session" && scoped.length === 0 && tasks.length > 0;

  function select(id: string) {
    selection.setSnapshot(new Map(selection.getSnapshot()).set(agentId, id));
    setDetail(true);
  }

  async function clear(taskId?: string) {
    try {
      const result = await dismiss({ taskId, agentId: scope === "session" ? agentId : undefined });
      if (taskId) setDetail(false);
      if (result.removed) toast.show(t("cleared", { count: result.removed }));
    } catch {
      toast.error(t("operationFailed"));
    }
  }

  if (!tasks.length) return <EmptyState icon="Terminal" title={t("empty")} description={t("hint")} />;
  return (
    <View
      style={{ ...fill, flexDirection: "row" }}
      onLayout={event => setSplit(isSplitLayoutWidth(event.nativeEvent.layout.width))}
    >
      <div className="bg-root">
        {showList && (
          <aside className="bg-rail" data-full={split ? undefined : "true"}>
            <div className="bg-rail-head">
              <div className="bg-scope-tabs" role="tablist" aria-label="Task scope">
                <button
                  type="button"
                  role="tab"
                  className="bg-seg-btn"
                  aria-selected={scope === "session"}
                  onClick={() => { setScope("session"); setFilter("all"); }}
                >
                  <span>{t("session")}</span>
                  {sessionCount > 0 && <span className="bg-count">{sessionCount}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  className="bg-seg-btn"
                  aria-selected={scope === "all"}
                  onClick={() => { setScope("all"); setFilter("all"); }}
                >
                  <span>{t("all")}</span>
                  <span className="bg-count">{tasks.length}</span>
                </button>
              </div>
              <div className="bg-actions">
                {(runningCount > 0 || filter === "running") && (
                  <button
                    type="button"
                    className="bg-filter-chip"
                    data-tone="running"
                    aria-pressed={filter === "running"}
                    onClick={() => setFilter(filter === "running" ? "all" : "running")}
                  >
                    <span>{t("running")}</span>
                    <span className="bg-count">{runningCount}</span>
                  </button>
                )}
                {(issueCount > 0 || filter === "issues") && (
                  <button
                    type="button"
                    className="bg-filter-chip"
                    aria-pressed={filter === "issues"}
                    onClick={() => setFilter(filter === "issues" ? "all" : "issues")}
                  >
                    <span>{t("issues")}</span>
                    <span className="bg-count">{issueCount}</span>
                  </button>
                )}
              </div>
            </div>
            {visible.length === 0 ? (
              <div className="bg-list-empty">
                {canSwitchAll ? t("emptySession") : t("noTasks")}
              </div>
            ) : (
              <div className="bg-list">
                {visible.map(task => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    selected={split && task.id === active?.id}
                    select={() => select(task.id)}
                  />
                ))}
              </div>
            )}
            {hasFinished && (
              <div className="bg-rail-foot">
                <Button variant="ghost" size="sm" icon="Trash2" onPress={() => clear()}>
                  {t("clear")}
                </Button>
              </div>
            )}
          </aside>
        )}
        {(split || detail) && (
          <div className="bg-detail-pane">
            {active ? (
              <TaskDetail
                key={active.id}
                task={active}
                back={split ? undefined : () => setDetail(false)}
                dismiss={() => clear(active.id)}
                select={id => { setFilter("all"); select(id); }}
              />
            ) : (
              <div className="bg-detail-empty">
                <EmptyState
                  icon="Terminal"
                  title={canSwitchAll ? t("emptySession") : filter !== "all" ? t("noTasks") : t("selectTask")}
                  action={
                    canSwitchAll ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => { setScope("all"); setFilter("all"); }}
                      >
                        {t("viewAll", { count: tasks.length })}
                      </Button>
                    ) : filter !== "all" ? (
                      <Button variant="secondary" size="sm" onPress={() => setFilter("all")}>
                        {t("resetFilter")}
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            )}
          </div>
        )}
      </div>
    </View>
  );
}
