import { defineTranslations } from "@getpaseo/plugin/client";
import type { BgTaskStatus } from "../shared/contracts.ts";

export const bgMessages = defineTranslations({
  resources: {
    en: {
      // Surface titles & commands
      badgeToggle: "Background tasks",
      panelTitle: "Background Tasks",
      pillTitle: "Background shell tasks",
      commandOpen: "Open Background Tasks",

      // Sidebar badge (only shown for actively running tasks)
      badgeRunning_one: "{{count}} bg running",
      badgeRunning_other: "{{count}} bg running",

      // Composer pill
      pillRunning_one: "1 bg running",
      pillRunning_other: "{{count}} bg running",
      pillTasks_one: "1 bg task",
      pillTasks_other: "{{count}} bg tasks",

      // Status labels
      statusRunning: "Running",
      statusCompleted: "Completed",
      statusFailed: "Failed",
      statusKilled: "Stopped",
      statusTimedOut: "Timed out",
      statusInterrupted: "Interrupted",

      // Popover
      popoverTitle: "Background tasks",
      popoverSummaryRunning: "{{running}} running · {{total}} total",
      popoverSummaryTotal_one: "1 task",
      popoverSummaryTotal_other: "{{count}} tasks",
      popoverEmptyTitle: "No background tasks",
      popoverEmptyHint: "Long-running builds, tests, or monitors started by this agent appear here.",
      popoverOpenPanel: "Open panel",
      popoverClearFinished: "Clear finished",

      // Panel navigation & filters
      scopeSession: "This session",
      scopeAll: "All ({{count}})",
      filterAll: "All",
      filterRunning: "Running",
      filterIssues: "Issues",
      backToList: "Tasks",

      // Panel empty state
      emptyTitle: "No background tasks yet",
      emptyBody: "When an agent runs a background build, test suite, or monitor, you can inspect its live logs and control it here.",
      emptySessionBody: "This session has no background tasks",
      emptyFilterBody: "No tasks match the current filter",
      selectTaskHint: "Select a task to inspect its logs",
      actionViewAllTasks: "View all tasks ({{count}})",
      actionResetFilter: "Show all statuses",

      // Detail header & metadata
      metaExitCode: "Exit {{code}}",
      metaSignal: "Signal {{signal}}",
      metaPid: "PID {{pid}}",
      metaNotifyOn: "Notifies agent",
      metaNotifyOff: "Silent",
      metaSurvived: "Survived restart",
      metaTimeout: "Timeout {{duration}}",
      commandShowAll: "Show script ({{count}} lines)",
      commandCollapse: "Hide script",
      commandMoreLines: "+{{count}} lines",

      // Actions
      actionStop: "Stop",
      actionRerun: "Re-run",
      actionDismiss: "Dismiss",
      actionRefresh: "Refresh",
      actionCopyLogs: "Copy logs",
      actionCopyCommand: "Copy command",
      actionCopied: "Copied",
      actionFollow: "Follow",
      actionHead: "Head",
      actionTail: "Tail",

      // Log viewer
      logSearchPlaceholder: "Filter logs…",
      logMatches: "{{matched}} / {{total}} lines",
      logTruncatedTail: "Showing last {{shown}} of {{total}}",
      logTruncatedHead: "Showing first {{shown}} of {{total}}",
      logWaiting: "Waiting for output…",
      logEmpty: "No output recorded.",
      logNoMatches: "No lines match \"{{query}}\".",
      logLoadError: "Could not read log file",

      // Human-friendly notes (replaces raw dev jargon)
      noteLegacyRestart: "Stopped during an earlier restart. Re-run to start a fresh attempt.",
      noteUnexpectedExit: "Process ended unexpectedly without an exit code (system reboot or force-kill). Re-run to start again.",
      noteTimedOut: "Stopped automatically after reaching its time limit.",

      // Toasts
      toastStopped: "Stop signal sent to \"{{name}}\"",
      toastRerun: "Started \"{{name}}\" again",
      toastCommandCopied: "Command copied",
      toastLogsCopied: "Logs copied",
      toastCopyFailed: "Could not copy to clipboard",
      toastActionFailed: "Action failed: {{error}}",
      toastCleared_one: "Cleared 1 finished task",
      toastCleared_other: "Cleared {{count}} finished tasks",

      // Relative time
      timeJustNow: "just now",
      timeMinutesAgo: "{{count}}m ago",
      timeHoursAgo: "{{count}}h ago",
      timeDaysAgo: "{{count}}d ago",
    },
    "zh-CN": {
      badgeToggle: "后台任务",
      panelTitle: "后台任务",
      pillTitle: "后台 Shell 任务",
      commandOpen: "打开后台任务面板",

      badgeRunning_other: "后台运行 {{count}}",

      pillRunning_other: "后台运行 {{count}}",
      pillTasks_other: "后台任务 {{count}}",

      statusRunning: "运行中",
      statusCompleted: "已完成",
      statusFailed: "失败",
      statusKilled: "已停止",
      statusTimedOut: "已超时",
      statusInterrupted: "异常中断",

      popoverTitle: "后台任务",
      popoverSummaryRunning: "运行中 {{running}} · 共 {{total}} 项",
      popoverSummaryTotal_other: "共 {{count}} 项",
      popoverEmptyTitle: "暂无后台任务",
      popoverEmptyHint: "Agent 发起的耗时构建、测试或监控任务会显示在这里。",
      popoverOpenPanel: "打开面板",
      popoverClearFinished: "清除已完成",

      scopeSession: "当前会话",
      scopeAll: "全部 ({{count}})",
      filterAll: "全部",
      filterRunning: "运行中",
      filterIssues: "异常",
      backToList: "任务列表",

      emptyTitle: "暂无后台任务",
      emptyBody: "当 Agent 在后台运行构建、测试或长时监控时，你可以在这里查看实时日志、搜索输出或随时控制进程。",
      emptySessionBody: "当前会话暂无后台任务",
      emptyFilterBody: "当前筛选条件下暂无匹配任务",
      selectTaskHint: "选择左侧任务查看日志与详情",
      actionViewAllTasks: "查看全部任务 ({{count}})",
      actionResetFilter: "显示全部状态",

      metaExitCode: "退出码 {{code}}",
      metaSignal: "信号 {{signal}}",
      metaPid: "PID {{pid}}",
      metaNotifyOn: "完成后通知 Agent",
      metaNotifyOff: "静默模式",
      metaSurvived: "重启后无缝续跑",
      metaTimeout: "超时 {{duration}}",
      commandShowAll: "展开脚本（共 {{count}} 行）",
      commandCollapse: "收起脚本",
      commandMoreLines: "+{{count}} 行",

      actionStop: "停止",
      actionRerun: "重新运行",
      actionDismiss: "移除",
      actionRefresh: "刷新",
      actionCopyLogs: "复制日志",
      actionCopyCommand: "复制命令",
      actionCopied: "已复制",
      actionFollow: "跟随最新",
      actionHead: "查看头部",
      actionTail: "查看尾部",

      logSearchPlaceholder: "筛选日志…",
      logMatches: "{{matched}} / {{total}} 行",
      logTruncatedTail: "显示尾部 {{shown}}（共 {{total}}）",
      logTruncatedHead: "显示头部 {{shown}}（共 {{total}}）",
      logWaiting: "等待输出…",
      logEmpty: "暂无日志输出。",
      logNoMatches: "没有包含「{{query}}」的日志行。",
      logLoadError: "无法读取日志文件",

      noteLegacyRestart: "任务在之前的重启中已中止，点击「重新运行」可重新发起。",
      noteUnexpectedExit: "进程未返回退出码即异常结束（可能因系统重启或被强杀），点击「重新运行」可重新发起。",
      noteTimedOut: "已达到超时上限并自动停止。",

      toastStopped: "已发送停止信号给「{{name}}」",
      toastRerun: "已重新启动「{{name}}」",
      toastCommandCopied: "已复制命令",
      toastLogsCopied: "已复制日志",
      toastCopyFailed: "复制失败",
      toastActionFailed: "操作失败：{{error}}",
      toastCleared_other: "已清除 {{count}} 个已完成任务",

      timeJustNow: "刚刚",
      timeMinutesAgo: "{{count}} 分钟前",
      timeHoursAgo: "{{count}} 小时前",
      timeDaysAgo: "{{count}} 天前",
    },
  },
});

