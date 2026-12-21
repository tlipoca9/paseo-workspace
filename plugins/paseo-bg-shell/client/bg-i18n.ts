import { defineTranslations } from "@getpaseo/plugin/client";
import type { BgTaskStatus } from "../shared/contracts.ts";

export const bgMessages = defineTranslations({
  resources: {
    en: {
      // Surface titles & commands
      panelTitle: "Background Tasks",
      commandOpen: "Open Background Tasks",

      // Quiet activity indicator accessible labels
      activityRunning_one: "1 background task running",
      activityRunning_other: "{{count}} background tasks running",
      activityAttention_one: "1 background task did not pass",
      activityAttention_other: "{{count}} background tasks did not pass",

      // Plain human status labels
      statusRunning: "Running",
      statusCompleted: "Completed",
      statusFailed: "Failed",
      statusKilled: "Stopped",
      statusTimedOut: "Timed out",
      statusInterrupted: "Interrupted",

      // Panel navigation & filters
      scopeSession: "This session",
      scopeAll: "All ({{count}})",
      filterAll: "All",
      filterRunning: "Running",
      filterIssues: "Failed",
      backToList: "Tasks",
      clearFinished: "Clear finished",

      // Panel empty states
      emptyTitle: "No background tasks yet",
      emptyBody:
        "When an agent runs a background build, test suite, or monitor, you can inspect its live logs and control it here.",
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
      logSearchClear: "Clear log filter",
      logTruncatedTail: "Showing last {{shown}} of {{total}}",
      logTruncatedHead: "Showing first {{shown}} of {{total}}",
      logWaiting: "Waiting for output…",
      logEmpty: "No output recorded.",
      logNoMatches: 'No lines match "{{query}}".',
      logLoadError: "Could not read log file",

      // Human-friendly notes
      noteLegacyRestart: "Stopped during an earlier restart. Re-run to start a fresh attempt.",
      noteUnexpectedExit:
        "Process ended unexpectedly without an exit code (system reboot or force-kill). Re-run to start again.",
      noteTimedOut: "Stopped automatically after reaching its time limit.",

      // Toasts
      toastStopped: 'Stop signal sent to "{{name}}"',
      toastRerun: 'Started "{{name}}" again',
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
      panelTitle: "后台任务",
      commandOpen: "打开后台任务面板",

      activityRunning_other: "{{count}} 个后台任务运行中",
      activityAttention_other: "{{count}} 个后台任务未通过",

      statusRunning: "运行中",
      statusCompleted: "已完成",
      statusFailed: "未通过",
      statusKilled: "已停止",
      statusTimedOut: "已超时",
      statusInterrupted: "异常中断",

      scopeSession: "当前会话",
      scopeAll: "全部 ({{count}})",
      filterAll: "全部",
      filterRunning: "运行中",
      filterIssues: "未通过",
      backToList: "任务列表",
      clearFinished: "清除已完成",

      emptyTitle: "暂无后台任务",
      emptyBody:
        "当 Agent 在后台运行构建、测试或长时监控时，你可以在这里查看实时日志、筛选输出或随时控制进程。",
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
      logSearchClear: "清除日志筛选",
      logTruncatedTail: "显示尾部 {{shown}}（共 {{total}}）",
      logTruncatedHead: "显示头部 {{shown}}（共 {{total}}）",
      logWaiting: "等待输出…",
      logEmpty: "暂无日志输出。",
      logNoMatches: "没有包含「{{query}}」的日志行。",
      logLoadError: "无法读取日志文件",

      noteLegacyRestart: "任务在之前的重启中已中止，点击「重新运行」可重新发起。",
      noteUnexpectedExit:
        "进程未返回退出码即异常结束（可能因系统重启或被强杀），点击「重新运行」可重新发起。",
      noteTimedOut: "已达到超时上限并自动停止。",

      toastStopped: "已发送停止信号给「{{name}}」",
      toastRerun: "已重新启动「{{name}}」",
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
