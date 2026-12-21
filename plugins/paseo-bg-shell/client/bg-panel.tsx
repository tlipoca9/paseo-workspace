import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pressable, Text, View, type LayoutChangeEvent, type TextStyle } from "react-native";
import {
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import {
  Alert,
  Badge,
  Button,
  Card,
  CodeText,
  CopyButton,
  EmptyState,
  Icon,
  IconButton,
  PaneToolbar,
  ScrollView,
  SearchField,
  SegmentedControl,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  bgTaskDismissRpc,
  bgTaskKillRpc,
  bgTaskLogsRpc,
  bgTaskRerunRpc,
  type BgTaskSnapshot,
} from "../shared/contracts.ts";
import { bgMessages, classifyHumanNote, statusLabelKey } from "./bg-i18n.ts";
import { clearLogHighlights, syncLogHighlights } from "./bg-log-highlight.ts";
import type { BgTasksStore } from "./bg-store.ts";
import { deriveBgTokens, getStatusPresentation } from "./bg-theme.ts";
import {
  filterLogLines,
  formatBytes,
  formatCommandPreview,
  formatDuration,
  getRelativeTimeParts,
  isIssueStatus,
  isSplitLayoutWidth,
  liveDurationMs,
  shortPath,
  stripAnsi,
} from "./bg-utils.ts";

interface ScrollToEndHandle {
  scrollToEnd?(options?: { animated?: boolean }): void;
}

const LOG_FETCH_BYTES = 32 * 1024;
const LIVE_POLL_MS = 1500;

/**
 * Leaf timer component: isolates the 1-second running-duration tick so the
 * task list and log viewport never re-render every second.
 */
export const ElapsedDuration = memo(function ElapsedDuration({
  task,
  style,
}: {
  task: Pick<BgTaskSnapshot, "status" | "startedAt" | "durationMs">;
  style?: TextStyle;
}) {
  const isRunning = task.status === "running";
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isRunning, task.startedAt]);

  const ms = isRunning
    ? liveDurationMs(task as BgTaskSnapshot, nowMs)
    : task.durationMs;

  return (
    <Text style={[{ fontVariant: ["tabular-nums"] }, style]}>
      {formatDuration(ms)}
    </Text>
  );
});

function markNoHighlight(node: unknown) {
  if (
    typeof node === "object" &&
    node !== null &&
    "setAttribute" in node &&
    typeof (node as { setAttribute?: unknown }).setAttribute === "function"
  ) {
    (node as { setAttribute: (name: string, value: string) => void }).setAttribute(
      "data-bg-no-highlight",
      "true",
    );
  }
}

