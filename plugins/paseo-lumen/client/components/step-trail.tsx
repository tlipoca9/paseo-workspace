import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
  isGeminiActor,
} from "../mascot-assets";
import { splitTrailingEllipsis } from "../persona-copy";
import { holdRowBeforeExpand } from "../scroll-anchor";
import {
  buildStepTrailPresentation,
  formatStepTrailDuration,
  isActiveStatus,
  type StepTrailEntrySummary,
} from "../model";
import type { LumenTokens } from "../theme";
import { AnimatedEllipsis } from "./animated-ellipsis";
import { useLumenAnimationActive } from "./use-lumen-animation-active";

const isWeb = Platform.OS === "web";

export interface StepTrailCardProps {
  entries: readonly StepTrailEntrySummary[];
  actor: string;
  isTail: boolean;
  agentRunning: boolean;
  seed: string;
  tokens: LumenTokens;
  /** Earliest entry timestamp (ms) for live ticking total elapsed while active. */
  startedAtMs?: number;
  /** Settled total elapsed duration (ms) across the trail. */
  totalDurationMs?: number;
  /** Number of unique modified files in this trail; enables the Steps | Files view switch. */
  fileCount?: number;
  renderEntry: (index: number) => React.ReactNode;
  renderFilesView?: () => React.ReactNode;
}

const MascotBadge = memo(function MascotBadge({
  mode,
  isActive,
  animating,
  tokens,
}: {
  mode: "gemini-active" | "gemini-idle" | "default";
  isActive: boolean;
  animating: boolean;
  tokens: LumenTokens;
}) {
  if (isWeb && mode === "gemini-active") {
    return (
      <span
        className="lumen-mascot-active"
        data-lumen-animating={animating ? "true" : "false"}
        aria-hidden="true"
      >
        <span
          className="lumen-mascot-layer lumen-mascot-f1"
          style={{ backgroundImage: `url("${GEMINI_BLINK_OPEN_URI}")` }}
        />
        <span
          className="lumen-mascot-layer lumen-mascot-f2"
          style={{ backgroundImage: `url("${GEMINI_BLINK_HALF_URI}")` }}
        />
        <span
          className="lumen-mascot-layer lumen-mascot-f3"
          style={{ backgroundImage: `url("${GEMINI_BLINK_CLOSED_URI}")` }}
        />
      </span>
    );
  }
  if (isWeb && mode === "gemini-idle") {
    return (
      <span className="lumen-mascot-idle" aria-hidden="true">
        <span
          className="lumen-mascot-star"
          style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }}
        />
      </span>
    );
  }
  return (
    <View
      style={{
        width: 22,
        height: 22,
        borderRadius: 6,
        backgroundColor: tokens.surface2,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          fontSize: 11,
          fontWeight: "600",
          fontFamily: tokens.fontMono,
          color: isActive ? tokens.accent : tokens.foregroundMuted,
        }}
      >
        ✦
      </Text>
    </View>
  );
});