export function statusLabelKey(status: BgTaskStatus):
  | "statusRunning"
  | "statusCompleted"
  | "statusFailed"
  | "statusKilled"
  | "statusTimedOut"
  | "statusInterrupted" {
  switch (status) {
    case "running":
      return "statusRunning";
    case "completed":
      return "statusCompleted";
    case "failed":
      return "statusFailed";
    case "killed":
      return "statusKilled";
    case "timed_out":
      return "statusTimedOut";
    case "interrupted":
      return "statusInterrupted";
  }
}

export type HumanNoteKey = "noteLegacyRestart" | "noteUnexpectedExit" | "noteTimedOut";

export function classifyHumanNote(
  status: BgTaskStatus,
  rawNote: string | null,
): { key: HumanNoteKey } | { raw: string } | null {
  if (rawNote) {
    if (/Paseo\/plugin restart/i.test(rawNote)) {
      return { key: "noteLegacyRestart" };
    }
    if (/without reporting status|reboot or SIGKILL/i.test(rawNote)) {
      return { key: "noteUnexpectedExit" };
    }
    return { raw: rawNote };
  }
  if (status === "timed_out") {
    return { key: "noteTimedOut" };
  }
  if (status === "interrupted") {
    return { key: "noteUnexpectedExit" };
  }
  return null;
}
