import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import {
  Alert, Badge, Button, Card, CodeText, CopyButton, EmptyState, FlatList, IconButton,
  PaneToolbar, ScrollView, SearchField, SegmentedControl, StatusDot, useToast, type BadgeTone,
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
type Colors = PluginAgentPanelProps["theme"]["colors"];
type Props = PluginAgentPanelProps & { store: Store<Task[]>; selection: Store<Map<string, string>> };
const tones: Record<BgTaskStatus, BadgeTone> = {
  running: "accent", completed: "success", failed: "danger",
  killed: "neutral", timed_out: "warning", interrupted: "warning",
};
const row = { flexDirection: "row", alignItems: "center", gap: 6 } as const;
const wrap = { ...row, flexWrap: "wrap" } as const;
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
  return <CodeText size="xs" tone="muted">{formatDuration(ms)}</CodeText>;
}

function TaskRow({ task, colors, selected, select }: {
  task: Task; colors: Colors; selected: boolean; select(): void;
}) {
  const { t } = useTranslation(bgMessages);
  const { status } = task;
  const dot = status === "running" ? "running" : status === "completed" ? "success"
    : status === "failed" ? "danger" : "warning";
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={select}
      style={({ pressed }) => ({
        padding: 10, gap: 5, borderBottomWidth: 1, borderColor: colors.border,
        backgroundColor: pressed ? colors.surfaceActive : selected ? colors.surfaceSelected : colors.surface1,
      })}>
      <View style={row}>
        <StatusDot status={dot} accessibilityLabel={t(status)} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontWeight: "600" }}>{task.name}</Text>
        <Elapsed task={task} />
      </View>
      <CodeText size="xs" numberOfLines={1} tone="muted">{formatCommandPreview(task.command).firstLine}</CodeText>
      <View style={row}>
        <Badge label={t(status)} tone={tones[status]} size="xs" />
        <CodeText size="xs" tone="muted" style={{ flex: 1 }} numberOfLines={1}>{shortPath(task.cwd)}</CodeText>
        <CodeText size="xs" tone="muted">
          {formatRelativeTime(Date.parse(task.startedAt), Date.now(), { justNow: t("justNow") })}
        </CodeText>
      </View>
    </Pressable>
  );
}

function LogViewport({ task, colors }: { task: Task; colors: Colors }) {
  const { t } = useTranslation(bgMessages);
  const read = useRpc(bgTaskLogsRpc);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"head" | "tail">("tail");
  const [follow, setFollow] = useState(true);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState<{ error: TaskErrorCode; path?: string }>();
  const [log, setLog] = useState<{ content: string; totalBytes: number; truncated: boolean }>();
  const list = useRef<{ scrollToEnd(options: { animated: boolean }): void }>(null);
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
    if (autoScroll) list.current?.scrollToEnd({ animated: false });
  }, [autoScroll, raw]);
  const empty = pattern ? "noMatches" : running || !log ? "waiting" : "emptyLog";

  return (
    <View style={fill}>
      <PaneToolbar style={wrap}>
        <View style={{ flex: 1, minWidth: 120 }}>
          <SearchField value={query} onChangeText={setQuery} placeholder={t("search")}
            accessibilityLabel={t("search")} clearAccessibilityLabel={t("reset")} clearOnEscape />
        </View>
        {pattern && <Badge label={`${lines.length}/${totalLines}`} />}
        {log?.truncated && <SegmentedControl value={mode} size="sm" onValueChange={(value: typeof mode) => {
            if (value !== mode) {
              setLog(undefined);
              setMode(value);
            }
          }}
          options={[{ value: "head", label: t("head") }, { value: "tail", label: t("tail") }]} />}
        {running && <IconButton icon="ArrowDownToLine" label={t("follow")} active={follow}
          onPress={() => setFollow(!follow)} />}
        <IconButton icon="RefreshCw" label={t("refresh")} onPress={() => refresh(n => n + 1)} />
        {raw !== "" && <CopyButton text={stripAnsi(raw)} accessibilityLabel={t("copyLogs")} />}
      </PaneToolbar>
      {log && <CodeText tone="muted" size="xs" style={{ paddingHorizontal: 10 }}>
        {log.truncated ? t(tail ? "last" : "first", {
          shown: formatBytes(logBytes), total: formatBytes(log.totalBytes),
        }) : formatBytes(log.totalBytes)}
      </CodeText>}
      {error && <Alert tone="error" title={t(error.error)} description={error.path} />}
      <FlatList ref={node => { list.current = node; }} data={lines} keyExtractor={line => String(line.lineNo)}
        style={{ ...fill, backgroundColor: colors.surfaceCode }} contentContainerStyle={{ padding: 10 }}
        ListEmptyComponent={error ? null : <EmptyState title={t(empty)} />}
        onContentSizeChange={() => { if (autoScroll) list.current?.scrollToEnd({ animated: false }); }}
        renderItem={({ item: { text, lineNo } }) => (
          <View style={{ flexDirection: "row", gap: 10 }}>
            <CodeText size="xs" tone="subtle">{String(lineNo).padStart(String(totalLines).length)}</CodeText>
            <CodeText selectable size="xs" style={{ flex: 1 }}>
              {pattern ? text.split(pattern).map((part, i) => i % 2
                ? <Text key={i} style={{ backgroundColor: colors.statusWarningTint, textDecorationLine: "underline" }}>
                    {part}
                  </Text>
                : part) : text}
            </CodeText>
          </View>
        )} />
    </View>
  );
}

