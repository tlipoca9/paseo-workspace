import React, { memo, useCallback, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { buildTrailFileChanges, type StepTrailEntry, type TrailFileChange } from "../model";
import type { LumenTokens } from "../theme";
import { CodeBlock } from "./code-block";

const isWeb = Platform.OS === "web";

const FileChangeCard = memo(function FileChangeCard({
  change,
  defaultExpanded,
  tokens,
  onRevealPath,
}: {
  change: TrailFileChange;
  defaultExpanded: boolean;
  tokens: LumenTokens;
  onRevealPath?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasBody = Boolean(change.diff || change.code);

  const verbLabel =
    change.kind === "create"
      ? "Create"
      : change.kind === "delete"
        ? "Delete"
        : change.kind === "write"
          ? "Write"
          : "Edit";

  const tone =
    change.kind === "create" || change.kind === "write" ? tokens.tones.write : tokens.tones.edit;

  const hoverVars = useMemo(
    () =>
      isWeb
        ? ({
            "--lumen-hover": tokens.surface2,
            "--lumen-hover-border": tokens.geminiBorderHover,
          } as Record<string, string>)
        : undefined,
    [tokens.surface2, tokens.geminiBorderHover],
  );

  const reveal = useCallback(() => {
    if (onRevealPath) onRevealPath(change.filePath);
  }, [change.filePath, onRevealPath]);

  return (
    <View
      style={{
        borderRadius: 9,
        borderWidth: 1,
        borderColor: tokens.borderSubtle,
        backgroundColor: tokens.surface1,
        overflow: "hidden",
      }}
      {...(isWeb ? ({ className: "lumen-contain" } as object) : {})}
    >
      <Pressable
        disabled={!hasBody}
        onPress={hasBody ? () => setExpanded((prev) => !prev) : undefined}
        accessibilityRole={hasBody ? "button" : undefined}
        accessibilityState={hasBody ? { expanded } : undefined}
        style={[
          {
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7.5,
          },
          hoverVars as object,
        ]}
        {...(isWeb
          ? ({
              className: "lumen-step-card",
              dataSet: { interactive: hasBody ? "true" : "false" },
            } as object)
          : {})}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1.5,
              borderRadius: 5,
              backgroundColor: tone.bg,
              borderWidth: 1,
              borderColor: tone.border,
              flexShrink: 0,
            }}
          >
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: "600",
                fontFamily: tokens.fontUi,
                color: tone.fg,
              }}
            >
              {verbLabel}
            </Text>
          </View>

          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              fontSize: 12.5,
              fontWeight: "600",
              fontFamily: tokens.fontUi,
              color: tokens.foreground,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            {change.basename}
          </Text>

          {change.subpath ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="head"
              style={{
                fontSize: 11,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundSubtle,
                flexShrink: 2,
                minWidth: 0,
              }}
            >
              {change.subpath}
            </Text>
          ) : null}

          {change.editCount > 1 ? (
            <Text
              style={{
                fontSize: 10,
                fontFamily: tokens.fontMono,
                color: tokens.foregroundSubtle,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: tokens.surfaceRaised,
                flexShrink: 0,
              }}
            >
              ×{change.editCount}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 0 }}>
          {change.fileBadge ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: change.isNewFile ? "600" : "500",
                fontFamily: tokens.fontMono,
                color: change.isNewFile ? tokens.diffAddFg : tokens.foregroundSubtle,
                paddingHorizontal: 5.5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: change.isNewFile ? tokens.diffAddBg : tokens.surfaceRaised,
              }}
            >
              {change.fileBadge}
            </Text>
          ) : null}

          {typeof change.diffAdded === "number" && change.diffAdded > 0 ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: "600",
                fontFamily: tokens.fontMono,
                color: tokens.diffAddFg,
              }}
            >
              +{change.diffAdded}
            </Text>
          ) : null}

          {typeof change.diffRemoved === "number" && change.diffRemoved > 0 ? (
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: "600",
                fontFamily: tokens.fontMono,
                color: tokens.diffRemoveFg,
              }}
            >
              -{change.diffRemoved}
            </Text>
          ) : null}

          {hasBody ? (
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

      {expanded && hasBody ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: tokens.borderSubtle,
            backgroundColor: tokens.surfaceBody,
          }}
        >
          {change.diff ? (
            <CodeBlock
              text={change.diff}
              language={change.language}
              isDiff
              diffLines={change.diffLines}
              headerLabel={change.filePath}
              onHeaderPress={onRevealPath ? reveal : undefined}
              tokens={tokens}
            />
          ) : change.code ? (
            <CodeBlock
              text={change.code}
              language={change.language}
              isNewFile={change.isNewFile}
              showLineNumbers
              startLine={1}
              headerLabel={change.filePath}
              onHeaderPress={onRevealPath ? reveal : undefined}
              tokens={tokens}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

export const FileChangesView = memo(function FileChangesView({
  entries,
  tokens,
  onRevealPath,
}: {
  entries: readonly StepTrailEntry[];
  tokens: LumenTokens;
  onRevealPath?: (path: string) => void;
}) {
  const changes = useMemo(() => buildTrailFileChanges(entries), [entries]);
  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const c of changes) {
      added += c.diffAdded ?? 0;
      removed += c.diffRemoved ?? 0;
    }
    return { added, removed };
  }, [changes]);

  if (changes.length === 0) {
    return (
      <Text
        style={{
          fontSize: 12,
          fontFamily: tokens.fontUi,
          color: tokens.foregroundSubtle,
          paddingHorizontal: 4,
          paddingVertical: 6,
        }}
      >
        No file modifications in this sequence.
      </Text>
    );
  }

  const autoExpand = changes.length <= 2;

  return (
    <View style={{ gap: 7 }}>
      {(totals.added > 0 || totals.removed > 0) && changes.length > 1 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 4,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontFamily: tokens.fontUi,
              color: tokens.foregroundSubtle,
            }}
          >
            Net changes across {changes.length} files
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {totals.added > 0 ? (
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontMono,
                  color: tokens.diffAddFg,
                }}
              >
                +{totals.added}
              </Text>
            ) : null}
            {totals.removed > 0 ? (
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  fontFamily: tokens.fontMono,
                  color: tokens.diffRemoveFg,
                }}
              >
                -{totals.removed}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {changes.map((change) => (
        <FileChangeCard
          key={change.filePath}
          change={change}
          defaultExpanded={autoExpand}
          tokens={tokens}
          onRevealPath={onRevealPath}
        />
      ))}
    </View>
  );
});
