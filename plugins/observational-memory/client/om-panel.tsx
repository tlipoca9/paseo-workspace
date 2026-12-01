import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useRpc,
  useSettings,
  useSubscription,
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { copyText, Loading, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTokenCount,
  observationalMemorySettingsDefinition,
  omGetStatusRpc,
  omGetViewRpc,
  omSubscribeAgent,
  omTriggerActionRpc,
  type OmAgentStatusSnapshot,
  type OmMemoryView,
  type OmRelevance,
} from "../shared/om-contracts.ts";
import { formatActionToast, useOmTranslation } from "./i18n.ts";

function ProgressBar({
  label,
  current,
  max,
  suffix,
  colors,
}: {
  label: string;
  current: number;
  max: number;
  suffix?: string;
  colors: PluginTheme["colors"];
}) {
  const ratio = max > 0 ? Math.min(1, current / max) : 0;
  const barColor =
    ratio >= 0.9
      ? colors.statusDanger
      : ratio >= 0.7
        ? colors.statusWarning
        : colors.accent;

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
        <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "600" }}>
          {formatTokenCount(current)} / {formatTokenCount(max)}
          {suffix ? ` (${suffix})` : ""}
        </Text>
      </View>
      <View
        style={{
          height: 6,
          borderRadius: 999,
          backgroundColor: colors.surface2,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            height: 6,
            width: `${Math.round(ratio * 100)}%`,
            borderRadius: 999,
            backgroundColor: barColor,
          }}
        />
      </View>
    </View>
  );
}

function relevanceColor(relevance: OmRelevance, colors: PluginTheme["colors"]): string {
  switch (relevance) {
    case "critical":
      return colors.statusDanger;
    case "high":
      return colors.statusWarning;
    case "medium":
      return colors.accent;
    case "low":
      return colors.foregroundMuted;
  }
}