function TaskDetail({ task, colors, back, select, dismiss }: {
  task: Task; colors: Colors; back?: () => void; select(id: string): void; dismiss(): void;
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
    <View style={fill}>
      <PaneToolbar style={wrap}>
        {back && <IconButton icon="ChevronLeft" label={t("back")} onPress={back} />}
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontWeight: "600" }}>{task.name}</Text>
        <Badge tone={tones[task.status]} label={t(task.status)} />
        <Elapsed task={task} />
        <Button size="sm" variant={running ? "danger-subtle" : "secondary"} icon={running ? "Square" : "RotateCcw"}
          loading={busy} disabled={busy} onPress={act}>{t(running ? "stop" : "rerun")}</Button>
        {!running && <IconButton icon="X" label={t("dismiss")} onPress={dismiss} disabled={busy} />}
      </PaneToolbar>
      <View style={{ paddingHorizontal: 10, gap: 5 }}>
        <View style={wrap}>
          <CodeText size="xs" selectable>{task.id}</CodeText>
          {task.pid != null && <CodeText size="xs" tone="muted">PID {task.pid}</CodeText>}
          {task.exitCode != null && <Badge label={t("exit", { code: task.exitCode })} />}
          {task.signal && <Badge label={task.signal} />}
          <Badge label={t(task.notifyOnCompletion ? "notify" : "silent")} />
          {task.reattached && <Badge label={t("survived")} tone="info" />}
        </View>
        <CodeText selectable size="xs" tone="muted" numberOfLines={1}>{task.cwd}</CodeText>
        <Card style={row}>
          <ScrollView style={{ flex: 1, maxHeight: 120 }}>
            <CodeText size="sm" selectable numberOfLines={expanded ? undefined : 1}>
              {expanded ? task.command : firstLine}
            </CodeText>
          </ScrollView>
          {extraLines > 0 && <Button size="sm" variant="ghost" onPress={() => setExpanded(!expanded)}>
            {expanded ? t("collapse") : t("more", { count: extraLines })}
          </Button>}
          <CopyButton text={task.command} accessibilityLabel={t("copyCommand")} />
        </Card>
        {task.note && <Alert tone="warning" title={t(task.note)} />}
      </View>
      <LogViewport task={task} colors={colors} />
    </View>
  );
}

export function BgPanel({ params: { agentId }, theme: { colors }, store, selection }: Props) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const dismiss = useRpc(bgTaskDismissRpc);
  const tasks = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const selected = useSyncExternalStore(selection.subscribe, selection.getSnapshot).get(agentId);
  const [scope, setScope] = useState<"session" | "all">("session");
  const [filter, setFilter] = useState<"all" | "running" | "issues">("all");
  const [split, setSplit] = useState(true);
  const [detail, setDetail] = useState(!!selected);
  const scoped = scope === "all" ? tasks : tasks.filter(t => t.agentId === agentId);
  const visible = scoped.filter(t => filter === "all" ||
    (filter === "running" ? t.status === "running" : isIssueStatus(t.status)));
  const active = visible.find(t => t.id === selected) ?? visible[0];
  const showList = split || !detail || !active;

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
    <View style={{ ...fill, flexDirection: "row", backgroundColor: colors.surface0 }}
      onLayout={event => setSplit(isSplitLayoutWidth(event.nativeEvent.layout.width))}>
      {showList && <View style={split ? { width: 250, borderRightColor: colors.border, borderRightWidth: 1 } : fill}>
        <PaneToolbar style={{ flexDirection: "column", gap: 6 }}>
          <SegmentedControl fill size="sm" value={scope} onValueChange={(value: typeof scope) => setScope(value)}
            options={[{ value: "session", label: t("session") }, { value: "all", label: `${t("all")} (${tasks.length})` }]} />
          <SegmentedControl fill size="sm" value={filter} onValueChange={(value: typeof filter) => setFilter(value)} options={[
            { value: "all", label: t("all") }, { value: "running", label: t("running") },
            { value: "issues", label: t("issues") },
          ]} />
        </PaneToolbar>
        <ScrollView style={fill}>
          {visible.length === 0 && <EmptyState title={t("noTasks")} />}
          {visible.map(task => <TaskRow key={task.id} task={task} colors={colors}
            selected={task.id === active?.id} select={() => select(task.id)} />)}
        </ScrollView>
        <Button variant="ghost" size="sm" disabled={!scoped.some(t => t.status !== "running")}
          onPress={() => clear()}>{t("clear")}</Button>
      </View>}
      {(split || detail) && active && <TaskDetail key={active.id} task={active} colors={colors}
        back={split ? undefined : () => setDetail(false)} dismiss={() => clear(active.id)}
        select={id => { setFilter("all"); select(id); }} />}
    </View>
  );
}
