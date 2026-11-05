import { useMutation } from "@tanstack/react-query";
import { defineTranslations, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { archiveTeam, retryTeamArchive, type Team } from "../shared/contracts";
import { archiveBlocker, archiveCleanupComplete } from "../shared/archive";
import { Action, Badge, Card, Copy, Notice, SectionHeading } from "./components";
import type { Theme } from "./theme";

const zh = {
  title: "团队归档",
  archive: "归档团队",
  saved: "历史已保存",
  completed: "团队执行已确认停止",
  pending: "清理尚未完成，可查看下方原因并重试",
  detail: "保留成员会话、任务、消息和结果，结束团队自动工作。",
  history: "成员会话、任务、消息和结果已保留。历史查询不会启动团队工作。",
  tasks: "完成剩余任务或明确停止团队后，可以归档。",
  members: "成员还有待处理的团队工作，结束后可以归档。",
  handoffs: "确认成员交接完成后，可以归档。",
  retry: "重试归档清理",
};
const messages = defineTranslations({ resources: {
  en: {
    title: "Archive team",
    archive: "Archive team",
    saved: "History saved",
    completed: "Team executions confirmed stopped",
    pending: "Cleanup is unfinished. Review the reasons below and retry.",
    detail: "Keep member sessions, tasks, messages and results, and end automatic team work.",
    history: "Member sessions, tasks, messages and results are retained. Reading history does not start team work.",
    tasks: "Finish the remaining tasks or explicitly stop the team before archiving.",
    members: "Members still have pending team work. Archive after it ends.",
    handoffs: "Confirm member handoffs before archiving.",
    retry: "Retry archive cleanup",
  }, zh, "zh-CN": zh,
} });

export function ArchiveControls({ team, agentId, theme, refresh }: {
  team: Team;
  agentId: string;
  theme: Theme;
  refresh(): void;
}) {
  const { t } = useTranslation(messages);
  const archive = useRpc(archiveTeam);
  const retry = useRpc(retryTeamArchive);
  const archived = team.status === "archived";
  const operation = useMutation({
    mutationFn: () => archived ? retry({ agentId }) : archive({ agentId }),
    onSettled: refresh,
  });
  if (!["running", "completed", "stopped", "archived"].includes(team.status)) return null;
  const blocker = archiveBlocker(team);
  const complete = archiveCleanupComplete(team);
  return (
    <Card theme={theme}>
      <SectionHeading theme={theme} title={t("title")} icon="Archive" />
      {archived ? <Badge theme={theme} label={t("saved")} tone="success" icon="CircleCheck" /> : null}
      <Copy theme={theme} muted>{t(archived ? "history" : "detail")}</Copy>
      {archived ? (
        <Notice theme={theme} tone={complete ? "success" : "warning"}>
          {t(complete ? "completed" : "pending")}
        </Notice>
      ) : blocker ? <Copy theme={theme} variant="caption" muted>{t(blocker)}</Copy> : null}
      {team.captainAgentId === agentId && (!archived || !complete) ? (
        <Action theme={theme} icon={archived ? "RotateCcw" : "Archive"}
          disabled={Boolean(!archived && blocker)} busy={operation.isPending}
          onPress={() => operation.mutate()}>
          {t(archived ? "retry" : "archive")}
        </Action>
      ) : null}
      {operation.error ? <Notice theme={theme} tone="danger">{operation.error.message}</Notice> : null}
    </Card>
  );
}
