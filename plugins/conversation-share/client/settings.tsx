import { useState } from "react";
import { View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Alert, Button, Loading, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { readConfig, saveConfig, testConnection } from "../shared/contracts";
import { unwrap } from "./rpc";

export function ConnectionSettings({ host }: PluginSurfaceProps) {
  const read = useRpc(readConfig);
  const save = useRpc(saveConfig);
  const test = useRpc(testConnection);
  const cache = useQueryClient();
  const queryKey = ["conversation-share", host.id, "config"];
  const config = useQuery({ queryKey, queryFn: () => read({}).then(unwrap) });
  const [url, setUrl] = useState<string>();
  const [token, setToken] = useState("");
  const testing = useMutation({ mutationFn: () => test({}).then(unwrap) });
  const saving = useMutation({
    mutationFn: () => save({ url: url ?? config.data?.url ?? "", token }).then(unwrap),
    onSuccess: data => {
      setToken("");
      setUrl(data.url);
      cache.setQueryData(queryKey, data);
      void cache.invalidateQueries({ queryKey: ["conversation-share", host.id, "shares"] });
    },
  });
  const busy = saving.isPending || testing.isPending;
  const error = config.error || saving.error || testing.error;
  if (config.isPending) return <Loading />;
  return (
    <SettingsSection title="分享服务">
      {config.data && <View key={config.dataUpdatedAt}>
        <SettingsInput label="服务地址" initialValue={url ?? config.data.url} onChangeText={setUrl}
          placeholder="https://share.example.com" disabled={busy} />
        <SettingsInput label="管理 Token" secureTextEntry initialValue={token} onChangeText={setToken}
          hint="更换服务地址时，请填写对应的 Token。" disabled={busy}
          placeholder={config.data.hasToken ? "已配置，留空保留当前 Token" : "粘贴服务器管理 Token"} />
        <SettingsRow label="连接">
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button disabled={busy} loading={saving.isPending}
              onPress={() => { testing.reset(); saving.mutate(); }}>保存配置</Button>
            <Button disabled={busy || !config.data.hasToken} variant="secondary" loading={testing.isPending}
              onPress={() => testing.mutate()}>测试已保存配置</Button>
          </View>
        </SettingsRow>
      </View>}
      {error ? <Alert tone="error" description={error.message} /> : testing.data ?
        <Alert tone="success" title={`连接成功 · v${testing.data.version}`}
          description={`连续 ${Number((testing.data.idleRetentionSeconds / 86400).toFixed(2))} 天无人访问的分享会自动移除`} />
        : saving.isSuccess && <Alert tone="success" title="配置已保存" />}
      {config.isError && <Button onPress={() => config.refetch()}>重试</Button>}
    </SettingsSection>
  );
}
