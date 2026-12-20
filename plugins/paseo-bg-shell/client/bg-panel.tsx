/**
 * Refactoring UI Constraint Brief (Workflow B / C):
 * - Content hierarchy:
 *   - Primary: Task name & live/terminal status (icon + semantic tint + label, never color alone).
 *   - Secondary: Command preview, elapsed/duration (tabular-nums), exit code, working dir.
 *   - Tertiary: Relative timestamps, PID, notification indicator, secondary log controls.
 * - Action pyramid:
 *   - One primary contextual action per task view (Stop when running; Re-run when failed/interrupted/done).
 *   - Secondary actions: Copy command/logs, Follow live tail, Head/Tail switch.
 *   - Tertiary actions: Dismiss, Clear finished, Open panel link.
 * - Scales & tokens:
 *   - All colors derived strictly from Paseo `theme.colors` (supports light & dark themes, WCAG AA).
 *   - Spacing scale: 4 / 8 / 12 / 16 / 20 px; outer group spacing > inner item spacing.
 *   - Type scale: 11 / 12 / 13 / 15 px with 2 UI weights (500 / 600) + monospace log/command well.
 *   - Empty states hide inert scope/filter toolbars; pure React Native primitives (no DOM/HTML).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  bgTaskDismissRpc,
  bgTaskKillRpc,
  bgTaskLogsRpc,
  bgTaskRerunRpc,
  type BgTaskSnapshot,
} from "../shared/contracts.ts";
import { bgMessages, classifyHumanNote, statusLabelKey } from "./bg-i18n.ts";
import type { BgTasksStore } from "./bg-store.ts";
import { deriveBgTokens, getStatusPresentation, type BgTokens } from "./bg-theme.ts";
import {
  filterLogLines,
  formatBytes,
  formatCommandPreview,
  formatDuration,
  getRelativeTimeParts,
  isIssueStatus,
  liveDurationMs,
  shortPath,
  stripAnsi,
} from "./bg-utils.ts";

interface ScrollToEndHandle {
  scrollToEnd?(options?: { animated?: boolean }): void;
}

const LOG_FETCH_BYTES = 32 * 1024;
const LIVE_POLL_MS = 1500;

function useNowTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function StatusBadge({
  status,
  tokens,
  label,
}: {
  status: BgTaskSnapshot["status"];
  tokens: BgTokens;
  label: string;
}) {
  const pres = getStatusPresentation(status, tokens);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        backgroundColor: pres.tint,
        borderWidth: 1,
        borderColor: pres.border,
        alignSelf: "flex-start",
      }}
    >
      <Icon name={pres.icon} size={12} color={pres.color} />
      <Text style={{ color: pres.color, fontSize: 11, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function IconButton({
  icon,
  label,
  color,
  tokens,
  onPress,
  disabled,
  active,
  size = 13,
}: {
  icon: string;
  label: string;
  color: string;
  tokens: BgTokens;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
  size?: number;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active
          ? tokens.accentTint
          : pressed
            ? tokens.surface2
            : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Icon name={icon} size={size} color={active ? tokens.accent : color} />
    </Pressable>
  );
}

export function BgTasksPopoverContent({
  agentId,
  workspaceId,
  store,
  theme,
  layout,
  close,
  onOpenPanel,
}: PluginButtonContentProps & {
  agentId: string;
  workspaceId: string;
  store: BgTasksStore;
  onOpenPanel: (workspaceId: string, agentId: string, taskId?: string) => void;
}) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const tasks = useMemo(
    () => state.tasks.filter((task) => task.agentId === agentId),
    [state.tasks, agentId],
  );
  const runningCount = useMemo(
    () => tasks.filter((task) => task.status === "running").length,
    [tasks],
  );
  const hasFinished = tasks.length > runningCount;
  const now = useNowTick(runningCount > 0);
  const tokens = useMemo(() => deriveBgTokens(theme.colors), [theme.colors]);

  const killRpc = useRpc(bgTaskKillRpc);
  const rerunRpc = useRpc(bgTaskRerunRpc);
  const dismissRpc = useRpc(bgTaskDismissRpc);
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleStop = useCallback(
    async (task: BgTaskSnapshot) => {
      setBusyId(task.id);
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
        setBusyId(null);
      }
    },
    [killRpc, t, toast],
  );

  const handleRerun = useCallback(
    async (task: BgTaskSnapshot) => {
      setBusyId(task.id);
      try {
        const res = await rerunRpc({ taskId: task.id });
        if (res.ok && res.task) {
          store.selectTask(agentId, res.task.id);
          toast.show(t("toastRerun", { name: res.task.name }), { variant: "success" });
        } else {
          toast.error(t("toastActionFailed", { error: res.error ?? "unknown" }));
        }
      } catch (err) {
        toast.error(
          t("toastActionFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        setBusyId(null);
      }
    },
    [agentId, rerunRpc, store, t, toast],
  );

  const handleClearFinished = useCallback(async () => {
    try {
      const res = await dismissRpc({ agentId });
      if (res.removed > 0) {
        toast.show(t("toastCleared", { count: res.removed }), { variant: "default" });
      }
    } catch (err) {
      toast.error(
        t("toastActionFailed", { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }, [agentId, dismissRpc, t, toast]);

  const summaryText =
    runningCount > 0
      ? t("popoverSummaryRunning", { running: runningCount, total: tasks.length })
      : t("popoverSummaryTotal", { count: tasks.length });

  return (
    <View
      style={{
        minWidth: layout.compact ? undefined : 316,
        maxWidth: layout.compact ? undefined : 380,
        gap: 8,
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>
            {t("popoverTitle")}
          </Text>
          {tasks.length > 0 ? (
            <Text
              style={{
                color: tokens.foregroundMuted,
                fontSize: 11,
                fontVariant: ["tabular-nums"],
              }}
            >
              {summaryText}
            </Text>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("popoverOpenPanel")}
          onPress={() => {
            onOpenPanel(workspaceId, agentId);
            close();
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: pressed ? tokens.surface2 : "transparent",
          })}
        >
          <Text style={{ color: tokens.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
            {t("popoverOpenPanel")}
          </Text>
          <Icon name="ArrowUpRight" size={13} color={tokens.foregroundMuted} />
        </Pressable>
      </View>

      {/* Body */}
      {tasks.length === 0 ? (
        <View
          style={{
            alignItems: "center",
            paddingVertical: 20,
            paddingHorizontal: 12,
            gap: 8,
          }}
        >
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: tokens.neutralTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Terminal" size={16} color={tokens.foregroundMuted} />
          </View>
          <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>
            {t("popoverEmptyTitle")}
          </Text>
          <Text
            style={{
              color: tokens.foregroundMuted,
              fontSize: 12,
              lineHeight: 17,
              textAlign: "center",
            }}
          >
            {t("popoverEmptyHint")}
          </Text>
        </View>
      ) : (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: tokens.hairline,
          }}
        >
          {tasks.map((task, idx) => {
            const pres = getStatusPresentation(task.status, tokens);
            const preview = formatCommandPreview(task.command);
            const classifiedNote = classifyHumanNote(task.status, task.note);
            const noteText = classifiedNote
              ? "key" in classifiedNote
                ? t(classifiedNote.key)
                : classifiedNote.raw
              : null;
            const isBusy = busyId === task.id;
            const isIssue = isIssueStatus(task.status);
            const durationText = formatDuration(liveDurationMs(task, now));

            return (
              <View
                key={task.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingVertical: 8,
                  borderBottomWidth: idx === tasks.length - 1 ? 0 : 1,
                  borderBottomColor: tokens.hairline,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={task.name}
                  onPress={() => {
                    store.selectTask(agentId, task.id);
                    onOpenPanel(workspaceId, agentId, task.id);
                    close();
                  }}
                  style={({ pressed }) => ({
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 8,
                    paddingHorizontal: 6,
                    paddingVertical: 4,
                    borderRadius: 6,
                    backgroundColor: pressed ? tokens.surface2 : "transparent",
                  })}
                >
                  <View style={{ paddingTop: 2 }}>
                    <Icon name={pres.icon} size={15} color={pres.color} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "baseline",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          color: tokens.foreground,
                          fontSize: 13,
                          fontWeight: "600",
                        }}
                      >
                        {task.name}
                      </Text>
                      <Text
                        style={{
                          color: tokens.foregroundMuted,
                          fontSize: 11,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {durationText}
                      </Text>
                    </View>

                    {noteText ? (
                      <Text
                        numberOfLines={1}
                        style={{ color: tokens.warning, fontSize: 11, lineHeight: 15 }}
                      >
                        {noteText}
                      </Text>
                    ) : (
                      <Text
                        numberOfLines={1}
                        style={{
                          color: tokens.foregroundMuted,
                          fontSize: 11,
                          fontFamily: tokens.monoFont,
                        }}
                      >
                        {task.status === "failed" && task.exitCode !== null
                          ? `${t("metaExitCode", { code: task.exitCode })} · ${preview.firstLine}`
                          : preview.firstLine}
                      </Text>
                    )}
                  </View>
                </Pressable>

                {/* Single contextual quick action (sibling Pressable, never nested) */}
                {task.status === "running" ? (
                  <IconButton
                    icon="Square"
                    label={t("actionStop")}
                    color={tokens.danger}
                    tokens={tokens}
                    disabled={isBusy}
                    size={12}
                    onPress={() => void handleStop(task)}
                  />
                ) : isIssue ? (
                  <IconButton
                    icon="RotateCw"
                    label={t("actionRerun")}
                    color={tokens.accent}
                    tokens={tokens}
                    disabled={isBusy}
                    size={13}
                    onPress={() => void handleRerun(task)}
                  />
                ) : (
                  <IconButton
                    icon="X"
                    label={t("actionDismiss")}
                    color={tokens.foregroundMuted}
                    tokens={tokens}
                    disabled={isBusy}
                    size={13}
                    onPress={() => void dismissRpc({ taskId: task.id })}
                  />
                )}
              </View>
            );
          })}
        </View>
      )}

      {/* Quiet footer when finished tasks exist */}
      {hasFinished ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-start",
            paddingTop: 6,
            borderTopWidth: 1,
            borderTopColor: tokens.hairline,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("popoverClearFinished")}
            onPress={() => void handleClearFinished()}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 6,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: pressed ? tokens.surface2 : "transparent",
            })}
          >
            <Icon name="Trash" size={12} color={tokens.foregroundMuted} />
            <Text style={{ color: tokens.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
              {t("popoverClearFinished")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function BgTasksAgentPanel({
  params,
  theme,
  layout,
  store,
}: PluginAgentPanelProps & { store: BgTasksStore }) {
  const { t } = useTranslation(bgMessages);
  const toast = useToast();
  const storeState = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const allTasks = storeState.tasks;
  const requestedId = storeState.selectedByAgent[params.agentId] ?? null;

  const [scope, setScope] = useState<"agent" | "all">("agent");
  const [statusFilter, setStatusFilter] = useState<"all" | "running" | "issues">("all");
  const [selectedId, setSelectedId] = useState<string | null>(requestedId);
  const [mobileView, setMobileView] = useState<"list" | "detail">(
    requestedId ? "detail" : "list",
  );
  const [commandExpanded, setCommandExpanded] = useState(false);

  const [logText, setLogText] = useState("");
  const [logMeta, setLogMeta] = useState<{ totalBytes: number; truncated: boolean } | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [logTail, setLogTail] = useState(true);
  const [followLive, setFollowLive] = useState(true);
  const [logQuery, setLogQuery] = useState("");
  const [copiedKey, setCopiedKey] = useState<"cmd" | "logs" | null>(null);
  const [busyAction, setBusyAction] = useState<"stop" | "rerun" | null>(null);

  const logScrollRef = useRef<ScrollToEndHandle | null>(null);
  const attachLogScrollRef = useCallback((node: ScrollToEndHandle | null) => {
    logScrollRef.current = node;
  }, []);

  const logsRpc = useRpc(bgTaskLogsRpc);
  const killRpc = useRpc(bgTaskKillRpc);
  const rerunRpc = useRpc(bgTaskRerunRpc);
  const dismissRpc = useRpc(bgTaskDismissRpc);

  const tokens = useMemo(() => deriveBgTokens(theme.colors), [theme.colors]);

  // Honor deep-link task selection coming from the Popover.
  useEffect(() => {
    if (!requestedId) return;
    setSelectedId(requestedId);
    setCommandExpanded(false);
    setLogQuery("");
    if (layout.compact) {
      setMobileView("detail");
    }
  }, [requestedId, layout.compact]);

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

  const hasAnyRunning = allTasks.some((task) => task.status === "running");
  const now = useNowTick(hasAnyRunning);

  const renderRelativeTime = useCallback(
    (iso: string) => {
      const parts = getRelativeTimeParts(iso, now);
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
    [now, t],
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

  const markCopied = useCallback((kind: "cmd" | "logs") => {
    setCopiedKey(kind);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === kind ? null : prev));
    }, 1500);
  }, []);

  const handleCopy = useCallback(
    async (text: string, kind: "cmd" | "logs") => {
      try {
        await copyText(text);
        markCopied(kind);
        toast.show(t(kind === "cmd" ? "toastCommandCopied" : "toastLogsCopied"), {
          variant: "success",
        });
      } catch {
        toast.error(t("toastCopyFailed"));
      }
    },
    [markCopied, t, toast],
  );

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

  // Global empty state: hide all inert tabs, filters, and toolbars (§8.4).
  if (allTasks.length === 0) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: tokens.surface0,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 10,
        }}
      >
        <View
          style={{
            width: 44,
            height: 44,
            borderRadius: 22,
            backgroundColor: tokens.neutralTint,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="Terminal" size={20} color={tokens.foregroundMuted} />
        </View>
        <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
          {t("emptyTitle")}
        </Text>
        <Text
          style={{
            color: tokens.foregroundMuted,
            fontSize: 13,
            lineHeight: 19,
            textAlign: "center",
            maxWidth: 340,
          }}
        >
          {t("emptyBody")}
        </Text>
      </View>
    );
  }

  const hasFinishedInScope = scopedTasks.some((task) => task.status !== "running");

  const renderTaskRail = () => (
    <View
      style={{
        width: layout.compact ? undefined : 280,
        flex: layout.compact ? 1 : undefined,
        flexShrink: 0,
        backgroundColor: tokens.surface1,
        borderRightWidth: layout.compact ? 0 : 1,
        borderRightColor: tokens.hairline,
      }}
    >
      {/* Connected segmented scope control */}
      <View
        style={{
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: tokens.hairline,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            backgroundColor: tokens.surface2,
            borderRadius: 8,
            padding: 2,
          }}
        >
          {(["agent", "all"] as const).map((tab) => {
            const active = scope === tab;
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  setScope(tab);
                  setStatusFilter("all");
                }}
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingVertical: 5,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: active ? tokens.surface0 : "transparent",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: active ? tokens.foreground : tokens.foregroundMuted,
                    fontSize: 12,
                    fontWeight: active ? "600" : "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {tab === "agent" ? t("scopeSession") : t("scopeAll", { count: allTasks.length })}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {showStatusFilter ? (
          <View style={{ flexDirection: "row", gap: 6 }}>
            {(
              [
                { id: "all", label: t("filterAll"), count: scopedTasks.length },
                ...(runningInScope > 0
                  ? [{ id: "running" as const, label: t("filterRunning"), count: runningInScope }]
                  : []),
                ...(issuesInScope > 0
                  ? [{ id: "issues" as const, label: t("filterIssues"), count: issuesInScope }]
                  : []),
              ] as const
            ).map((f) => {
              const active = statusFilter === f.id;
              return (
                <Pressable
                  key={f.id}
                  onPress={() => setStatusFilter(f.id)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 6,
                    backgroundColor: active ? tokens.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: active ? tokens.foreground : tokens.foregroundMuted,
                      fontSize: 11,
                      fontWeight: active ? "600" : "500",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {f.label} {f.count}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      {/* Task rows */}
      {visibleTasks.length === 0 ? (
        <View style={{ flex: 1, padding: 20, justifyContent: "center", alignItems: "center" }}>
          <Text
            style={{
              color: tokens.foregroundMuted,
              fontSize: 12,
              lineHeight: 18,
              textAlign: "center",
            }}
          >
            {scope === "agent" && sessionTasks.length === 0
              ? t("emptySessionBody")
              : t("emptyFilterBody")}
          </Text>
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }}>
          {visibleTasks.map((task) => {
            const selected = !layout.compact && selectedTask?.id === task.id;
            const pres = getStatusPresentation(task.status, tokens);
            const preview = formatCommandPreview(task.command);
            const durationText = formatDuration(liveDurationMs(task, now));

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
                  if (layout.compact) {
                    setMobileView("detail");
                  }
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  backgroundColor: selected
                    ? tokens.surface2
                    : pressed
                      ? tokens.neutralTint
                      : "transparent",
                  borderBottomWidth: 1,
                  borderBottomColor: tokens.hairline,
                })}
              >
                {/* Left active selection rail */}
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
                    paddingHorizontal: 12,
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
                        color: selected ? tokens.foreground : tokens.foreground,
                        fontSize: 13,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {task.name}
                    </Text>
                    <Text
                      style={{
                        color: tokens.foregroundMuted,
                        fontSize: 11,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {durationText}
                    </Text>
                  </View>

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingLeft: 21,
                      gap: 8,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color: tokens.foregroundSubtle,
                        fontSize: 11,
                        fontFamily: tokens.monoFont,
                      }}
                    >
                      {preview.firstLine}
                    </Text>
                    {task.status === "failed" && task.exitCode !== null ? (
                      <Text
                        style={{
                          color: tokens.danger,
                          fontSize: 11,
                          fontWeight: "600",
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {t("metaExitCode", { code: task.exitCode })}
                      </Text>
                    ) : (
                      <Text style={{ color: tokens.foregroundSubtle, fontSize: 11 }}>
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
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderTopWidth: 1,
            borderTopColor: tokens.hairline,
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleClearFinished()}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              alignSelf: "flex-start",
              paddingHorizontal: 6,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: pressed ? tokens.surface2 : "transparent",
            })}
          >
            <Icon name="Trash" size={12} color={tokens.foregroundMuted} />
            <Text style={{ color: tokens.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
              {t("popoverClearFinished")}
            </Text>
          </Pressable>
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
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            gap: 12,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 20,
              backgroundColor: tokens.neutralTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Terminal" size={18} color={tokens.foregroundMuted} />
          </View>
          <Text
            style={{
              color: tokens.foregroundMuted,
              fontSize: 13,
              textAlign: "center",
              maxWidth: 300,
            }}
          >
            {canSwitchToAll
              ? t("emptySessionBody")
              : canResetFilter
                ? t("emptyFilterBody")
                : t("selectTaskHint")}
          </Text>
          {canSwitchToAll ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setScope("all");
                setStatusFilter("all");
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: tokens.border,
                backgroundColor: pressed ? tokens.surface2 : tokens.surface1,
              })}
            >
              <Text style={{ color: tokens.foreground, fontSize: 12, fontWeight: "600" }}>
                {t("actionViewAllTasks", { count: allTasks.length })}
              </Text>
            </Pressable>
          ) : canResetFilter ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setStatusFilter("all")}
              style={({ pressed }) => ({
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: tokens.border,
                backgroundColor: pressed ? tokens.surface2 : tokens.surface1,
              })}
            >
              <Text style={{ color: tokens.foreground, fontSize: 12, fontWeight: "600" }}>
                {t("actionResetFilter")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    }

    const preview = formatCommandPreview(selectedTask.command);
    const classifiedNote = classifyHumanNote(selectedTask.status, selectedTask.note);
    const humanNote = classifiedNote
      ? "key" in classifiedNote
        ? t(classifiedNote.key)
        : classifiedNote.raw
      : null;
    const isRunning = selectedTask.status === "running";
    const isIssue = isIssueStatus(selectedTask.status);
    const durationText = formatDuration(liveDurationMs(selectedTask, now));
    const cwdShort = shortPath(selectedTask.cwd);
    const isFiltering = filteredLogs.filtering;

    return (
      <View style={{ flex: 1, minWidth: 0, backgroundColor: tokens.surface0 }}>
        {/* Compact back header */}
        {layout.compact ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: tokens.hairline,
              backgroundColor: tokens.surface1,
            }}
          >
            <Pressable
              accessibilityRole="button"
              onPress={() => setMobileView("list")}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: pressed ? tokens.surface2 : "transparent",
              })}
            >
              <Icon name="ChevronLeft" size={15} color={tokens.foreground} />
              <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "500" }}>
                {t("backToList")}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Task Header */}
        <View
          style={{
            paddingHorizontal: 16,
            paddingVertical: 14,
            borderBottomWidth: 1,
            borderBottomColor: tokens.hairline,
            gap: 10,
          }}
        >
          {/* Row 1: Status + Title + Primary Contextual Action */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <StatusBadge
                  status={selectedTask.status}
                  tokens={tokens}
                  label={t(statusLabelKey(selectedTask.status))}
                />
                {selectedTask.reattached && isRunning ? (
                  <Text style={{ color: tokens.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
                    {t("metaSurvived")}
                  </Text>
                ) : null}
              </View>
              <Text
                style={{
                  color: tokens.foreground,
                  fontSize: 15,
                  fontWeight: "600",
                  lineHeight: 20,
                }}
              >
                {selectedTask.name}
              </Text>
            </View>

            {/* Action Pyramid: 1 primary contextual action + optional tertiary Dismiss */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {isRunning ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() => void handleStop(selectedTask)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    height: 30,
                    paddingHorizontal: 11,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: tokens.dangerBorder,
                    backgroundColor: pressed ? tokens.dangerTint : tokens.surface0,
                    opacity: busyAction !== null ? 0.5 : 1,
                  })}
                >
                  <Icon name="Square" size={11} color={tokens.danger} />
                  <Text style={{ color: tokens.danger, fontSize: 12, fontWeight: "600" }}>
                    {t("actionStop")}
                  </Text>
                </Pressable>
              ) : (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busyAction !== null}
                    onPress={() => void handleRerun(selectedTask)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      height: 30,
                      paddingHorizontal: 11,
                      borderRadius: 7,
                      borderWidth: isIssue ? 0 : 1,
                      borderColor: tokens.border,
                      backgroundColor: isIssue
                        ? tokens.accent
                        : pressed
                          ? tokens.surface2
                          : tokens.surface1,
                      opacity: busyAction !== null ? 0.5 : pressed && isIssue ? 0.88 : 1,
                    })}
                  >
                    <Icon
                      name="RotateCw"
                      size={12}
                      color={isIssue ? tokens.accentForeground : tokens.foreground}
                    />
                    <Text
                      style={{
                        color: isIssue ? tokens.accentForeground : tokens.foreground,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {t("actionRerun")}
                    </Text>
                  </Pressable>

                  <IconButton
                    icon="X"
                    label={t("actionDismiss")}
                    color={tokens.foregroundMuted}
                    tokens={tokens}
                    onPress={() => void dismissRpc({ taskId: selectedTask.id })}
                  />
                </>
              )}
            </View>
          </View>

          {/* Row 2: Typographic metadata strip */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Clock" size={12} color={tokens.foregroundSubtle} />
              <Text
                style={{
                  color: tokens.foregroundMuted,
                  fontSize: 12,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {durationText} · {renderRelativeTime(selectedTask.startedAt)}
              </Text>
            </View>

            {selectedTask.exitCode !== null ? (
              <Text
                style={{
                  color: selectedTask.exitCode === 0 ? tokens.success : tokens.danger,
                  fontSize: 12,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("metaExitCode", { code: selectedTask.exitCode })}
              </Text>
            ) : selectedTask.signal ? (
              <Text style={{ color: tokens.foregroundMuted, fontSize: 12 }}>
                {t("metaSignal", { signal: selectedTask.signal })}
              </Text>
            ) : null}

            {isRunning && selectedTask.pid ? (
              <Text
                style={{
                  color: tokens.foregroundMuted,
                  fontSize: 12,
                  fontFamily: tokens.monoFont,
                }}
              >
                {t("metaPid", { pid: selectedTask.pid })}
              </Text>
            ) : null}

            {cwdShort ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Icon name="Folder" size={12} color={tokens.foregroundSubtle} />
                <Text
                  style={{
                    color: tokens.foregroundMuted,
                    fontSize: 12,
                    fontFamily: tokens.monoFont,
                  }}
                >
                  {cwdShort}
                </Text>
              </View>
            ) : null}

            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon
                name={selectedTask.notifyOnCompletion ? "Bell" : "BellOff"}
                size={12}
                color={tokens.foregroundSubtle}
              />
              <Text style={{ color: tokens.foregroundMuted, fontSize: 12 }}>
                {selectedTask.notifyOnCompletion ? t("metaNotifyOn") : t("metaNotifyOff")}
              </Text>
            </View>
          </View>

          {/* Row 3: Expandable Command Bar */}
          <View
            style={{
              backgroundColor: tokens.surface1,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: tokens.hairline,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingLeft: 10,
                paddingRight: 4,
                paddingVertical: 5,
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
                <Text
                  style={{
                    color: tokens.foregroundSubtle,
                    fontFamily: tokens.monoFont,
                    fontSize: 12,
                  }}
                >
                  $
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    color: tokens.foreground,
                    fontFamily: tokens.monoFont,
                    fontSize: 12,
                  }}
                >
                  {preview.firstLine}
                </Text>
                {preview.extraLines > 0 ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                    <Text style={{ color: tokens.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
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

              <IconButton
                icon={copiedKey === "cmd" ? "Check" : "Copy"}
                label={t("actionCopyCommand")}
                color={copiedKey === "cmd" ? tokens.success : tokens.foregroundMuted}
                tokens={tokens}
                onPress={() => void handleCopy(selectedTask.command, "cmd")}
              />
            </View>

            {commandExpanded && preview.extraLines > 0 ? (
              <ScrollView
                style={{
                  maxHeight: 168,
                  borderTopWidth: 1,
                  borderTopColor: tokens.hairline,
                  backgroundColor: tokens.codeWell,
                }}
                contentContainerStyle={{ padding: 10 }}
              >
                <Text
                  selectable
                  style={{
                    color: tokens.foreground,
                    fontFamily: tokens.monoFont,
                    fontSize: 11.5,
                    lineHeight: 18,
                  }}
                >
                  {selectedTask.command}
                </Text>
              </ScrollView>
            ) : null}
          </View>

          {/* Row 4: Contextual Alert (only when note or timeout/interruption applies) */}
          {humanNote ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                borderLeftWidth: 3,
                borderLeftColor: tokens.warning,
                backgroundColor: tokens.warningTint,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 8,
              }}
            >
              <Icon name="TriangleAlert" size={14} color={tokens.warning} />
              <Text
                style={{
                  flex: 1,
                  color: tokens.foreground,
                  fontSize: 12,
                  lineHeight: 17,
                }}
              >
                {humanNote}
              </Text>
            </View>
          ) : null}
        </View>

        {/* Log Viewer Toolbar */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 8,
            backgroundColor: tokens.surface1,
            borderBottomWidth: 1,
            borderBottomColor: tokens.hairline,
          }}
        >
          {/* In-log search input */}
          <View
            style={{
              flex: 1,
              minWidth: 150,
              maxWidth: 280,
              height: 28,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 8,
              borderRadius: 7,
              backgroundColor: tokens.surface0,
              borderWidth: 1,
              borderColor: tokens.hairline,
            }}
          >
            <Icon name="Search" size={13} color={tokens.foregroundSubtle} />
            <TextInput
              value={logQuery}
              onChangeText={setLogQuery}
              placeholder={t("logSearchPlaceholder")}
              placeholderTextColor={tokens.foregroundSubtle}
              style={{
                flex: 1,
                color: tokens.foreground,
                fontSize: 12,
                paddingVertical: 0,
              }}
            />
            {isFiltering ? (
              <>
                <Text
                  style={{
                    color: tokens.foregroundMuted,
                    fontSize: 11,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {filteredLogs.matchedCount}/{filteredLogs.totalLines}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => setLogQuery("")}
                >
                  <Icon name="X" size={12} color={tokens.foregroundMuted} />
                </Pressable>
              </>
            ) : null}
          </View>

          {/* Log metadata & controls */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text
              style={{
                color: tokens.foregroundMuted,
                fontSize: 11,
                fontVariant: ["tabular-nums"],
                marginRight: 4,
              }}
            >
              {logMeta ? formatBytes(logMeta.totalBytes) : "…"}
            </Text>

            {logMeta?.truncated ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setLogTail((prev) => !prev)}
                style={({ pressed }) => ({
                  paddingHorizontal: 7,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: pressed ? tokens.surface2 : "transparent",
                })}
              >
                <Text style={{ color: tokens.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
                  {logTail ? t("actionHead") : t("actionTail")}
                </Text>
              </Pressable>
            ) : null}

            {isRunning ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: followLive }}
                onPress={() => setFollowLive((prev) => !prev)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  height: 28,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: followLive ? tokens.accentTint : "transparent",
                }}
              >
                <Icon
                  name="ArrowDownToLine"
                  size={12}
                  color={followLive ? tokens.accent : tokens.foregroundMuted}
                />
                <Text
                  style={{
                    color: followLive ? tokens.accent : tokens.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t("actionFollow")}
                </Text>
              </Pressable>
            ) : null}

            <IconButton
              icon="RefreshCw"
              label={t("actionRefresh")}
              color={tokens.foregroundMuted}
              tokens={tokens}
              onPress={() => void fetchLogs(selectedTask.id, logTail)}
            />

            <IconButton
              icon={copiedKey === "logs" ? "Check" : "Copy"}
              label={t("actionCopyLogs")}
              color={copiedKey === "logs" ? tokens.success : tokens.foregroundMuted}
              tokens={tokens}
              disabled={!cleanLogText}
              onPress={() => void handleCopy(cleanLogText, "logs")}
            />
          </View>
        </View>

        {/* Truncation notice strip */}
        {logMeta?.truncated ? (
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 5,
              backgroundColor: tokens.surface1,
              borderBottomWidth: 1,
              borderBottomColor: tokens.hairline,
            }}
          >
            <Text style={{ color: tokens.foregroundMuted, fontSize: 11 }}>
              {t(logTail ? "logTruncatedTail" : "logTruncatedHead", {
                shown: formatBytes(LOG_FETCH_BYTES),
                total: formatBytes(logMeta.totalBytes),
              })}
            </Text>
          </View>
        ) : null}

        {/* Log Output Canvas */}
        <ScrollView
          ref={attachLogScrollRef}
          style={{ flex: 1, backgroundColor: tokens.codeWell }}
          contentContainerStyle={{ padding: 14, flexGrow: 1 }}
          onContentSizeChange={() => {
            if (followLive && isRunning && logTail && !isFiltering) {
              logScrollRef.current?.scrollToEnd?.({ animated: false });
            }
          }}
        >
          {logError ? (
            <Text style={{ color: tokens.danger, fontSize: 12, fontFamily: tokens.monoFont }}>
              {logError}
            </Text>
          ) : !cleanLogText ? (
            <Text style={{ color: tokens.foregroundSubtle, fontSize: 12 }}>
              {isRunning ? t("logWaiting") : t("logEmpty")}
            </Text>
          ) : isFiltering ? (
            filteredLogs.lines.length === 0 ? (
              <Text style={{ color: tokens.foregroundMuted, fontSize: 12 }}>
                {t("logNoMatches", { query: logQuery.trim() })}
              </Text>
            ) : (
              <View style={{ gap: 2 }}>
                {filteredLogs.lines.map((entry) => (
                  <View
                    key={entry.lineNo}
                    style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}
                  >
                    <Text
                      style={{
                        width: 40,
                        textAlign: "right",
                        color: tokens.foregroundSubtle,
                        fontFamily: tokens.monoFont,
                        fontSize: 11,
                        lineHeight: 19,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {entry.lineNo}
                    </Text>
                    <Text
                      selectable
                      style={{
                        flex: 1,
                        color: tokens.foreground,
                        fontFamily: tokens.monoFont,
                        fontSize: 12,
                        lineHeight: 19,
                      }}
                    >
                      {entry.text}
                    </Text>
                  </View>
                ))}
              </View>
            )
          ) : (
            <Text
              selectable
              style={{
                color: tokens.foreground,
                fontFamily: tokens.monoFont,
                fontSize: 12,
                lineHeight: 19,
              }}
            >
              {cleanLogText}
            </Text>
          )}
        </ScrollView>
      </View>
    );
  };

  return (
    <View
      style={{
        flex: 1,
        flexDirection: layout.compact ? "column" : "row",
        backgroundColor: tokens.surface0,
      }}
    >
      {layout.compact ? (
        mobileView === "detail" && selectedTask ? renderDetailPane() : renderTaskRail()
      ) : (
        <>
          {renderTaskRail()}
          {renderDetailPane()}
        </>
      )}
    </View>
  );
}
