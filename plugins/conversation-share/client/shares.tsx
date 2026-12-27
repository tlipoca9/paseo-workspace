import { useState } from "react";
import { Text, View } from "react-native";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Alert, Badge, Button, Card, CodeText, CopyButton, EmptyState, ExternalLink,
  FlatList, Modal, PaneToolbar, SearchField, useToast,
} from "@getpaseo/plugin/client/ui";
import { formatRelativeTime } from "@paseo-ws/kit/shared";
import { listShares, deleteShare, type Summary } from "../shared/contracts";
import { unwrap } from "./rpc";

const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as const;

export function SharedLinks({ theme: { colors }, host, openSettings }: PluginSurfaceProps & { openSettings(): void }) {
  const list = useRpc(listShares);
  const remove = useRpc(deleteShare);
  const toast = useToast();
  const [selected, select] = useState<Summary>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [query, setQuery] = useState("");
  const shares = useInfiniteQuery({
    queryKey: ["conversation-share", host.id, "shares"], initialPageParam: 0,
    queryFn: ({ pageParam }) => list({ offset: pageParam }).then(unwrap),
    getNextPageParam: last => last.nextOffset ?? undefined,
  });
  const deletion = useMutation({
    mutationFn: (id: string) => remove({ id }).then(unwrap),
    onSuccess: async () => {
      setConfirmOpen(false);
      await shares.refetch();
    },
  });
  const all = shares.data?.pages.flatMap(page => page.shares) ?? [];
  const term = query.trim().toLowerCase();
  const filtered = all.filter(item => item.title.toLowerCase().includes(term) || item.url.toLowerCase().includes(term));
  return (
    <View style={{ flex: 1 }}>
      <PaneToolbar style={row}>
        <View style={{ flex: 1, minWidth: 150 }}>
          <SearchField value={query} onChangeText={setQuery} placeholder="筛选标题或链接…"
            accessibilityLabel="筛选已分享链接" fullWidth clearOnEscape />
        </View>
        <Button variant="ghost" icon="RefreshCw" loading={shares.isFetching} disabled={shares.isFetching}
          onPress={() => shares.refetch()}>刷新</Button>
        <Button variant="ghost" icon="Settings2" onPress={openSettings}>服务设置</Button>
      </PaneToolbar>
      {shares.error && <Alert tone="error" description={shares.error.message} />}
      <FlatList data={filtered} keyExtractor={item => item.id}
        contentContainerStyle={{ padding: 16, maxWidth: 800, width: "100%", alignSelf: "center" }}
        ListEmptyComponent={shares.error ? null : <EmptyState icon={term ? "Search" : "Link"}
          title={shares.isPending ? "正在读取分享链接…" : term ? "未找到匹配的分享" : "还没有分享链接"}
          description={shares.isPending ? undefined : term ? "试试其他关键词或清空筛选。" : "在会话中输入 /share 创建链接。"} />}
        ListFooterComponent={shares.hasNextPage ? <Button variant="secondary" disabled={shares.isFetching}
          loading={shares.isFetchingNextPage} onPress={() => shares.fetchNextPage()}>加载更多</Button> : null}
        renderItem={({ item }) => (
          <Card style={{ marginBottom: 12, gap: 10 }}>
            <View style={row}>
              <Text style={{ flex: 1, color: colors.foreground, fontWeight: "600" }}>{item.title}</Text>
              <Badge label={`${item.entryCount} 条记录`} />
            </View>
            <CodeText tone="muted" size="xs">最后访问 {formatRelativeTime(Date.parse(item.lastAccessedAt))}</CodeText>
            <CodeText selectable>{item.url}</CodeText>
            <View style={row}>
              <CopyButton text={item.url} label="复制链接" copiedLabel="已复制" variant="secondary" />
              <ExternalLink href={item.url} onError={() => toast.error("无法打开链接")}>
                <Text style={{ color: colors.accentText, padding: 8 }}>打开</Text>
              </ExternalLink>
              <Button icon="Trash2" variant="ghost" disabled={deletion.isPending}
                onPress={() => { deletion.reset(); select(item); setConfirmOpen(true); }}>删除</Button>
            </View>
          </Card>
        )} />
      <Modal title="删除分享链接" open={confirmOpen} onOpenChange={open => {
        if (!open && !deletion.isPending) setConfirmOpen(false);
      }}>
        <Modal.Content>
          {selected && <>
            <Alert tone="warning" title={selected.title} description="删除后，此链接将无法访问。" />
            <CodeText selectable>{selected.url}</CodeText>
            {deletion.error && <Alert tone="error" description={deletion.error.message} />}
            <View style={row}>
              <Button variant="ghost" disabled={deletion.isPending} onPress={() => setConfirmOpen(false)}>取消</Button>
              <Button variant="destructive" loading={deletion.isPending} disabled={deletion.isPending}
                onPress={() => deletion.mutate(selected.id)}>确认删除</Button>
            </View>
          </>}
        </Modal.Content>
      </Modal>
    </View>
  );
}
