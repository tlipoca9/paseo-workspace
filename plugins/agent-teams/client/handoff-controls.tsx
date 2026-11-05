import { useState } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import {
  defineTranslations,
  usePaseo,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  reassignTask,
  retryHandoff,
  removeTeamMember,
  type Team,
} from "../shared/contracts";
import { Action, Badge, Copy, Field, Inset, Notice } from "./components";
import { styles, type Theme } from "./theme";

const zh = {
  reassign: "转派任务",
  retryTask: "重试任务",
  retryHandoff: "重试交接",
  recipient: "接手成员",
  reason: "交接原因",
  previous: "原负责人",
  next: "接手者",
  captain: "负责人",
  pool: "待分配队列",
  pending: "等待交接",
  completed: "交接完成",
  attempt: "当前尝试",
  history: "历史尝试",
  remove: "移除成员",
  confirmRemove: "确认移除",
  cancel: "取消",
  removed: "已移除",
  removing: "正在移除",
  removalEffect:
    "未完成任务会在停止确认后交回待分配队列，已完成结果与会话历史保留。",
  takeover: "请求负责人接管",
  takeoverHint:
    "负责人在当前轮次执行这一项任务。未完成时，任务会交回待分配队列。",
  busy: "忙碌",
  unavailable: "暂不可用",
  working: "正在交接…",
  revoked: "旧尝试已撤销",
  pendingStop: "旧工作尚未确认停止",
  confirmedStop: "旧工作已停止",
  revoking: "旧消息撤销尚未确认",
  recoveryReason: "旧执行确认停止后，恢复未完成任务。",
};
const messages = defineTranslations({
  resources: {
    en: {
      reassign: "Reassign task",
      retryTask: "Retry task",
      retryHandoff: "Retry handoff",
      recipient: "Next member",
      reason: "Handoff reason",
      previous: "Previous owner",
      next: "Next owner",
      captain: "Captain",
      pool: "Unassigned queue",
      pending: "Handoff pending",
      completed: "Handoff complete",
      attempt: "Current attempt",
      history: "Attempt history",
      remove: "Remove member",
      confirmRemove: "Confirm removal",
      cancel: "Cancel",
      removed: "Removed",
      removing: "Removing",
      removalEffect:
        "Unfinished tasks return to the queue after stopping is confirmed. Completed results and session history remain available.",
      takeover: "Ask captain to take over",
      takeoverHint:
        "The captain works on this task in the current turn. Unfinished work returns to the queue.",
      busy: "Busy",
      unavailable: "Unavailable",
      working: "Handing off…",
      revoked: "Previous attempt revoked",
      pendingStop: "Previous work not yet confirmed stopped",
      confirmedStop: "Previous work stopped",
      revoking: "Message revocation unconfirmed",
      recoveryReason: "Recover the unfinished task after confirming its previous execution stopped.",
    },
    zh,
    "zh-CN": zh,
  },
});

