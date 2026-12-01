import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { copyText } from "@getpaseo/plugin/client/react-native";
import { holdRowBeforeExpand } from "../scroll-anchor";
import {
  formatDuration,
  type NormalizedToolCall,
  type ToolCategory,
} from "../model";
import type { LumenTokens, ToneColors } from "../theme";
import { CodeBlock } from "./code-block";
import { useLumenAnimationActive } from "./use-lumen-animation-active";

const isWeb = Platform.OS === "web";

function toneForCategory(category: ToolCategory, tokens: LumenTokens): ToneColors {
  switch (category) {
    case "read":
      return tokens.tones.read;
    case "edit":
      return tokens.tones.edit;
    case "write":
      return tokens.tones.write;
    case "shell":
      return tokens.tones.shell;
    case "git":
      return tokens.tones.git;
    case "search":
      return tokens.tones.search;
    case "fetch":
      return tokens.tones.fetch;
    case "mcp":
      return tokens.tones.mcp;
    case "task":
      return tokens.tones.task;
    default:
      return tokens.tones.neutral;
  }
}

const CategoryIcon = memo(function CategoryIcon({
  category,
  color,
}: {
  category: ToolCategory;
  color: string;
}) {
  if (!isWeb) {
    const fallback: Record<ToolCategory, string> = {
      read: "R",
      edit: "E",
      write: "W",
      shell: "$",
      git: "G",
      search: "?",
      fetch: "↗",
      mcp: "◈",
      task: "✦",
      worktree: "⎇",
      plan: "≡",
      status: "•",
      other: "◇",
    };
    return (
      <Text style={{ fontSize: 10.5, fontWeight: "700", color }}>{fallback[category]}</Text>
    );
  }

  const common = {
    width: 12,
    height: 12,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: color,
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };

  switch (category) {
    case "shell":
      return (
        <svg {...common}>
          <path d="M3 4.5L6.5 8L3 11.5" />
          <path d="M8.5 11.5H13" />
        </svg>
      );
    case "git":
      return (
        <svg {...common}>
          <circle cx="4.5" cy="4" r="1.6" />
          <circle cx="4.5" cy="12" r="1.6" />
          <circle cx="11.5" cy="6.5" r="1.6" />
          <path d="M4.5 5.6V10.4" />
          <path d="M11.5 8.1C11.5 10 9.8 10.5 6.2 11.4" />
        </svg>
      );
    case "read":
      return (
        <svg {...common}>
          <path d="M3.5 2.5H9.5L12.5 5.5V13.5H3.5V2.5Z" />
          <path d="M9.5 2.5V5.5H12.5" />
          <path d="M5.8 8.5H10.2" />
          <path d="M5.8 10.8H8.8" />
        </svg>
      );
    case "edit":
    case "write":
      return (
        <svg {...common}>
          <path d="M10.8 2.8L13.2 5.2L6.2 12.2L3 13L3.8 9.8L10.8 2.8Z" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="4" />
          <path d="M10.2 10.2L13.2 13.2" />
        </svg>
      );
    case "fetch":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.8 8H13.2" />
          <path d="M8 2.5C9.6 4.1 10.4 6 10.4 8C10.4 10 9.6 11.9 8 13.5C6.4 11.9 5.6 10 5.6 8C5.6 6 6.4 4.1 8 2.5Z" />
        </svg>
      );
    case "mcp":
      return (
        <svg {...common}>
          <path d="M6 3V6.5" />
          <path d="M10 3V6.5" />
          <path d="M4.5 6.5H11.5V8.5C11.5 10.4 10 12 8 12C6 12 4.5 10.4 4.5 8.5V6.5Z" />
          <path d="M8 12V13.8" />
        </svg>
      );
    case "task":
      return (
        <svg {...common}>
          <path d="M8 2.2L9.4 6.6L13.8 8L9.4 9.4L8 13.8L6.6 9.4L2.2 8L6.6 6.6L8 2.2Z" />
        </svg>
      );
    case "worktree":
      return (
        <svg {...common}>
          <path d="M3 4.5H13" />
          <path d="M3 8H10.5" />
          <path d="M3 11.5H8" />
        </svg>
      );
    case "plan":
      return (
        <svg {...common}>
          <path d="M3.5 4.5H12.5" />
          <path d="M3.5 8H12.5" />
          <path d="M3.5 11.5H9" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="4.5" />
          <circle cx="8" cy="8" r="1.2" fill={color} />
        </svg>
      );
  }
});

