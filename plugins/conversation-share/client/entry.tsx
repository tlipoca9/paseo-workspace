import { useState, type Ref } from "react";
import { Pressable, Text, View } from "react-native";
import { Badge, Card, CodeText, CopyButton, Disclosure, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Entry } from "../shared/contracts";
import { SnapshotMarkdown } from "./snapshot-markdown";

const labels = { user: "用户", assistant: "助手", tool: "工具", reasoning: "思考", note: "记录" };
const statuses: Record<string, string> = { completed: "已完成", failed: "失败", running: "执行中", pending: "等待中" };
const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;

export function PreviewEntry({ item, index, selected, onToggle, theme: { colors }, containerRef, onLayout }: {
  item: Entry; index: number; selected: boolean; onToggle(): void; theme: PluginTheme;
  containerRef: Ref<View>; onLayout(): void;
}) {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const compact = item.kind === "tool" || item.kind === "reasoning";
  const command = item.input?.split("\n").find(line => line.trim() && !line.startsWith("cwd: "))?.trim();
  const date = new Date(item.timestamp ?? "");
  const header = (
    <View style={row}>
      <Badge label={item.name || labels[item.kind]} tone={item.kind === "user" ? "accent" : "neutral"} />
      {item.status && <Badge label={statuses[item.status] ?? item.status}
        tone={item.status === "failed" ? "danger" : "neutral"} />}
      <CodeText numberOfLines={1} size="xs" tone="muted" style={{ flex: 1 }}>
        {command && !/^[{[]/.test(command) ? command.slice(0, 200) : ""}
      </CodeText>
      <CodeText size="xs" tone="muted">
        {Number.isFinite(date.getTime()) && date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} #{index + 1}
      </CodeText>
    </View>
  );
  return (
    <View ref={containerRef} onLayout={onLayout} style={{ ...row, alignItems: "flex-start", marginBottom: 12 }}>
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
        accessibilityLabel={`分享第 ${index + 1} 条${labels[item.kind]}记录`} onPress={onToggle}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={({ pressed }) => ({ padding: 6, backgroundColor: focused || pressed ? colors.surfaceActive : colors.surface0 })}>
        <Icon name={selected ? "SquareCheck" : "Square"} size={20} color={selected ? colors.accent : colors.foregroundMuted} />
      </Pressable>
      <View style={{ flex: 1, minWidth: 0 }}>
        {compact ? <Disclosure label={header} open={open} onOpenChange={setOpen}>
          {item.kind === "reasoning" ? <SnapshotMarkdown item={item} /> : <View style={{ gap: 8 }}>
            {([["输入", item.input], ["执行结果", item.output]] as const).map(([label, text]) =>
              text ? <Card inset key={label}>
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Badge label={label} />
                  <CopyButton text={text} label="复制" copiedLabel="已复制" />
                </View>
                <ScrollView style={{ maxHeight: 320 }} nestedScrollEnabled>
                  <ScrollView horizontal><CodeText selectable size="code">{text}</CodeText></ScrollView>
                </ScrollView>
              </Card> : null)}
            {!item.output && <CodeText tone="muted">未返回文本结果</CodeText>}
            {item.text && <CodeText selectable>{item.text}</CodeText>}
          </View>}
        </Disclosure> : <Card inset={item.kind === "user"} style={{ gap: 8 }}>
          {header}
          {item.kind === "user" && !item.images?.length
            ? <Text selectable style={{ lineHeight: 24, color: colors.foreground }}>{item.text}</Text>
            : <SnapshotMarkdown item={item} />}
        </Card>}
      </View>
    </View>
  );
}
