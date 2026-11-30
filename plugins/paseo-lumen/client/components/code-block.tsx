import React, { memo, useCallback, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { copyText } from "@getpaseo/plugin/client/react-native";
import type { StructuredDiffLine } from "../diff";
import { computeLineNumberGutterWidth, maxDiffLineNumber } from "../line-gutter";
import type { LumenTokens } from "../theme";

const isWeb = Platform.OS === "web";
const DEFAULT_MAX_LINES = 100;
const HEAD_TAIL_LIMIT = 80;
const HEAD_PREVIEW_LINES = 14;
const TAIL_PREVIEW_LINES = 60;

const KEYWORDS = new Set([
  "import",
  "export",
  "from",
  "default",
  "const",
  "let",
  "var",
  "function",
  "return",
  "async",
  "await",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "new",
  "class",
  "extends",
  "implements",
  "interface",
  "type",
  "enum",
  "public",
  "private",
  "readonly",
  "def",
  "elif",
  "None",
  "True",
  "False",
  "func",
  "package",
  "struct",
  "defer",
  "go",
  "chan",
  "select",
  "pub",
  "fn",
  "impl",
  "match",
  "struct",
  "mut",
  "true",
  "false",
  "null",
  "undefined",
]);

const TOKEN_RE =
  /(\/\/.*$|#.*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

const MAX_HIGHLIGHT_LINE_LENGTH = 4000;

function highlightLine(line: string, language: string | undefined, tokens: LumenTokens): React.ReactNode {
  if (!language || language === "plain" || line.length > MAX_HIGHLIGHT_LINE_LENGTH) return line;
  const trimmed = line.trimStart();
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    ((language === "python" || language === "bash" || language === "yaml" || language === "toml") &&
      trimmed.startsWith("#"))
  ) {
    return (
      <Text selectable style={{ color: tokens.syntax.comment }}>
        {line}
      </Text>
    );
  }

  TOKEN_RE.lastIndex = 0;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > cursor) {
      parts.push(line.slice(cursor, match.index));
    }
    const token = match[0];
    let color: string | undefined;
    if (token.startsWith("//") || (token.startsWith("#") && language !== "css")) {
      color = tokens.syntax.comment;
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      color = tokens.syntax.string;
    } else if (/^\d/.test(token)) {
      color = tokens.syntax.number;
    } else if (KEYWORDS.has(token)) {
      color = tokens.syntax.keyword;
    }
    if (color) {
      parts.push(
        <Text key={idx} selectable style={{ color }}>
          {token}
        </Text>,
      );
    } else {
      parts.push(token);
    }
    cursor = match.index + token.length;
    idx += 1;
  }

  if (cursor < line.length) {
    parts.push(line.slice(cursor));
  }
  return parts.length > 0 ? parts : line;
}

interface CodeBlockProps {
  text: string;
  language?: string;
  isDiff?: boolean;
  diffLines?: readonly StructuredDiffLine[];
  /** Visual accent for newly created files so they read unmistakably as new code, not Read. */
  isNewFile?: boolean;
  truncateMode?: "head" | "head-tail";
  showLineNumbers?: boolean;
  startLine?: number;
  headerLabel?: string;
  onHeaderPress?: () => void;
  tokens: LumenTokens;
}

