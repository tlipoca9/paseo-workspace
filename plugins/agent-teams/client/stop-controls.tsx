import { useState } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import {
  defineTranslations,
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { stopTeam, resumeTeam, retryTeamStop, type Team } from "../shared/contracts";
import { Action, Badge, Card, Copy, Field, Inset, Notice, SectionHeading } from "./components";
import { styles } from "./theme";

const zh = {
  confirm: "确认停止",
  cancel: "继续工作",
  impact: "停止会取消未完成任务并撤销旧消息。恢复后，已取消任务需要重新分配。",
  title: "团队停止",
  archiveCleanup: "归档清理",
  archivedReason: "团队已归档。",
  stop: "停止团队",
  resume: "恢复团队",
  retry: "重试停止确认",
  reason: "停止或恢复的原因",
  pending: "停止中",
  stopped: "已确认停止",
  unknown: "尚未确认",
  refused: "停止被拒绝",
  timed_out: "确认超时",
  superseded: "旧执行尚未核实",
  captain: "负责人",
  detail: "恢复只开放新工作；已取消任务仍需显式重新分配，尚未确认停止的成员继续等待。",
  working: "正在处理…",
  revoked: "旧消息已撤销",
  revoking: "正在撤销旧消息",
  failed: "旧消息撤销尚未确认",
};
const messages = defineTranslations({
  resources: {
    en: {
      confirm: "Confirm stop",
      cancel: "Keep working",
      impact:
        "Stopping cancels unfinished tasks and revokes previous messages. Cancelled tasks require reassignment after resuming.",
      title: "Team stop",
      archiveCleanup: "Archive cleanup",
      archivedReason: "Team archived.",
      stop: "Stop team",
      resume: "Resume team",
      retry: "Retry stop confirmation",
      reason: "Reason for stopping or resuming",
      pending: "Stopping",
      stopped: "Stop confirmed",
      unknown: "Unconfirmed",
      refused: "Stop refused",
      timed_out: "Confirmation timed out",
      superseded: "Previous execution unverified",
      captain: "Captain",
      detail:
        "Resume allows new work. Cancelled tasks require reassignment; members awaiting stop confirmation remain unavailable.",
      working: "Working…",
      revoked: "Previous messages revoked",
      revoking: "Revoking previous messages",
      failed: "Message revocation unconfirmed",
    },
    zh,
    "zh-CN": zh,
  },
});

export function StopControls({
  team,
  agentId,
  theme,
  refresh,
}: {
  team: Team;
  agentId: string;
  theme: PluginAgentPanelProps["theme"];
  refresh(): void;
}) {
  const { t } = useTranslation(messages);
  const stop = useRpc(stopTeam);
  const resume = useRpc(resumeTeam);
  const retry = useRpc(retryTeamStop);
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const operation = useMutation({
    mutationFn: (action: "stop" | "resume" | "retry") =>
      action === "retry"
        ? retry({ agentId })
        : action === "stop"
          ? stop({ agentId, reason })
          : resume({ agentId, reason }),
    onSettled: refresh,
    onSuccess: () => {
      setReason("");
      setConfirming(false);
    },
  });
  const captain = team.captainAgentId === agentId;
  if (!["running", "completed", "stopped", "archived"].includes(team.status)) return null;
  const unresolved =
    team.stop &&
    (team.stop.revocation !== "revoked" ||
      team.stop.members.some((member) => member.status !== "stopped"));
  function button(action: "stop" | "resume" | "retry", disabled: boolean) {
    const variant = action === "stop" ? "danger" : action === "resume" ? "primary" : "secondary";
    const icon = action === "stop" ? "Square" : action === "resume" ? "Play" : "RotateCcw";
    return (
      <Action
        theme={theme}
        variant={variant}
        icon={icon}
        disabled={disabled}
        busy={operation.isPending && operation.variables === action}
        onPress={() => (action === "stop" ? setConfirming(true) : operation.mutate(action))}
      >
        {t(action)}
      </Action>
    );
  }
  return (
    <Card theme={theme}>
      <SectionHeading theme={theme} title={t(team.status === "archived" ? "archiveCleanup" : "title")} icon="Square" />
      {team.stop ? (
        <>
          <Copy theme={theme} muted selectable>
            {team.status === "archived" && team.stop.reason === "Team archived."
              ? t("archivedReason")
              : team.stop.reason}
          </Copy>
          <Badge
            theme={theme}
            tone={team.stop.revocation === "revoked" ? "success" : "warning"}
            icon={team.stop.revocation === "revoked" ? "CircleCheck" : "Clock3"}
            label={t(
              team.stop.revocation === "revoked"
                ? "revoked"
                : team.stop.revocation === "pending"
                  ? "revoking"
                  : "failed",
            )}
          />
          {team.stop.error ? (
            <Notice theme={theme} tone="danger">
              {team.stop.error}
            </Notice>
          ) : null}
          {team.stop.members.map((member) => (
            <Inset key={member.agentId} theme={theme}>
              <View style={[styles.row, styles.between]}>
                <Copy theme={theme} variant="label">
                  {member.memberId === "captain"
                    ? t("captain")
                    : (team.members.find((entry) => entry.id === member.memberId)?.name ??
                      member.memberId)}
                </Copy>
                <Badge
                  theme={theme}
                  tone={member.status === "stopped" ? "success" : "warning"}
                  icon={member.status === "stopped" ? "CircleCheck" : "Clock3"}
                  label={t(member.status)}
                />
              </View>
              {member.reason ? (
                <Copy theme={theme} variant="caption" muted selectable>
                  {member.reason}
                </Copy>
              ) : null}
            </Inset>
          ))}
        </>
      ) : null}
      {captain && team.status !== "archived" ? (
        <>
          <Field
            theme={theme}
            label={t("reason")}
            value={reason}
            onChangeText={setReason}
            placeholder={t("reason")}
            multiline
            editable={!operation.isPending}
          />
          {team.status === "stopped" ? (
            <Copy theme={theme} variant="caption" muted>
              {t("detail")}
            </Copy>
          ) : null}
          {confirming && team.status !== "stopped" ? (
            <Notice
              theme={theme}
              tone="warning"
              action={
                <View style={styles.row}>
                  <Action
                    theme={theme}
                    variant="danger"
                    icon="Square"
                    disabled={operation.isPending || !reason.trim()}
                    busy={operation.isPending}
                    onPress={() => operation.mutate("stop")}
                  >
                    {t("confirm")}
                  </Action>
                  <Action
                    theme={theme}
                    variant="quiet"
                    disabled={operation.isPending}
                    onPress={() => setConfirming(false)}
                  >
                    {t("cancel")}
                  </Action>
                </View>
              }
            >
              {t("impact")}
            </Notice>
          ) : (
            <View style={styles.row}>
              {team.status === "stopped"
                ? button(
                    "resume",
                    operation.isPending || !reason.trim() || team.stop?.revocation !== "revoked",
                  )
                : button("stop", operation.isPending || !reason.trim())}
              {unresolved ? button("retry", operation.isPending) : null}
            </View>
          )}
          {operation.isPending ? (
            <Copy theme={theme} variant="caption" muted>
              {t("working")}
            </Copy>
          ) : null}
          {operation.error ? (
            <Notice theme={theme} tone="danger">
              {operation.error.message}
            </Notice>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
