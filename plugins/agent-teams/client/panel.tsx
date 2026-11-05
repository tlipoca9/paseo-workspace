import { TaskHandoffControls, MemberRemovalControls } from "./handoff-controls";
import { useState } from "react";
import { View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  usePaseo,
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  approveTeam,
  getTeam,
  returnTeam,
  discardTeam,
  retryPlanStop,
  guideTeam,
  type TaskGuidance,
} from "../shared/contracts";
import { messages } from "./messages";
import { Mailbox } from "./mailbox";
import {
  Action,
  Badge,
  Card,
  Copy,
  Field,
  Inset,
  Notice,
  Progress,
  SectionHeading,
  StatusBadge,
} from "./components";
import { palette, styles } from "./theme";
import { QualityDetails } from "./quality-details";
import { getConfiguration } from "../shared/settings";
import { MemberConfiguration, TemplatePicker } from "./profiles";
import { ReviewLoopDetails, ReviewPolicySummary } from "./review-loop-details";
import { DeliveryDetails } from "./artifact-details";
import { ArchiveControls } from "./archive-controls";
import { StopControls } from "./stop-controls";

export function TeamPanel(props: PluginAgentPanelProps) {
  return <Panel key={`${props.host.id}:${props.params.agentId}`} {...props} />;
}

