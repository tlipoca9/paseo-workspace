import { useState } from "react";
import { View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type { Team } from "../shared/contracts";
import { qualityMessages } from "./quality-messages";
import { ArtifactDetails } from "./artifact-details";
import { Action, Badge, Copy, Inset, Notice, SectionHeading, StatusBadge } from "./components";
import { palette, styles, type Theme } from "./theme";

type Task = Team["tasks"][number];
type Contract = Pick<Task, "objective" | "acceptance" | "verify" | "inScope" | "outOfScope">;

export function QualityDetails({ task, theme }: { task: Task; theme: Theme }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation(qualityMessages);
  const c = palette(theme);
  const separator = [styles.section, styles.divider, { borderTopColor: c.borderSubtle }];
  if (task.kind === "work") return null;

  function contract(value: Contract) {
    return (
      <View style={styles.stack}>
        {(["objective", "acceptance", "verify", "inScope", "outOfScope"] as const).map((key) =>
          value[key]?.length ? (
            <View key={key} style={styles.field}>
              <Copy theme={theme} variant="label">
                {t(key)}
              </Copy>
              <Copy
                theme={theme}
                selectable
                variant={["verify", "inScope", "outOfScope"].includes(key) ? "code" : "body"}
              >
                {Array.isArray(value[key]) ? value[key].join("\n") : value[key]}
              </Copy>
            </View>
          ) : null,
        )}
      </View>
    );
  }

  function evidence(value: Partial<Task>) {
    return (
      <View style={styles.stack}>
        {value.verdict ? (
          <StatusBadge theme={theme} status={value.verdict} label={t(value.verdict)} />
        ) : null}
        {value.acceptanceResults ? (
          <View style={styles.section}>
            <Copy theme={theme} variant="label">
              {t("acceptanceResults")}
            </Copy>
            {value.acceptanceResults.map((item, index) => (
              <View key={index} style={styles.group}>
                <StatusBadge theme={theme} status={item.status} label={t(item.status)} />
                <Copy theme={theme} selectable>
                  {item.criterion}
                </Copy>
                <Copy theme={theme} selectable variant="caption" muted>
                  {item.evidence}
                </Copy>
              </View>
            ))}
          </View>
        ) : null}
        {value.commandsRun?.length ? (
          <View style={styles.section}>
            <Copy theme={theme} variant="label">
              {t("commandsRun")}
            </Copy>
            {value.commandsRun.map((item, index) => (
              <View key={index} style={styles.group}>
                <View style={styles.row}>
                  <StatusBadge
                    theme={theme}
                    status={
                      item.status === "failed" || item.exitCode !== 0 ? "failed" : item.status
                    }
                    label={t(item.status)}
                  />
                  <Copy theme={theme} variant="caption" muted>
                    {t("exitCode", { code: item.exitCode })}
                  </Copy>
                </View>
                <Copy theme={theme} selectable variant="code">
                  {item.command}
                </Copy>
                <Copy theme={theme} selectable variant="caption" muted>
                  {item.evidence}
                </Copy>
              </View>
            ))}
          </View>
        ) : null}
        {value.findings ? (
          <View style={styles.section}>
            <Copy theme={theme} variant="label">
              {t("findings")}
            </Copy>
            {!value.findings.length ? (
              <Copy theme={theme} variant="caption" muted>
                {t("noFindings")}
              </Copy>
            ) : null}
            {value.findings.map((finding) => (
              <View key={finding.id} style={styles.group}>
                <View style={styles.row}>
                  <Copy theme={theme} selectable variant="label">
                    {finding.id}
                  </Copy>
                  <Badge
                    theme={theme}
                    label={t(finding.severity)}
                    tone={["blocker", "high"].includes(finding.severity) ? "danger" : "warning"}
                  />
                  <StatusBadge
                    theme={theme}
                    status={finding.resolved ? "resolved" : "pending"}
                    label={t(finding.resolved ? "resolved" : "unresolved")}
                  />
                </View>
                {finding.file ? (
                  <Copy theme={theme} selectable variant="code" muted>
                    {finding.file}
                    {finding.line ? `:${finding.line}` : ""}
                  </Copy>
                ) : null}
                <Copy theme={theme} selectable>
                  {finding.problem}
                </Copy>
                <Copy theme={theme} selectable>
                  {t("fix", { fix: finding.requiredFix })}
                </Copy>
              </View>
            ))}
          </View>
        ) : null}
        {value.changedPaths ? (
          <View style={styles.field}>
            <Copy theme={theme} variant="label">
              {t("changedPaths")}
            </Copy>
            <Copy theme={theme} selectable variant={value.changedPaths.length ? "code" : "body"}>
              {value.changedPaths.length ? value.changedPaths.join("\n") : t("noChanges")}
            </Copy>
          </View>
        ) : null}
        {value.scopeEvidence ? (
          <View style={styles.field}>
            <Copy theme={theme} variant="label">
              {t("scopeEvidence")}
            </Copy>
            <Copy theme={theme} selectable>
              {value.scopeEvidence}
            </Copy>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <Inset theme={theme}>
      <View style={[styles.row, styles.between]}>
        <Copy theme={theme} variant="label">
          {t(task.kind)}
        </Copy>
        {task.verdict ? (
          <StatusBadge theme={theme} status={task.verdict} label={t(task.verdict)} />
        ) : null}
      </View>
      <Copy theme={theme} variant="caption" muted>
        {t("contract", { version: task.contractVersion })}
      </Copy>
      {task.qualityFailure ? (
        <Notice theme={theme} tone="danger" title={t("failure")}>
          {task.qualityFailure.reason}
        </Notice>
      ) : null}
      {task.frozenByReviews?.length ? (
        <Copy theme={theme} variant="caption" muted>
          {t("frozen", {
            reviews: [...new Set(task.frozenByReviews.map((item) => item.taskId))].join(", "),
          })}
        </Copy>
      ) : null}
      <ArtifactDetails task={task} theme={theme} />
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
        <View style={separator}>
          {contract(task)}
          {task.reviewedTaskId ? (
            <Copy theme={theme} selectable variant="caption" muted>
              {t("reviewed", {
                task: task.reviewedTaskId,
                attempt: task.reviewedAttemptId ?? "—",
              })}
            </Copy>
          ) : null}
          {task.evidenceContractVersion ? (
            <View style={separator}>
              <SectionHeading theme={theme} title={t("evidence")} icon="ClipboardCheck" />
              <Copy theme={theme} variant="caption" muted>
                {t("evidenceVersion", {
                  version: task.evidenceContractVersion,
                })}
              </Copy>
              {evidence(task)}
              {task.scopeAudit ? (
                <Copy theme={theme} variant="caption" muted>
                  {t("scopeAudit", { status: t(task.scopeAudit.status) })} ·{" "}
                  {task.scopeAudit.source === "member_report" ? t("scopeSource") : ""}
                </Copy>
              ) : null}
            </View>
          ) : null}
          {task.qualityFailure ? (
            <View style={separator}>
              <SectionHeading theme={theme} title={t("rejectedEvidence")} icon="CircleAlert" />
              {evidence(task.qualityFailure.evidence)}
            </View>
          ) : null}
          {task.contractRevisions?.length ? (
            <View style={separator}>
              <SectionHeading theme={theme} title={t("revisions")} icon="History" />
              {task.contractRevisions.map((revision) => (
                <View key={revision.version} style={styles.stack}>
                  <Copy theme={theme} selectable variant="caption" muted>
                    {t("revision", {
                      version: revision.version,
                      agent: revision.agentId,
                      at: revision.at,
                    })}
                  </Copy>
                  <Copy theme={theme} selectable>
                    {revision.reason}
                  </Copy>
                  <Copy theme={theme} variant="heading">
                    {t("before")}
                  </Copy>
                  {contract(revision.before)}
                  <Copy theme={theme} variant="heading">
                    {t("after")}
                  </Copy>
                  {contract(revision.after)}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </Inset>
  );
}
