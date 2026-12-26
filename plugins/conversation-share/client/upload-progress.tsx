import { View } from "react-native";
import { Alert, Badge, Button, Card, CodeText, StatusDot } from "@getpaseo/plugin/client/ui";
import { formatBytes, formatDuration } from "@paseo-ws/kit/shared";
import type { PluginTheme } from "@getpaseo/plugin";
import { isPublishing } from "../shared/publication";
import type { usePublication } from "./use-publication";

export function UploadProgress({ job, busy, reconnecting, control, colors }:
  ReturnType<typeof usePublication> & { colors: PluginTheme["colors"] }) {
  if (!job || job.phase === "completed") return null;
  const active = isPublishing(job);
  const elapsed = Date.now() - job.startedAt;
  const speed = elapsed >= 1000 ? (job.sentBytes - (job.resumedBytes ?? 0)) * 1000 / elapsed : 0;
  const percent = job.totalBytes ? Math.floor(100 * job.sentBytes / job.totalBytes) : 0;
  const label = {
    preparing: "正在准备并压缩", uploading: `正在上传 · ${percent}%`, saving: "正在校验并保存",
    failed: "上传失败", canceled: "上传已取消",
  }[job.phase];
  return (
    <Card style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <StatusDot status={active ? "running" : job.error ? "danger" : "warning"} />
        <Badge label={label} />
        <CodeText size="xs">{job.entryCount} 条 · {job.imageCount} 张图片 {active && formatDuration(elapsed)}</CodeText>
        <Button size="sm" variant="ghost" disabled={busy} onPress={control}>{active ? "取消上传" : "继续上传"}</Button>
      </View>
      {job.totalBytes > 0 && <>
        <View accessibilityRole="progressbar" accessibilityLabel="上传进度" accessibilityValue={{ min: 0, max: 100, now: percent }}
          style={{ backgroundColor: colors.border }}>
          <View style={{ height: 5, width: `${percent}%`, backgroundColor: colors.accent }} />
        </View>
        <CodeText size="xs" tone="muted">
          {formatBytes(job.sentBytes)} / {formatBytes(job.totalBytes)} · 原始 {formatBytes(job.originalBytes)}
          {` · 分块 ${job.completedChunks ?? 0}/${job.totalChunks}`}
          {job.resumedBytes ? ` · 从 ${formatBytes(job.resumedBytes)} 继续` : ""}
          {job.phase === "uploading" && speed > 0 &&
            ` · 平均 ${formatBytes(speed)}/s · 剩余 ${formatDuration(1000 * (job.totalBytes - job.sentBytes) / speed)}`}
        </CodeText>
      </>}
      {job.error && <Alert tone="error" description={job.error} />}
      {active && <CodeText size="xs" tone="muted" accessibilityLiveRegion="polite">
        {reconnecting ? "暂时无法获取进度，正在重新连接…" : "可关闭面板，重新打开后继续查看进度"}
      </CodeText>}
    </Card>
  );
}