export function OmAgentPanel({ params, theme }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const { colors } = theme;
  const toast = useToast();
  const settings = useSettings(observationalMemorySettingsDefinition);
  const { t } = useOmTranslation(
    settings.status === "ready" ? settings.values.uiLanguage : "auto",
  );
  const fetchStatus = useRpc(omGetStatusRpc);
  const fetchView = useRpc(omGetViewRpc);
  const triggerAction = useRpc(omTriggerActionRpc);

  const [status, setStatus] = useState<OmAgentStatusSnapshot | null>(null);
  const [viewMode, setViewMode] = useState<"visible" | "full">("full");
  const [displayMode, setDisplayMode] = useState<"structured" | "markdown">("structured");
  const [view, setView] = useState<OmMemoryView | null>(null);
  const [filterText, setFilterText] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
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
    async (action: "observe" | "reflect" | "rollover" | "reset") => {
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

  const filteredObservations = useMemo(() => {
    if (!view) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return view.observations;
    return view.observations.filter(
      (obs) =>
        obs.content.toLowerCase().includes(q) ||
        obs.id.includes(q) ||
        obs.relevance.includes(q),
    );
  }, [view, filterText]);

  const filteredReflections = useMemo(() => {
    if (!view) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return view.reflections;
    return view.reflections.filter(
      (ref) => ref.content.toLowerCase().includes(q) || ref.id.includes(q),
    );
  }, [view, filterText]);

  if (!status) {
    return <Loading />;
  }

  const stateLabel = status.enabled
    ? status.passive
      ? t("panel.statePassive")
      : t("panel.stateActive")
    : t("panel.stateDisabled");
  const activityLabel = t(`activity.${status.activity}`);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 14 }}
    >
      {/* Header summary */}
      <View
        style={{
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 12,
          padding: 14,
          backgroundColor: colors.surface1,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <View style={{ gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
              {t("panel.title")}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {status.provider ?? t("panel.unknownProvider")}
              {status.model ? ` / ${status.model}` : ""} · {stateLabel} · {activityLabel}
            </Text>
          </View>
          <View
            style={{
              borderRadius: 999,
              paddingHorizontal: 10,
              paddingVertical: 4,
              backgroundColor: status.activity === "idle" ? colors.surface2 : colors.accent,
            }}
          >
            <Text
              style={{
                color: status.activity === "idle" ? colors.foreground : colors.accentForeground,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {status.activity === "idle"
                ? t("panel.foldsBadge", { count: status.foldCount })
                : activityLabel}
            </Text>
          </View>
        </View>

        {/* Stat pills */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {[
            { label: t("panel.statActiveObs"), value: String(status.activeObservations) },
            { label: t("panel.statReflections"), value: String(status.recordedReflections) },
            { label: t("panel.statDropped"), value: String(status.droppedObservations) },
            {
              label: t("panel.statDrift"),
              value: t("panel.statDriftValue", {
                obs: status.unfoldedObservations,
                ref: status.unfoldedReflections,
                drops: status.unfoldedDrops,
              }),
            },
            {
              label: t("panel.statBridge"),
              value: status.bridgeActive ? t("panel.bridgeReady") : t("panel.bridgeOff"),
            },
          ].map((stat) => (
            <View
              key={stat.label}
              style={{
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>{stat.label}</Text>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
                {stat.value}
              </Text>
            </View>
          ))}
        </View>

        {/* Progress bars */}
        <View style={{ gap: 8 }}>
          <ProgressBar
            label={t("panel.clockObserver")}
            current={status.unobservedTokens}
            max={status.observeAfterTokens}
            colors={colors}
          />
          <ProgressBar
            label={t("panel.clockReflector")}
            current={status.unreflectedTokens}
            max={status.reflectAfterTokens}
            colors={colors}
          />
          <ProgressBar
            label={t("panel.clockRollover")}
            current={status.contextTokens}
            max={status.compactAfterTokens}
            suffix={t(`contextSource.${status.contextSource}`)}
            colors={colors}
          />
          <ProgressBar
            label={t("panel.clockPool")}
            current={status.poolTokens}
            max={status.poolMaxTokens}
            suffix={t("panel.clockPoolTarget", {
              target: formatTokenCount(status.poolTargetTokens),
            })}
            colors={colors}
          />
        </View>

        {/* Resolved worker routing */}
        {status.observerRoute ? (
          <View
            style={{
              borderRadius: 8,
              padding: 10,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              gap: 3,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {t("panel.workerObserver")}
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                {status.observerRoute.target}
              </Text>{" "}
              ({t(`routeSource.${status.observerRoute.source}`)})
            </Text>
            {status.reflectorRoute ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                {t("panel.workerReflector")}
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                  {status.reflectorRoute.target}
                </Text>{" "}
                ({t(`routeSource.${status.reflectorRoute.source}`)})
              </Text>
            ) : null}
          </View>
        ) : null}

        {status.lastError ? (
          <View
            style={{
              borderRadius: 8,
              padding: 8,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              backgroundColor: colors.surface0,
            }}
          >
            <Text style={{ color: colors.statusDanger, fontSize: 11 }}>{status.lastError}</Text>
          </View>
        ) : null}

        {/* Action buttons */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {(
            [
              { id: "observe", label: t("panel.actionObserve") },
              { id: "reflect", label: t("panel.actionReflect") },
              { id: "rollover", label: t("panel.actionRollover") },
              { id: "reset", label: t("panel.actionReset") },
            ] as const
          ).map((btn) => {
            const isDanger = btn.id === "reset";
            const disabled = busyAction !== null || status.activity !== "idle";
            return (
              <Pressable
                key={btn.id}
                disabled={disabled}
                onPress={() => void runAction(btn.id)}
                style={{
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: isDanger ? colors.statusDanger : colors.border,
                  backgroundColor: isDanger ? colors.surface0 : colors.surface2,
                  paddingHorizontal: 11,
                  paddingVertical: 7,
                  opacity: disabled ? 0.5 : 1,
                }}
              >
                <Text
                  style={{
                    color: isDanger ? colors.statusDanger : colors.foreground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {busyAction === btn.id ? t("panel.actionWorking") : btn.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Memory viewer controls */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", gap: 6 }}>
          {(["full", "visible"] as const).map((mode) => (
            <Pressable
              key={mode}
              onPress={() => setViewMode(mode)}
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: viewMode === mode ? colors.accent : colors.border,
                backgroundColor: viewMode === mode ? colors.accent : colors.surface1,
                paddingHorizontal: 10,
                paddingVertical: 5,
              }}
            >
              <Text
                style={{
                  color: viewMode === mode ? colors.accentForeground : colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {mode === "full" ? t("panel.modeFull") : t("panel.modeVisible")}
              </Text>
            </Pressable>
          ))}
          {(["structured", "markdown"] as const).map((mode) => (
            <Pressable
              key={mode}
              onPress={() => setDisplayMode(mode)}
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: displayMode === mode ? colors.accent : colors.border,
                backgroundColor: displayMode === mode ? colors.accent : colors.surface1,
                paddingHorizontal: 10,
                paddingVertical: 5,
              }}
            >
              <Text
                style={{
                  color: displayMode === mode ? colors.accentForeground : colors.foreground,
                  fontSize: 12,
                }}
              >
                {mode === "structured" ? t("panel.displayCards") : t("panel.displayMarkdown")}
              </Text>
            </Pressable>
          ))}
        </View>

        <Pressable
          onPress={() => {
            if (!view?.renderedText) return;
            void copyText(view.renderedText)
              .then(() => toast.show(t("panel.copySuccess"), { variant: "success" }))
              .catch(() => toast.error(t("panel.copyError")));
          }}
          disabled={!view?.renderedText}
          style={{
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            paddingHorizontal: 10,
            paddingVertical: 5,
            opacity: view?.renderedText ? 1 : 0.4,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 12 }}>{t("panel.copySummary")}</Text>
        </Pressable>
      </View>

      {displayMode === "structured" ? (
        <>
          <TextInput
            value={filterText}
            onChangeText={setFilterText}
            placeholder={t("panel.filterPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            style={{
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              color: colors.foreground,
              backgroundColor: colors.surface1,
              fontSize: 12,
            }}
          />

          <View style={{ gap: 8 }}>
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
              {t("panel.reflectionsHeading", { count: filteredReflections.length })}
            </Text>
            {filteredReflections.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("panel.reflectionsEmpty")}
              </Text>
            ) : (
              filteredReflections.map((ref) => (
                <View
                  key={ref.id}
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: colors.surface1,
                    gap: 4,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>
                    {t("panel.reflectionMeta", {
                      id: ref.id,
                      supports: ref.supportingObservationIds.length,
                      tokens: ref.tokenCount,
                    })}
                  </Text>
                  <Text style={{ color: colors.foreground, fontSize: 12 }}>{ref.content}</Text>
                </View>
              ))
            )}
          </View>

          <View style={{ gap: 8 }}>
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
              {t("panel.observationsHeading", { count: filteredObservations.length })}
            </Text>
            {filteredObservations.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {t("panel.observationsEmpty")}
              </Text>
            ) : (
              filteredObservations.map((obs) => (
                <View
                  key={obs.id}
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: colors.surface1,
                    gap: 4,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      gap: 6,
                      alignItems: "center",
                      flexWrap: "wrap",
                    }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>
                      [{obs.id}] {obs.timestamp}
                    </Text>
                    <Text
                      style={{
                        color: relevanceColor(obs.relevance, colors),
                        fontSize: 10,
                        fontWeight: "700",
                      }}
                    >
                      [{t(`relevance.${obs.relevance}`)}]
                    </Text>
                    <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>
                      {t("panel.observationMeta", {
                        coverage: t(`coverage.${obs.coverage}`),
                        sources: obs.sourceEntryIds.length,
                      })}
                    </Text>
                  </View>
                  <Text style={{ color: colors.foreground, fontSize: 12 }}>{obs.content}</Text>
                </View>
              ))
            )}
          </View>
        </>
      ) : (
        <View
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 10,
            padding: 12,
            backgroundColor: colors.surface1,
          }}
        >
          {view?.renderedText ? (
            <Markdown>{view.renderedText}</Markdown>
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("panel.renderedEmpty")}
            </Text>
          )}
        </View>
      )}
    </ScrollView>
  );
}

export function OmPopoverContent(
  props: PluginButtonContentProps & { onOpenPanel: (workspaceId: string, agentId: string) => void },
) {
  const { colors } = props.theme;
  const toast = useToast();
  const settings = useSettings(observationalMemorySettingsDefinition);
  const { t } = useOmTranslation(
    settings.status === "ready" ? settings.values.uiLanguage : "auto",
  );
  const fetchStatus = useRpc(omGetStatusRpc);
  const triggerAction = useRpc(omTriggerActionRpc);
  const [status, setStatus] = useState<OmAgentStatusSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const lastSeenActionSeqRef = useRef<number | null>(null);

  const agentId = props.context === "agent" ? props.agentId : "";

  useEffect(() => {
    lastSeenActionSeqRef.current = null;
  }, [agentId]);

  useSubscription(omSubscribeAgent, { agentId }, (next) => {
    setStatus(next);
  });

  useEffect(() => {
    if (!agentId) return;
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

  if (props.context !== "agent") return null;

  const actionsDisabled = busy !== null || (status !== null && status.activity !== "idle");

  const runQuick = async (action: "observe" | "reflect" | "rollover") => {
    setBusy(action);
    try {
      const res = await triggerAction({ agentId: props.agentId, action });
      setStatus((prev) => {
        if (!prev || !res.pending) return res.status;
        const prevSeq = prev.lastActionResult?.seq ?? 0;
        const nextSeq = res.status.lastActionResult?.seq ?? 0;
        return nextSeq < prevSeq ? prev : res.status;
      });
      toast.show(formatActionToast(t, res), {
        variant: res.pending ? "info" : res.ok ? "success" : "warning",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={{ width: 320, padding: 14, gap: 10, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
          {t("popover.title")}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {status ? t(`activity.${status.activity}`) : t("activity.loading")}
        </Text>
      </View>

      {status ? (
        <>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {t("popover.summaryLine", {
              obs: status.activeObservations,
              ref: status.recordedReflections,
              drops: status.droppedObservations,
              folds: status.foldCount,
            })}
          </Text>
          <ProgressBar
            label={t("popover.clockObserver")}
            current={status.unobservedTokens}
            max={status.observeAfterTokens}
            colors={colors}
          />
          <ProgressBar
            label={t("popover.clockRollover")}
            current={status.contextTokens}
            max={status.compactAfterTokens}
            suffix={t(`contextSource.${status.contextSource}`)}
            colors={colors}
          />
          {status.observerRoute ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {t("popover.workerLine", { target: status.observerRoute.target })}
            </Text>
          ) : null}
          {status.lastError ? (
            <Text style={{ color: colors.statusDanger, fontSize: 11 }} numberOfLines={2}>
              {status.lastError}
            </Text>
          ) : null}
        </>
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("popover.loading")}</Text>
      )}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Pressable
          disabled={actionsDisabled}
          onPress={() => void runQuick("observe")}
          style={{
            borderRadius: 6,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            paddingHorizontal: 8,
            paddingVertical: 5,
            opacity: actionsDisabled ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 11 }}>
            {busy === "observe" ? "…" : t("popover.btnObserve")}
          </Text>
        </Pressable>
        <Pressable
          disabled={actionsDisabled}
          onPress={() => void runQuick("reflect")}
          style={{
            borderRadius: 6,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            paddingHorizontal: 8,
            paddingVertical: 5,
            opacity: actionsDisabled ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 11 }}>
            {busy === "reflect" ? "…" : t("popover.btnReflect")}
          </Text>
        </Pressable>
        <Pressable
          disabled={actionsDisabled}
          onPress={() => void runQuick("rollover")}
          style={{
            borderRadius: 6,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            paddingHorizontal: 8,
            paddingVertical: 5,
            opacity: actionsDisabled ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 11 }}>
            {busy === "rollover" ? "…" : t("popover.btnRollover")}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            props.close();
            props.onOpenPanel(props.workspaceId, props.agentId);
          }}
          style={{
            borderRadius: 6,
            backgroundColor: colors.accent,
            paddingHorizontal: 9,
            paddingVertical: 5,
          }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: 11, fontWeight: "600" }}>
            {t("popover.btnOpenPanel")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
