import { useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Badge,
  Button,
  Card,
  CodeText,
  CopyButton,
  EmptyState,
  ExternalLink,
  FlatList,
  Icon,
  SearchField,
} from "@getpaseo/plugin/client/ui";
import { listShares, deleteShare } from "../shared/contracts";
import { ErrorText, Heading } from "./components";
import { palette, styles } from "./theme";

export function SharedLinks({
  theme,
  openSettings,
}: PluginSurfaceProps & { openSettings(): void }) {
  const c = palette(theme);
  const list = useRpc(listShares);
  const remove = useRpc(deleteShare);
  const [confirmId, setConfirmId] = useState<string>();
  const [query, setQuery] = useState("");
  const [linkError, setLinkError] = useState<unknown>();
  const shares = useInfiniteQuery({
    queryKey: ["conversation-share", "shares"],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => list({ offset: pageParam }),
    getNextPageParam: (last) => last.nextOffset ?? undefined,
  });
  const deletion = useMutation({
    mutationFn: (id: string) => remove({ id }),
    onSuccess: async () => {
      setConfirmId(undefined);
      await shares.refetch();
    },
  });
  const allShares = useMemo(
    () => shares.data?.pages.flatMap((page) => page.shares) ?? [],
    [shares.data],
  );
  const filteredShares = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return allShares;
    return allShares.filter(
      (item) =>
        item.title.toLowerCase().includes(trimmed) ||
        item.url.toLowerCase().includes(trimmed),
    );
  }, [allShares, query]);

  return (
    <FlatList
      data={filteredShares}
      keyExtractor={(item) => item.id}
      contentContainerStyle={styles.page}
      ListHeaderComponent={
        <View style={{ gap: 12, marginBottom: 12 }}>
          <Heading
            theme={theme}
            title="已分享链接"
            description="管理已发布的会话，复制链接分享给同事。"
            icon="Link"
          >
            <View style={styles.row}>
              <Button
                variant="ghost"
                size="sm"
                icon="RefreshCw"
                loading={shares.isFetching}
                onPress={() => {
                  void shares.refetch();
                }}
              >
                {shares.isFetching ? "加载中…" : "刷新"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon="Settings2"
                onPress={openSettings}
              >
                服务设置
              </Button>
            </View>
          </Heading>
          {allShares.length > 0 ? (
            <SearchField
              value={query}
              onChangeText={setQuery}
              placeholder="筛选标题或链接…"
              fullWidth
              clearOnEscape
            />
          ) : null}
          <ErrorText error={shares.error || deletion.error || linkError} />
        </View>
      }
      ListEmptyComponent={
        shares.isPending ? (
          <View style={styles.row}>
            <ActivityIndicator size="small" color={c.foregroundMuted} />
            <Text style={[styles.body, { color: c.foregroundMuted }]}>
              读取分享链接…
            </Text>
          </View>
        ) : !shares.error ? (
          query.trim() ? (
            <EmptyState
              icon="Search"
              title="未找到匹配的分享"
              description="试试其他关键词，或清空筛选条件。"
              action={
                <Button variant="secondary" size="sm" onPress={() => setQuery("")}>
                  清空筛选
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon="MessagesSquare"
              title="还没有分享链接"
              description="在会话中输入 /share，或通过 ⌘K 选择「分享当前会话」创建链接。"
            />
          )
        ) : null
      }
      ListFooterComponent={
        shares.hasNextPage ? (
          <Button
            variant="secondary"
            icon="ChevronDown"
            loading={shares.isFetchingNextPage}
            onPress={() => {
              void shares.fetchNextPage();
            }}
          >
            加载更多
          </Button>
        ) : null
      }
      renderItem={({ item }) => (
        <Card style={{ marginBottom: 12, gap: 12 }}>
          <View
            style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}
          >
            <Text
              style={[
                styles.heading,
                { color: c.foreground, flex: 1, minWidth: 0 },
              ]}
            >
              {item.title}
            </Text>
            <Badge label={`${item.entryCount} 条记录`} tone="neutral" size="sm" />
          </View>
          <View style={styles.row}>
            <Icon name="Clock" size={12} color={c.foregroundMuted} />
            <Text style={[styles.caption, { color: c.foregroundMuted }]}>
              最后访问 {new Date(item.lastAccessedAt).toLocaleString()}
            </Text>
          </View>
          <Card inset style={{ padding: 12 }}>
            <CodeText selectable tone="muted" size="sm">
              {item.url}
            </CodeText>
          </Card>
          <View style={[styles.row, { justifyContent: "space-between" }]}>
            <View style={styles.row}>
              <CopyButton
                text={item.url}
                label="复制链接"
                copiedLabel="已复制"
                variant="secondary"
                size="sm"
              />
              <ExternalLink href={item.url} onError={setLinkError}>
                <Text
                  style={[styles.label, { color: c.foreground, padding: 8 }]}
                >
                  打开
                </Text>
              </ExternalLink>
            </View>
            {confirmId !== item.id ? (
              <Button
                variant="ghost"
                size="sm"
                icon="Trash2"
                onPress={() => setConfirmId(item.id)}
              >
                删除
              </Button>
            ) : null}
          </View>
          {confirmId === item.id ? (
            <View
              style={{
                gap: 12,
                paddingTop: 12,
                borderTopWidth: 1,
                borderTopColor: c.borderSubtle,
              }}
            >
              <Text style={[styles.body, { color: c.foreground }]}>
                删除后，此链接将无法访问。
              </Text>
              <View style={styles.row}>
                <Button
                  variant="destructive"
                  size="sm"
                  icon="Trash2"
                  loading={deletion.isPending}
                  onPress={() => deletion.mutate(item.id)}
                >
                  确认删除
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onPress={() => setConfirmId(undefined)}
                >
                  取消
                </Button>
              </View>
            </View>
          ) : null}
        </Card>
      )}
    />
  );
}
