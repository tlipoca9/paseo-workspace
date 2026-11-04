import { useState, type Ref } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import type { Entry } from "../shared/contracts";
import { Action, ErrorText, type Theme } from "./components";
import { monoText, palette, radius, styles } from "./theme";
import { SnapshotMarkdown } from "./snapshot-markdown";

const labels = {
  user: "用户",
  assistant: "助手",
  tool: "工具",
  reasoning: "思考",
  note: "记录",
};
const icons = {
  user: "User",
  assistant: "Sparkles",
  tool: "Terminal",
  reasoning: "Brain",
  note: "FileText",
};
const statuses: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  running: "执行中",
  pending: "等待中",
};

function CodeBlock({
  label,
  text,
  theme,
}: {
  label: string;
  text: string;
  theme: Theme;
}) {
  const c = palette(theme);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>();
  return (
    <View
      style={{
        backgroundColor: c.code,
        borderRadius: radius.block,
        borderWidth: 1,
        borderColor: c.borderSubtle,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingLeft: 12,
          borderBottomWidth: 1,
          borderBottomColor: c.borderSubtle,
          backgroundColor: c.card,
        }}
      >
        <Text style={[styles.label, { color: c.foregroundMuted }]}>
          {label}
        </Text>
        <Action
          theme={theme}
          quiet
          icon={copied ? "Check" : "Copy"}
          onPress={() => {
            setError(undefined);
            void copyText(text)
              .then(() => setCopied(true))
              .catch(setError);
          }}
        >
          {copied ? "已复制" : "复制"}
        </Action>
      </View>
      <ScrollView style={{ maxHeight: 320 }} nestedScrollEnabled>
        <ScrollView horizontal contentContainerStyle={{ padding: 12 }}>
          <Text
            {...monoText}
            selectable
            style={[styles.code, { color: c.foreground }]}
          >
            {text}
          </Text>
        </ScrollView>
      </ScrollView>
      <ErrorText error={error} theme={theme} />
    </View>
  );
}