const TrailNode = memo(function TrailNode({
  kind,
  active,
  animating,
  failed,
  isGemini,
  tokens,
}: {
  kind: "lumen-tool-call" | "lumen-reasoning";
  active: boolean;
  animating: boolean;
  failed: boolean;
  isGemini: boolean;
  tokens: LumenTokens;
}) {
  const starColor = isGemini ? tokens.starLavender : tokens.accent;

  if (active) {
    if (isWeb) {
      return (
        <span
          className="lumen-node-active"
          data-lumen-animating={animating ? "true" : "false"}
          style={{
            border: `1.5px solid ${starColor}`,
            backgroundColor: tokens.surface1,
            boxShadow: isGemini
              ? "0 0 0 3px rgba(174, 142, 255, 0.22), 0 0 8px rgba(137, 180, 255, 0.35)"
              : `0 0 0 3px ${tokens.accentBg}`,
          }}
        >
          <span
            style={{
              width: 4.5,
              height: 4.5,
              borderRadius: 999,
              backgroundColor: isGemini ? tokens.starBlue : tokens.accent,
            }}
          />
        </span>
      );
    }
    return (
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 999,
          borderWidth: 1.5,
          borderColor: starColor,
          backgroundColor: tokens.surface1,
        }}
      />
    );
  }

  // Intermediate failed steps stay calm and neutral on the rail (no red alarm noise)
  if (failed) {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 999,
          backgroundColor: tokens.surface2,
          borderWidth: 1,
          borderColor: tokens.borderSubtle,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 4.5,
            height: 4.5,
            borderRadius: 999,
            backgroundColor: tokens.foregroundSubtle,
          }}
        />
      </View>
    );
  }

  // Reasoning node echoes Gemini-chan's 4-point star emblem
  if (kind === "lumen-reasoning") {
    return (
      <View
        style={{
          width: 15,
          height: 15,
          borderRadius: 999,
          backgroundColor: isGemini ? "rgba(174, 142, 255, 0.14)" : tokens.accentBg,
          borderWidth: 1,
          borderColor: isGemini ? "rgba(174, 142, 255, 0.38)" : tokens.accentBorder,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            fontSize: 8.5,
            lineHeight: 10,
            color: starColor,
          }}
        >
          ✦
        </Text>
      </View>
    );
  }

  // Completed tool step: calm starlight-tinted node with crisp minimal check
  return (
    <View
      style={{
        width: 14,
        height: 14,
        borderRadius: 999,
        backgroundColor: isGemini ? "rgba(137, 180, 255, 0.13)" : tokens.successBg,
        borderWidth: 1,
        borderColor: isGemini ? "rgba(174, 142, 255, 0.36)" : tokens.borderSubtle,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          fontSize: 8.5,
          fontWeight: "700",
          lineHeight: 10,
          color: isGemini ? tokens.starBlue : tokens.success,
        }}
      >
        ✓
      </Text>
    </View>
  );
});

