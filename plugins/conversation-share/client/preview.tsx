import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Text,
  View,
} from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import {
  Alert,
  Button,
  Card,
  CodeText,
  CopyButton,
  ExternalLink,
  FlatList,
  Icon,
} from "@getpaseo/plugin/client/ui";
import { preview, type Entry } from "../shared/contracts";
import { ErrorText, Field, Heading } from "./components";
import { palette, styles } from "./theme";
import { PreviewEntry } from "./entry";
import { selectThrough } from "./selection";
import { useVisibleEnd } from "./use-visible-end";
import { usePublication } from "./use-publication";
import { UploadProgress } from "./upload-progress";

type PreviewProps = PluginAgentPanelProps & {
  openSettings(): void;
  openShares(): void;
};
export function SharePreview(props: PreviewProps) {
  return <AgentPreview key={props.params.agentId} {...props} />;
}

function AgentPreview({
  params,
  theme,
  openSettings,
  openShares,
}: PreviewProps) {
  const c = palette(theme);
  const load = useRpc(preview);
  const creation = usePublication(params.agentId);
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [linkError, setLinkError] = useState<unknown>();
  const list = useRef<{
    scrollToOffset(params: { offset: number; animated?: boolean }): void;
  } | null>(null);
  const { viewport, rows, visibleEnd, refresh } = useVisibleEnd();
  const capture = useMutation({
    mutationFn: () => load({ agentId: params.agentId }),
    onSuccess: ({ snapshot }) => {
      setTitle(snapshot.title);
      setSelected(new Set(snapshot.entries.map((entry) => entry.id)));
    },
  });
  useEffect(() => {
    if (creation.data)
      list.current?.scrollToOffset({ offset: 0, animated: true });
  }, [creation.data?.id]);
  useEffect(() => {
    capture.mutate();
  }, []);
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const generate = () => {
    setLinkError(undefined);
    creation.start({
      draftId: capture.data!.draftId,
      title,
      entryIds: [...selected],
    });
  };
  const imageFailures =
    capture.data?.snapshot.entries.filter((entry) =>
      entry.images?.some((image) => "error" in image),
    ).length || 0;
  const header = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      <Heading
        theme={theme}
        title="分享会话"
        description="选择要分享的记录，生成只读链接。"
        icon="Share2"
      >
        <View style={styles.row}>
          <Button
            variant="ghost"
            size="sm"
            icon="RefreshCw"
            loading={capture.isPending}
            disabled={creation.isPending}
            onPress={() => {
              creation.reset();
              capture.mutate();
            }}
          >
            {capture.isPending ? "读取会话…" : "重新加载"}
          </Button>
          <Button variant="ghost" size="sm" icon="Link" onPress={openShares}>
            已分享链接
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
      {capture.data && !capture.isPending ? (
        <Card style={{ gap: 16 }}>
          <Field
            theme={theme}
            label="分享标题"
            value={title}
            onChangeText={setTitle}
            maxLength={200}
          />
          {imageFailures > 0 ? (
            <Alert
              tone="warning"
              description={`${imageFailures} 条记录的图片未保存。请查看记录中的原因，恢复图片后重新加载，或取消选择这些记录。`}
            />
          ) : null}
        </Card>
      ) : capture.isPending ? (
        <Card>
          <View style={styles.row}>
            <ActivityIndicator size="small" color={c.foregroundMuted} />
            <Text style={[styles.body, { color: c.foregroundMuted }]}>
              正在整理会话记录…
            </Text>
          </View>
        </Card>
      ) : null}
      {creation.data ? (
        <Card style={{ gap: 12 }}>
          <View style={styles.row}>
            <Icon name="CircleCheck" size={16} color={c.statusSuccess} />
            <Text style={[styles.heading, { color: c.foreground }]}>
              分享链接已生成
            </Text>
          </View>
          <CodeText selectable tone="muted" size="sm">
            {creation.data.url}
          </CodeText>
          <View style={styles.row}>
            <CopyButton
              text={creation.data.url}
              label="复制链接"
              copiedLabel="已复制"
              variant="secondary"
              size="sm"
            />
            <ExternalLink href={creation.data.url} onError={setLinkError}>
              <Text style={[styles.label, { color: c.foreground, padding: 8 }]}>
                打开阅读页
              </Text>
            </ExternalLink>
          </View>
        </Card>
      ) : null}
      <ErrorText error={capture.error || creation.error || linkError} />
      {capture.data && !capture.isPending ? (
        <View
          style={[
            styles.row,
            { justifyContent: "space-between", marginTop: 12 },
          ]}
        >
          <Text style={[styles.label, { color: c.foregroundMuted }]}>
            会话记录 · 已选 {selected.size} /{" "}
            {capture.data.snapshot.entries.length}
          </Text>
          <View style={styles.row}>
            <Button
              variant="ghost"
              size="sm"
              onPress={() =>
                setSelected(
                  new Set(
                    capture.data!.snapshot.entries.map((item) => item.id),
                  ),
                )
              }
            >
              全选
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onPress={() => setSelected(new Set())}
            >
              清空选择
            </Button>
          </View>
        </View>
      ) : null}
    </View>
  );
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View ref={viewport} onLayout={refresh} style={{ flex: 1, minHeight: 0 }}>
        <FlatList
          ref={(node) => {
            list.current = node;
          }}
          style={{ flex: 1 }}
          key={capture.data?.draftId || "loading"}
          data={capture.isPending ? [] : capture.data?.snapshot.entries || []}
          keyExtractor={(item) => item.id}
          extraData={selected}
          contentContainerStyle={styles.page}
          ListHeaderComponent={header}
          onScroll={refresh}
          scrollEventThrottle={100}
          onContentSizeChange={refresh}
          renderItem={({ item, index }) => (
            <PreviewEntry
              containerRef={(node) => {
                if (node) rows.set(index, node);
                else rows.delete(index);
              }}
              onLayout={refresh}
              item={item}
              index={index}
              selected={selected.has(item.id)}
              onToggle={() => toggle(item.id)}
              theme={theme}
            />
          )}
        />
      </View>
      {capture.data && !capture.isPending ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: c.border,
            backgroundColor: c.surface0,
          }}
        >
          <View
            style={[styles.page, { paddingTop: 12, paddingBottom: 12, gap: 8 }]}
          >
            <UploadProgress
              job={creation.job}
              reconnecting={creation.reconnecting}
              onCancel={creation.cancel}
              onRetry={creation.retry}
              theme={theme}
            />
            <View style={[styles.row, { justifyContent: "space-between" }]}>
              <Text
                accessibilityLiveRegion="polite"
                style={[styles.label, { color: c.foreground }]}
              >
                已选 {selected.size} / {capture.data.snapshot.entries.length} 条
              </Text>
              <Text style={[styles.caption, { color: c.foregroundMuted }]}>
                {visibleEnd >= 0
                  ? `当前看到第 ${visibleEnd + 1} 条`
                  : "向下滚动查看记录"}
              </Text>
            </View>
            <View style={[styles.row, { justifyContent: "space-between" }]}>
              <Button
                variant="secondary"
                size="sm"
                icon="ListStart"
                disabled={visibleEnd < 0 || creation.isPending}
                onPress={() => {
                  setSelected(
                    selectThrough(capture.data!.snapshot.entries, visibleEnd),
                  );
                }}
              >
                选择到这里
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon="Share2"
                loading={creation.isPending}
                disabled={!title.trim() || !selected.size}
                onPress={generate}
              >
                {creation.isPending ? "正在上传…" : "生成分享链接"}
              </Button>
            </View>
            <Text style={[styles.caption, { color: c.foregroundMuted }]}>
              选择从开头到当前可见的最后一条，取消后续记录。
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