export function PreviewEntry({
  item,
  index,
  selected,
  onToggle,
  theme,
  containerRef,
  onLayout,
}: {
  item: Entry;
  index: number;
  selected: boolean;
  onToggle(): void;
  theme: Theme;
  containerRef: Ref<View>;
  onLayout(): void;
}) {
  const c = palette(theme);
  const [expanded, setExpanded] = useState(false);
  const [focused, setFocused] = useState(false);
  const [headerFocused, setHeaderFocused] = useState(false);
  const compact = item.kind === "tool" || item.kind === "reasoning";
  const command = item.input
    ?.split("\n")
    .find((line) => line.trim() && !line.startsWith("cwd: "))
    ?.trim();
  const summary =
    command && !/^[{[]/.test(command) ? command.slice(0, 200) : "";
  const date = item.timestamp ? new Date(item.timestamp) : undefined;
  const clock =
    date && !Number.isNaN(date.getTime())
      ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
  const meta = (
    <Text style={[styles.caption, { color: c.foregroundMuted }]}>
      {clock ? `${clock} · ` : ""}#{index + 1}
    </Text>
  );
  return (
    <View
      ref={containerRef}
      onLayout={onLayout}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        marginBottom: compact ? 8 : 24,
      }}
    >
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={`分享第 ${index + 1} 条${labels[item.kind]}记录`}
        aria-checked={selected}
        accessibilityState={{ checked: selected }}
        onPress={onToggle}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        hitSlop={6}
        style={({ pressed }) => ({
          width: 28,
          height: 36,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.block,
          backgroundColor: focused || pressed ? c.hover : "transparent",
        })}
      >
        <View
          style={{
            width: 18,
            height: 18,
            borderRadius: radius.chip,
            borderWidth: 1,
            borderColor: selected ? c.accent : c.foregroundMuted,
            backgroundColor: selected ? c.accent : "transparent",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {selected ? (
            <Icon name="Check" size={12} color={c.accentForeground} />
          ) : null}
        </View>
      </Pressable>
      <View
        style={{
          flex: 1,
          minWidth: 0,
          gap: 8,
          alignItems: item.kind === "user" ? "flex-end" : "stretch",
        }}
      >
        {compact ? (
          <View
            style={{
              borderWidth: 1,
              borderColor: headerFocused ? c.accent : c.borderSubtle,
              borderRadius: radius.card,
              overflow: "hidden",
              backgroundColor: c.surface0,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${expanded ? "收起" : "展开"}${item.kind === "tool" ? `${item.name || "工具"}的执行结果` : "思考过程"}`}
              accessibilityState={{ expanded }}
              onPress={() => setExpanded(!expanded)}
              onFocus={() => setHeaderFocused(true)}
              onBlur={() => setHeaderFocused(false)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minHeight: 44,
                paddingHorizontal: 12,
                paddingVertical: 8,
                backgroundColor: pressed ? c.hover : c.card,
              })}
            >
              <Icon
                name={icons[item.kind]}
                size={14}
                color={c.foregroundMuted}
              />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.label,
                    {
                      color:
                        item.kind === "tool" && summary
                          ? c.foregroundMuted
                          : c.foreground,
                    },
                  ]}
                >
                  {item.name || labels[item.kind]}
                </Text>
                {item.kind === "tool" && summary ? (
                  <Text
                    {...monoText}
                    numberOfLines={1}
                    style={[styles.code, { color: c.foreground }]}
                  >
                    {summary}
                  </Text>
                ) : null}
              </View>
              {item.status ? (
                <View
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon
                    name={
                      item.status === "failed"
                        ? "CircleX"
                        : item.status === "completed"
                          ? "CircleCheck"
                          : "Clock3"
                    }
                    size={12}
                    color={
                      item.status === "failed"
                        ? c.statusDanger
                        : c.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.caption,
                      {
                        color:
                          item.status === "failed"
                            ? c.statusDanger
                            : c.foregroundMuted,
                      },
                    ]}
                  >
                    {statuses[item.status] || item.status}
                  </Text>
                </View>
              ) : null}
              <Text style={[styles.caption, { color: c.foregroundMuted }]}>
                #{index + 1}
              </Text>
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={c.foregroundMuted}
              />
            </Pressable>
            {expanded ? (
              <View
                style={{
                  padding: 12,
                  gap: 12,
                  borderTopWidth: 1,
                  borderTopColor: c.borderSubtle,
                }}
              >
                {item.kind === "tool" ? (
                  <>
                    {item.input ? (
                      <CodeBlock label="输入" text={item.input} theme={theme} />
                    ) : null}
                    {item.output ? (
                      <CodeBlock
                        label="执行结果"
                        text={item.output}
                        theme={theme}
                      />
                    ) : (
                      <Text
                        style={[styles.caption, { color: c.foregroundMuted }]}
                      >
                        未返回文本结果
                      </Text>
                    )}
                    {item.text ? (
                      <Text
                        selectable
                        style={[styles.body, { color: c.foreground }]}
                      >
                        {item.text}
                      </Text>
                    ) : null}
                  </>
                ) : (
                  <SnapshotMarkdown item={item} />
                )}
              </View>
            ) : null}
          </View>
        ) : (
          <View
            style={{
              gap: 8,
              maxWidth: item.kind === "user" ? "88%" : "100%",
              width: item.kind === "user" ? undefined : "100%",
              paddingHorizontal: item.kind === "user" ? 12 : 0,
              paddingVertical: item.kind === "user" ? 8 : 4,
              borderRadius: radius.card,
              borderTopRightRadius:
                item.kind === "user" ? radius.chip : radius.card,
              borderWidth: item.kind === "user" ? 1 : 0,
              borderColor: c.userBorder,
              backgroundColor:
                item.kind === "user" ? c.userSurface : "transparent",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minHeight: 24,
              }}
            >
              <Icon
                name={icons[item.kind]}
                size={14}
                color={c.foregroundMuted}
              />
              <Text style={[styles.label, { color: c.foreground, flex: 1 }]}>
                {labels[item.kind]}
              </Text>
              {meta}
            </View>
            {item.kind === "user" && !item.images?.length ? (
              <Text
                selectable
                style={{ fontSize: 14, lineHeight: 24, color: c.foreground }}
              >
                {item.text}
              </Text>
            ) : (
              <SnapshotMarkdown item={item} />
            )}
          </View>
        )}
      </View>
    </View>
  );
}