interface ToolCardProps {
  tool: NormalizedToolCall;
  tokens: LumenTokens;
  geminiStyle?: boolean;
  /** Suppresses red alarm styling for intermediate failures inside a StepTrail. */
  quietFailure?: boolean;
  /** Lighter visual weight for read-only exploration calls inside a StepTrail. */
  subtle?: boolean;
  /** Whether the owning agent is actively running (completed history never animates). */
  agentRunning?: boolean;
  onRevealPath?: (path: string) => void;
  onAskBtw?: (quote: string, mode: "fast" | "inspect") => void;
}

export const ToolCard = memo(function ToolCard({
  tool,
  tokens,
  geminiStyle = false,
  quietFailure = false,
  subtle = false,
  agentRunning = true,
  onRevealPath,
  onAskBtw,
}: ToolCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const rootRef = useRef<View>(null);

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

  const handleCopyCommand = useCallback(() => {
    if (!tool.command) return;
    void copyText(tool.command)
      .then(() => {
        setCopiedCmd(true);
        setTimeout(() => setCopiedCmd(false), 1400);
      })
      .catch(() => {});
  }, [tool.command]);

  const tone = toneForCategory(tool.category, tokens);
  const durationLabel = formatDuration(tool.durationMs);
  const isSlowDuration = typeof tool.durationMs === "number" && tool.durationMs >= 15_000;
  const isRunning = !tool.agentNotification && tool.status === "running" && agentRunning;
  const shouldAnimate = useLumenAnimationActive(rootRef, isRunning);
  const isFailed = tool.status === "failed";
  const isMonoTarget = tool.category === "shell" || tool.category === "git";

  const handleDiagnoseBtw = useCallback(() => {
    if (!onAskBtw) return;
    const parts: string[] = [];
    if (tool.command) parts.push(`Command: ${tool.command}`);
    else parts.push(`${tool.verb} ${tool.target}`);
    if (typeof tool.exitCode === "number" && tool.exitCode !== 0) {
      parts.push(`Exit code: ${tool.exitCode}`);
    }
    if (tool.error) parts.push(`Error:\n${tool.error.slice(0, 1200)}`);
    if (tool.output?.trim()) {
      const tail = tool.output.trim().slice(-1400);
      parts.push(`Output tail:\n${tail}`);
    }
    onAskBtw(parts.join("\n\n"), "inspect");
  }, [onAskBtw, tool.command, tool.error, tool.exitCode, tool.output, tool.target, tool.verb]);

  const hoverVars = useMemo(
    () =>
      isWeb
        ? ({
            "--lumen-hover": tokens.surface2,
            "--lumen-hover-border": geminiStyle ? tokens.geminiBorderHover : tokens.borderHover,
          } as Record<string, string>)
        : undefined,
    [tokens.surface2, tokens.geminiBorderHover, tokens.borderHover, geminiStyle],
  );

  // Standalone subagent notification card (rendered ungrouped outside Activity Group)
  if (tool.agentNotification) {
    const note = tool.agentNotification;
    const badgeFg = note.failed ? tokens.danger : tokens.starLavender;
    const badgeBg = note.failed ? tokens.dangerBg : tokens.geminiSurface;
    return (
      <View
        ref={rootRef}
        style={{
          marginVertical: 4,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: note.failed ? tokens.dangerBorder : tokens.geminiBorder,
          backgroundColor: tokens.surface1,
          overflow: "hidden",
        }}
        {...(isWeb ? ({ className: "lumen-contain" } as object) : {})}
      >
        <Pressable
          disabled={!note.body}
          onPress={note.body ? toggleExpanded : undefined}
          style={[
            {
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingHorizontal: 12,
              paddingVertical: 9,
            },
            hoverVars as object,
          ]}
          {...(isWeb
            ? ({
                className: "lumen-step-card",
                dataSet: { interactive: note.body ? "true" : "false" },
              } as object)
            : {})}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 9, flex: 1, minWidth: 0 }}>
            <View
              style={{
                width: 22,
                height: 22,
                borderRadius: 7,
                backgroundColor: badgeBg,
                borderWidth: 1,
                borderColor: note.failed ? tokens.dangerBorder : tokens.geminiBorder,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <CategoryIcon category="task" color={badgeFg} />
            </View>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 12.5,
                fontWeight: "600",
                fontFamily: tokens.fontUi,
                color: tokens.foreground,
              }}
            >
              {note.title}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: badgeBg,
              }}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: badgeFg,
                }}
              >
                {note.eventLabel}
              </Text>
            </View>
            {note.body && isWeb ? (
              <span
                className="lumen-chevron"
                data-open={expanded ? "true" : "false"}
                style={{ color: tokens.foregroundMuted }}
                aria-hidden="true"
              />
            ) : null}
          </View>
        </Pressable>
        {expanded && note.body ? (
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderTopWidth: 1,
              borderTopColor: tokens.borderSubtle,
              backgroundColor: tokens.surfaceBody,
            }}
          >
            <Text
              selectable
              style={{
                fontSize: 12.5,
                lineHeight: 19,
                fontFamily: tokens.fontUi,
                color: tokens.foregroundMuted,
              }}
            >
              {note.body}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  const loudFailed = isFailed && !quietFailure;
  const cardBorder = loudFailed
    ? tokens.dangerBorder
    : isRunning
      ? geminiStyle
        ? tokens.geminiBorder
        : tokens.accentBorder
      : tokens.borderSubtle;
  const cardSurface = subtle && !isRunning ? tokens.surfaceRaised : tokens.surface1;

  const revealTarget =
    tool.filePath && onRevealPath ? () => onRevealPath(tool.filePath!) : undefined;

  return (
    <View
      ref={rootRef}
      style={{
        borderRadius: 9,
        borderWidth: 1,
        borderColor: cardBorder,
        backgroundColor: cardSurface,
        overflow: "hidden",
      }}
      {...(isWeb
        ? ({
            className: "lumen-contain",
            dataSet: { lumenAnimating: shouldAnimate ? "true" : "false" },
          } as object)
        : {})}
    >
      {/* Compact single-line scannable header */}
      <Pressable
        disabled={!tool.hasExpandableBody}
        onPress={tool.hasExpandableBody ? toggleExpanded : undefined}
        accessibilityRole={tool.hasExpandableBody ? "button" : undefined}
        accessibilityState={tool.hasExpandableBody ? { expanded } : undefined}
        style={[
          {
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: subtle && !isRunning ? 5.5 : 7,
            backgroundColor: isRunning
              ? geminiStyle
                ? tokens.geminiSurface
                : tokens.accentBg
              : cardSurface,
          },
          hoverVars as object,
        ]}
        {...(isWeb
          ? ({
              className: "lumen-step-card",
              dataSet: { interactive: tool.hasExpandableBody ? "true" : "false" },
            } as object)
          : {})}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: subtle && !isRunning ? 20 : 22,
              height: subtle && !isRunning ? 20 : 22,
              borderRadius: 6,
              backgroundColor: subtle && !isRunning ? tokens.surfaceRaised : tone.bg,
              borderWidth: 1,
              borderColor: subtle && !isRunning ? tokens.borderSubtle : tone.border,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              opacity: subtle && !isRunning ? 0.85 : 1,
            }}
          >
            <CategoryIcon category={tool.category} color={tone.fg} />
          </View>

          <Text
            numberOfLines={1}
            style={{
              fontSize: 11.5,
              fontWeight: "500",
              fontFamily: tokens.fontUi,
              color: subtle && !isRunning ? tokens.foregroundSubtle : tokens.foregroundMuted,
              flexShrink: 0,
            }}
          >
            {tool.verb}
          </Text>

          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              fontSize: isMonoTarget ? 12 : subtle && !isRunning ? 12 : 12.5,
              fontWeight: isMonoTarget || (subtle && !isRunning) ? "500" : "600",
              fontFamily: isMonoTarget ? tokens.fontMono : tokens.fontUi,
              color: subtle && !isRunning ? tokens.foregroundMuted : tokens.foreground,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            {tool.target}
          </Text>

          {tool.subpath ? (
            <Text
              numberOfLines={1}
              ellipsizeMode={
                tool.category === "read" || tool.category === "edit" || tool.category === "write"
                  ? "head"
                  : "tail"
              }
              style={{
                fontSize: 11,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundSubtle,
                flexShrink: 2,
                minWidth: 0,
              }}
            >
              {tool.subpath}
            </Text>
          ) : null}

          {tool.lineRangeLabel ? (
            <Text
              style={{
                fontSize: 10.5,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundSubtle,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: tokens.surfaceRaised,
                flexShrink: 0,
              }}
            >
              {tool.lineRangeLabel}
            </Text>
          ) : null}

          {tool.fileBadge ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: tool.isNewFile ? "600" : "500",
                fontFamily: tokens.fontMono,
                color: tool.isNewFile ? tokens.diffAddFg : tokens.foregroundSubtle,
                paddingHorizontal: 5.5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: tool.isNewFile ? tokens.diffAddBg : tokens.surfaceRaised,
                flexShrink: 0,
              }}
            >
              {tool.fileBadge}
            </Text>
          ) : null}

          {typeof tool.diffAdded === "number" && tool.diffAdded > 0 ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: "600",
                fontFamily: tokens.fontMono,
                color: tokens.diffAddFg,
                flexShrink: 0,
              }}
            >
              +{tool.diffAdded}
            </Text>
          ) : null}

          {typeof tool.diffRemoved === "number" && tool.diffRemoved > 0 ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: "600",
                fontFamily: tokens.fontMono,
                color: tokens.diffRemoveFg,
                flexShrink: 0,
              }}
            >
              -{tool.diffRemoved}
            </Text>
          ) : null}

          {tool.searchCountLabel ? (
            <Text
              numberOfLines={1}
              style={{
                fontSize: 11,
                fontFamily: tokens.fontUi,
                color: tokens.foregroundSubtle,
                flexShrink: 0,
              }}
            >
              {tool.searchCountLabel}
            </Text>
          ) : null}

          {tool.httpStatusLabel ? (
            <Text
              style={{
                fontSize: 10.5,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundMuted,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: tokens.surfaceRaised,
                flexShrink: 0,
              }}
            >
              {tool.httpStatusLabel}
            </Text>
          ) : null}

          {!expanded && tool.commandExtraLines && tool.commandExtraLines > 0 ? (
            <Text
              style={{
                fontSize: 10.5,
                fontFamily: tokens.fontUi,
                color: tokens.foregroundSubtle,
                flexShrink: 0,
              }}
            >
              +{tool.commandExtraLines} lines
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 0 }}>
          {tool.positiveOutcome ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1.5,
                borderRadius: 5,
                backgroundColor: tokens.successBg,
              }}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontMono,
                  color: tokens.diffAddFg,
                }}
              >
                ✓ {tool.positiveOutcome}
              </Text>
            </View>
          ) : null}

          {typeof tool.exitCode === "number" && tool.exitCode !== 0 ? (
            <View
              style={{
                paddingHorizontal: 5.5,
                paddingVertical: 1.5,
                borderRadius: 4,
                backgroundColor: quietFailure ? tokens.surfaceRaised : tokens.dangerBg,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: quietFailure ? "500" : "600",
                  fontFamily: tokens.fontMono,
                  color: quietFailure ? tokens.foregroundSubtle : tokens.danger,
                }}
              >
                exit {tool.exitCode}
              </Text>
            </View>
          ) : null}

          {isRunning ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {isWeb ? (
                <span
                  className="lumen-dot-pulse"
                  data-lumen-animating={shouldAnimate ? "true" : "false"}
                  style={{ backgroundColor: geminiStyle ? tokens.starLavender : tokens.accent }}
                />
              ) : null}
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: geminiStyle ? tokens.starLavender : tokens.accent,
                }}
              >
                running
              </Text>
            </View>
          ) : isFailed ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: quietFailure ? "400" : "600",
                fontFamily: tokens.fontUi,
                color: quietFailure ? tokens.foregroundSubtle : tokens.danger,
              }}
            >
              failed
            </Text>
          ) : durationLabel ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: isSlowDuration ? "600" : "400",
                fontFamily: tokens.fontMono,
                color: isSlowDuration ? tokens.warning : tokens.foregroundSubtle,
              }}
            >
              {durationLabel}
            </Text>
          ) : null}

          {tool.hasExpandableBody ? (
            isWeb ? (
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
            )
          ) : null}
        </View>
      </Pressable>

      {/* Lazy-mounted body — ZERO DOM/React cost while collapsed */}
      {expanded && tool.hasExpandableBody ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 10,
            gap: 8,
            borderTopWidth: 1,
            borderTopColor: tokens.borderSubtle,
            backgroundColor: tokens.surfaceBody,
          }}
        >
          {/* Shell / Git command + output */}
          {(tool.category === "shell" || tool.category === "git") && tool.command ? (
            <View
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: tokens.borderSubtle,
                backgroundColor: tokens.surfaceCode,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  backgroundColor: tokens.surfaceRaised,
                }}
              >
                <Text
                  selectable
                  style={{
                    flex: 1,
                    fontSize: 11.5,
                    lineHeight: 17.5,
                    fontFamily: tokens.fontMono,
                    color: tokens.foreground,
                    ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                  }}
                >
                  <Text selectable style={{ color: tone.fg, fontWeight: "700" }}>
                    ${" "}
                  </Text>
                  {tool.command}
                </Text>
                <Pressable
                  onPress={handleCopyCommand}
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
                      color: copiedCmd ? tokens.success : tokens.foregroundMuted,
                    }}
                  >
                    {copiedCmd ? "Copied" : "Copy"}
                  </Text>
                </Pressable>
              </View>
              {tool.truncatedFilePath ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    borderTopWidth: 1,
                    borderTopColor: tokens.borderSubtle,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    backgroundColor: tokens.surfaceRaised,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 10.5,
                      fontFamily: tokens.fontUi,
                      color: tokens.foregroundMuted,
                    }}
                  >
                    Output truncated by provider
                  </Text>
                  {onRevealPath ? (
                    <Pressable onPress={() => onRevealPath(tool.truncatedFilePath!)}>
                      <Text
                        style={{
                          fontSize: 10.5,
                          fontWeight: "500",
                          fontFamily: tokens.fontUi,
                          color: tokens.accent,
                        }}
                      >
                        Open full output
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              {tool.output?.trim() ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: tokens.borderSubtle,
                    padding: 1,
                  }}
                >
                  <CodeBlock
                    text={tool.output}
                    language="plain"
                    truncateMode="head-tail"
                    tokens={tokens}
                  />
                </View>
              ) : !isRunning && !tool.error ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: tokens.borderSubtle,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontStyle: "italic",
                      fontFamily: tokens.fontUi,
                      color: tokens.foregroundSubtle,
                    }}
                  >
                    Completed with no output
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {/* Edit diff */}
          {tool.diff ? (
            <CodeBlock
              text={tool.diff}
              language={tool.language}
              isDiff
              diffLines={tool.diffLines}
              headerLabel={tool.filePath}
              onHeaderPress={revealTarget}
              tokens={tokens}
            />
          ) : null}

          {/* Read / Create / Write file code */}
          {!tool.diff && tool.code ? (
            <CodeBlock
              text={tool.code}
              language={tool.language}
              isNewFile={tool.isNewFile}
              showLineNumbers
              startLine={tool.startLine ?? 1}
              headerLabel={tool.filePath}
              onHeaderPress={revealTarget}
              tokens={tokens}
            />
          ) : null}

          {/* Search matched files */}
          {tool.searchFiles && tool.searchFiles.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontUi,
                  color: tokens.foregroundSubtle,
                  textTransform: "uppercase",
                  letterSpacing: 0.4,
                }}
              >
                Files ({tool.searchFiles.length})
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                {tool.searchFiles.slice(0, 24).map((fp) => (
                  <Pressable
                    key={fp}
                    disabled={!onRevealPath}
                    onPress={onRevealPath ? () => onRevealPath(fp) : undefined}
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 3,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: tokens.borderSubtle,
                      backgroundColor: tokens.surface1,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        fontFamily: tokens.fontMono,
                        color: onRevealPath ? tokens.starBlue : tokens.foregroundMuted,
                      }}
                    >
                      {fp}
                    </Text>
                  </Pressable>
                ))}
                {tool.searchFiles.length > 24 ? (
                  <Text
                    style={{
                      fontSize: 11,
                      fontFamily: tokens.fontUi,
                      color: tokens.foregroundSubtle,
                      alignSelf: "center",
                    }}
                  >
                    +{tool.searchFiles.length - 24} more
                  </Text>
                ) : null}
              </View>
            </View>
          ) : null}

          {/* Web search results */}
          {tool.webResults && tool.webResults.length > 0 ? (
            <View style={{ gap: 5 }}>
              {tool.webResults.slice(0, 10).map((item, idx) => (
                <View
                  key={`${item.url}:${idx}`}
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: tokens.borderSubtle,
                    backgroundColor: tokens.surface1,
                    gap: 2,
                  }}
                >
                  <Text
                    selectable
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: "500",
                      fontFamily: tokens.fontUi,
                      color: tokens.foreground,
                    }}
                  >
                    {item.title}
                  </Text>
                  <Text
                    selectable
                    numberOfLines={1}
                    style={{
                      fontSize: 11,
                      fontFamily: tokens.fontMono,
                      color: tokens.starBlue,
                    }}
                  >
                    {item.url}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Fetch URL header */}
          {tool.url ? (
            <Text
              selectable
              style={{
                fontSize: 11.5,
                fontFamily: tokens.fontMono,
                color: tokens.starBlue,
              }}
            >
              {tool.url}
            </Text>
          ) : null}

          {/* Subagent action list */}
          {tool.subagentActions && tool.subagentActions.length > 0 ? (
            <View style={{ gap: 4 }}>
              {tool.subagentActions.slice(0, 16).map((act, idx) => (
                <View
                  key={idx}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    backgroundColor: tokens.surface1,
                    borderWidth: 1,
                    borderColor: tokens.borderSubtle,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "600",
                      fontFamily: tokens.fontMono,
                      color: tokens.starLavender,
                    }}
                  >
                    {act.toolName}
                  </Text>
                  {act.summary ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: 11.5,
                        fontFamily: tokens.fontUi,
                        color: tokens.foregroundMuted,
                      }}
                    >
                      {act.summary}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {/* Worktree setup commands */}
          {tool.worktreeCommands && tool.worktreeCommands.length > 0 ? (
            <View style={{ gap: 5 }}>
              {tool.worktreeCommands.map((cmd, idx) => (
                <View
                  key={idx}
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: tokens.borderSubtle,
                    backgroundColor: tokens.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    selectable
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      fontSize: 11.5,
                      fontFamily: tokens.fontMono,
                      color: tokens.foreground,
                    }}
                  >
                    $ {cmd.command}
                  </Text>
                  <Text
                    style={{
                      fontSize: 10.5,
                      fontFamily: tokens.fontMono,
                      color: cmd.status === "failed" ? tokens.danger : tokens.success,
                    }}
                  >
                    {cmd.status}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Structured parameters (MCP / unknown tools) */}
          {tool.paramRows && tool.paramRows.length > 0 ? (
            <View
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: tokens.borderSubtle,
                backgroundColor: tokens.surface1,
                overflow: "hidden",
              }}
            >
              {tool.paramRows.map((row, idx) => (
                <View
                  key={row.key}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 10,
                    paddingHorizontal: 10,
                    paddingVertical: 5.5,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderTopColor: tokens.borderSubtle,
                  }}
                >
                  <Text
                    style={{
                      width: 112,
                      fontSize: 11,
                      fontWeight: "500",
                      fontFamily: tokens.fontMono,
                      color: tokens.foregroundSubtle,
                      flexShrink: 0,
                    }}
                  >
                    {row.key}
                  </Text>
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      fontSize: 11.5,
                      lineHeight: 17,
                      fontFamily: tokens.fontMono,
                      color: tokens.foreground,
                      ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                    }}
                  >
                    {row.value}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {tool.rawInputJson ? (
            <CodeBlock text={tool.rawInputJson} language="json" headerLabel="arguments" tokens={tokens} />
          ) : null}

          {/* Generic output block (for search/fetch/mcp/plan/other) */}
          {tool.category !== "shell" &&
          tool.category !== "git" &&
          !tool.diff &&
          !tool.code &&
          tool.output?.trim() ? (
            <CodeBlock
              text={tool.output}
              language={tool.output.trimStart().startsWith("{") ? "json" : "plain"}
              headerLabel={tool.category === "plan" ? "plan" : "response"}
              tokens={tokens}
            />
          ) : null}

          {/* Error banner */}
          {tool.error ? (
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: quietFailure ? tokens.borderSubtle : tokens.dangerBorder,
                backgroundColor: quietFailure ? tokens.surfaceRaised : tokens.dangerBg,
              }}
            >
              <Text
                selectable
                style={{
                  fontSize: 11.5,
                  lineHeight: 17,
                  fontFamily: tokens.fontMono,
                  color: quietFailure ? tokens.foregroundMuted : tokens.danger,
                }}
              >
                {tool.error}
              </Text>
            </View>
          ) : null}

          {/* One-click /btw Read-only diagnosis on failed steps */}
          {onAskBtw && (isFailed || (typeof tool.exitCode === "number" && tool.exitCode !== 0)) ? (
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Pressable
                onPress={handleDiagnoseBtw}
                style={[
                  {
                    paddingHorizontal: 8,
                    paddingVertical: 3.5,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: tokens.geminiBorder,
                    backgroundColor: tokens.geminiSurface,
                  },
                  hoverVars as object,
                ]}
                {...(isWeb ? ({ className: "lumen-copy-btn" } as object) : {})}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "500",
                    fontFamily: tokens.fontUi,
                    color: tokens.starBlue,
                  }}
                >
                  ✦ Diagnose with /btw
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