function Panel({ params, theme, host, navigation, layout }: PluginAgentPanelProps) {
  const { t } = useTranslation(messages);
  const c = palette(theme);
  const paseo = usePaseo();
  const load = useRpc(getTeam);
  const approve = useRpc(approveTeam);
  const sendGuidance = useRpc(guideTeam);
  const [guidanceText, setGuidanceText] = useState<Record<string, string>>({});
  const guidance = useMutation({
    mutationFn: (input: TaskGuidance) => sendGuidance({ agentId: params.agentId, ...input }),
    onSuccess: () => query.refetch(),
  });
  const returnPlan = useRpc(returnTeam);
  const discardPlan = useRpc(discardTeam);
  const retryStop = useRpc(retryPlanStop);
  const [requirements, setRequirements] = useState("");
  const loadConfiguration = useRpc(getConfiguration);
  const [goal, setGoal] = useState("");
  const [selectedProfile, setSelectedProfile] = useState<string | undefined>();
  const configuration = useQuery({
    queryKey: ["agent-teams-configuration", host.id],
    queryFn: () => loadConfiguration({}),
  });
  const profileId = selectedProfile ?? configuration.data?.defaultProfileId ?? "";
  const query = useQuery({
    queryKey: ["agent-teams", host.id, params.agentId],
    queryFn: () => load({ agentId: params.agentId }),
    refetchInterval: 2000,
    refetchOnReconnect: "always",
    refetchOnMount: "always",
  });
  const approval = useMutation({
    mutationFn: (version: number) => approve({ agentId: params.agentId, version }),
    onSettled: () => query.refetch(),
  });
  const revision = useMutation({
    mutationFn: async ({ version, requirements }: { version: number; requirements?: string }) => {
      await returnPlan({ agentId: params.agentId, version, requirements });
      if (requirements)
        await paseo.agents.ref(params.agentId).send(t("revisionPrompt", { requirements, version }));
    },
    onSettled: () => query.refetch(),
  });
  const discard = useMutation({
    mutationFn: (version: number) => discardPlan({ agentId: params.agentId, version }),
    onSettled: () => query.refetch(),
  });
  const stopRetry = useMutation({
    mutationFn: (version: number) => retryStop({ agentId: params.agentId, version }),
    onSettled: () => query.refetch(),
  });
  const proposal = useMutation({
    mutationFn: (mode: "review" | "immediate" | "new") =>
      paseo.agents
        .ref(params.agentId)
        .send(
          (mode === "immediate"
            ? t("immediatePrompt", { goal: goal.trim() })
            : mode === "new"
              ? t("newTeamPrompt", { goal: goal.trim() })
              : `Propose a team plan for this goal using team_plan: ${goal.trim()}\nShow the plan for user approval before any member work.`) +
            `\n${
              profileId
                ? `Use profileId ${JSON.stringify(
                    profileId,
                  )}. Call team_profiles to inspect its mode; expand it once. For captain mode, add tasks to the returned draft using expectedVersion.`
                : "Plan members and tasks for this goal."
            }`,
        ),
  });
  const team = query.data?.team;
  const completedTaskCount = team?.tasks.filter((task) => task.status === "completed").length ?? 0;
  const showCompletedProgress =
    team?.status === "completed" ||
    (team?.status === "archived" && team.archive?.previousStatus === "completed");
  const nativeToolsEnabled = query.data?.nativeToolsEnabled === true;
  const busy =
    approval.isPending ||
    revision.isPending ||
    discard.isPending ||
    stopRetry.isPending ||
    proposal.isPending;
  const error =
    guidance.error ??
    approval.error ??
    revision.error ??
    discard.error ??
    stopRetry.error ??
    proposal.error ??
    query.error ??
    configuration.error;
  const stopPending = team?.planningStop && team.planningStop.status !== "stopped";
  function refresh() {
    void query.refetch();
    void configuration.refetch();
  }
  function action(
    label: string,
    onPress: () => void,
    primary = false,
    disabled = false,
    icon?: string,
    quiet = false,
  ) {
    return (
      <Action
        theme={theme}
        onPress={onPress}
        variant={primary ? "primary" : quiet ? "quiet" : "secondary"}
        disabled={disabled}
        icon={icon}
      >
        {label}
      </Action>
    );
  }
  if (query.isPending) return <Loading />;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={[styles.page, { padding: layout.compact ? 16 : 24 }]}
    >
      <View style={[styles.row, styles.between]}>
        <View style={styles.row}>
          <Icon name="Users" size={20} color={c.foregroundMuted} />
          <Copy theme={theme} variant="title" accessibilityRole="header">
            {t("title")}
          </Copy>
        </View>
        {action(
          t("refresh"),
          refresh,
          false,
          query.isFetching || configuration.isFetching,
          "RefreshCw",
          true,
        )}
      </View>
      {error ? (
        <Notice
          theme={theme}
          tone="danger"
          action={
            error === query.error || error === configuration.error
              ? action(
                  t("retry"),
                  refresh,
                  false,
                  query.isFetching || configuration.isFetching,
                  "RotateCcw",
                )
              : undefined
          }
        >
          {error.message}
        </Notice>
      ) : null}
      {team?.recovery?.status === "pending" && !["stopped", "archived"].includes(team.status) ? (
        <Notice
          theme={theme}
          tone="warning"
          title={t(query.isFetching ? "reconciling" : "recoveryPending")}
          action={action(t("refresh"), refresh, false, query.isFetching, "RefreshCw")}
        >
          {team.recovery.reason
            ? [...new Set(team.recovery.reason.split("\n"))].join("\n")
            : t("recoveryDetail")}
        </Notice>
      ) : team?.recovery?.status === "ready" && !["stopped", "archived"].includes(team.status) ? (
        <Notice theme={theme} title={t("recoveryReady")}>
          {t("recoveryDetail")}
        </Notice>
      ) : null}
      {!nativeToolsEnabled ? (
        <Notice theme={theme} tone="warning">
          {t("toolsDisabled")}
        </Notice>
      ) : null}
      {stopPending ? (
        <Notice
          theme={theme}
          tone="warning"
          title={t(team.planningStop?.status === "pending" ? "stoppingPlan" : "stopPlanFailed")}
          action={
            team.captainAgentId === params.agentId
              ? action(
                  stopRetry.isPending ? t("stoppingPlan") : t("retryPlanStop"),
                  () => stopRetry.mutate(team.version),
                  false,
                  busy,
                  "RotateCcw",
                )
              : null
          }
        >
          {team.planningStop?.reason}
        </Notice>
      ) : null}
      {!team || team.status === "discarded" ? (
        <Card theme={theme}>
          <View style={styles.group}>
            <Copy theme={theme} variant="heading">
              {t(team?.status === "discarded" ? "discarded" : "empty")}
            </Copy>
            {team?.status === "discarded" ? <Markdown>{team.goal}</Markdown> : null}
            <Copy theme={theme} muted>
              {t(team?.status === "discarded" ? "discardedDetail" : "emptyDetail")}
            </Copy>
          </View>
          <TemplatePicker
            configuration={configuration.data}
            selectedId={profileId}
            onSelect={setSelectedProfile}
            disabled={proposal.isPending}
            theme={theme}
          />
          <Field
            theme={theme}
            label={t("goalHint")}
            placeholder={t("goalHint")}
            value={goal}
            onChangeText={setGoal}
            multiline
          />
          {action(
            proposal.isPending
              ? t("planning")
              : t(team?.status === "discarded" ? "newPlan" : "propose"),
            () => proposal.mutate(team?.status === "discarded" ? "new" : "review"),
            true,
            busy || Boolean(stopPending) || !goal.trim() || !nativeToolsEnabled,
            "ListChecks",
          )}
          {!team ? (
            <View style={[styles.group, styles.divider, { borderTopColor: c.borderSubtle }]}>
              <Copy theme={theme} variant="caption" muted>
                {t("immediateDetail")}
              </Copy>
              {action(
                t("immediate"),
                () => proposal.mutate("immediate"),
                false,
                busy || !goal.trim() || !nativeToolsEnabled,
                "Play",
                true,
              )}
            </View>
          ) : null}
        </Card>
      ) : (
        <>
          <Card theme={theme}>
            <View style={[styles.row, styles.between]}>
              <StatusBadge theme={theme} status={team.status} label={t(team.status)} />
              <Copy theme={theme} variant="caption" muted>
                {t("version", { version: team.version })}
              </Copy>
            </View>
            <View style={styles.group}>
              <Markdown>{team.goal}</Markdown>
              {team.profile ? (
                <Copy theme={theme} variant="caption" muted>
                  {t("template")}: {team.profile.name} ·{" "}
                  {t(team.profile.mode === "seed" ? "seedTemplate" : "captainTemplate")}
                </Copy>
              ) : null}
              <Copy theme={theme} variant="caption" muted>
                {t("model", { model: team.model.provider })}
              </Copy>
            </View>
            <Progress
              theme={theme}
              completed={showCompletedProgress ? team.tasks.length : completedTaskCount}
              total={team.tasks.length}
              label={
                showCompletedProgress
                  ? t("completedProgress", { total: team.tasks.length })
                  : t("progress", { completed: completedTaskCount, total: team.tasks.length })
              }
            />
            {query.data?.configurationIssues.map((issue) => (
              <Notice key={issue} theme={theme} tone="danger">
                {issue}
              </Notice>
            ))}
            {team.status === "staged" && team.captainAgentId === params.agentId ? (
              <Inset theme={theme}>
                <Copy theme={theme}>{t("review")}</Copy>
                <View style={styles.row}>
                  {action(
                    approval.isPending ? t("approving") : t("approve"),
                    () => approval.mutate(team.version),
                    true,
                    busy ||
                      Boolean(query.data?.configurationIssues.length) ||
                      Boolean(query.error) ||
                      !nativeToolsEnabled,
                    "Check",
                  )}
                  {action(
                    revision.isPending ? t("returning") : t("returnPlan"),
                    () => revision.mutate({ version: team.version }),
                    false,
                    busy,
                    "Undo2",
                  )}
                  <Action
                    theme={theme}
                    variant="danger"
                    disabled={busy}
                    icon="X"
                    onPress={() => discard.mutate(team.version)}
                  >
                    {discard.isPending ? t("discarding") : t("discard")}
                  </Action>
                </View>
              </Inset>
            ) : null}
            {team.status === "revision_requested" && team.captainAgentId === params.agentId ? (
              <Inset theme={theme}>
                <Copy theme={theme}>{t("revisionDetail")}</Copy>
                <Field
                  theme={theme}
                  label={t("requirements")}
                  placeholder={t("requirementsHint")}
                  value={requirements}
                  onChangeText={setRequirements}
                  multiline
                />
                {team.revision?.requirements ? (
                  <Copy theme={theme} variant="caption" muted>
                    {team.revision.requirements}
                  </Copy>
                ) : null}
                <View style={styles.row}>
                  {action(
                    revision.isPending ? t("submittingRequirements") : t("submitRequirements"),
                    () =>
                      revision.mutate({
                        version: team.version,
                        requirements: requirements.trim(),
                      }),
                    true,
                    busy || Boolean(stopPending) || !requirements.trim(),
                    "Send",
                  )}
                  <Action
                    theme={theme}
                    variant="danger"
                    disabled={busy}
                    icon="X"
                    onPress={() => discard.mutate(team.version)}
                  >
                    {discard.isPending ? t("discarding") : t("discard")}
                  </Action>
                </View>
              </Inset>
            ) : null}
            {navigation && team.captainAgentId !== params.agentId
              ? action(
                  t("captain"),
                  () =>
                    navigation.openAgent({
                      agentId: team.captainAgentId,
                      serverId: team.serverId,
                    }),
                  false,
                  false,
                  "ArrowUpRight",
                  true,
                )
              : null}
          </Card>
          <ArchiveControls team={team} agentId={params.agentId} theme={theme} refresh={() => { void query.refetch(); }} />
          <StopControls
            team={team}
            agentId={params.agentId}
            theme={theme}
            refresh={() => {
              void query.refetch();
            }}
          />
          <DeliveryDetails team={team} theme={theme} />
          <View style={styles.section}>
            <SectionHeading
              theme={theme}
              title={t("members")}
              count={team.members.length}
              icon="Users"
            />
            <Card theme={theme}>
              {team.members.map((member, index) => {
                const native = query.data?.nativeMembers.find(
                  (item) => item.memberId === member.id,
                );
                const config =
                  member.resolvedConfig ??
                  query.data?.configurationPreview.find((preview) => preview.memberId === member.id)
                    ?.config;
                const nativeState =
                  native &&
                  ["idle", "running", "initializing", "closed", "error", "unavailable"].includes(
                    native.status,
                  )
                    ? t(native.status as "idle")
                    : native?.status;
                return (
                  <View
                    key={member.id}
                    style={[
                      styles.section,
                      index > 0 && styles.divider,
                      { borderTopColor: c.borderSubtle },
                    ]}
                  >
                    <View style={[styles.row, styles.between]}>
                      <Copy theme={theme} variant="heading">
                        {member.name}
                      </Copy>
                      <StatusBadge
                        theme={theme}
                        status={native?.status ?? "pending"}
                        label={nativeState ?? t("noSession")}
                      />
                    </View>
                    <Copy theme={theme}>{member.role}</Copy>
                    <MemberConfiguration
                      member={member}
                      captain={team.model}
                      config={config}
                      native={native}
                      theme={theme}
                    />
                    {native?.pendingPermissions ? (
                      <Notice theme={theme} tone="warning">
                        {t("permission", { count: native.pendingPermissions })}
                      </Notice>
                    ) : null}
                    {native?.error ? (
                      <Notice theme={theme} tone="danger">
                        {native.error}
                      </Notice>
                    ) : null}
                    <MemberRemovalControls team={team} member={member} agentId={params.agentId} theme={theme} refresh={refresh} />
                    {navigation && member.agentId
                      ? action(
                          t("openSession"),
                          () =>
                            navigation.openAgent({
                              agentId: member.agentId!,
                              serverId: team.serverId,
                            }),
                          false,
                          false,
                          "ArrowUpRight",
                          true,
                        )
                      : null}
                  </View>
                );
              })}
            </Card>
          </View>
          {team.tasks.length > 1 ? (
            <View style={styles.section}>
              <SectionHeading theme={theme} title={t("dependencyGraph")} icon="GitBranch" />
              <Card theme={theme}>
                {team.tasks.map((task, index) => {
                  const agentId =
                    task.attempt?.agentId ??
                    team.members.find((member) => member.id === task.memberId)?.agentId;
                  const dependencies = task.dependencies.map(
                    (id) => team.tasks.find((item) => item.id === id)!,
                  );
                  return (
                    <View
                      key={task.id}
                      style={[
                        styles.group,
                        index > 0 && styles.divider,
                        { borderTopColor: c.borderSubtle },
                      ]}
                    >
                      <Copy theme={theme} variant="caption" muted>
                        {dependencies.length
                          ? dependencies
                              .map((dependency) => `${dependency.title} (${t(dependency.status)})`)
                              .join(" + ")
                          : t("independent")}
                      </Copy>
                      {dependencies.length ? (
                        <Icon name="ArrowDown" size={14} color={c.foregroundMuted} />
                      ) : null}
                      <View style={styles.row}>
                        <Copy theme={theme} variant="heading" style={styles.grow}>
                          {task.title}
                        </Copy>
                        <StatusBadge theme={theme} status={task.status} label={t(task.status)} />
                      </View>
                      {agentId && navigation
                        ? action(
                            t("openSession"),
                            () =>
                              navigation.openAgent({
                                agentId,
                                serverId: team.serverId,
                              }),
                            false,
                            false,
                            "ArrowUpRight",
                            true,
                          )
                        : null}
                    </View>
                  );
                })}
              </Card>
            </View>
          ) : null}
          <Mailbox
            team={team}
            agentId={params.agentId}
            theme={theme}
            refresh={() => {
              void query.refetch();
            }}
          />
          <View style={styles.section}>
            <SectionHeading
              theme={theme}
              title={t("tasks")}
              count={team.tasks.length}
              icon="ListChecks"
            />
            <ReviewPolicySummary team={team} theme={theme} />
            {team.tasks.map((task) => {
              const member = team.members.find(
                (member) => member.id === (task.attempt?.memberId ?? task.memberId),
              );
              const blockers = task.dependencies
                .map((id) => team.tasks.find((item) => item.id === id)!)
                .filter((dependency) => dependency.status !== "completed" || dependency.escalation);
              return (
                <Card key={task.id} theme={theme}>
                  <View style={styles.group}>
                    <View style={[styles.row, styles.between]}>
                      <Copy theme={theme} variant="heading">
                        {task.title}
                      </Copy>
                      <StatusBadge theme={theme} status={task.status} label={t(task.status)} />
                    </View>
                    <View style={styles.row}>
                      <Icon name="UserRound" size={14} color={c.foregroundMuted} />
                      <Copy theme={theme} variant="caption" muted>
                        {task.attempt?.memberId === "captain" ? t("captain") : member?.name ?? t("unassigned")}
                      </Copy>
                    </View>
                    <Copy theme={theme} selectable>
                      {task.description}
                    </Copy>
                  </View>
                  {task.dependencies.length ? (
                    <Copy theme={theme} variant="caption" muted>
                      {t("dependencies", {
                        tasks: task.dependencies
                          .map((id) => team.tasks.find((item) => item.id === id)?.title ?? id)
                          .join(", "),
                      })}
                    </Copy>
                  ) : null}
                  {task.status === "pending" && team.status === "running" ? (
                    <Notice theme={theme} tone={blockers.length ? "warning" : "neutral"}>
                      {blockers.length
                        ? t("blockedBy", {
                            tasks: blockers
                              .map((dependency) =>
                                dependency.escalation
                                  ? dependency.title
                                  : `${dependency.title} (${t(dependency.status)})`,
                              )
                              .join(", "),
                          })
                        : t("waitingMember")}
                    </Notice>
                  ) : null}
                  <TaskHandoffControls team={team} task={task} agentId={params.agentId} theme={theme} refresh={refresh} nativeMembers={query.data?.nativeMembers ?? []} />
                  <QualityDetails task={task} theme={theme} />
                  <ReviewLoopDetails task={task} team={team} theme={theme} />
                  {task.guidance ? (
                    <Inset theme={theme}>
                      <Badge
                        theme={theme}
                        icon="MessageSquare"
                        tone={
                          ["steered", "continued"].includes(task.guidance.status)
                            ? "success"
                            : "warning"
                        }
                        label={t(
                          ["steered", "continued"].includes(task.guidance.status)
                            ? "guidanceDelivered"
                            : "guidancePending",
                        )}
                      />
                      <Copy theme={theme} selectable>
                        {task.guidance.text}
                      </Copy>
                      {task.guidance.reason ? (
                        <Notice theme={theme} tone="danger">
                          {task.guidance.reason}
                        </Notice>
                      ) : null}
                    </Inset>
                  ) : null}
                  {team.status === "running" &&
                  task.attempt &&
                  ["claimed", "in_progress"].includes(task.status) ? (
                    <View style={styles.group}>
                      {task.guidance && !["steered", "continued"].includes(task.guidance.status) ? (
                        action(
                          guidance.isPending ? t("guiding") : t("retryGuidance"),
                          () =>
                            guidance.mutate({
                              taskId: task.id,
                              attemptId: task.attempt!.id,
                              text: task.guidance!.text,
                              messageId: task.guidance!.id,
                            }),
                          false,
                          guidance.isPending,
                          "RotateCcw",
                        )
                      ) : (
                        <>
                          <Field
                            theme={theme}
                            label={t("guidanceHint")}
                            value={guidanceText[task.id] ?? ""}
                            onChangeText={(text) =>
                              setGuidanceText((current) => ({
                                ...current,
                                [task.id]: text,
                              }))
                            }
                            multiline
                          />
                          {action(
                            guidance.isPending ? t("guiding") : t("guide"),
                            () =>
                              guidance.mutate({
                                taskId: task.id,
                                attemptId: task.attempt!.id,
                                text: guidanceText[task.id]!.trim(),
                              }),
                            false,
                            guidance.isPending || !guidanceText[task.id]?.trim(),
                            "Send",
                          )}
                        </>
                      )}
                    </View>
                  ) : null}
                  {task.result ? (
                    <Inset theme={theme} tone={task.error ? "danger" : "neutral"}>
                      <SectionHeading
                        theme={theme}
                        title={t(task.error ? "failure" : "result")}
                        icon={task.error ? "CircleAlert" : "FileText"}
                      />
                      <Markdown>{task.result}</Markdown>
                    </Inset>
                  ) : null}
                  {navigation && member?.agentId
                    ? action(
                        t("openSession"),
                        () =>
                          navigation.openAgent({
                            agentId: member.agentId!,
                            serverId: team.serverId,
                          }),
                        false,
                        false,
                        "ArrowUpRight",
                        true,
                      )
                    : null}
                </Card>
              );
            })}
          </View>
        </>
      )}
    </ScrollView>
  );
}
