import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Alert, Button, Card } from "@getpaseo/plugin/client/ui";
import { readConfig, saveConfig, testConnection } from "../shared/contracts";
import { ErrorText, Field, Heading } from "./components";
import { palette, styles } from "./theme";

export function ConnectionSettings({ theme }: PluginSurfaceProps) {
  const c = palette(theme);
  const read = useRpc(readConfig);
  const save = useRpc(saveConfig);
  const test = useRpc(testConnection);
  const config = useQuery({
    queryKey: ["conversation-share", "config"],
    queryFn: () => read({}),
  });
  const [url, setUrl] = useState<string | undefined>();
  const [token, setToken] = useState("");
  const saving = useMutation({
    mutationFn: async () => {
      const result = await save({ url: url ?? config.data?.url ?? "", token });
      setToken("");
      setUrl(result.url);
      await config.refetch();
      return result;
    },
  });
  const testing = useMutation({ mutationFn: () => test({}) });
  return (
    <View style={styles.page}>
      <Heading
        theme={theme}
        title="分享服务"
        description="连接你的服务器，发布和管理会话分享。"
        icon="Server"
      />
      <View style={styles.stack}>
        {config.isPending ? (
          <View style={styles.row}>
            <ActivityIndicator size="small" color={c.foregroundMuted} />
            <Text style={[styles.body, { color: c.foregroundMuted }]}>
              读取配置…
            </Text>
          </View>
        ) : null}
        {config.data ? (
          <Card style={{ gap: 20 }}>
            <Field
              theme={theme}
              label="服务地址"
              value={url ?? config.data.url}
              placeholder="https://share.example.com"
              onChangeText={setUrl}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              editable={!saving.isPending}
            />
            <Field
              theme={theme}
              label="管理 Token"
              value={token}
              secureTextEntry
              placeholder={
                config.data.hasToken
                  ? "已配置，留空保留当前 Token"
                  : "粘贴服务器管理 Token"
              }
              help="更换服务地址时，需要填写对应的 Token。"
              onChangeText={setToken}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!saving.isPending}
            />
            <View style={{ height: 1, backgroundColor: c.borderSubtle }} />
            <View style={styles.row}>
              <Button
                variant="primary"
                icon="Check"
                loading={saving.isPending}
                disabled={!config.data}
                onPress={() => {
                  testing.reset();
                  saving.mutate();
                }}
              >
                {saving.isPending ? "保存中…" : "保存配置"}
              </Button>
              <Button
                variant="secondary"
                icon="Plug"
                loading={testing.isPending}
                disabled={!config.data.hasToken || saving.isPending}
                onPress={() => testing.mutate()}
              >
                {testing.isPending ? "连接中…" : "测试已保存配置"}
              </Button>
            </View>
          </Card>
        ) : null}
        {testing.data ? (
          <Alert
            tone="success"
            title={`连接成功 · v${testing.data.version}`}
            description={`连续 ${Number((testing.data.idleRetentionSeconds / 86400).toFixed(2))} 天无人访问的分享会自动移除`}
          />
        ) : saving.isSuccess ? (
          <Alert tone="success" description="配置已保存" />
        ) : null}
        <ErrorText error={config.error || saving.error || testing.error} />
        {config.isError ? (
          <Button
            variant="secondary"
            icon="RefreshCw"
            onPress={() => {
              void config.refetch();
            }}
          >
            重试
          </Button>
        ) : null}
      </View>
    </View>
  );
}
