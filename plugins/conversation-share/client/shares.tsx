import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { FlatList, ExternalLink, copyText } from "@getpaseo/plugin/client/ui";
import { listShares, deleteShare } from "../shared/contracts";
import { Action, Card, ErrorText, Heading } from "./components";
import { monoText, palette, radius, styles } from "./theme";

export function SharedLinks({
  theme,
  openSettings,
}: PluginSurfaceProps & { openSettings(): void }) {
  const c = palette(theme);
  const list = useRpc(listShares);
  const remove = useRpc(deleteShare);
  const [confirmId, setConfirmId] = useState<string>();
  const [copiedId, setCopiedId] = useState<string>();
  const [copyError, setCopyError] = useState<unknown>();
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
  return (
    <FlatList
      data={shares.data?.pages.flatMap((page) => page.shares) || []}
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
              <Action
                theme={theme}
                quiet
                icon="RefreshCw"
                busy={shares.isFetching}
                onPress={() => {
                  void shares.refetch();
                }}
              >
                {shares.isFetching ? "加载中…" : "刷新"}
              </Action>
              <Action
                theme={theme}
                quiet
                icon="Settings2"
                onPress={openSettings}
              >
                服务设置
              </Action>
            </View>
          </Heading>
          <ErrorText
            error={shares.error || deletion.error || copyError}
            theme={theme}
          />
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
          <Card
            theme={theme}
            style={{ paddingVertical: 32, alignItems: "center", gap: 8 }}
          >
            <Icon name="MessagesSquare" size={24} color={c.foregroundMuted} />
            <Text
              style={[styles.heading, { color: c.foreground, marginTop: 8 }]}
            >
              还没有分享链接
            </Text>
            <Text
              style={[
                styles.body,
                {
                  color: c.foregroundMuted,
                  textAlign: "center",
                  maxWidth: 280,
                },
              ]}
            >
              在会话中点击「分享」，或输入 /share 创建链接。
            </Text>
          </Card>
        ) : null
      }
      ListFooterComponent={
        shares.hasNextPage ? (
          <Action
            theme={theme}
            icon="ChevronDown"
            busy={shares.isFetchingNextPage}
            onPress={() => {
              void shares.fetchNextPage();
            }}
          >
            加载更多
          </Action>
        ) : null
      }
      renderItem={({ item }) => (
        <Card theme={theme} style={{ marginBottom: 12 }}>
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
            <Text
              style={[
                styles.caption,
                {
                  color: c.foregroundMuted,
                  backgroundColor: c.inset,
                  borderRadius: radius.chip,
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                },
              ]}
            >
              {item.entryCount} 条记录
            </Text>
          </View>
          <View style={styles.row}>
            <Icon name="Clock" size={12} color={c.foregroundMuted} />
            <Text style={[styles.caption, { color: c.foregroundMuted }]}>
              最后访问 {new Date(item.lastAccessedAt).toLocaleString()}
            </Text>
          </View>
          <View
            style={{
              backgroundColor: c.inset,
              borderRadius: radius.block,
              padding: 12,
            }}
          >
            <Text
              {...monoText}
              selectable
              style={[styles.code, { color: c.foregroundMuted }]}
            >
              {item.url}
            </Text>
          </View>
          <View style={[styles.row, { justifyContent: "space-between" }]}>
            <View style={styles.row}>
              <Action
                theme={theme}
                icon={copiedId === item.id ? "Check" : "Copy"}
                onPress={() => {
                  void copyText(item.url)
                    .then(() => setCopiedId(item.id))
                    .catch(setCopyError);
                }}
              >
                {copiedId === item.id ? "已复制" : "复制链接"}
              </Action>
              <ExternalLink href={item.url} onError={setCopyError}>
                <Text
                  style={[styles.label, { color: c.foreground, padding: 8 }]}
                >
                  打开
                </Text>
              </ExternalLink>
            </View>
            {confirmId !== item.id ? (
              <Action
                theme={theme}
                quiet
                icon="Trash2"
                onPress={() => setConfirmId(item.id)}
              >
                删除
              </Action>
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
                <Action
                  theme={theme}
                  danger
                  icon="Trash2"
                  busy={deletion.isPending}
                  onPress={() => deletion.mutate(item.id)}
                >
                  确认删除
                </Action>
                <Action
                  theme={theme}
                  quiet
                  onPress={() => setConfirmId(undefined)}
                >
                  取消
                </Action>
              </View>
            </View>
          ) : null}
        </Card>
      )}
    />
  );
}
