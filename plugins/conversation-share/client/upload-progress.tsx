import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import type { Publication } from "../shared/contracts";
import { isPublishing } from "../shared/publication";
import { Action, type Theme } from "./components";
import { palette, radius, styles } from "./theme";

function size(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function duration(seconds: number) {
  return seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分钟`;
}

export function UploadProgress({
  job,
  reconnecting,
  onCancel,
  onRetry,
  theme,
}: {
  job: Publication | null;
  reconnecting: boolean;
  onCancel(): void;
  onRetry(): void;
  theme: Theme;
}) {
  const c = palette(theme);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!isPublishing(job)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [job?.id, isPublishing(job)]);
  if (!job || job.phase === "completed") return null;
  const percent = job.totalBytes
    ? Math.floor((job.sentBytes / job.totalBytes) * 100)
    : 0;
  const active = isPublishing(job);
  const elapsed = Math.max(0, (now - job.startedAt) / 1000);
  const speed =
    elapsed >= 1 ? (job.sentBytes - (job.resumedBytes || 0)) / elapsed : 0;
  const remaining = speed
    ? Math.ceil((job.totalBytes - job.sentBytes) / speed)
    : 0;
  const label = {
    preparing: "正在准备并压缩图片",
    uploading: `正在上传 · ${percent}%`,
    saving: "上传完成，正在校验并保存分享",
    failed: "上传失败",
    canceled: "上传已取消",
    completed: "分享已生成",
  }[job.phase];
  return (
    <View
      style={{
        gap: 8,
        padding: 12,
        borderRadius: radius.card,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.card,
      }}
    >
      <View style={[styles.row, { justifyContent: "space-between" }]}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.label, { color: c.foreground }]}
          >
            {label}
          </Text>
          <Text style={[styles.caption, { color: c.foregroundMuted }]}>
            {job.entryCount} 条记录 · {job.imageCount} 张图片
            {active
              ? ` · 已用 ${Math.max(0, Math.floor((now - job.startedAt) / 1000))} 秒`
              : ""}
          </Text>
        </View>
        {active ? (
          <Action theme={theme} quiet onPress={onCancel}>
            取消上传
          </Action>
        ) : (
          <Action theme={theme} quiet onPress={onRetry}>
            继续上传
          </Action>
        )}
      </View>
      {job.phase === "uploading" || job.phase === "saving" ? (
        <>
          <View
            accessibilityRole="progressbar"
            accessibilityValue={{
              min: 0,
              max: 100,
              now: percent,
              text: `${percent}%`,
            }}
            style={{
              height: 6,
              borderRadius: 3,
              overflow: "hidden",
              backgroundColor: c.border,
            }}
          >
            <View
              style={{
                height: 6,
                width: `${percent}%`,
                backgroundColor: c.accent,
              }}
            />
          </View>
          <Text style={[styles.caption, { color: c.foregroundMuted }]}>
            {size(job.sentBytes)} / {size(job.totalBytes)} · 原始{" "}
            {size(job.originalBytes)}
          </Text>
          {job.totalChunks ? (
            <Text style={[styles.caption, { color: c.foregroundMuted }]}>
              已保存 {job.completedChunks || 0} / {job.totalChunks} 个分块
              {job.resumedBytes ? ` · 从 ${size(job.resumedBytes)} 继续` : ""}
            </Text>
          ) : null}
          {job.phase === "uploading" && speed > 0 && remaining > 0 ? (
            <Text style={[styles.caption, { color: c.foregroundMuted }]}>
              平均 {(speed / 1024).toFixed(0)} KiB/s · 预计还需{" "}
              {duration(remaining)}
            </Text>
          ) : null}
        </>
      ) : job.phase === "preparing" ? (
        <ActivityIndicator size="small" color={c.foregroundMuted} />
      ) : null}
      {job.phase === "failed" ? (
        <Text style={[styles.caption, { color: c.statusDanger }]}>
          {job.error}
        </Text>
      ) : null}
      {reconnecting ? (
        <Text style={[styles.caption, { color: c.foregroundMuted }]}>
          暂时无法获取进度，正在重新连接上传任务…
        </Text>
      ) : active ? (
        <Text style={[styles.caption, { color: c.foregroundMuted }]}>
          可关闭面板，重新打开后继续查看进度
        </Text>
      ) : null}
    </View>
  );
}