type Props = { team: Team; agentId: string; theme: Theme; refresh(): void };
function requestId() {
  return `handoff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function HandoffDetails({
  team,
  handoff,
  theme,
  agentId,
  refresh,
}: Props & { handoff: NonNullable<Team["handoffs"]>[number] }) {
  const { t } = useTranslation(messages);
  const retry = useRpc(retryHandoff);
  const operation = useMutation({
    mutationFn: () => retry({ agentId, handoffId: handoff.id }),
    onSettled: refresh,
  });
  const name = (id?: string) =>
    id === "captain"
      ? t("captain")
      : team.members.find((member) => member.id === id)?.name ?? t("pool");
  return (
    <Inset theme={theme}>
      <Badge
        theme={theme}
        label={t(handoff.status)}
        tone={handoff.status === "completed" ? "success" : "warning"}
        icon={handoff.status === "completed" ? "CircleCheck" : "Clock3"}
      />
      <Copy theme={theme}>
        {t("previous")}: {name(handoff.fromMemberId)} → {t("next")}:{" "}
        {name(handoff.takeoverEndedAt ? undefined : handoff.toMemberId)}
      </Copy>
      <Copy theme={theme} variant="caption" muted selectable>
        {handoff.kind === "recovery" ? t("recoveryReason") : handoff.reason}
      </Copy>
      {handoff.revocation !== "revoked" ? (
        <Notice theme={theme} tone="warning">
          {t("revoking")}
        </Notice>
      ) : null}
      {handoff.members.map((member) => (
        <View style={styles.group} key={member.agentId}>
          <Copy theme={theme} variant="caption" muted>
            {name(member.memberId)} ·{" "}
            {t(member.status === "stopped" ? "confirmedStop" : "pendingStop")}
          </Copy>
          {member.reason ? (
            <Notice theme={theme} tone="warning">
              {member.reason}
            </Notice>
          ) : null}
        </View>
      ))}
      {handoff.error ? (
        <Notice theme={theme} tone="danger">
          {handoff.error}
        </Notice>
      ) : null}
      {operation.error ? (
        <Notice theme={theme} tone="danger">
          {operation.error.message}
        </Notice>
      ) : null}
      {handoff.status !== "completed" && team.captainAgentId === agentId ? (
        <Action
          theme={theme}
          icon="RotateCcw"
          busy={operation.isPending}
          disabled={
            operation.isPending ||
            (team.status !== "running" &&
              !(team.status === "completed" && handoff.kind === "remove"))
          }
          onPress={() => operation.mutate()}
        >
          {t("retryHandoff")}
        </Action>
      ) : null}
    </Inset>
  );
}

export function TaskHandoffControls({
  task,
  nativeMembers,
  ...props
}: Props & {
  task: Team["tasks"][number];
  nativeMembers: {
    memberId: string;
    status: string;
    pendingPermissions: number;
    error: string | null;
  }[];
}) {
  const { team, agentId, theme, refresh } = props;
  const { t } = useTranslation(messages);
  const reassign = useRpc(reassignTask);
  const paseo = usePaseo();
  const [editing, setEditing] = useState(false);
  const [memberId, setMemberId] = useState(task.memberId ?? "");
  const [reason, setReason] = useState("");
  const [identity, setIdentity] = useState<string>();
  const handoffs = (team.handoffs ?? []).filter((handoff) =>
    handoff.taskIds.includes(task.id)
  );
  const pending = handoffs.some((handoff) => handoff.status !== "completed");
  const operation = useMutation({
    mutationFn: async (takeover: boolean) => {
      if (takeover)
        return paseo.agents.ref(agentId).send(`Captain take over: ${task.id}`);
      const id = identity ?? requestId();
      setIdentity(id);
      await reassign({
        agentId,
        taskId: task.id,
        memberId,
        reason: reason.trim(),
        requestId: id,
      });
    },
    onSuccess: () => {
      setEditing(false);
      setIdentity(undefined);
      setReason("");
    },
    onSettled: refresh,
  });
  const label = ["failed", "cancelled"].includes(task.status)
    ? "retryTask"
    : "reassign";
  return (
    <View style={styles.group}>
      {task.attempt ? (
        <Copy theme={theme} variant="caption" muted selectable>
          {t("attempt")}: {task.attempt.id}
          {task.attempt.revokedAt ? ` · ${t("revoked")}` : ""}
        </Copy>
      ) : null}
      {(task.attemptHistory ?? []).map((attempt) => (
        <Inset key={attempt.id} theme={theme}>
          <Copy theme={theme} variant="caption" muted selectable>
            {t("history")}: {attempt.id} ·{" "}
            {attempt.memberId === "captain"
              ? t("captain")
              : team.members.find((member) => member.id === attempt.memberId)
                  ?.name ?? attempt.memberId}
          </Copy>
          {attempt.result ? (
            <Copy theme={theme} selectable>
              {attempt.result}
            </Copy>
          ) : null}
        </Inset>
      ))}
      {handoffs.map((handoff) => (
        <HandoffDetails key={handoff.id} {...props} handoff={handoff} />
      ))}
      {team.captainAgentId === agentId &&
      team.status === "running" &&
      task.status !== "completed" &&
      !pending ? (
        <>
          {editing ? (
            <Inset theme={theme}>
              <Copy theme={theme} variant="label">
                {t("recipient")}
              </Copy>
              <View style={styles.row}>
                {team.members
                  .filter(
                    (member) => !member.removalHandoffId && !member.removedAt
                  )
                  .map((member) => {
                    const native = nativeMembers.find(
                      (item) => item.memberId === member.id
                    );
                    const busy = team.tasks.some(
                      (other) =>
                        other.id !== task.id &&
                        other.attempt?.memberId === member.id &&
                        ["claimed", "in_progress"].includes(other.status)
                    );
                    const unavailable = Boolean(
                      native &&
                        (native.error ||
                          native.pendingPermissions ||
                          !["idle", "running"].includes(native.status))
                    );
                    return (
                      <Action
                        key={member.id}
                        theme={theme}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: memberId === member.id }}
                        icon={memberId === member.id ? "CircleDot" : "Circle"}
                        disabled={operation.isPending || busy || unavailable}
                        onPress={() => {
                          setMemberId(member.id);
                          setIdentity(undefined);
                        }}
                      >
                        {member.name +
                          (busy
                            ? ` · ${t("busy")}`
                            : unavailable
                            ? ` · ${t("unavailable")}`
                            : "")}
                      </Action>
                    );
                  })}
              </View>
              <Field
                theme={theme}
                label={t("reason")}
                value={reason}
                editable={!operation.isPending}
                onChangeText={(text) => {
                  setReason(text);
                  setIdentity(undefined);
                }}
                multiline
              />
              <View style={styles.row}>
                <Action
                  theme={theme}
                  icon="ArrowRightLeft"
                  busy={operation.isPending}
                  disabled={operation.isPending || !memberId || !reason.trim()}
                  onPress={() => operation.mutate(false)}
                >
                  {t(operation.isPending ? "working" : label)}
                </Action>
                <Action
                  theme={theme}
                  variant="quiet"
                  disabled={operation.isPending}
                  onPress={() => setEditing(false)}
                >
                  {t("cancel")}
                </Action>
              </View>
              <Copy theme={theme} variant="caption" muted>
                {t("takeoverHint")}
              </Copy>
              <Action
                theme={theme}
                variant="quiet"
                disabled={operation.isPending}
                onPress={() => operation.mutate(true)}
              >
                {t("takeover")}
              </Action>
            </Inset>
          ) : (
            <Action
              theme={theme}
              variant="quiet"
              icon="ArrowRightLeft"
              onPress={() => setEditing(true)}
            >
              {t(label)}
            </Action>
          )}
        </>
      ) : null}
      {operation.error ? (
        <Notice theme={theme} tone="danger">
          {operation.error.message}
        </Notice>
      ) : null}
    </View>
  );
}

export function MemberRemovalControls({
  member,
  ...props
}: Props & { member: Team["members"][number] }) {
  const { team, agentId, theme, refresh } = props;
  const { t } = useTranslation(messages);
  const remove = useRpc(removeTeamMember);
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [identity, setIdentity] = useState<string>();
  const operation = useMutation({
    mutationFn: () => {
      const id = identity ?? requestId();
      setIdentity(id);
      return remove({
        agentId,
        memberId: member.id,
        reason: reason.trim(),
        requestId: id,
      });
    },
    onSettled: refresh,
  });
  const handoff = team.handoffs?.find(
    (handoff) => handoff.id === member.removalHandoffId
  );
  if (member.removedAt)
    return <Badge theme={theme} label={t("removed")} icon="CircleMinus" />;
  if (handoff) return <HandoffDetails {...props} handoff={handoff} />;
  if (
    team.captainAgentId !== agentId ||
    !["running", "completed"].includes(team.status)
  )
    return null;
  return (
    <View style={styles.group}>
      {confirming ? (
        <Inset theme={theme}>
          <Copy theme={theme}>{t("removalEffect")}</Copy>
          <Field
            theme={theme}
            label={t("reason")}
            value={reason}
            onChangeText={(text) => {
              setReason(text);
              setIdentity(undefined);
            }}
            editable={!operation.isPending}
            multiline
          />
          <View style={styles.row}>
            <Action
              theme={theme}
              variant="danger"
              icon="UserMinus"
              busy={operation.isPending}
              disabled={operation.isPending || !reason.trim()}
              onPress={() => operation.mutate()}
            >
              {t("confirmRemove")}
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
        </Inset>
      ) : (
        <Action
          theme={theme}
          variant="quiet"
          icon="UserMinus"
          onPress={() => setConfirming(true)}
        >
          {t("remove")}
        </Action>
      )}
      {operation.error ? (
        <Notice theme={theme} tone="danger">
          {operation.error.message}
        </Notice>
      ) : null}
    </View>
  );
}
