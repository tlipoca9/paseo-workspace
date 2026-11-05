import { useState } from "react";
import { View } from "react-native";
import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import type { Team } from "../shared/contracts";

import { Action, Badge, Copy, Inset, Notice } from "./components";
import { palette, styles, type Theme } from "./theme";
type Task = Team["tasks"][number];

const zh = {
  policy: "至少审查 {{min}} 轮 · 门禁最多 {{max}} 轮 · 最多修复 {{repairs}} 次",
  reviewers: "必需审查者：{{members}}",
  round: "第 {{round}} 轮 · 已用 {{repairs}} 次修复",
  escalation: "等待负责人处理",
  max_rounds: "已达到审查轮次上限",
  max_repairs: "已达到修复次数上限",
  rejected: "审查拒绝了当前结果",
  missing_source: "需要明确待修复的实现",
  missing_reviewer: "需要独立审查者",
  missing_implementer: "需要修复成员",
  invalid_repair: "需要明确修复合同",
  source: "修复目标：{{task}} · 源合同 v{{version}}",
  attempt: "源执行尝试：{{attempt}}",
  gate: "来源门禁：{{task}}",
  follows: "后续任务：{{tasks}}",
  blocked: "等待处理：{{tasks}}",
  show: "查看修复依据",
  hide: "收起修复依据",
  fix: "要求的修复：{{fix}}",
  pending: "待领取",
  claimed: "已领取",
  in_progress: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const messages = defineTranslations({
  resources: {
    en: {
      policy: "At least {{min}} reviews · Up to {{max}} gate rounds · Up to {{repairs}} repairs",
      reviewers: "Required reviewers: {{members}}",
      round: "Round {{round}} · {{repairs}} repairs used",
      escalation: "Captain decision needed",
      max_rounds: "Review round limit reached",
      max_repairs: "Repair attempt limit reached",
      rejected: "The review rejected this result",
      missing_source: "Identify the implementation to repair",
      missing_reviewer: "An independent reviewer is needed",
      missing_implementer: "An implementer is needed",
      invalid_repair: "Clarify the repair contract",
      source: "Repair target: {{task}} · Source contract v{{version}}",
      attempt: "Source attempt: {{attempt}}",
      gate: "Source gate: {{task}}",
      follows: "Follow-up tasks: {{tasks}}",
      blocked: "Awaiting a decision: {{tasks}}",
      show: "View repair evidence",
      hide: "Hide repair evidence",
      fix: "Required fix: {{fix}}",
      pending: "Pending",
      claimed: "Claimed",
      in_progress: "In progress",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
    },
    zh,
    "zh-CN": zh,
  },
});

export function ReviewPolicySummary({ team, theme }: { team: Team; theme: Theme }) {
  const { t } = useTranslation(messages);
  if (!team.tasks.some((task) => task.kind !== "work")) return null;
  const policy = team.reviewPolicy;
  return (
    <Inset theme={theme} style={styles.group}>
      <Copy theme={theme} variant="caption" muted>
        {t("policy", {
          min: policy?.minRounds ?? 1,
          max: policy?.maxRounds ?? 3,
          repairs: policy?.maxRepairAttempts ?? 2,
        })}
      </Copy>
      {policy?.requiredReviewerMemberIds.length ? (
        <Copy theme={theme} variant="caption" muted>
          {t("reviewers", {
            members: policy.requiredReviewerMemberIds
              .map((id) => team.members.find((member) => member.id === id)?.name ?? id)
              .join(", "),
          })}
        </Copy>
      ) : null}
    </Inset>
  );
}

export function ReviewLoopDetails({ task, team, theme }: { task: Task; team: Team; theme: Theme }) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const c = palette(theme);
  const title = (id: string) => team.tasks.find((task) => task.id === id)?.title ?? id;
  const blocked =
    task.status === "pending"
      ? task.dependencies.filter((id) => team.tasks.find((task) => task.id === id)?.escalation)
      : [];
  if (
    !task.escalation &&
    !task.round &&
    !["review", "requirements"].includes(task.kind) &&
    !task.sourceGateTaskId &&
    !task.followUpTaskIds?.length &&
    !blocked.length
  )
    return null;
  return (
    <Inset theme={theme}>
      {task.escalation ? (
        <Notice
          theme={theme}
          tone="danger"
          title={`${t("escalation")} · ${t(task.escalation.code)}`}
        >
          {task.escalation.reason}
        </Notice>
      ) : null}
      {task.round || ["review", "requirements"].includes(task.kind) ? (
        <Badge
          theme={theme}
          icon="Repeat2"
          label={t("round", {
            round: task.round ?? 1,
            repairs: task.repairAttempts ?? 0,
          })}
        />
      ) : null}
      {task.sourceGateTaskId ? (
        <Copy theme={theme} selectable variant="caption" muted>
          {t("gate", { task: title(task.sourceGateTaskId) })}
        </Copy>
      ) : null}
      {task.sourceTaskId && task.sourceContractVersion ? (
        <Copy theme={theme} selectable variant="caption" muted>
          {t("source", {
            task: title(task.sourceTaskId),
            version: task.sourceContractVersion,
          })}
        </Copy>
      ) : null}
      {task.followUpTaskIds?.length ? (
        <Copy theme={theme} selectable>
          {t("follows", {
            tasks: task.followUpTaskIds
              .map((id) => {
                const next = team.tasks.find((task) => task.id === id);
                return `${title(id)}${next ? ` (${t(next.status)})` : ""}`;
              })
              .join(", "),
          })}
        </Copy>
      ) : null}
      {blocked.length ? (
        <Notice theme={theme} tone="warning">
          {t("blocked", { tasks: blocked.map(title).join(", ") })}
        </Notice>
      ) : null}
      {task.sourceFindings?.length ? (
        <>
          <Action
            theme={theme}
            variant="quiet"
            icon={expanded ? "ChevronUp" : "ChevronDown"}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
          >
            {t(expanded ? "hide" : "show")}
          </Action>
          {expanded ? (
            <View style={styles.section}>
              {task.sourceAttemptId ? (
                <Copy theme={theme} selectable variant="caption" muted>
                  {t("attempt", { attempt: task.sourceAttemptId })}
                </Copy>
              ) : null}
              {task.sourceFindings.map((finding) => (
                <View
                  key={finding.id}
                  style={[styles.group, styles.divider, { borderTopColor: c.borderSubtle }]}
                >
                  <Copy theme={theme} selectable variant="label">
                    {finding.id}
                  </Copy>
                  <Copy theme={theme} selectable>
                    {finding.problem}
                  </Copy>
                  {finding.file ? (
                    <Copy theme={theme} selectable variant="code" muted>
                      {finding.file}
                      {finding.line ? `:${finding.line}` : ""}
                    </Copy>
                  ) : null}
                  <Copy theme={theme} selectable>
                    {t("fix", { fix: finding.requiredFix })}
                  </Copy>
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
    </Inset>
  );
}
