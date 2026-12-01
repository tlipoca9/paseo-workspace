import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { copyText } from "@getpaseo/plugin/client/react-native";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
  isGeminiActor,
} from "../mascot-assets";
import { pickPersonaActionLine, splitTrailingEllipsis } from "../persona-copy";
import { holdRowBeforeExpand } from "../scroll-anchor";
import { extractReasoningPreview } from "../model";
import type { LumenTokens } from "../theme";
import { AnimatedEllipsis } from "./animated-ellipsis";
import { useLumenAnimationActive } from "./use-lumen-animation-active";

const isWeb = Platform.OS === "web";

const INLINE_RE = /(\*\*[^*]+\*\*|`[^`]+`)/g;

/** Lightweight inline bold + inline code formatter for reasoning paragraphs. */
function renderThoughtInline(text: string, tokens: LumenTokens): React.ReactNode {
  INLINE_RE.lastIndex = 0;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      parts.push(text.slice(cursor, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <Text
          key={idx}
          selectable
          style={{ fontWeight: "600", color: tokens.foreground }}
        >
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <Text
          key={idx}
          selectable
          style={{
            fontFamily: tokens.fontMono,
            fontSize: 11.5,
            color: tokens.starBlue,
            backgroundColor: tokens.surfaceRaised,
          }}
        >
          {` ${token.slice(1, -1)} `}
        </Text>,
      );
    }
    cursor = match.index + token.length;
    idx += 1;
  }

  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.length > 0 ? parts : text;
}

interface ReasoningCardProps {
  text: string;
  streaming: boolean;
  actor: string;
  tokens: LumenTokens;
  /** True only when rendered standalone outside a StepTrailCard. */
  standalone?: boolean;
  /** Whether the owning agent is actively running (completed history never animates). */
  agentRunning?: boolean;
}

export const ReasoningCard = memo(function ReasoningCard({
  text,
  streaming,
  actor,
  tokens,
  standalone = false,
  agentRunning = true,
}: ReasoningCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<View>(null);

  const isStreaming = streaming && agentRunning;
  const shouldAnimate = useLumenAnimationActive(rootRef, isStreaming);
  const isGemini = isGeminiActor(actor);
  const { excerpt, paragraphs } = useMemo(() => extractReasoningPreview(text), [text]);

  const toggleExpanded = useCallback(() => {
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

  const handleCopy = useCallback(() => {
    void copyText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {});
  }, [text]);

  const activeHeadline = useMemo(() => {
    if (!isStreaming) return null;
    return splitTrailingEllipsis(pickPersonaActionLine(actor, "thinking", `${paragraphs.length}`));
  }, [isStreaming, actor, paragraphs.length]);

  const hoverVars = useMemo(
    () =>
      isWeb
        ? ({
            "--lumen-hover": isGemini ? tokens.geminiSurface : tokens.surface2,
            "--lumen-hover-border": isGemini ? tokens.geminiBorderHover : tokens.borderHover,
          } as Record<string, string>)
        : undefined,
    [isGemini, tokens.geminiSurface, tokens.surface2, tokens.geminiBorderHover, tokens.borderHover],
  );

  const noteCountLabel =
    paragraphs.length > 1 ? `${paragraphs.length} notes` : paragraphs.length === 1 ? "1 note" : "";

  const accentFg = isGemini ? tokens.starLavender : tokens.accent;
  const cardBg = isGemini ? tokens.thoughtBg : tokens.surface1;
  const cardBorder = isGemini ? tokens.thoughtBorder : tokens.borderSubtle;

  return (
    <View
      ref={rootRef}
      style={{
        borderRadius: 9,
        borderWidth: 1,
        borderColor: isStreaming ? (isGemini ? tokens.geminiBorder : tokens.accentBorder) : cardBorder,
        backgroundColor: cardBg,
        overflow: "hidden",
      }}
      {...(isWeb
        ? ({
            className: "lumen-contain",
            dataSet: { lumenAnimating: shouldAnimate ? "true" : "false" },
          } as object)
        : {})}
    >
      <Pressable
        onPress={toggleExpanded}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={[
          {
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: standalone && isStreaming && isGemini ? 9 : 7,
          },
          hoverVars as object,
        ]}
        {...(isWeb
          ? ({
              className: "lumen-step-card",
              dataSet: { interactive: "true" },
            } as object)
          : {})}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          {standalone && isGemini && isStreaming && isWeb ? (
            <span
              className="lumen-mascot-active"
              data-lumen-animating={shouldAnimate ? "true" : "false"}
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
          ) : isGemini && isWeb ? (
            <span className="lumen-mascot-idle" aria-hidden="true">
              <span
                className="lumen-mascot-star"
                style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }}
              />
            </span>
          ) : (
            <View
              style={{
                width: 22,
                height: 22,
                borderRadius: 6,
                backgroundColor: tokens.accentBg,
                borderWidth: 1,
                borderColor: tokens.accentBorder,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 11, color: accentFg }}>✦</Text>
            </View>
          )}

          {isStreaming && activeHeadline ? (
            <View style={{ flexDirection: "row", alignItems: "baseline", flex: 1, minWidth: 0 }}>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: tokens.foreground,
                  flexShrink: 1,
                }}
              >
                {activeHeadline.base}
              </Text>
              {activeHeadline.hasEllipsis ? (
                <AnimatedEllipsis
                  style={{
                    fontSize: 12.5,
                    fontWeight: "600",
                    fontFamily: tokens.fontUi,
                    color: accentFg,
                  }}
                  active={shouldAnimate}
                />
              ) : null}
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: accentFg,
                  flexShrink: 0,
                }}
              >
                Thought
              </Text>
              {excerpt ? (
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 12,
                    fontStyle: "italic",
                    fontFamily: tokens.fontUi,
                    color: tokens.foregroundMuted,
                  }}
                >
                  {excerpt}
                </Text>
              ) : null}
            </View>
          )}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 0 }}>
          {isStreaming ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {isWeb ? (
                <span
                  className="lumen-dot-pulse"
                  data-lumen-animating={shouldAnimate ? "true" : "false"}
                  style={{ backgroundColor: accentFg }}
                />
              ) : null}
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: accentFg,
                }}
              >
                thinking
              </Text>
            </View>
          ) : noteCountLabel ? (
            <Text
              style={{
                fontSize: 10.5,
                fontFamily: tokens.fontUi,
                color: tokens.foregroundSubtle,
              }}
            >
              {noteCountLabel}
            </Text>
          ) : null}

          {isWeb ? (
            <span
              className="lumen-chevron"
              data-open={expanded ? "true" : "false"}
              style={{ color: tokens.foregroundSubtle }}
              aria-hidden="true"
            />
          ) : (
            <Text style={{ fontSize: 10.5, color: tokens.foregroundSubtle }}>
              {expanded ? "▴" : "▾"}
            </Text>
          )}
        </View>
      </Pressable>

      {/* Lazy-mounted editorial reasoning body */}
      {expanded ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingTop: 10,
            paddingBottom: 12,
            borderTopWidth: 1,
            borderTopColor: cardBorder,
            backgroundColor: tokens.surfaceBody,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "stretch", gap: 10 }}>
            <View
              style={[
                {
                  width: 2,
                  borderRadius: 999,
                  backgroundColor: accentFg,
                  opacity: 0.6,
                },
                isWeb && isGemini ? ({ backgroundImage: tokens.geminiRail, opacity: 1 } as object) : undefined,
              ]}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 9 }}>
              {paragraphs.length > 0 ? (
                paragraphs.map((para, idx) => (
                  <Text
                    key={idx}
                    selectable
                    style={{
                      fontSize: 12.5,
                      lineHeight: 20,
                      fontFamily: tokens.fontUi,
                      color: tokens.foregroundMuted,
                    }}
                  >
                    {renderThoughtInline(para, tokens)}
                  </Text>
                ))
              ) : (
                <Text
                  selectable
                  style={{
                    fontSize: 12.5,
                    lineHeight: 20,
                    fontFamily: tokens.fontUi,
                    color: tokens.foregroundMuted,
                  }}
                >
                  {text}
                </Text>
              )}
            </View>
          </View>

          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Pressable
              onPress={handleCopy}
              style={[
                { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 5 },
                hoverVars as object,
              ]}
              {...(isWeb ? ({ className: "lumen-copy-btn" } as object) : {})}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "500",
                  fontFamily: tokens.fontUi,
                  color: copied ? tokens.success : tokens.foregroundSubtle,
                }}
              >
                {copied ? "Copied" : "Copy note"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
});