export function BgTasksAgentPanel({
  params,
  theme,
  store,
}: PluginAgentPanelProps & { store: BgTasksStore }) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const storeState = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const allTasks = storeState.tasks;
  const requestedId = storeState.selectedByAgent[params.agentId] ?? null;

  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const isSplit = containerWidth === null ? true : isSplitLayoutWidth(containerWidth);

  const [scope, setScope] = useState<"agent" | "all">("agent");
  const [statusFilter, setStatusFilter] = useState<"all" | "running" | "issues">("all");
  const [selectedId, setSelectedId] = useState<string | null>(requestedId);
  const [stackedView, setStackedView] = useState<"list" | "detail">(
    requestedId ? "detail" : "list",
  );
  const [commandExpanded, setCommandExpanded] = useState(false);

  const [logText, setLogText] = useState("");
  const [logMeta, setLogMeta] = useState<{ totalBytes: number; truncated: boolean } | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [logTail, setLogTail] = useState(true);
  const [followLive, setFollowLive] = useState(true);
  const [logQuery, setLogQuery] = useState("");
  const [busyAction, setBusyAction] = useState<"stop" | "rerun" | null>(null);

  const logScrollRef = useRef<ScrollToEndHandle | null>(null);
  const logContentRef = useRef<unknown>(null);

  const attachLogScrollRef = useCallback((node: ScrollToEndHandle | null) => {
    logScrollRef.current = node;
  }, []);

  const attachLogContentRef = useCallback((node: unknown) => {
    logContentRef.current = node;
  }, []);

  const handleContainerLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  const logsRpc = useRpc(bgTaskLogsRpc);
  const killRpc = useRpc(bgTaskKillRpc);
  const rerunRpc = useRpc(bgTaskRerunRpc);
  const dismissRpc = useRpc(bgTaskDismissRpc);

  const tokens = useMemo(() => deriveBgTokens(theme), [theme]);

  useEffect(() => {
    if (!requestedId) return;
    setSelectedId(requestedId);
    setCommandExpanded(false);
    setLogQuery("");
    if (!isSplit) {
      setStackedView("detail");
    }
  }, [requestedId, isSplit]);

  const sessionTasks = useMemo(
    () => allTasks.filter((task) => task.agentId === params.agentId),
    [allTasks, params.agentId],
  );

  const scopedTasks = scope === "all" ? allTasks : sessionTasks;

  const runningInScope = useMemo(
    () => scopedTasks.filter((task) => task.status === "running").length,
    [scopedTasks],
  );
  const issuesInScope = useMemo(
    () => scopedTasks.filter((task) => isIssueStatus(task.status)).length,
    [scopedTasks],
  );
  const showStatusFilter =
    scopedTasks.length > 3 && (runningInScope > 0 || issuesInScope > 0);

  const visibleTasks = useMemo(() => {
    if (!showStatusFilter || statusFilter === "all") return scopedTasks;
    if (statusFilter === "running") {
      return scopedTasks.filter((task) => task.status === "running");
    }
    return scopedTasks.filter((task) => isIssueStatus(task.status));
  }, [scopedTasks, showStatusFilter, statusFilter]);

  const snapshotNowMs = useMemo(() => Date.now(), [allTasks]);

  const renderRelativeTime = useCallback(
    (iso: string) => {
      const parts = getRelativeTimeParts(iso, snapshotNowMs);
      if (!parts) return "";
      switch (parts.kind) {
        case "justNow":
          return t("timeJustNow");
        case "minutes":
          return t("timeMinutesAgo", { count: parts.count });
        case "hours":
          return t("timeHoursAgo", { count: parts.count });
        case "days":
          return t("timeDaysAgo", { count: parts.count });
      }
    },
    [snapshotNowMs, t],
  );

  const selectedTask: BgTaskSnapshot | null = useMemo(() => {
    if (selectedId) {
      const hit = visibleTasks.find((task) => task.id === selectedId);
      if (hit) return hit;
    }
    return visibleTasks[0] ?? null;
  }, [selectedId, visibleTasks]);

  const fetchLogs = useCallback(
    async (taskId: string, tailMode: boolean) => {
      try {
        const res = await logsRpc({ taskId, maxBytes: LOG_FETCH_BYTES, tail: tailMode });
        if (res.ok) {
          setLogText(res.content);
          setLogMeta({ totalBytes: res.totalBytes, truncated: res.truncated });
          setLogError(null);
        } else {
          setLogError(res.error ?? t("logLoadError"));
        }
      } catch (err) {
        setLogError(err instanceof Error ? err.message : String(err));
      }
    },
    [logsRpc, t],
  );

  useEffect(() => {
    if (!selectedTask) {
      setLogText("");
      setLogMeta(null);
      setLogError(null);
      return;
    }
    void fetchLogs(selectedTask.id, logTail);
    if (selectedTask.status !== "running" || !followLive) return;
    const timer = setInterval(() => {
      void fetchLogs(selectedTask.id, logTail);
    }, LIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [selectedTask?.id, selectedTask?.status, logTail, followLive, fetchLogs]);

  const cleanLogText = useMemo(() => stripAnsi(logText), [logText]);
  const filteredLogs = useMemo(
    () => filterLogLines(logText, logQuery),
    [logText, logQuery],
  );

  // Highlight matching log filter terms with native CSS.highlights (zero <mark> DOM mutation).
  useEffect(() => {
    syncLogHighlights({
      container: logContentRef.current,
      query: logQuery,
      backgroundColor: tokens.warningTint,
      textColor: tokens.foreground,
    });
    return () => {
      clearLogHighlights();
    };
  }, [
    logQuery,
    filteredLogs.lines,
    cleanLogText,
    selectedTask?.id,
    tokens.warningTint,
    tokens.foreground,
  ]);

  const handleStop = useCallback(
    async (task: BgTaskSnapshot) => {
      setBusyAction("stop");
      try {
        const res = await killRpc({ taskId: task.id });
        if (res.ok) {
          toast.show(t("toastStopped", { name: task.name }), { variant: "info" });
        } else {
          toast.error(t("toastActionFailed", { error: res.error ?? "unknown" }));
        }
      } catch (err) {
        toast.error(
          t("toastActionFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        setBusyAction(null);
      }
    },
    [killRpc, t, toast],
  );

  const handleRerun = useCallback(
    async (task: BgTaskSnapshot) => {
      setBusyAction("rerun");
      try {
        const res = await rerunRpc({ taskId: task.id });
        if (res.ok && res.task) {
          setSelectedId(res.task.id);
          store.selectTask(params.agentId, res.task.id);
          setLogTail(true);
          setFollowLive(true);
          toast.show(t("toastRerun", { name: res.task.name }), { variant: "success" });
        } else {
          toast.error(t("toastActionFailed", { error: res.error ?? "unknown" }));
        }
      } catch (err) {
        toast.error(
          t("toastActionFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        setBusyAction(null);
      }
    },
    [params.agentId, rerunRpc, store, t, toast],
  );

  const handleClearFinished = useCallback(async () => {
    try {
      const res = await dismissRpc(scope === "agent" ? { agentId: params.agentId } : {});
      if (res.removed > 0) {
        toast.show(t("toastCleared", { count: res.removed }), { variant: "default" });
      }
    } catch (err) {
      toast.error(
        t("toastActionFailed", { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }, [dismissRpc, params.agentId, scope, t, toast]);

  const scopeOptions = useMemo(
    () =>
      [
        { value: "agent" as const, label: t("scopeSession") },
        { value: "all" as const, label: t("scopeAll", { count: allTasks.length }) },
      ] as const,
    [allTasks.length, t],
  );

  const statusFilterOptions = useMemo(() => {
    const opts: Array<{ value: "all" | "running" | "issues"; label: string }> = [
      { value: "all", label: `${t("filterAll")} ${scopedTasks.length}` },
    ];
    if (runningInScope > 0) {
      opts.push({ value: "running", label: `${t("filterRunning")} ${runningInScope}` });
    }
    if (issuesInScope > 0) {
      opts.push({ value: "issues", label: `${t("filterIssues")} ${issuesInScope}` });
    }
    return opts;
  }, [issuesInScope, runningInScope, scopedTasks.length, t]);

  // Global empty state: keep surface calm and hide inert toolbars.
  if (allTasks.length === 0) {
    return (
      <View
        onLayout={handleContainerLayout}
        style={{
          flex: 1,
          backgroundColor: tokens.surface0,
          justifyContent: "center",
          padding: tokens.spacing[6],
        }}
      >
        <EmptyState icon="Terminal" title={t("emptyTitle")} description={t("emptyBody")} />
      </View>
    );
  }

  const hasFinishedInScope = scopedTasks.some((task) => task.status !== "running");

  const renderTaskRail = () => (
    <View
      style={{
        width: isSplit ? 268 : undefined,
        flex: isSplit ? undefined : 1,
        flexShrink: 0,
        backgroundColor: tokens.surface1,
        borderRightWidth: isSplit ? 1 : 0,
        borderRightColor: tokens.border,
      }}
    >
      <View
        style={{
          paddingHorizontal: tokens.spacing[3],
          paddingVertical: tokens.spacing[2],
          borderBottomWidth: 1,
          borderBottomColor: tokens.border,
          gap: tokens.spacing[2],
        }}
      >
        <SegmentedControl
          size="sm"
          fill
          value={scope}
          options={scopeOptions}
          onValueChange={(next) => {
            setScope(next);
            setStatusFilter("all");
          }}
        />

        {showStatusFilter ? (
          <SegmentedControl<"all" | "running" | "issues">
            size="sm"
            value={statusFilter}
            options={statusFilterOptions}
            onValueChange={setStatusFilter}
          />
        ) : null}
      </View>

      {visibleTasks.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center", padding: tokens.spacing[4] }}>
          <EmptyState
            icon="Terminal"
            title={
              scope === "agent" && sessionTasks.length === 0
                ? t("emptySessionBody")
                : t("emptyFilterBody")
            }
          />
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }}>
          {visibleTasks.map((task) => {
            const selected = isSplit && selectedTask?.id === task.id;
            const pres = getStatusPresentation(task.status, tokens);
            const preview = formatCommandPreview(task.command);

            return (
              <Pressable
                key={task.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  setSelectedId(task.id);
                  store.selectTask(params.agentId, task.id);
                  setCommandExpanded(false);
                  setLogQuery("");
                  setLogTail(true);
                  if (!isSplit) {
                    setStackedView("detail");
                  }
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  backgroundColor: selected
                    ? tokens.surface2
                    : pressed
                      ? tokens.surface3
                      : "transparent",
                  borderBottomWidth: 1,
                  borderBottomColor: tokens.border,
                })}
              >
                <View
                  style={{
                    width: 2.5,
                    backgroundColor: selected ? tokens.accent : "transparent",
                  }}
                />
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    paddingHorizontal: tokens.spacing[3],
                    paddingVertical: 10,
                    gap: 4,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 7,
                    }}
                  >
                    <Icon name={pres.icon} size={14} color={pres.color} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color: tokens.foreground,
                        fontSize: tokens.fontSize.ui,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {task.name}
                    </Text>
                    <ElapsedDuration
                      task={task}
                      style={{
                        color: tokens.foregroundMuted,
                        fontSize: tokens.fontSize.xs,
                      }}
                    />
                  </View>

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingLeft: 21,
                      gap: tokens.spacing[2],
                    }}
                  >
                    <CodeText
                      size="xs"
                      tone="subtle"
                      numberOfLines={1}
                      style={{ flex: 1 }}
                    >
                      {preview.firstLine}
                    </CodeText>
                    {task.status === "failed" && task.exitCode !== null ? (
                      <Text
                        style={{
                          color: tokens.danger,
                          fontSize: tokens.fontSize.xs,
                          fontWeight: "600",
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {t("metaExitCode", { code: task.exitCode })}
                      </Text>
                    ) : (
                      <Text
                        style={{
                          color: tokens.foregroundSubtle,
                          fontSize: tokens.fontSize.xs,
                        }}
                      >
                        {renderRelativeTime(task.startedAt)}
                      </Text>
                    )}
                  </View>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      {hasFinishedInScope ? (
        <View
          style={{
            paddingHorizontal: tokens.spacing[3],
            paddingVertical: tokens.spacing[2],
            borderTopWidth: 1,
            borderTopColor: tokens.border,
          }}
        >
          <Button
            variant="ghost"
            size="sm"
            icon="Trash"
            onPress={() => void handleClearFinished()}
            style={{ alignSelf: "flex-start" }}
          >
            {t("clearFinished")}
          </Button>
        </View>
      ) : null}
    </View>
  );

  const renderDetailPane = () => {
    if (!selectedTask) {
      const canSwitchToAll = scope === "agent" && sessionTasks.length === 0 && allTasks.length > 0;
      const canResetFilter = statusFilter !== "all";
      return (
        <View
          style={{
            flex: 1,
            backgroundColor: tokens.surface0,
            justifyContent: "center",
            padding: tokens.spacing[6],
          }}
        >
          <EmptyState
            icon="Terminal"
            title={
              canSwitchToAll
                ? t("emptySessionBody")
                : canResetFilter
                  ? t("emptyFilterBody")
                  : t("selectTaskHint")
            }
            action={
              canSwitchToAll ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    setScope("all");
                    setStatusFilter("all");
                  }}
                >
                  {t("actionViewAllTasks", { count: allTasks.length })}
                </Button>
              ) : canResetFilter ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => setStatusFilter("all")}
                >
                  {t("actionResetFilter")}
                </Button>
              ) : undefined
            }
          />
        </View>
      );
    }

    const pres = getStatusPresentation(selectedTask.status, tokens);
    const preview = formatCommandPreview(selectedTask.command);
    const classifiedNote = classifyHumanNote(selectedTask.status, selectedTask.note);
    const humanNote = classifiedNote
      ? "key" in classifiedNote
        ? t(classifiedNote.key)
        : classifiedNote.raw
      : null;
    const isRunning = selectedTask.status === "running";
    const isIssue = isIssueStatus(selectedTask.status);
    const cwdShort = shortPath(selectedTask.cwd);
    const isFiltering = filteredLogs.filtering;

    return (
      <View style={{ flex: 1, minWidth: 0, backgroundColor: tokens.surface0 }}>
        {!isSplit ? (
          <PaneToolbar>
            <Button
              variant="ghost"
              size="sm"
              icon="ChevronLeft"
              onPress={() => setStackedView("list")}
            >
              {t("backToList")}
            </Button>
          </PaneToolbar>
        ) : null}

        {/* Task Header */}
        <View
          style={{
            paddingHorizontal: tokens.spacing[4],
            paddingVertical: tokens.spacing[3],
            borderBottomWidth: 1,
            borderBottomColor: tokens.border,
            gap: 10,
          }}
        >
          {/* Row 1: Status Badge + Title + One Primary Action */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: tokens.spacing[3],
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <Badge
                  label={t(statusLabelKey(selectedTask.status))}
                  tone={pres.badgeTone}
                  dot
                  size="sm"
                />
                {selectedTask.reattached && isRunning ? (
                  <Text
                    style={{
                      color: tokens.foregroundMuted,
                      fontSize: tokens.fontSize.xs,
                      fontWeight: "500",
                    }}
                  >
                    {t("metaSurvived")}
                  </Text>
                ) : null}
              </View>
              <Text
                style={{
                  color: tokens.foreground,
                  fontSize: tokens.fontSize.base,
                  fontWeight: "600",
                  lineHeight: 20,
                }}
              >
                {selectedTask.name}
              </Text>
            </View>

            {/* One clear primary contextual action per task state */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {isRunning ? (
                <Button
                  variant="danger-subtle"
                  size="sm"
                  icon="Square"
                  disabled={busyAction !== null}
                  loading={busyAction === "stop"}
                  onPress={() => void handleStop(selectedTask)}
                >
                  {t("actionStop")}
                </Button>
              ) : (
                <>
                  <Button
                    variant={isIssue ? "primary" : "secondary"}
                    size="sm"
                    icon="RotateCw"
                    disabled={busyAction !== null}
                    loading={busyAction === "rerun"}
                    onPress={() => void handleRerun(selectedTask)}
                  >
                    {t("actionRerun")}
                  </Button>
                  <IconButton
                    icon="X"
                    label={t("actionDismiss")}
                    size="sm"
                    onPress={() => void dismissRpc({ taskId: selectedTask.id })}
                  />
                </>
              )}
            </View>
          </View>

          {/* Row 2: Calm secondary metadata strip */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Clock" size={12} color={tokens.foregroundSubtle} />
              <ElapsedDuration
                task={selectedTask}
                style={{
                  color: tokens.foregroundMuted,
                  fontSize: tokens.fontSize.sm,
                }}
              />
              <Text style={{ color: tokens.foregroundMuted, fontSize: tokens.fontSize.sm }}>
                · {renderRelativeTime(selectedTask.startedAt)}
              </Text>
            </View>

            {selectedTask.exitCode !== null ? (
              <Text
                style={{
                  color: selectedTask.exitCode === 0 ? tokens.success : tokens.danger,
                  fontSize: tokens.fontSize.sm,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("metaExitCode", { code: selectedTask.exitCode })}
              </Text>
            ) : selectedTask.signal ? (
              <Text style={{ color: tokens.foregroundMuted, fontSize: tokens.fontSize.sm }}>
                {t("metaSignal", { signal: selectedTask.signal })}
              </Text>
            ) : null}

            {isRunning && selectedTask.pid ? (
              <CodeText size="xs" tone="muted">
                {t("metaPid", { pid: selectedTask.pid })}
              </CodeText>
            ) : null}

            {cwdShort ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Icon name="Folder" size={12} color={tokens.foregroundSubtle} />
                <CodeText size="xs" tone="muted">
                  {cwdShort}
                </CodeText>
              </View>
            ) : null}

            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon
                name={selectedTask.notifyOnCompletion ? "Bell" : "BellOff"}
                size={12}
                color={tokens.foregroundSubtle}
              />
              <Text style={{ color: tokens.foregroundMuted, fontSize: tokens.fontSize.sm }}>
                {selectedTask.notifyOnCompletion ? t("metaNotifyOn") : t("metaNotifyOff")}
              </Text>
            </View>
          </View>

          {/* Row 3: Expandable Command Card */}
          <Card inset style={{ padding: 0, overflow: "hidden" }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingLeft: 10,
                paddingRight: 4,
                paddingVertical: 4,
              }}
            >
              <Pressable
                accessibilityRole="button"
                disabled={preview.extraLines === 0}
                onPress={() => setCommandExpanded((prev) => !prev)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <CodeText size="sm" tone="subtle">
                  $
                </CodeText>
                <CodeText size="sm" numberOfLines={1} style={{ flex: 1 }}>
                  {preview.firstLine}
                </CodeText>
                {preview.extraLines > 0 ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                    <Text
                      style={{
                        color: tokens.foregroundMuted,
                        fontSize: tokens.fontSize.xs,
                        fontWeight: "500",
                      }}
                    >
                      {commandExpanded
                        ? t("commandCollapse")
                        : t("commandMoreLines", { count: preview.extraLines })}
                    </Text>
                    <Icon
                      name={commandExpanded ? "ChevronDown" : "ChevronRight"}
                      size={13}
                      color={tokens.foregroundMuted}
                    />
                  </View>
                ) : null}
              </Pressable>

              <CopyButton
                text={selectedTask.command}
                accessibilityLabel={t("actionCopyCommand")}
                copiedLabel={t("actionCopied")}
                size="sm"
                variant="ghost"
              />
            </View>

            {commandExpanded && preview.extraLines > 0 ? (
              <ScrollView
                style={{
                  maxHeight: 168,
                  borderTopWidth: 1,
                  borderTopColor: tokens.border,
                  backgroundColor: tokens.surfaceCode,
                }}
                contentContainerStyle={{ padding: 10 }}
              >
                <CodeText selectable size="code" style={{ lineHeight: 18 }}>
                  {selectedTask.command}
                </CodeText>
              </ScrollView>
            ) : null}
          </Card>

          {/* Row 4: Contextual human note */}
          {humanNote ? (
            <Alert tone="warning" size="sm" description={humanNote} />
          ) : null}
        </View>

        {/* Log Viewer Toolbar */}
        <PaneToolbar
          style={{
            flexWrap: "wrap",
            justifyContent: "space-between",
            gap: tokens.spacing[2],
          }}
        >
          <View
            style={{
              flex: 1,
              minWidth: 160,
              maxWidth: 300,
              flexDirection: "row",
              alignItems: "center",
              gap: tokens.spacing[2],
            }}
          >
            <View style={{ flex: 1, minWidth: 120 }}>
              <SearchField
                value={logQuery}
                onChangeText={setLogQuery}
                placeholder={t("logSearchPlaceholder")}
                clearAccessibilityLabel={t("logSearchClear")}
                size="sm"
                fullWidth
                clearOnEscape
              />
            </View>
            {isFiltering ? (
              <Text
                style={{
                  color: tokens.foregroundMuted,
                  fontSize: tokens.fontSize.xs,
                  fontVariant: ["tabular-nums"],
                  flexShrink: 0,
                }}
              >
                {filteredLogs.matchedCount}/{filteredLogs.totalLines}
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text
              style={{
                color: tokens.foregroundMuted,
                fontSize: tokens.fontSize.xs,
                fontVariant: ["tabular-nums"],
                marginRight: 4,
              }}
            >
              {logMeta ? formatBytes(logMeta.totalBytes) : "…"}
            </Text>

            {logMeta?.truncated ? (
              <SegmentedControl
                size="sm"
                value={logTail ? "tail" : "head"}
                options={[
                  { value: "head", label: t("actionHead") },
                  { value: "tail", label: t("actionTail") },
                ]}
                onValueChange={(mode) => setLogTail(mode === "tail")}
              />
            ) : null}

            {isRunning ? (
              <IconButton
                icon="ArrowDownToLine"
                label={t("actionFollow")}
                size="sm"
                active={followLive}
                onPress={() => setFollowLive((prev) => !prev)}
              />
            ) : null}

            <IconButton
              icon="RefreshCw"
              label={t("actionRefresh")}
              size="sm"
              onPress={() => void fetchLogs(selectedTask.id, logTail)}
            />

            {cleanLogText ? (
              <CopyButton
                text={cleanLogText}
                accessibilityLabel={t("actionCopyLogs")}
                copiedLabel={t("actionCopied")}
                size="sm"
                variant="ghost"
              />
            ) : (
              <IconButton
                icon="Copy"
                label={t("actionCopyLogs")}
                size="sm"
                disabled
              />
            )}
          </View>
        </PaneToolbar>

        {/* Truncation notice strip */}
        {logMeta?.truncated ? (
          <View
            style={{
              paddingHorizontal: tokens.spacing[4],
              paddingVertical: 5,
              backgroundColor: tokens.surface1,
              borderBottomWidth: 1,
              borderBottomColor: tokens.border,
            }}
          >
            <Text style={{ color: tokens.foregroundMuted, fontSize: tokens.fontSize.xs }}>
              {t(logTail ? "logTruncatedTail" : "logTruncatedHead", {
                shown: formatBytes(LOG_FETCH_BYTES),
                total: formatBytes(logMeta.totalBytes),
              })}
            </Text>
          </View>
        ) : null}

        {/* Warm recessed monospace log canvas */}
        <ScrollView
          ref={attachLogScrollRef}
          style={{ flex: 1, backgroundColor: tokens.surfaceCode }}
          contentContainerStyle={{ padding: tokens.spacing[4], flexGrow: 1 }}
          onContentSizeChange={() => {
            if (followLive && isRunning && logTail && !isFiltering) {
              logScrollRef.current?.scrollToEnd?.({ animated: false });
            }
          }}
        >
          <View ref={attachLogContentRef}>
            {logError ? (
              <CodeText tone="danger" size="code">
                {logError}
              </CodeText>
            ) : !cleanLogText ? (
              <Text style={{ color: tokens.foregroundSubtle, fontSize: tokens.fontSize.sm }}>
                {isRunning ? t("logWaiting") : t("logEmpty")}
              </Text>
            ) : isFiltering ? (
              filteredLogs.lines.length === 0 ? (
                <Text style={{ color: tokens.foregroundMuted, fontSize: tokens.fontSize.sm }}>
                  {t("logNoMatches", { query: logQuery.trim() })}
                </Text>
              ) : (
                <View style={{ gap: 2 }}>
                  {filteredLogs.lines.map((entry) => (
                    <View
                      key={entry.lineNo}
                      style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}
                    >
                      <View ref={markNoHighlight} style={{ width: 40 }}>
                        <CodeText
                          size="xs"
                          tone="subtle"
                          style={{
                            textAlign: "right",
                            lineHeight: 19,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {entry.lineNo}
                        </CodeText>
                      </View>
                      <CodeText
                        selectable
                        size="code"
                        style={{
                          flex: 1,
                          lineHeight: 19,
                        }}
                      >
                        {entry.text}
                      </CodeText>
                    </View>
                  ))}
                </View>
              )
            ) : (
              <CodeText
                selectable
                size="code"
                style={{
                  lineHeight: 19,
                }}
              >
                {cleanLogText}
              </CodeText>
            )}
          </View>
        </ScrollView>
      </View>
    );
  };

  return (
    <View
      onLayout={handleContainerLayout}
      style={{
        flex: 1,
        flexDirection: isSplit ? "row" : "column",
        backgroundColor: tokens.surface0,
      }}
    >
      {isSplit ? (
        <>
          {renderTaskRail()}
          {renderDetailPane()}
        </>
      ) : stackedView === "detail" && selectedTask ? (
        renderDetailPane()
      ) : (
        renderTaskRail()
      )}
    </View>
  );
}
