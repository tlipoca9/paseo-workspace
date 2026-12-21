import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  useSubscription,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import {
  Alert,
  Badge,
  Button,
  Card,
  CopyButton,
  EmptyState,
  Loading,
  Markdown,
  ScrollView,
  SearchField,
  SegmentedControl,
  TextInput,
  useToast,
  type BadgeTone,
} from "@getpaseo/plugin/client/ui";
import {
  observationalMemorySettingsDefinition,
  omGetStatusRpc,
  omGetViewRpc,
  omPinNoteRpc,
  omSubscribeAgent,
  omTriggerActionRpc,
  type OmActionKind,
  type OmAgentStatusSnapshot,
  type OmMemoryView,
  type OmRelevance,
} from "../shared/om-contracts.ts";
import { formatActionToast, useOmTranslation } from "./i18n.ts";

function relevanceTone(relevance: OmRelevance): BadgeTone {
  switch (relevance) {
    case "critical":
      return "danger";
    case "high":
      return "warning";
    case "medium":
      return "accent";
    case "low":
      return "neutral";
  }
}

export function OmAgentPanel({ params, workspaceId, theme }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const { colors, fontSize, radius, spacing } = theme;
  const toast = useToast();
  const settings = useSettings(observationalMemorySettingsDefinition);
  const { t } = useOmTranslation(
    settings.status === "ready" ? settings.values.uiLanguage : "auto",
  );
  const fetchStatus = useRpc(omGetStatusRpc);
  const fetchView = useRpc(omGetViewRpc);
  const triggerAction = useRpc(omTriggerActionRpc);
  const pinNote = useRpc(omPinNoteRpc);

  const [status, setStatus] = useState<OmAgentStatusSnapshot | null>(null);
  const [viewMode, setViewMode] = useState<"visible" | "full">("full");
  const [displayMode, setDisplayMode] = useState<"structured" | "markdown">("structured");
  const [view, setView] = useState<OmMemoryView | null>(null);
  const [filterText, setFilterText] = useState("");
  const [busyAction, setBusyAction] = useState<OmActionKind | null>(null);
  const [showMaintenance, setShowMaintenance] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [pinText, setPinText] = useState("");
  const [pinRelevance, setPinRelevance] = useState<OmRelevance>("high");
  const [pinning, setPinning] = useState(false);
  const lastSeenActionSeqRef = useRef<number | null>(null);

  useEffect(() => {
    lastSeenActionSeqRef.current = null;
  }, [agentId]);

  useSubscription(omSubscribeAgent, { agentId }, (next) => {
    setStatus(next);
  });

  const refreshView = useCallback(async () => {
    try {
      const nextView = await fetchView({ agentId, mode: viewMode });
      setView(nextView);
    } catch {
      // Ignore transient refresh failure.
    }
  }, [agentId, fetchView, viewMode]);

  useEffect(() => {
    let active = true;
    void fetchStatus({ agentId })
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [agentId, fetchStatus]);

  useEffect(() => {
    if (!status) return;
    const latest = status.lastActionResult ?? null;
    const latestSeq = latest?.seq ?? 0;
    if (lastSeenActionSeqRef.current === null) {
      lastSeenActionSeqRef.current = latestSeq;
      return;
    }
    if (latest && latestSeq > lastSeenActionSeqRef.current) {
      lastSeenActionSeqRef.current = latestSeq;
      toast.show(formatActionToast(t, latest), {
        variant: latest.ok ? "success" : "error",
      });
    }
  }, [status, t, toast]);

  useEffect(() => {
    void refreshView();
  }, [
    refreshView,
    status?.activeObservations,
    status?.droppedObservations,
    status?.recordedReflections,
    status?.foldCount,
    status?.lastRunAt,
    status?.lastActionResult?.seq,
  ]);

  const runAction = useCallback(
    async (action: OmActionKind) => {
      setBusyAction(action);
      try {
        const res = await triggerAction({ agentId, action });
        if (action === "reset" && res.ok) {
          lastSeenActionSeqRef.current = 0;
        }
        setStatus((prev) => {
          if (!prev || action === "reset" || !res.pending) return res.status;
          const prevSeq = prev.lastActionResult?.seq ?? 0;
          const nextSeq = res.status.lastActionResult?.seq ?? 0;
          return nextSeq < prevSeq ? prev : res.status;
        });
        if (!res.pending) {
          await refreshView();
        }
        toast.show(formatActionToast(t, res), {
          variant: res.pending ? "info" : res.ok ? "success" : "warning",
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [agentId, refreshView, t, toast, triggerAction],
  );

  const handlePinNote = useCallback(async () => {
    const trimmed = pinText.trim();
    if (!trimmed) return;
    setPinning(true);
    try {
      const res = await pinNote({
        agentId,
        content: trimmed,
        relevance: pinRelevance,
        workspaceId: workspaceId || undefined,
      });
      setStatus(res.status);
      setPinText("");
      setPinOpen(false);
      await refreshView();
      toast.show(t("panel.pinSuccess"), { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("panel.pinError"));
    } finally {
      setPinning(false);
    }
  }, [agentId, pinNote, pinRelevance, pinText, refreshView, t, toast, workspaceId]);

  const filteredObservations = useMemo(() => {
    if (!view) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return view.observations;
    return view.observations.filter(
      (obs) => obs.content.toLowerCase().includes(q) || obs.relevance.includes(q),
    );
  }, [view, filterText]);

  const filteredReflections = useMemo(() => {
    if (!view) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return view.reflections;
    return view.reflections.filter((ref) => ref.content.toLowerCase().includes(q));
  }, [view, filterText]);

  if (!status) {
    return <Loading />;
  }

  const totalItems = (view?.reflections.length ?? 0) + (view?.observations.length ?? 0);
  const hasFilter = filterText.trim().length > 0;
  const actionsDisabled = busyAction !== null || status.activity !== "idle";

  const summaryLine = !status.enabled
    ? t("panel.summaryDisabled")
    : status.recordedReflections === 0 && status.activeObservations === 0
      ? t("panel.summaryEmpty")
      : t("panel.summaryCounts", {
          ref: status.recordedReflections,
          obs: status.activeObservations,
        });

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: spacing[4], gap: spacing[3] }}
    >
      {/* Calm human summary card */}
      <Card style={{ gap: spacing[3] }}>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: spacing[2],
          }}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.base, fontWeight: "600" }}>
              {t("panel.title")}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.sm, lineHeight: 18 }}>
              {summaryLine}
            </Text>
          </View>

          {status.activity !== "idle" ? (
            <Badge label={t(`activity.${status.activity}`)} tone="accent" dot size="sm" />
          ) : !status.enabled ? (
            <Badge label={t("panel.stateDisabled")} tone="neutral" size="sm" />
          ) : status.passive ? (
            <Badge label={t("panel.statePassive")} tone="neutral" size="sm" />
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing[2] }}>
          <Button
            variant={pinOpen ? "primary" : "secondary"}
            size="sm"
            icon="Plus"
            onPress={() => setPinOpen((prev) => !prev)}
          >
            {t("panel.pinNoteButton")}
          </Button>

          {view?.renderedText ? (
            <CopyButton
              text={view.renderedText}
              label={t("panel.copySummary")}
              copiedLabel={t("panel.copiedSummary")}
              size="sm"
              variant="secondary"
              onCopied={() => toast.show(t("panel.copySuccess"), { variant: "success" })}
            />
          ) : null}

          <Button
            variant="ghost"
            size="sm"
            icon={showMaintenance ? "ChevronUp" : "SlidersHorizontal"}
            onPress={() => setShowMaintenance((prev) => !prev)}
          >
            {t("panel.maintenanceToggle")}
          </Button>
        </View>

        {status.lastError ? <Alert tone="error" size="sm" description={status.lastError} /> : null}

        {pinOpen ? (
          <Card inset style={{ gap: spacing[2] }}>
            <TextInput
              value={pinText}
              onChangeText={setPinText}
              placeholder={t("panel.pinPlaceholder")}
              placeholderTextColor={colors.foregroundSubtle}
              multiline
              style={{
                minHeight: 68,
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: radius.control,
                paddingHorizontal: spacing[3],
                paddingVertical: spacing[2],
                color: colors.foreground,
                backgroundColor: colors.surface0,
                fontSize: fontSize.ui,
                textAlignVertical: "top",
              }}
            />
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: spacing[2],
              }}
            >
              <SegmentedControl<OmRelevance>
                size="sm"
                value={pinRelevance}
                onValueChange={setPinRelevance}
                options={[
                  { value: "medium", label: t("relevance.medium") },
                  { value: "high", label: t("relevance.high") },
                  { value: "critical", label: t("relevance.critical") },
                ]}
              />
              <View style={{ flexDirection: "row", gap: spacing[2] }}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pinning}
                  onPress={() => {
                    setPinOpen(false);
                    setPinText("");
                  }}
                >
                  {t("panel.pinCancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={pinning}
                  disabled={!pinText.trim() || pinning}
                  onPress={() => void handlePinNote()}
                >
                  {t("panel.pinSave")}
                </Button>
              </View>
            </View>
          </Card>
        ) : null}

        {showMaintenance ? (
          <Card inset style={{ gap: spacing[3] }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: spacing[2],
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.xs }}>
                {t("panel.maintenanceScope")}
              </Text>
              <SegmentedControl<"full" | "visible">
                size="sm"
                value={viewMode}
                onValueChange={setViewMode}
                options={[
                  { value: "full", label: t("panel.modeFull") },
                  { value: "visible", label: t("panel.modeVisible") },
                ]}
              />
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing[2] }}>
              <Button
                variant="secondary"
                size="sm"
                loading={busyAction === "observe"}
                disabled={actionsDisabled}
                onPress={() => void runAction("observe")}
              >
                {t("panel.actionObserve")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={busyAction === "reflect"}
                disabled={actionsDisabled}
                onPress={() => void runAction("reflect")}
              >
                {t("panel.actionReflect")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={busyAction === "rollover"}
                disabled={actionsDisabled}
                onPress={() => void runAction("rollover")}
              >
                {t("panel.actionRollover")}
              </Button>
              <Button
                variant="danger-subtle"
                size="sm"
                loading={busyAction === "reset"}
                disabled={actionsDisabled}
                onPress={() => void runAction("reset")}
              >
                {t("panel.actionReset")}
              </Button>
            </View>
          </Card>
        ) : null}
      </Card>

      {/* View switcher & search */}
      <View style={{ gap: spacing[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <SegmentedControl<"structured" | "markdown">
            size="sm"
            value={displayMode}
            onValueChange={setDisplayMode}
            options={[
              { value: "structured", label: t("panel.displayCards") },
              { value: "markdown", label: t("panel.displayMarkdown") },
            ]}
          />
        </View>

        {displayMode === "structured" && totalItems > 0 ? (
          <SearchField
            value={filterText}
            onChangeText={setFilterText}
            placeholder={t("panel.filterPlaceholder")}
            size="sm"
            fullWidth
            clearOnEscape
          />
        ) : null}
      </View>

      {displayMode === "structured" ? (
        totalItems === 0 ? (
          <EmptyState
            icon="Brain"
            title={t("panel.emptyTitle")}
            description={t("panel.emptyDescription")}
            action={
              <Button
                variant="secondary"
                size="sm"
                icon="Plus"
                onPress={() => setPinOpen(true)}
              >
                {t("panel.pinNoteButton")}
              </Button>
            }
          />
        ) : hasFilter && filteredReflections.length === 0 && filteredObservations.length === 0 ? (
          <EmptyState
            icon="Search"
            title={t("panel.filterEmptyTitle")}
            description={t("panel.filterEmptyDescription")}
            action={
              <Button variant="ghost" size="sm" onPress={() => setFilterText("")}>
                {t("panel.clearFilter")}
              </Button>
            }
          />
        ) : (
          <View style={{ gap: spacing[4] }}>
            {filteredReflections.length > 0 ? (
              <View style={{ gap: spacing[2] }}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: fontSize.xs,
                    fontWeight: "600",
                  }}
                >
                  {t("panel.reflectionsHeading", { count: filteredReflections.length })}
                </Text>
                {filteredReflections.map((ref) => (
                  <Card key={ref.id} style={{ gap: spacing[1] }}>
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: fontSize.ui,
                        lineHeight: 20,
                      }}
                    >
                      {ref.content}
                    </Text>
                  </Card>
                ))}
              </View>
            ) : null}

            {filteredObservations.length > 0 ? (
              <View style={{ gap: spacing[2] }}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: fontSize.xs,
                    fontWeight: "600",
                  }}
                >
                  {t("panel.observationsHeading", { count: filteredObservations.length })}
                </Text>
                {filteredObservations.map((obs) => (
                  <Card key={obs.id} style={{ gap: spacing[2] }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: spacing[2],
                      }}
                    >
                      <Text style={{ color: colors.foregroundSubtle, fontSize: fontSize.xs }}>
                        {obs.timestamp}
                      </Text>
                      <Badge
                        label={t(`relevance.${obs.relevance}`)}
                        tone={relevanceTone(obs.relevance)}
                        size="xs"
                      />
                    </View>
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: fontSize.ui,
                        lineHeight: 20,
                      }}
                    >
                      {obs.content}
                    </Text>
                  </Card>
                ))}
              </View>
            ) : null}
          </View>
        )
      ) : view?.renderedText ? (
        <Card>
          <Markdown>{view.renderedText}</Markdown>
        </Card>
      ) : (
        <EmptyState
          icon="FileText"
          title={t("panel.emptyTitle")}
          description={t("panel.renderedEmpty")}
        />
      )}
    </ScrollView>
  );
}