export const StepTrailCard = memo(function StepTrailCard({
  entries,
  actor,
  isTail,
  agentRunning,
  seed,
  tokens,
  totalDurationMs,
  fileCount = 0,
  renderEntry,
  renderFilesView,
}: StepTrailCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [viewMode, setViewMode] = useState<"steps" | "files">("steps");
  const rootRef = useRef<View>(null);
  const canSwitchFiles = fileCount > 0 && entries.length >= 2 && Boolean(renderFilesView);
  const activeView = canSwitchFiles ? viewMode : "steps";

  const isGemini = isGeminiActor(actor);

  const presentation = useMemo(
    () =>
      buildStepTrailPresentation({
        entries,
        actor,
        isTail,
        agentRunning,
        seed,
      }),
    [entries, actor, isTail, agentRunning, seed],
  );
  const shouldAnimate = useLumenAnimationActive(rootRef, presentation.isActive);

  // Duration is secondary metadata: never tick while active (prevents flicker and
  // keeps the right slot dedicated to live running/thinking status).
  const settledDurationLabel = presentation.isActive
    ? undefined
    : formatStepTrailDuration(totalDurationMs);

  const handleToggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) {
        const el = rootRef.current as unknown;
        const htmlEl = typeof HTMLElement !== "undefined" && el instanceof HTMLElement ? el : null;
        holdRowBeforeExpand(htmlEl);
      }
      return next;
    });
  }, []);

  const handleCollapseFromBottom = useCallback(() => {
    setExpanded(false);
    const el = rootRef.current as unknown;
    if (typeof HTMLElement !== "undefined" && el instanceof HTMLElement) {
      el.scrollIntoView?.({ block: "nearest" });
    }
  }, []);

  const headlineParts = useMemo(
    () => splitTrailingEllipsis(presentation.headline),
    [presentation.headline],
  );

  const countLabel = `${presentation.count} ${presentation.unit}`;
  const hoverVars = useMemo(
    () =>
      isWeb
        ? ({
            "--lumen-hover": tokens.surface2,
            "--lumen-hover-border": isGemini ? tokens.geminiBorderHover : tokens.borderHover,
          } as Record<string, string>)
        : undefined,
    [tokens.surface2, tokens.geminiBorderHover, tokens.borderHover, isGemini],
  );

  const headlineStyle = useMemo(
    () => ({
      fontSize: 13,
      lineHeight: 18,
      fontWeight: "600" as const,
      fontFamily: tokens.fontUi,
      color: tokens.foreground,
      flexShrink: 1,
    }),
    [tokens.fontUi, tokens.foreground],
  );

  const shellBorder = presentation.isActive
    ? isGemini
      ? tokens.geminiBorder
      : tokens.accentBorder
    : isGemini && expanded
      ? tokens.geminiBorder
      : tokens.borderSubtle;

  const summaryBg = presentation.isActive
    ? isGemini
      ? tokens.geminiSurface
      : tokens.accentBg
    : tokens.surface1;

  const railBgStyle = useMemo(
    () =>
      isWeb && isGemini
        ? ({ backgroundImage: tokens.geminiRail } as object)
        : ({ backgroundColor: tokens.border } as object),
    [isGemini, tokens.geminiRail, tokens.border],
  );

  return (
    <View
      ref={rootRef}
      style={{ marginVertical: 5 }}
      testID="lumen-step-trail"
      {...(isWeb
        ? ({
            className: "lumen-contain",
            dataSet: { lumenAnimating: shouldAnimate ? "true" : "false" },
          } as object)
        : {})}
    >
      {/* Summary Header Card */}
      <Pressable
        onPress={handleToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${presentation.headline} · ${countLabel}`}
        testID="lumen-step-trail-summary"
        style={[
          {
            borderWidth: 1,
            borderColor: shellBorder,
            borderRadius: 11,
            borderBottomLeftRadius: expanded ? 0 : 11,
            borderBottomRightRadius: expanded ? 0 : 11,
            backgroundColor: summaryBg,
            paddingVertical: 10,
            paddingHorizontal: 14,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            overflow: "hidden",
          },
          hoverVars as object,
        ]}
        {...(isWeb
          ? ({
              className: "lumen-summary",
              dataSet: {
                active: presentation.isActive ? "true" : "false",
                expanded: expanded ? "true" : "false",
              },
            } as object)
          : {})}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
          <MascotBadge
            mode={presentation.mascotMode}
            isActive={presentation.isActive}
            animating={shouldAnimate}
            tokens={tokens}
          />
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", minWidth: 0 }}>
              <Text style={headlineStyle}>{headlineParts.base}</Text>
              {headlineParts.hasEllipsis ? (
                <AnimatedEllipsis style={headlineStyle} active={shouldAnimate} />
              ) : null}
            </View>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: 11.5,
                  lineHeight: 16,
                  fontWeight: "500",
                  fontFamily: tokens.fontUi,
                  color: tokens.foregroundMuted,
                  flexShrink: 0,
                }}
              >
                {countLabel}
              </Text>
              {settledDurationLabel ? (
                <Text
                  style={{
                    fontSize: 11.5,
                    lineHeight: 16,
                    fontWeight: "400",
                    fontFamily: tokens.fontUi,
                    fontVariant: ["tabular-nums"],
                    color: tokens.foregroundSubtle,
                    flexShrink: 0,
                  }}
                >
                  · {settledDurationLabel}
                </Text>
              ) : null}
            </View>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
          {presentation.statuses.map((st) => {
            const isMuted = st.kind === "canceled";
            const isAnimated = st.kind === "running" || st.kind === "thinking";
            const badgeColor = isMuted
              ? tokens.foregroundMuted
              : isGemini
                ? tokens.starLavender
                : tokens.accent;
            const label = st.kind === "thinking" ? "thinking" : `${st.count} ${st.kind}`;
            return (
              <View
                key={st.kind}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                {isWeb && isAnimated ? (
                  <span
                    className="lumen-dot-pulse"
                    data-lumen-animating={shouldAnimate ? "true" : "false"}
                    style={{ backgroundColor: badgeColor }}
                  />
                ) : null}
                <Text
                  style={{
                    fontSize: 11,
                    lineHeight: 16,
                    fontWeight: "600",
                    fontFamily: tokens.fontUi,
                    color: badgeColor,
                  }}
                >
                  {label}
                </Text>
              </View>
            );
          })}
          {isWeb ? (
            <span
              className="lumen-chevron"
              data-open={expanded ? "true" : "false"}
              style={{ color: tokens.foregroundMuted }}
              aria-hidden="true"
            />
          ) : (
            <Text style={{ color: tokens.foregroundMuted, fontSize: 11 }}>
              {expanded ? "▴" : "▾"}
            </Text>
          )}
        </View>
      </Pressable>

      {/* Lazy-mounted StepTrail Expanded Body — ZERO children mounted while collapsed */}
      {expanded ? (
        <View>
          <View
            style={{
              borderLeftWidth: 1,
              borderRightWidth: 1,
              borderColor: shellBorder,
              backgroundColor: tokens.surfaceBody,
              paddingTop: canSwitchFiles ? 8 : 10,
              paddingBottom: 10,
              paddingRight: 12,
              paddingLeft: activeView === "files" ? 12 : 8,
              gap: 7,
            }}
          >
            {canSwitchFiles ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingLeft: activeView === "files" ? 0 : 4,
                  paddingBottom: 2,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    padding: 2,
                    borderRadius: 8,
                    backgroundColor: tokens.surfaceRaised,
                    borderWidth: 1,
                    borderColor: tokens.borderSubtle,
                    gap: 2,
                  }}
                >
                  {(
                    [
                      { id: "steps" as const, label: `Steps (${entries.length})` },
                      { id: "files" as const, label: `Files (${fileCount})` },
                    ] as const
                  ).map((tab) => {
                    const selected = activeView === tab.id;
                    return (
                      <Pressable
                        key={tab.id}
                        onPress={() => setViewMode(tab.id)}
                        accessibilityRole="tab"
                        accessibilityState={{ selected }}
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 3,
                          borderRadius: 6,
                          backgroundColor: selected
                            ? isGemini
                              ? tokens.geminiSurface
                              : tokens.accentBg
                            : "transparent",
                          borderWidth: selected ? 1 : 0,
                          borderColor: selected
                            ? isGemini
                              ? tokens.geminiBorder
                              : tokens.accentBorder
                            : "transparent",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: selected ? "600" : "500",
                            fontFamily: tokens.fontUi,
                            color: selected ? tokens.foreground : tokens.foregroundMuted,
                          }}
                        >
                          {tab.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {activeView === "files" && renderFilesView
              ? renderFilesView()
              : entries.map((entry, idx) => {
              const isSingle = entries.length === 1;
              const isFirst = idx === 0;
              const isLast = idx === entries.length - 1;
              const active = agentRunning && isActiveStatus(entry.status);
              const failed = entry.status === "failed";

              return (
                <View
                  key={entry.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "stretch",
                    gap: 6,
                  }}
                >
                  <View
                    style={{
                      width: 22,
                      alignItems: "center",
                      position: "relative",
                      flexShrink: 0,
                    }}
                  >
                    {!isSingle && !isFirst ? (
                      <View
                        style={[
                          {
                            position: "absolute",
                            top: -7,
                            height: 17,
                            width: 1.5,
                            borderRadius: 1,
                            opacity: 0.9,
                          },
                          railBgStyle,
                        ]}
                      />
                    ) : null}
                    {!isSingle && !isLast ? (
                      <View
                        style={[
                          {
                            position: "absolute",
                            top: 28,
                            bottom: -7,
                            width: 1.5,
                            borderRadius: 1,
                            opacity: 0.9,
                          },
                          railBgStyle,
                        ]}
                      />
                    ) : null}
                    <View
                      style={{
                        marginTop: 11,
                        width: 16,
                        height: 16,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <TrailNode
                        kind={entry.kind}
                        active={active}
                        animating={shouldAnimate}
                        failed={failed}
                        isGemini={isGemini}
                        tokens={tokens}
                      />
                    </View>
                  </View>

                  <View style={{ flex: 1, minWidth: 0 }}>{renderEntry(idx)}</View>
                </View>
              );
            })}
          </View>

          <Pressable
            onPress={handleCollapseFromBottom}
            accessibilityRole="button"
            style={[
              {
                minHeight: 30,
                paddingVertical: 6,
                paddingHorizontal: 12,
                borderWidth: 1,
                borderColor: shellBorder,
                borderTopColor: tokens.borderSubtle,
                borderTopLeftRadius: 0,
                borderTopRightRadius: 0,
                borderBottomLeftRadius: 11,
                borderBottomRightRadius: 11,
                backgroundColor: tokens.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
              },
              hoverVars as object,
            ]}
            {...(isWeb ? ({ className: "lumen-collapse" } as object) : {})}
          >
            {isWeb ? (
              <span
                className="lumen-chevron"
                data-open="true"
                style={{ color: tokens.foregroundSubtle }}
                aria-hidden="true"
              />
            ) : (
              <Text style={{ color: tokens.foregroundSubtle, fontSize: 11 }}>▴</Text>
            )}
            <Text
              style={{
                fontSize: 11,
                fontWeight: "500",
                fontFamily: tokens.fontUi,
                color: tokens.foregroundMuted,
              }}
            >
              Collapse {countLabel}
              {settledDurationLabel ? ` · ${settledDurationLabel}` : ""}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});