export const CodeBlock = memo(function CodeBlock({
  text,
  language,
  isDiff = false,
  diffLines,
  isNewFile = false,
  truncateMode = "head",
  showLineNumbers = false,
  startLine = 1,
  headerLabel,
  onHeaderPress,
  tokens,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const lines = useMemo(
    () => (diffLines ? [] : text.replace(/\r?\n$/, "").split("\n")),
    [diffLines, text],
  );
  const totalLines = diffLines ? diffLines.length : lines.length;
  const useHeadTail = !diffLines && !isDiff && truncateMode === "head-tail";
  const truncated =
    !showAll && (useHeadTail ? totalLines > HEAD_TAIL_LIMIT : totalLines > DEFAULT_MAX_LINES);
  const visibleDiffLines = diffLines
    ? truncated
      ? diffLines.slice(0, DEFAULT_MAX_LINES)
      : diffLines
    : null;
  const headLines = !diffLines
    ? truncated
      ? useHeadTail
        ? lines.slice(0, HEAD_PREVIEW_LINES)
        : lines.slice(0, DEFAULT_MAX_LINES)
      : lines
    : [];
  const tailLines =
    !diffLines && truncated && useHeadTail ? lines.slice(lines.length - TAIL_PREVIEW_LINES) : [];
  const hiddenMiddleCount =
    !diffLines && truncated && useHeadTail
      ? lines.length - HEAD_PREVIEW_LINES - TAIL_PREVIEW_LINES
      : 0;
  const tailStartLine = startLine + lines.length - tailLines.length;
  const diffGutterWidth = useMemo(
    () => (diffLines ? computeLineNumberGutterWidth(maxDiffLineNumber(diffLines), 10.5, 8) : 0),
    [diffLines],
  );
  const codeGutterWidth = useMemo(
    () =>
      showLineNumbers
        ? computeLineNumberGutterWidth(startLine + Math.max(0, lines.length - 1), 11, 10)
        : 0,
    [showLineNumbers, startLine, lines.length],
  );

  const handleCopy = useCallback(() => {
    void copyText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  }, [text]);

  const hoverVar = useMemo(
    () => (isWeb ? ({ "--lumen-hover": tokens.surface2 } as Record<string, string>) : undefined),
    [tokens.surface2],
  );

  return (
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
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderBottomWidth: 1,
          borderBottomColor: tokens.borderSubtle,
          backgroundColor: isNewFile ? tokens.diffAddBg : tokens.surfaceRaised,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          {isNewFile ? (
            <View
              style={{
                paddingHorizontal: 5.5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: tokens.diffAddWordBg,
                flexShrink: 0,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: "600",
                  fontFamily: tokens.fontMono,
                  color: tokens.diffAddFg,
                }}
              >
                new file
              </Text>
            </View>
          ) : null}
          {headerLabel ? (
            onHeaderPress ? (
              <Pressable onPress={onHeaderPress} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={{
                    fontSize: 11,
                    fontFamily: tokens.fontMono,
                    color: tokens.starBlue,
                    textDecorationLine: "underline",
                  }}
                >
                  {headerLabel}
                </Text>
              </Pressable>
            ) : (
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11,
                  fontFamily: tokens.fontMono,
                  color: tokens.foregroundMuted,
                }}
              >
                {headerLabel}
              </Text>
            )
          ) : (
            <Text
              style={{
                fontSize: 10.5,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundSubtle,
                textTransform: "lowercase",
              }}
            >
              {isDiff ? "diff" : language || "output"}
            </Text>
          )}
        </View>
        <Pressable
          onPress={handleCopy}
          style={[
            {
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: "transparent",
            },
            hoverVar as object,
          ]}
          {...(isWeb ? ({ className: "lumen-copy-btn" } as object) : {})}
        >
          <Text
            style={{
              fontSize: 10.5,
              fontWeight: "500",
              fontFamily: tokens.fontUi,
              color: copied ? tokens.success : tokens.foregroundMuted,
            }}
          >
            {copied ? "Copied" : "Copy"}
          </Text>
        </Pressable>
      </View>

      <View style={{ paddingVertical: 7, paddingHorizontal: 10, gap: 0.5 }}>
        {visibleDiffLines
          ? visibleDiffLines.map((row, i) => {
              if (row.type === "hunk") {
                return (
                  <View
                    key={i}
                    style={{
                      backgroundColor: tokens.diffHunkBg,
                      borderRadius: 4,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      marginTop: i > 0 ? 5 : 0,
                      marginBottom: 2,
                      marginHorizontal: -4,
                    }}
                  >
                    <Text
                      selectable
                      style={{
                        fontSize: 10.5,
                        lineHeight: 16,
                        fontFamily: tokens.fontMono,
                        color: tokens.diffHunkFg,
                      }}
                    >
                      {row.text}
                    </Text>
                  </View>
                );
              }
              const isAdd = row.type === "add";
              const isDel = row.type === "remove";
              const isContext = row.type === "context";
              const rowBg = isAdd
                ? tokens.diffAddBg
                : isDel
                  ? tokens.diffRemoveBg
                  : "transparent";
              const wordBg = isAdd ? tokens.diffAddWordBg : tokens.diffRemoveWordBg;
              const markerColor = isAdd
                ? tokens.diffAddFg
                : isDel
                  ? tokens.diffRemoveFg
                  : tokens.foregroundSubtle;
              const sign = isAdd ? "+" : isDel ? "-" : " ";
              const lineNum = isDel ? row.oldLine : (row.newLine ?? row.oldLine);
              return (
                <View
                  key={i}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    backgroundColor: rowBg,
                    borderLeftWidth: 2,
                    borderLeftColor: isAdd
                      ? tokens.diffAddFg
                      : isDel
                        ? tokens.diffRemoveFg
                        : "transparent",
                    borderRadius: 2,
                    paddingLeft: 4,
                    paddingRight: 4,
                    marginHorizontal: -6,
                    opacity: isContext ? 0.72 : 1,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      minWidth: diffGutterWidth,
                      flexShrink: 0,
                      paddingRight: 8,
                      textAlign: "right",
                      fontSize: 10.5,
                      lineHeight: 17.5,
                      fontFamily: tokens.fontMono,
                      fontVariant: ["tabular-nums"],
                      color: tokens.foregroundSubtle,
                      opacity: 0.72,
                      ...(isWeb ? ({ userSelect: "none", whiteSpace: "nowrap" } as object) : {}),
                    }}
                  >
                    {lineNum ?? ""}
                  </Text>
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 11.5,
                      lineHeight: 17.5,
                      fontFamily: tokens.fontMono,
                      color: tokens.foreground,
                      ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                    }}
                  >
                    <Text
                      selectable
                      style={{
                        color: markerColor,
                        fontWeight: isAdd || isDel ? "700" : "400",
                      }}
                    >
                      {sign}{" "}
                    </Text>
                    {row.segments
                      ? row.segments.map((seg, sIdx) =>
                          seg.changed ? (
                            <Text
                              key={sIdx}
                              selectable
                              style={{
                                backgroundColor: wordBg,
                                borderRadius: 2,
                              }}
                            >
                              {seg.text}
                            </Text>
                          ) : (
                            <Text key={sIdx} selectable>
                              {seg.text}
                            </Text>
                          ),
                        )
                      : highlightLine(row.text, language, tokens)}
                  </Text>
                </View>
              );
            })
          : headLines.map((line, i) => {
              if (isDiff) {
                const isAdd = line.startsWith("+") && !line.startsWith("+++");
                const isDel = line.startsWith("-") && !line.startsWith("---");
                const isHunk =
                  line.startsWith("@@") ||
                  line.startsWith("diff ") ||
                  line.startsWith("+++") ||
                  line.startsWith("---");
                const rowBg = isAdd
                  ? tokens.diffAddBg
                  : isDel
                    ? tokens.diffRemoveBg
                    : "transparent";
                const markerColor = isAdd
                  ? tokens.diffAddFg
                  : isDel
                    ? tokens.diffRemoveFg
                    : isHunk
                      ? tokens.diffHunkFg
                      : tokens.foregroundSubtle;
                return (
                  <View
                    key={i}
                    style={{
                      flexDirection: "row",
                      backgroundColor: rowBg,
                      borderRadius: 3,
                      paddingHorizontal: 4,
                      marginHorizontal: -4,
                    }}
                  >
                    <Text
                      selectable
                      style={{
                        flex: 1,
                        fontSize: 11.5,
                        lineHeight: 17.5,
                        fontFamily: tokens.fontMono,
                        color: isHunk ? tokens.diffHunkFg : tokens.foreground,
                        ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                      }}
                    >
                      {isAdd || isDel ? (
                        <>
                          <Text selectable style={{ color: markerColor, fontWeight: "700" }}>
                            {line[0]}
                          </Text>
                          {highlightLine(line.slice(1), language, tokens)}
                        </>
                      ) : isHunk ? (
                        line
                      ) : (
                        highlightLine(line, language, tokens)
                      )}
                    </Text>
                  </View>
                );
              }

              return (
                <View
                  key={i}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    ...(isNewFile
                      ? {
                          borderLeftWidth: 2,
                          borderLeftColor: tokens.diffAddFg,
                          backgroundColor: tokens.diffAddBg,
                          paddingLeft: 4,
                          paddingRight: 4,
                          marginHorizontal: -6,
                        }
                      : null),
                  }}
                >
                  {showLineNumbers ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        minWidth: codeGutterWidth,
                        flexShrink: 0,
                        paddingRight: 10,
                        textAlign: "right",
                        fontSize: 11,
                        lineHeight: 17.5,
                        fontFamily: tokens.fontMono,
                        fontVariant: ["tabular-nums"],
                        color: tokens.foregroundSubtle,
                        ...(isWeb ? ({ userSelect: "none", whiteSpace: "nowrap" } as object) : {}),
                      }}
                    >
                      {startLine + i}
                    </Text>
                  ) : null}
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 11.5,
                      lineHeight: 17.5,
                      fontFamily: tokens.fontMono,
                      color: tokens.foreground,
                      ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                    }}
                  >
                    {highlightLine(line, language, tokens)}
                  </Text>
                </View>
              );
            })}

        {hiddenMiddleCount > 0 ? (
          <>
            <Pressable
              onPress={() => setShowAll(true)}
              style={[
                {
                  marginVertical: 5,
                  paddingVertical: 4,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: tokens.borderSubtle,
                  backgroundColor: tokens.surfaceRaised,
                  alignItems: "center",
                },
                hoverVar as object,
              ]}
              {...(isWeb ? ({ className: "lumen-collapse" } as object) : {})}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "500",
                  fontFamily: tokens.fontUi,
                  color: tokens.starBlue,
                }}
              >
                ··· {hiddenMiddleCount} lines hidden (show all {totalLines} lines) ···
              </Text>
            </Pressable>
            {tailLines.map((line, i) => (
              <View key={`tail-${i}`} style={{ flexDirection: "row", alignItems: "flex-start" }}>
                {showLineNumbers ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      minWidth: codeGutterWidth,
                      flexShrink: 0,
                      paddingRight: 10,
                      textAlign: "right",
                      fontSize: 11,
                      lineHeight: 17.5,
                      fontFamily: tokens.fontMono,
                      fontVariant: ["tabular-nums"],
                      color: tokens.foregroundSubtle,
                      ...(isWeb ? ({ userSelect: "none", whiteSpace: "nowrap" } as object) : {}),
                    }}
                  >
                    {tailStartLine + i}
                  </Text>
                ) : null}
                <Text
                  selectable
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 11.5,
                    lineHeight: 17.5,
                    fontFamily: tokens.fontMono,
                    color: tokens.foreground,
                    ...({ overflowWrap: "anywhere", wordBreak: "break-word" } as Record<string, string>),
                  }}
                >
                  {highlightLine(line, language, tokens)}
                </Text>
              </View>
            ))}
          </>
        ) : null}
      </View>

      {truncated && hiddenMiddleCount === 0 ? (
        <Pressable
          onPress={() => setShowAll(true)}
          style={[
            {
              paddingVertical: 6,
              paddingHorizontal: 10,
              borderTopWidth: 1,
              borderTopColor: tokens.borderSubtle,
              backgroundColor: tokens.surfaceRaised,
              alignItems: "center",
            },
            hoverVar as object,
          ]}
          {...(isWeb ? ({ className: "lumen-collapse" } as object) : {})}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "500",
              fontFamily: tokens.fontUi,
              color: tokens.starBlue,
            }}
          >
            Show all {totalLines} lines ({totalLines - DEFAULT_MAX_LINES} more)
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});
