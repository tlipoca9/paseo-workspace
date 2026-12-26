import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import {
  Alert, Badge, Button, Card, CodeText, CopyButton, ExternalLink, FlatList, PaneToolbar,
  SettingsRow, TextInput, useToast,
} from "@getpaseo/plugin/client/ui";
import { preview } from "../shared/contracts";
import { PreviewEntry } from "./entry";
import { selectThrough } from "./selection";
import { useVisibleEnd } from "./use-visible-end";
import { usePublication } from "./use-publication";
import { UploadProgress } from "./upload-progress";

const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as const;
const fill = { flex: 1, minHeight: 0 };

export function SharePreview({ params: { agentId }, theme, openSettings, openShares }:
  PluginAgentPanelProps & { openSettings(): void; openShares(): void }) {
  const { colors } = theme;
  const toast = useToast();
  const load = useRpc(preview);
  const creation = usePublication(agentId);
  const link = creation.job?.result;
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const list = useRef<{ scrollToOffset(p: { offset: number; animated: boolean }): void } | null>(null);
  const { viewport, rows, visibleEnd, refresh } = useVisibleEnd();
  const capture = useMutation({
    mutationFn: () => load({ agentId }),
    onSuccess: ({ snapshot }) => {
      setTitle(snapshot.title);
      setSelected(new Set(snapshot.entries.map(entry => entry.id)));
    },
  });
  useEffect(() => { capture.mutate(); }, [agentId]);
  useEffect(() => {
    if (link) list.current?.scrollToOffset({ offset: 0, animated: true });
  }, [link?.id]);

  const draft = capture.data;
  const entries = draft?.snapshot.entries ?? [];
  const failures = entries.filter(e => e.images?.some(image => "error" in image));
  const toggle = (id: string) => setSelected(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const header = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      <PaneToolbar style={row}>
        <Button variant="ghost" icon="RefreshCw" loading={capture.isPending}
          disabled={creation.pending || capture.isPending} onPress={() => { creation.reset(); capture.mutate(); }}>
          {capture.isPending ? "读取会话…" : "重新加载"}
        </Button>
        <Button variant="ghost" icon="Link" onPress={openShares}>已分享链接</Button>
        <Button variant="ghost" icon="Settings2" onPress={openSettings}>服务设置</Button>
      </PaneToolbar>
      {link && <Card style={{ gap: 8 }}>
        <Badge label="分享链接已生成" tone="success" />
        <CodeText selectable>{link.url}</CodeText>
        <View style={row}>
          <CopyButton text={link.url} label="复制链接" copiedLabel="已复制" variant="secondary" />
          <ExternalLink href={link.url} onError={() => toast.error("无法打开阅读页")}>
            <Text style={{ color: colors.accentText, padding: 8 }}>打开阅读页</Text>
          </ExternalLink>
        </View>
      </Card>}
      {capture.error && <Alert tone="error" description={capture.error.message} />}
      {draft && <>
        <SettingsRow label="分享标题" hint="持有链接的任何人都可以阅读你选择的记录。">
          <TextInput value={title} onChangeText={setTitle} accessibilityLabel="分享标题" maxLength={200}
            style={{ color: colors.foreground, borderWidth: 1, borderColor: colors.border, padding: 8 }} />
        </SettingsRow>
        {failures.length > 0 && <Alert tone="warning"
          description={`${failures.length} 条记录的图片未保存。请恢复图片后重新加载，或取消选择这些记录。`} />}
        <View style={row}>
          <Badge label={`已选 ${selected.size} / ${entries.length} 条`} />
          <Button variant="ghost" onPress={() => setSelected(selectThrough(entries, entries.length - 1))}>全选</Button>
          <Button variant="ghost" onPress={() => setSelected(new Set())}>清空选择</Button>
        </View>
      </>}
    </View>
  );
  return (
    <View style={fill}>
      <View ref={viewport} onLayout={refresh} style={fill}>
        <FlatList ref={node => { list.current = node; }} key={draft?.draftId ?? "loading"} data={entries}
          keyExtractor={item => item.id} extraData={selected} ListHeaderComponent={header}
          contentContainerStyle={{ padding: 16, maxWidth: 800, width: "100%", alignSelf: "center" }}
          onScroll={refresh} scrollEventThrottle={100} onContentSizeChange={refresh}
          renderItem={({ item, index }) => (
            <PreviewEntry containerRef={node => { if (node) rows.set(index, node); else rows.delete(index); }}
              onLayout={refresh} item={item} index={index} selected={selected.has(item.id)}
              onToggle={() => toggle(item.id)} theme={theme} />
          )} />
      </View>
      {creation.error && <Alert tone="error" description={creation.error} />}
      <UploadProgress {...creation} colors={colors} />
      {draft && <View style={{ padding: 12, gap: 6, borderTopWidth: 1, borderColor: colors.border }}>
        <View style={row}>
          <CodeText size="xs" accessibilityLiveRegion="polite">已选 {selected.size} / {entries.length} 条</CodeText>
          <Button variant="secondary" size="sm" icon="ListStart" disabled={visibleEnd < 0 || creation.pending}
            onPress={() => setSelected(selectThrough(entries, visibleEnd))}>选择到这里</Button>
          <Button size="sm" icon="Share2" loading={creation.pending}
            disabled={creation.pending || !title.trim() || !selected.size || failures.some(e => selected.has(e.id))}
            onPress={() => creation.start({ draftId: draft.draftId, title, entryIds: [...selected] })}>
            {creation.pending ? "正在上传…" : "生成分享链接"}
          </Button>
        </View>
        <CodeText size="xs" tone="muted" numberOfLines={1}>
          {visibleEnd < 0 ? "向下滚动查看记录" : `选择至当前可见的第 ${visibleEnd + 1} 条，取消后续记录。`}
        </CodeText>
      </View>}
    </View>
  );
}
