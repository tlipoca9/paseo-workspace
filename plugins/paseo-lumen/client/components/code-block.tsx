import React, { memo, useCallback, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { copyText } from "@getpaseo/plugin/client/react-native";
import type { LumenTokens } from "../theme";

const isWeb = Platform.OS === "web";
const DEFAULT_MAX_LINES = 100;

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

function highlightLine(line: string, language: string | undefined, tokens: LumenTokens): React.ReactNode {
  if (!language || language === "plain" || line.length > 400) return line;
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
  showLineNumbers = false,
  startLine = 1,
  headerLabel,
  onHeaderPress,
  tokens,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const lines = useMemo(() => text.replace(/\r?\n$/, "").split("\n"), [text]);
  const truncated = !showAll && lines.length > DEFAULT_MAX_LINES;
  const visibleLines = truncated ? lines.slice(0, DEFAULT_MAX_LINES) : lines;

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
          backgroundColor: tokens.surfaceRaised,
        }}
      >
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
        {visibleLines.map((line, i) => {
          if (isDiff) {
            const isAdd = line.startsWith("+") && !line.startsWith("+++");
            const isDel = line.startsWith("-") && !line.startsWith("---");
            const isHunk = line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---");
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
            <View key={i} style={{ flexDirection: "row", alignItems: "flex-start" }}>
              {showLineNumbers ? (
                <Text
                  style={{
                    width: 34,
                    paddingRight: 10,
                    textAlign: "right",
                    fontSize: 11,
                    lineHeight: 17.5,
                    fontFamily: tokens.fontMono,
                    color: tokens.foregroundSubtle,
                    ...(isWeb ? ({ userSelect: "none" } as object) : {}),
                  }}
                >
                  {startLine + i}
                </Text>
              ) : null}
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
                {highlightLine(line, language, tokens)}
              </Text>
            </View>
          );
        })}
      </View>

      {truncated ? (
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
            Show all {lines.length} lines ({lines.length - DEFAULT_MAX_LINES} more)
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});
