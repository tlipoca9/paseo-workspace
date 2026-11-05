import { useState } from "react";
import { View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type { Team } from "../shared/contracts";
import { artifactMessages } from "./artifact-messages";
import { messages } from "./messages";
import { Action, Badge, Card, Copy, Inset, Notice, SectionHeading } from "./components";
import { palette, styles, type Theme } from "./theme";

export function DeliveryDetails({ team, theme }: { team: Team; theme: Theme }) {
  const { t } = useTranslation(artifactMessages);
  const { t: taskText } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const delivery = team.delivery;
  if (!delivery) return null;
  const c = palette(theme);
  const taskTitles = new Map(team.tasks.map((task) => [task.id, task.title]));
  const taskTitle = (id: string) => taskTitles.get(id) ?? id;
  const taskStatuses: Record<string, string> = {
    pending: taskText("pending"),
    claimed: taskText("claimed"),
    in_progress: taskText("in_progress"),
    completed: taskText("completed"),
    failed: taskText("failed"),
    cancelled: taskText("cancelled"),
  };
  return (
    <View style={styles.section}>
      <SectionHeading theme={theme} title={t("delivery")} icon="PackageCheck" />
      <Card theme={theme}>
        <View accessibilityRole={delivery.status === "blocked" ? "alert" : undefined}>
          <Badge
            theme={theme}
            label={t(delivery.status)}
            tone={
              delivery.status === "blocked"
                ? "danger"
                : delivery.status === "passed"
                  ? "success"
                  : "neutral"
            }
            icon={
              delivery.status === "blocked"
                ? "CircleAlert"
                : delivery.status === "passed"
                  ? "CircleCheck"
                  : "Clock3"
            }
          />
        </View>
        {delivery.issues.map((issue, i) => (
          <Notice theme={theme} tone="danger" key={i}>
            {taskTitle(issue.taskId)}: {issue.reason}
          </Notice>
        ))}
        <Copy theme={theme} variant="caption" muted>
          {t("checked", { at: delivery.checkedAt })}
        </Copy>
        <Action
          theme={theme}
          variant="quiet"
          icon={expanded ? "ChevronUp" : "ChevronDown"}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
        >
          {t(expanded ? "hide" : "show")}
        </Action>
        {expanded
          ? delivery.tasks.map((task) => (
              <View
                key={task.taskId}
                style={[styles.group, styles.divider, { borderTopColor: c.borderSubtle }]}
              >
                <Copy theme={theme} selectable variant="heading">
                  {t("result", {
                    task: taskTitle(task.taskId),
                    status: taskStatuses[task.status] ?? task.status,
                  })}
                </Copy>
                {task.result ? (
                  <Copy theme={theme} selectable>
                    {task.result}
                  </Copy>
                ) : null}
                {task.evidenceTaskId ? (
                  <Copy theme={theme} selectable variant="caption" muted>
                    {t("evidence", {
                      task: taskTitle(task.evidenceTaskId),
                      snapshot: task.snapshotId?.slice(0, 12) ?? "—",
                    })}
                  </Copy>
                ) : null}
              </View>
            ))
          : null}
      </Card>
    </View>
  );
}

export function ArtifactDetails({ task, theme }: { task: Team["tasks"][number]; theme: Theme }) {
  const { t } = useTranslation(artifactMessages);
  const state = task.artifactFreshness;
  const snapshot = task.artifactSnapshot;
  return (
    <View style={styles.section}>
      {state ? (
        <View style={styles.group}>
          <Badge
            theme={theme}
            label={t(state.status)}
            tone={
              state.status === "current"
                ? "success"
                : state.status === "stale"
                  ? "danger"
                  : state.status === "incomplete"
                    ? "warning"
                    : "neutral"
            }
            icon={
              state.status === "current"
                ? "CircleCheck"
                : ["stale", "incomplete"].includes(state.status)
                  ? "CircleAlert"
                  : "Circle"
            }
          />
          {state.reasons.map((reason) => (
            <Copy theme={theme} selectable key={reason} variant="caption" muted>
              {reason}
            </Copy>
          ))}
        </View>
      ) : null}
      {snapshot ? (
        <View style={styles.field}>
          <Copy theme={theme} selectable variant="label">
            {t("snapshot", { id: snapshot.id.slice(0, 12) })}
          </Copy>
          <Copy theme={theme} variant="caption" muted>
            {t(snapshot.source)}
          </Copy>
          <Copy theme={theme} selectable variant="code" muted>
            {t("scopes", { paths: snapshot.scopes.join(", ") })}
          </Copy>
          <Copy theme={theme} variant="caption" muted>
            {t("files", { count: snapshot.entries.length })}
          </Copy>
        </View>
      ) : null}
      {task.scopeAudit?.source === "workspace_snapshot" ? (
        <View style={styles.group}>
          <Copy
            theme={theme}
            selectable
            variant={task.scopeAudit.paths.length ? "code" : "caption"}
            muted
          >
            {task.scopeAudit.paths.length
              ? t("observed", { paths: task.scopeAudit.paths.join(", ") })
              : t("noChanges")}
          </Copy>
          <Copy theme={theme} variant="caption" muted>
            {t("attribution")}
          </Copy>
          {task.scopeAudit.otherTaskPaths?.length ? (
            <Copy theme={theme} selectable variant="code" muted>
              {t("otherTasks", { paths: task.scopeAudit.otherTaskPaths.join(", ") })}
            </Copy>
          ) : null}
          {task.scopeAudit.observationGaps?.length ? (
            <Inset theme={theme} tone="warning">
              <Copy theme={theme} variant="label">
                {t("gaps")}
              </Copy>
              {task.scopeAudit.observationGaps.map((gap, i) => (
                <Copy theme={theme} selectable key={i} variant="code">
                  {gap.path}: {gap.reason}
                </Copy>
              ))}
            </Inset>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
