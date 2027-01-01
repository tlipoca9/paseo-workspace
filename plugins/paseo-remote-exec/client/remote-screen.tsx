import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import {
  useAgent,
  useRpc,
  useWorkspace,
  type PluginHostNavigationActions,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  Alert,
  Badge,
  Button,
  CopyButton,
  EmptyState,
  Icon,
  IconButton,
  Modal,
  SearchField,
  SegmentedControl,
  StatusDot,
  useToast,
  type BadgeTone,
} from "@getpaseo/plugin/client/ui";
import type { createSubscriptionStore } from "@paseo-ws/kit/client";
import { formatBytes, formatDuration, formatRelativeTime } from "@paseo-ws/kit/shared";
import {
  remoteExecClearQuarantineRpc,
  remoteExecKillRpc,
  remoteExecLogsRpc,
  remoteExecRefreshRpc,
  type DashboardHostEntry,
  type HostActiveJobSummary,
  type HostDisplayStatus,
  type JobOwner,
  type JobStatus,
  type RemoteDashboardSnapshot,
  type RemoteJobSnapshot,
} from "../shared/contracts.ts";
import {
  DEFAULT_JOBS_PANE_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampSplitRatio,
  computeCpuUsedPct,
  computeJobDurationMs,
  computeMemoryUsedPct,
  computeSplitRatioFromDelta,
  filterHosts,
  filterJobs,
  formatCommandPreview,
  formatJobNameTag,
  formatToolchainChips,
  hostStatusLabel,
  isActiveJobStatus,
  isHostIssue,
  jobStatusLabel,
  prepareLogView,
  shortAgentFallback,
  shouldAllowCommandExpand,
  sortToolchains,
  splitLogHighlightSegments,
  summarizeFleet,
  type HostFilter,
  type JobFilter,
  type PreparedLogLine,
  type PrettyJsonPref,
} from "./remote-model.ts";

type DashboardStore = ReturnType<typeof createSubscriptionStore<RemoteDashboardSnapshot | null>>;

const MODAL_CONTENT_STYLE = { padding: 0, gap: 0, flex: 1 };
const LOG_PAGE_BYTES = 65_536;
const MAX_LOG_PAGE_BYTES = 262_144;
const SPLIT_RATIO_STORAGE_KEY = "paseo-remote-exec:jobs-pane-ratio";

function readStoredSplitRatio(): number {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_JOBS_PANE_RATIO;
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return DEFAULT_JOBS_PANE_RATIO;
    return clampSplitRatio(Number.parseFloat(raw));
  } catch {
    return DEFAULT_JOBS_PANE_RATIO;
  }
}

function writeStoredSplitRatio(ratio: number): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, ratio.toFixed(4));
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

const JOB_BADGE_TONES: Record<JobStatus, BadgeTone> = {
  queued: "warning",
  syncing: "info",
  running: "accent",
  succeeded: "success",
  failed: "danger",
  timed_out: "warning",
  canceled: "neutral",
};

function statusDotForJob(status: JobStatus): "running" | "success" | "danger" | "warning" | null {
  if (status === "running" || status === "syncing") return "running";
  if (status === "succeeded") return "success";
  if (status === "failed") return "danger";
  if (status === "queued" || status === "timed_out") return "warning";
  return null;
}

function statusDotForHost(
  host: DashboardHostEntry,
): "running" | "success" | "danger" | "warning" {
  if (host.status === "probing") return "running";
  if (host.status === "offline" || host.status === "auth_failed" || host.status === "timeout") {
    return "danger";
  }
  if (host.quarantinedResources.length > 0) return "warning";
  if (host.capacity.runningCount > 0) return "running";
  return "success";
}

function hostAccentState(host: DashboardHostEntry): "busy" | "idle" | "warn" | "danger" {
  if (host.status === "offline" || host.status === "auth_failed" || host.status === "timeout") {
    return "danger";
  }
  if (host.quarantinedResources.length > 0 || host.status === "probing") return "warn";
  if (host.capacity.runningCount > 0 || host.capacity.queuedCount > 0) return "busy";
  return "idle";
}

function trackCardGlow(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--re-mx", `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty("--re-my", `${Math.round(event.clientY - rect.top)}px`);
}

function ElapsedTime({
  job,
}: {
  job: Pick<RemoteJobSnapshot, "status" | "enqueuedAt" | "startedAt" | "finishedAt">;
}) {
  const active = isActiveJobStatus(job.status);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return <span className="re-job-elapsed">{formatDuration(computeJobDurationMs(job, now))}</span>;
}

function WorkspaceTag({ workspaceId }: { workspaceId: string }) {
  const label = useWorkspace(workspaceId, (ws) => ws.title || ws.name || ws.projectDisplayName);
  if (!label) return null;
  return (
    <span className="re-agent-ws" title={label}>
      · {label}
    </span>
  );
}

function LiveAgentChip({
  agentId,
  fallbackTitle,
  fallbackWorkspaceId,
  navigation,
  onNavigate,
}: {
  agentId: string;
  fallbackTitle: string | null;
  fallbackWorkspaceId: string | null;
  navigation?: PluginHostNavigationActions;
  onNavigate?: () => void;
}) {
  const toast = useToast();
  const live = useAgent(agentId, (a) => ({
    title: a.title,
    workspaceId: a.workspaceId,
  }));
  const title = live?.title || shortAgentFallback(agentId, fallbackTitle);
  const workspaceId = live?.workspaceId ?? fallbackWorkspaceId;
  const canOpen = Boolean(navigation);
  return (
    <button
      type="button"
      className="re-agent-pill"
      disabled={!canOpen}
      title={canOpen ? `跳转到 Agent: ${title}` : title}
      onClick={() => {
        if (!navigation) return;
        try {
          navigation.openAgent({ agentId });
          onNavigate?.();
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "无法打开对应 Agent 会话");
        }
      }}
    >
      <Icon name="Bot" size={12} />
      <span className="re-agent-title">{title}</span>
      {workspaceId && <WorkspaceTag workspaceId={workspaceId} />}
    </button>
  );
}

function AgentOwnerBadge({
  owner,
  navigation,
  onNavigate,
}: {
  owner: JobOwner;
  navigation?: PluginHostNavigationActions;
  onNavigate?: () => void;
}) {
  if (!owner.agentId) {
    return (
      <button type="button" className="re-agent-pill" disabled>
        <Icon name="Bot" size={12} />
        <span className="re-agent-title">{shortAgentFallback(null, owner.agentTitle)}</span>
      </button>
    );
  }
  return (
    <LiveAgentChip
      agentId={owner.agentId}
      fallbackTitle={owner.agentTitle}
      fallbackWorkspaceId={owner.workspaceId}
      navigation={navigation}
      onNavigate={onNavigate}
    />
  );
}

function ActiveJobItem({
  job,
  busyKill,
  navigation,
  onOpenLogs,
  onKill,
  onNavigate,
  showFullCommand = false,
}: {
  job: HostActiveJobSummary;
  busyKill: boolean;
  navigation?: PluginHostNavigationActions;
  onOpenLogs: (jobId: string) => void;
  onKill: (jobId: string) => void;
  onNavigate?: () => void;
  showFullCommand?: boolean;
}) {
  const preview = formatCommandPreview(job.command);
  const nameTag = formatJobNameTag(job.name, job.command);
  const scopeText = job.repoName
    ? `${job.repoName}${job.slotId !== null ? ` · slot-${job.slotId}` : ""}`
    : job.cwd ?? job.syncMode;
  const dot = statusDotForJob(job.status);

  return (
    <div className="re-job-card" data-status={job.status}>
      <div className="re-job-top">
        <div className="re-job-top-left">
          {dot && <StatusDot status={dot} accessibilityLabel={jobStatusLabel(job.status, job.queuePosition)} />}
          <Badge size="xs" tone={JOB_BADGE_TONES[job.status]} label={jobStatusLabel(job.status, job.queuePosition)} />
          <AgentOwnerBadge owner={job.owner} navigation={navigation} onNavigate={onNavigate} />
        </div>
        <ElapsedTime
          job={{
            status: job.status,
            enqueuedAt: job.enqueuedAt,
            startedAt: job.startedAt,
            finishedAt: null,
          }}
        />
      </div>

      <div className="re-job-cmd-row">
        {nameTag && (
          <span className="re-job-name-tag" title={nameTag}>
            {nameTag}
          </span>
        )}
        <div
          className={showFullCommand ? "re-job-cmd re-job-cmd-multi" : "re-job-cmd"}
          title={job.command}
        >
          {showFullCommand
            ? job.command.trim()
            : `${preview.firstLine}${preview.extraLines > 0 ? ` (+${preview.extraLines} lines)` : ""}`}
        </div>
      </div>

      <div className="re-job-foot">
        <span className="re-job-scope" title={scopeText}>
          {scopeText}
        </span>
        <div className="re-job-actions">
          <Button size="sm" variant="ghost" icon="FileText" onPress={() => onOpenLogs(job.jobId)}>
            日志
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="Square"
            disabled={busyKill}
            onPress={() => onKill(job.jobId)}
          >
            终止
          </Button>
        </div>
      </div>
    </div>
  );
}

function isInteractiveCardClick(event: MouseEvent<HTMLElement>): boolean {
  const target = event.target as HTMLElement | null;
  if (target?.closest("button, a, input, textarea, select, [role='button']")) {
    return true;
  }
  const selection = typeof window !== "undefined" ? window.getSelection?.()?.toString() : "";
  return Boolean(selection && selection.length > 0);
}

function HostCard({
  host,
  killingIds,
  clearingHost,
  forceReadyHosts,
  navigation,
  onOpenDetail,
  onOpenLogs,
  onKill,
  onClearQuarantine,
}: {
  host: DashboardHostEntry;
  killingIds: ReadonlySet<string>;
  clearingHost: string | null;
  forceReadyHosts: ReadonlySet<string>;
  navigation?: PluginHostNavigationActions;
  onOpenDetail: (hostName: string) => void;
  onOpenLogs: (jobId: string) => void;
  onKill: (jobId: string) => void;
  onClearQuarantine: (hostName: string, force: boolean) => void;
}) {
  const { visible: tcVisible, hiddenCount: tcHidden } = useMemo(
    () => formatToolchainChips(host.toolchains, 5),
    [host.toolchains],
  );
  const maxSlots = host.capacity.maxConcurrency;
  const occupancyLabel =
    host.status !== "online"
      ? hostStatusLabel(host.status)
      : host.capacity.runningCount > 0 || host.capacity.queuedCount > 0
        ? `${host.capacity.runningCount}/${maxSlots} 占用${host.capacity.queuedCount > 0 ? ` · +${host.capacity.queuedCount} 排队` : ""}`
        : "空闲";
  const occupancyTone: BadgeTone =
    host.status === "probing"
      ? "info"
      : host.status !== "online"
        ? "danger"
        : host.capacity.runningCount > 0
          ? "accent"
          : "success";

  return (
    <article
      className="re-host-card"
      data-state={hostAccentState(host)}
      onPointerMove={trackCardGlow}
      onClick={(event) => {
        if (isInteractiveCardClick(event)) return;
        onOpenDetail(host.name);
      }}
    >
      <div className="re-host-head">
        <div className="re-host-id">
          <StatusDot status={statusDotForHost(host)} accessibilityLabel={hostStatusLabel(host.status)} />
          <div className="re-host-names">
            <span className="re-host-name">{host.name}</span>
            <span className="re-host-target" title={host.sshTarget}>
              {host.sshTarget}
            </span>
          </div>
        </div>
        <div className="re-host-capacity">
          {host.status === "online" && (
            <span className="re-slot-pips" aria-label={`并发槽位 ${host.capacity.runningCount}/${maxSlots}`}>
              {Array.from({ length: maxSlots }, (_, idx) => (
                <span
                  key={idx}
                  className="re-slot-pip"
                  data-slot={idx < host.capacity.runningCount ? "running" : "free"}
                />
              ))}
            </span>
          )}
          <Badge size="xs" tone={occupancyTone} label={occupancyLabel} />
          <IconButton
            icon="Maximize2"
            size="sm"
            label={`查看 ${host.name} 详情`}
            onPress={() => onOpenDetail(host.name)}
          />
        </div>
      </div>

      {host.machine && (
        <div className="re-vitals">
          {host.machine.cpuUsedCores != null && Number.isFinite(host.machine.cpuUsedCores) ? (
            <span
              title={`容器实耗 ${host.machine.cpuUsedCores.toFixed(2)} / ${host.machine.cpus} vCPU`}
            >
              CPU {host.machine.cpuUsedCores.toFixed(1)}/{host.machine.cpus}c
            </span>
          ) : (
            <span>{host.machine.cpus}c</span>
          )}
          <span>
            {formatBytes(host.machine.memoryTotalBytes)}{" "}
            <span className="re-vitals-dim">(可用 {formatBytes(host.machine.memoryFreeBytes)})</span>
          </span>
          {host.machine.cpuUsedCores != null && Number.isFinite(host.machine.cpuUsedCores) ? (
            <span className="re-vitals-dim" title="物理宿主机 1 分钟平均负载（共享参考）">
              宿主机 load {host.machine.loadAvg[0].toFixed(1)}
            </span>
          ) : (
            <span>load {host.machine.loadAvg[0].toFixed(2)}</span>
          )}
          {host.machine.diskFreeBytes !== null && (
            <span>磁盘可用 {formatBytes(host.machine.diskFreeBytes)}</span>
          )}
        </div>
      )}

      {tcVisible.length > 0 && (
        <div className="re-toolchains">
          {tcVisible.map((tc) => (
            <span key={tc.name} className="re-tc-chip" title={tc.title}>
              <span>{tc.name}</span>
              {tc.shortVersion && <span className="re-tc-ver">{tc.shortVersion}</span>}
            </span>
          ))}
          {tcHidden > 0 && <span className="re-tc-chip">+{tcHidden}</span>}
        </div>
      )}

      {host.quarantinedResources.length > 0 && (
        <div className="re-quarantine-bar">
          <span className="re-quarantine-text" title={host.quarantinedResources.map((q) => q.reason).join("\n")}>
            {host.quarantinedResources.length} 个资源已隔离：{host.quarantinedResources[0]!.reason}
          </span>
          <div className="re-job-actions">
            <Button
              size="sm"
              variant="secondary"
              disabled={clearingHost === host.name}
              onPress={() => onClearQuarantine(host.name, false)}
            >
              解除隔离
            </Button>
            {forceReadyHosts.has(host.name) && (
              <Button
                size="sm"
                variant="danger-subtle"
                disabled={clearingHost === host.name}
                onPress={() => onClearQuarantine(host.name, true)}
              >
                强制解除
              </Button>
            )}
          </div>
        </div>
      )}

      {host.error && <div className="re-host-err">{host.error}</div>}

      <div className="re-host-jobs">
        {host.activeJobs.length > 0 ? (
          host.activeJobs.map((job) => (
            <ActiveJobItem
              key={job.jobId}
              job={job}
              busyKill={killingIds.has(job.jobId)}
              navigation={navigation}
              onOpenLogs={onOpenLogs}
              onKill={onKill}
            />
          ))
        ) : host.error ? null : host.status === "probing" ? (
          <div className="re-host-idle">正在探测远端节点硬件与工具链…</div>
        ) : (
          <div className="re-host-idle">空闲 · 可用 {maxSlots} 个并发槽位</div>
        )}
      </div>
    </article>
  );
}

function HostDetailModal({
  open,
  host,
  hostHistory,
  refreshing,
  killingIds,
  clearingHost,
  forceReadyHosts,
  navigation,
  onOpenChange,
  onRefresh,
  onOpenLogs,
  onKill,
  onClearQuarantine,
}: {
  open: boolean;
  host: DashboardHostEntry | null;
  hostHistory: readonly RemoteJobSnapshot[];
  refreshing: boolean;
  killingIds: ReadonlySet<string>;
  clearingHost: string | null;
  forceReadyHosts: ReadonlySet<string>;
  navigation?: PluginHostNavigationActions;
  onOpenChange: (next: boolean) => void;
  onRefresh: () => void;
  onOpenLogs: (jobId: string) => void;
  onKill: (jobId: string) => void;
  onClearQuarantine: (hostName: string, force: boolean) => void;
}) {
  const sortedToolchains = useMemo(
    () => (host ? sortToolchains(host.toolchains) : []),
    [host],
  );
  const cpuPct = computeCpuUsedPct(host?.machine ?? null);
  const hasContainerCpu =
    host?.machine?.cpuUsedCores != null && Number.isFinite(host.machine.cpuUsedCores);
  const memPct = computeMemoryUsedPct(host?.machine ?? null);
  const memUsedBytes =
    host?.machine ? Math.max(0, host.machine.memoryTotalBytes - host.machine.memoryFreeBytes) : 0;
  const maxSlots = host?.capacity.maxConcurrency ?? 0;

  return (
    <Modal
      open={open}
      title={host ? `${host.name} · 节点详情` : "节点详情"}
      icon={<Icon name="Server" size={16} />}
      onOpenChange={onOpenChange}
    >
      <Modal.Content scrollable={false} contentContainerStyle={MODAL_CONTENT_STYLE}>
        <div className="re-detail-sheet">
          {host && (
            <>
              <div className="re-detail-meta">
                <div className="re-log-meta-left">
                  <StatusDot
                    status={statusDotForHost(host)}
                    accessibilityLabel={hostStatusLabel(host.status)}
                  />
                  <Badge
                    size="xs"
                    tone={
                      host.status === "probing"
                        ? "info"
                        : host.status !== "online"
                          ? "danger"
                          : host.capacity.runningCount > 0
                            ? "accent"
                            : "success"
                    }
                    label={hostStatusLabel(host.status)}
                  />
                  {host.status === "online" && (
                    <span
                      className="re-slot-pips"
                      aria-label={`并发槽位 ${host.capacity.runningCount}/${maxSlots}`}
                    >
                      {Array.from({ length: maxSlots }, (_, idx) => (
                        <span
                          key={idx}
                          className="re-slot-pip"
                          data-slot={idx < host.capacity.runningCount ? "running" : "free"}
                        />
                      ))}
                    </span>
                  )}
                  <span className="re-fleet-meta">
                    并发 {host.capacity.runningCount}/{maxSlots}
                    {host.capacity.queuedCount > 0 ? ` · 排队 ${host.capacity.queuedCount}` : ""}
                    {` · 单仓上限 ${host.capacity.maxRepoConcurrency}`}
                    {host.probedAt
                      ? ` · 探测于 ${formatRelativeTime(Date.parse(host.probedAt), Date.now(), { justNow: "刚刚" })}`
                      : ""}
                  </span>
                </div>
                <div className="re-log-meta-right">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="RefreshCw"
                    disabled={refreshing}
                    onPress={onRefresh}
                  >
                    {refreshing ? "探测中…" : "刷新探测"}
                  </Button>
                </div>
              </div>

              <div className="re-detail-body">
                {host.error && <Alert tone="error" title={host.error} />}

                {host.quarantinedResources.length > 0 && (
                  <div className="re-quarantine-bar">
                    <span
                      className="re-quarantine-text"
                      title={host.quarantinedResources.map((q) => q.reason).join("\n")}
                    >
                      {host.quarantinedResources.length} 个资源已隔离：
                      {host.quarantinedResources.map((q) => `${q.resourceKey}${q.slotId !== null ? `#${q.slotId}` : ""} (${q.reason})`).join("；")}
                    </span>
                    <div className="re-job-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={clearingHost === host.name}
                        onPress={() => onClearQuarantine(host.name, false)}
                      >
                        解除隔离
                      </Button>
                      {forceReadyHosts.has(host.name) && (
                        <Button
                          size="sm"
                          variant="danger-subtle"
                          disabled={clearingHost === host.name}
                          onPress={() => onClearQuarantine(host.name, true)}
                        >
                          强制解除
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {host.machine && (
                  <section className="re-detail-card" aria-label="硬件与系统状态">
                    <div className="re-detail-card-head">
                      <h3 className="re-section-title">硬件与系统状态</h3>
                      <span className="re-fleet-meta">
                        {host.machine.hostname} · {host.machine.platform}/{host.machine.arch}
                      </span>
                    </div>
                    <div className="re-detail-stats">
                      <div className="re-stat-box">
                        <span className="re-stat-label">
                          {hasContainerCpu ? "容器 CPU" : "CPU"}
                        </span>
                        <span className="re-stat-val">
                          {hasContainerCpu
                            ? `${host.machine.cpuUsedCores!.toFixed(2)} / ${host.machine.cpus} vCPU`
                            : `${host.machine.cpus} vCPU`}
                        </span>
                        {cpuPct !== null && (
                          <div className="re-meter" aria-label={`容器 CPU 使用率 ${cpuPct}%`}>
                            <div className="re-meter-fill" style={{ width: `${cpuPct}%` }} />
                          </div>
                        )}
                        <span className="re-stat-sub">
                          {cpuPct !== null
                            ? `容器实耗 ${cpuPct}% · ${host.machine.platform} / ${host.machine.arch}`
                            : `${host.machine.platform} / ${host.machine.arch}`}
                        </span>
                      </div>
                      <div className="re-stat-box">
                        <span className="re-stat-label">内存</span>
                        <span className="re-stat-val">
                          {formatBytes(memUsedBytes)} / {formatBytes(host.machine.memoryTotalBytes)}
                        </span>
                        {memPct !== null && (
                          <div className="re-meter" aria-label={`内存使用率 ${memPct}%`}>
                            <div className="re-meter-fill" style={{ width: `${memPct}%` }} />
                          </div>
                        )}
                        <span className="re-stat-sub">
                          可用 {formatBytes(host.machine.memoryFreeBytes)}
                          {memPct !== null ? ` (${memPct}% 已用)` : ""}
                        </span>
                      </div>
                      <div className="re-stat-box">
                        <span className="re-stat-label">
                          {hasContainerCpu
                            ? "宿主机负载 (1m / 5m / 15m)"
                            : "系统负载 (1m / 5m / 15m)"}
                        </span>
                        <span className="re-stat-val">
                          {host.machine.loadAvg.map((v) => v.toFixed(2)).join(" / ")}
                        </span>
                        <span className="re-stat-sub">
                          {hasContainerCpu ? "物理宿主机平均负载（共享参考）" : "实时平均负载"}
                        </span>
                      </div>
                      <div className="re-stat-box">
                        <span className="re-stat-label">工作磁盘可用</span>
                        <span className="re-stat-val">
                          {host.machine.diskFreeBytes !== null
                            ? formatBytes(host.machine.diskFreeBytes)
                            : "未知"}
                        </span>
                        <span className="re-stat-sub">远端缓存分区余量</span>
                      </div>
                    </div>
                  </section>
                )}

                <section className="re-detail-card" aria-label="当前占用与排队任务">
                  <div className="re-detail-card-head">
                    <h3 className="re-section-title">
                      当前占用与排队任务（{host.activeJobs.length}）
                    </h3>
                  </div>
                  {host.activeJobs.length === 0 ? (
                    <div className="re-host-idle">
                      {host.status === "probing"
                        ? "正在探测该节点…"
                        : `当前空闲，可用 ${maxSlots} 个并发槽位`}
                    </div>
                  ) : (
                    <div className="re-host-jobs">
                      {host.activeJobs.map((job) => (
                        <ActiveJobItem
                          key={job.jobId}
                          job={job}
                          busyKill={killingIds.has(job.jobId)}
                          navigation={navigation}
                          showFullCommand
                          onNavigate={() => onOpenChange(false)}
                          onOpenLogs={onOpenLogs}
                          onKill={onKill}
                        />
                      ))}
                    </div>
                  )}
                </section>

                <section className="re-detail-card" aria-label="已探测工具链">
                  <div className="re-detail-card-head">
                    <h3 className="re-section-title">已探测工具链（{sortedToolchains.length}）</h3>
                  </div>
                  {sortedToolchains.length === 0 ? (
                    <div className="re-host-idle">暂无已探测工具链信息</div>
                  ) : (
                    <div className="re-detail-table-wrap">
                      <table className="re-table re-tc-table">
                        <thead>
                          <tr>
                            <th>工具</th>
                            <th>路径</th>
                            <th>完整版本</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedToolchains.map((tc) => (
                            <tr key={`${tc.name}:${tc.path}`}>
                              <td className="re-cell-mono re-tc-name-col">{tc.name}</td>
                              <td className="re-cell-mono re-tc-path-col">{tc.path}</td>
                              <td className="re-tc-ver-col">{tc.version || "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {hostHistory.length > 0 && (
                  <section className="re-detail-card" aria-label="该节点近期历史任务">
                    <div className="re-detail-card-head">
                      <h3 className="re-section-title">
                        近期历史任务（{hostHistory.length}）
                      </h3>
                    </div>
                    <div className="re-detail-table-wrap">
                      <table className="re-table">
                        <thead>
                          <tr>
                            <th>占用 Agent</th>
                            <th>命令 / 仓库</th>
                            <th>状态</th>
                            <th>耗时</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {hostHistory.map((job) => {
                            const preview = formatCommandPreview(job.command);
                            const nameTag = formatJobNameTag(job.name, job.command);
                            const scopeText = job.repoName
                              ? `${job.repoName}${job.slotId !== null ? ` · slot-${job.slotId}` : ""}`
                              : job.cwd ?? job.syncMode;
                            return (
                              <tr key={job.jobId}>
                                <td>
                                  <AgentOwnerBadge
                                    owner={job.owner}
                                    navigation={navigation}
                                    onNavigate={() => onOpenChange(false)}
                                  />
                                </td>
                                <td className="re-cell-cmd">
                                  <div className="re-cell-cmd-main" title={job.command}>
                                    {nameTag ? `[${nameTag}] ` : ""}
                                    {preview.firstLine}
                                    {preview.extraLines > 0 ? ` (+${preview.extraLines})` : ""}
                                  </div>
                                  <div className="re-cell-cmd-sub" title={job.error ?? scopeText}>
                                    {job.error ? (
                                      <span className="re-cell-err">{job.error}</span>
                                    ) : (
                                      <>
                                        {scopeText} ·{" "}
                                        {formatRelativeTime(Date.parse(job.enqueuedAt), Date.now(), {
                                          justNow: "刚刚",
                                        })}
                                      </>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <Badge
                                    size="xs"
                                    tone={JOB_BADGE_TONES[job.status]}
                                    label={
                                      job.exitCode !== null && job.status === "failed"
                                        ? `${jobStatusLabel(job.status)} (${job.exitCode})`
                                        : jobStatusLabel(job.status, job.queuePosition)
                                    }
                                  />
                                </td>
                                <td className="re-cell-mono">
                                  <ElapsedTime job={job} />
                                </td>
                                <td>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    icon="FileText"
                                    onPress={() => onOpenLogs(job.jobId)}
                                  >
                                    日志
                                  </Button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}
              </div>

              <footer className="re-detail-footer">
                <div className="re-log-meta-left">
                  <span className="re-fleet-meta">{host.sshTarget}</span>
                  <CopyButton text={host.sshTarget} accessibilityLabel="复制 SSH 地址" />
                </div>
                <Button size="sm" variant="secondary" onPress={() => onOpenChange(false)}>
                  关闭
                </Button>
              </footer>
            </>
          )}
        </div>
      </Modal.Content>
    </Modal>
  );
}

const LogLinesView = memo(function LogLinesView({
  lines,
  pattern,
  digits,
  linePrefix,
  wrapLines,
}: {
  lines: readonly PreparedLogLine[];
  pattern: RegExp | null;
  digits: number;
  linePrefix: string;
  wrapLines: boolean;
}) {
  const gutterWidth = `${digits + (linePrefix ? 1 : 0)}ch`;
  return (
    <div className="re-log-lines" data-wrap={wrapLines ? "true" : "false"}>
      {lines.map((line) => (
        <div
          key={line.num}
          className="re-log-line"
          data-tone={line.tone ?? undefined}
        >
          <span
            className="re-log-ln"
            style={{ minWidth: gutterWidth }}
            title={linePrefix ? "当前末尾窗口内的相对行号" : undefined}
          >
            {linePrefix}
            {line.num}
          </span>
          <span className="re-log-txt">
            {pattern && line.text
              ? splitLogHighlightSegments(line.text, pattern).map((seg, idx) =>
                  seg.match ? (
                    <mark key={idx} className="re-log-mark">
                      {seg.text}
                    </mark>
                  ) : (
                    seg.text
                  ),
                )
              : line.text || " "}
          </span>
        </div>
      ))}
    </div>
  );
});

function LogInspectorModal({
  open,
  job,
  busyKill,
  navigation,
  onOpenChange,
  onKill,
}: {
  open: boolean;
  job: RemoteJobSnapshot | null;
  busyKill: boolean;
  navigation?: PluginHostNavigationActions;
  onOpenChange: (next: boolean) => void;
  onKill: (jobId: string) => void;
}) {
  const readLogs = useRpc(remoteExecLogsRpc);
  const [mode, setMode] = useState<"tail" | "head">("tail");
  const [windowMaxBytes, setWindowMaxBytes] = useState(LOG_PAGE_BYTES);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [prettyJsonPref, setPrettyJsonPref] = useState<PrettyJsonPref>("auto");
  const [cmdExpanded, setCmdExpanded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [logState, setLogState] = useState<{
    content: string;
    offset: number;
    windowBytes: number;
    totalBytes: number;
    truncated: boolean;
    error: string | null;
    loadedJobId: string | null;
    loadedMode: "tail" | "head";
  }>({
    content: "",
    offset: 0,
    windowBytes: 0,
    totalBytes: 0,
    truncated: false,
    error: null,
    loadedJobId: null,
    loadedMode: "tail",
  });

  const viewportRef = useRef<HTMLDivElement>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const lastFetchedRevisionRef = useRef(-1);
  const pendingHeadScrollRef = useRef(false);
  const expandAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const programmaticScrollRef = useRef(false);
  const rafScrollRef = useRef<number | null>(null);

  const jobId = job?.jobId ?? null;
  const active = job ? isActiveJobStatus(job.status) : false;

  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
    if (rafScrollRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafScrollRef.current);
    }
    if (typeof requestAnimationFrame === "function") {
      rafScrollRef.current = requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
        rafScrollRef.current = null;
      });
    } else {
      programmaticScrollRef.current = false;
    }
  }, []);

  const scrollToTop = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = 0;
    setAtBottom(el.scrollHeight - el.clientHeight <= 28);
    if (rafScrollRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafScrollRef.current);
    }
    if (typeof requestAnimationFrame === "function") {
      rafScrollRef.current = requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
        rafScrollRef.current = null;
      });
    } else {
      programmaticScrollRef.current = false;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (rafScrollRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafScrollRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setQuery("");
    setMode("tail");
    setWindowMaxBytes(LOG_PAGE_BYTES);
    setFollow(true);
    setAtBottom(true);
    setPrettyJsonPref("auto");
    setCmdExpanded(false);
    loadedKeyRef.current = null;
    loadedJobIdRef.current = null;
    lastFetchedRevisionRef.current = -1;
    pendingHeadScrollRef.current = false;
    expandAnchorRef.current = null;
    setLogState({
      content: "",
      offset: 0,
      windowBytes: 0,
      totalBytes: 0,
      truncated: false,
      error: null,
      loadedJobId: null,
      loadedMode: "tail",
    });
  }, [jobId]);

  const shouldPoll = active && mode === "tail" && follow;
  const loadedJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !jobId) return;
    const fetchKey = `${jobId}:${mode}:${windowMaxBytes}`;
    // When user pauses auto-follow while staying on the same loaded tail window, freeze polling
    // (including across job completion) so the sliding tail window never shifts their reading position.
    if (
      mode === "tail" &&
      !follow &&
      loadedKeyRef.current === fetchKey &&
      loadedJobIdRef.current === jobId &&
      revision === lastFetchedRevisionRef.current
    ) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (loadedKeyRef.current !== fetchKey) {
      setLoading(true);
    }

    async function fetchLogs() {
      try {
        const res = await readLogs({
          jobId: jobId!,
          tail: mode === "tail",
          maxBytes: windowMaxBytes,
        });
        if (cancelled) return;
        loadedKeyRef.current = fetchKey;
        loadedJobIdRef.current = jobId;
        lastFetchedRevisionRef.current = revision;
        setLoading(false);
        if (res.ok) {
          const nextWindowBytes = res.windowBytes ?? res.content.length;
          setLogState((prev) => {
            if (
              prev.loadedJobId === jobId &&
              prev.loadedMode === mode &&
              prev.content === res.content &&
              prev.offset === res.offset &&
              prev.windowBytes === nextWindowBytes &&
              prev.totalBytes === res.totalBytes &&
              prev.truncated === res.truncated &&
              prev.error === null
            ) {
              return prev;
            }
            return {
              content: res.content,
              offset: res.offset,
              windowBytes: nextWindowBytes,
              totalBytes: res.totalBytes,
              truncated: res.truncated,
              error: null,
              loadedJobId: jobId,
              loadedMode: mode,
            };
          });
        } else {
          expandAnchorRef.current = null;
          setLogState((prev) => ({ ...prev, error: res.message }));
        }
      } catch (err) {
        if (!cancelled) {
          expandAnchorRef.current = null;
          setLoading(false);
          setLogState((prev) => ({
            ...prev,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }
      if (!cancelled && shouldPoll) {
        timer = setTimeout(() => void fetchLogs(), 1_500);
      }
    }
    void fetchLogs();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [open, jobId, mode, windowMaxBytes, active, follow, shouldPoll, revision, readLogs]);

  const view = useMemo(
    () =>
      prepareLogView({
        raw: logState.content,
        offset: logState.offset,
        truncated: logState.truncated,
        query,
        prettyJsonPref,
      }),
    [logState.content, logState.offset, logState.truncated, query, prettyJsonPref],
  );

  const displayMode = logState.loadedMode;

  useEffect(() => {
    if (!open || view.isEmpty || view.hasFilter) return;
    if (expandAnchorRef.current && viewportRef.current) {
      const anchor = expandAnchorRef.current;
      expandAnchorRef.current = null;
      const el = viewportRef.current;
      const delta = el.scrollHeight - anchor.prevScrollHeight;
      programmaticScrollRef.current = true;
      el.scrollTop = anchor.prevScrollTop + Math.max(0, delta);
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      setAtBottom(distFromBottom <= 28);
      if (rafScrollRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafScrollRef.current);
      }
      if (typeof requestAnimationFrame === "function") {
        rafScrollRef.current = requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
          rafScrollRef.current = null;
        });
      } else {
        programmaticScrollRef.current = false;
      }
      return;
    }
    if (displayMode === "tail" && follow) {
      scrollToBottom();
    } else if (displayMode === "head" && pendingHeadScrollRef.current && logState.offset === 0) {
      pendingHeadScrollRef.current = false;
      scrollToTop();
    }
  }, [
    open,
    displayMode,
    follow,
    view.hasFilter,
    view.isEmpty,
    view.copyText,
    wrapLines,
    logState.offset,
    scrollToBottom,
    scrollToTop,
  ]);

  function handleViewportScroll() {
    const el = viewportRef.current;
    if (!el || programmaticScrollRef.current) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 28;
    setAtBottom(nearBottom);
    if (mode === "tail") {
      if (!nearBottom && follow) setFollow(false);
      else if (nearBottom && !follow) setFollow(true);
    }
  }

  function expandWindow() {
    if (displayMode === "tail" && !follow && viewportRef.current) {
      expandAnchorRef.current = {
        prevScrollHeight: viewportRef.current.scrollHeight,
        prevScrollTop: viewportRef.current.scrollTop,
      };
    } else {
      expandAnchorRef.current = null;
    }
    setWindowMaxBytes(MAX_LOG_PAGE_BYTES);
  }

  function switchMode(next: "tail" | "head") {
    if (next === mode) return;
    expandAnchorRef.current = null;
    setMode(next);
    if (next === "tail") {
      pendingHeadScrollRef.current = false;
      setFollow(true);
    } else {
      pendingHeadScrollRef.current = true;
      setFollow(false);
    }
  }

  function toggleFollow() {
    if (mode === "tail" && follow) {
      setFollow(false);
    } else {
      pendingHeadScrollRef.current = false;
      setMode("tail");
      setFollow(true);
      scrollToBottom();
    }
  }

  const digits = Math.max(2, String(view.totalLines).length);
  const linePrefix = logState.offset > 0 ? "+" : "";
  const jobDot = job ? statusDotForJob(job.status) : null;
  const cmdPreview = useMemo(
    () => (job ? formatCommandPreview(job.command) : { firstLine: "", extraLines: 0 }),
    [job],
  );
  const canExpandCmd = job ? shouldAllowCommandExpand(job.command) : false;
  const shownBytes = logState.windowBytes > 0 ? logState.windowBytes : logState.content.length;
  const remainingAfter = Math.max(0, logState.totalBytes - (logState.offset + shownBytes));
  const canExpandWindow = logState.truncated && windowMaxBytes < MAX_LOG_PAGE_BYTES;
  const syncMeta = job
    ? job.repoName
      ? `${job.repoName}${job.slotId !== null ? ` · slot-${job.slotId}` : ""}`
      : job.cwd
        ? job.cwd
        : null
    : null;

  const emptyInfo = useMemo(() => {
    if (loading && logState.loadedJobId !== jobId) {
      return {
        icon: "Clock" as const,
        title: "正在加载日志…",
        hint: "读取远端任务输出缓存",
      };
    }
    if (job?.logEvicted) {
      return {
        icon: "Inbox" as const,
        title: "日志已过期清理",
        hint: "该历史任务的日志已超出本地保留配额并被自动回收。",
      };
    }
    if (job?.status === "queued") {
      return {
        icon: "Clock" as const,
        title: job.queuePosition ? `任务排队中（队列 #${job.queuePosition}）` : "任务排队中",
        hint: "等待当前节点空闲槽位，就绪后自动同步代码并执行。",
      };
    }
    if (job?.status === "syncing") {
      return {
        icon: "GitBranch" as const,
        title: `正在同步代码到 ${job.hostName}…`,
        hint: "应用增量补丁并准备隔离工作树，同步完成后自动执行命令。",
      };
    }
    if (job?.status === "running") {
      return {
        icon: "Terminal" as const,
        title: "命令执行中，等待标准输出…",
        hint: "部分命令（如 kroos --format agent 或非 TTY 缓冲工具）执行期间不会实时刷出进度，完成后会一次性输出完整结果。",
      };
    }
    return {
      icon: "FileText" as const,
      title: "暂无日志输出",
      hint:
        job && job.exitCode !== null
          ? `进程已结束（exit ${job.exitCode}），stdout / stderr 均为空。`
          : "该任务未产生标准输出。",
    };
  }, [loading, logState.loadedJobId, jobId, job]);

  const footerSummary = useMemo(() => {
    if (job?.logEvicted) return "日志已回收";
    if (view.isEmpty) return active ? "0 B · 等待输出" : "0 B · 无输出";
    const parts: string[] = [];
    if (logState.truncated) {
      parts.push(
        `${displayMode === "tail" ? "末尾" : "头部"} ${formatBytes(shownBytes)} / 共 ${formatBytes(logState.totalBytes)}`,
      );
    } else {
      parts.push(formatBytes(logState.totalBytes));
    }
    parts.push(
      view.hasFilter ? `${view.matchedLines}/${view.totalLines} 行` : `${view.totalLines} 行`,
    );
    if (view.isPrettyJson) parts.push("JSON 已美化");
    if (active && displayMode === "tail" && !follow) parts.push("已暂停跟随");
    return parts.join(" · ");
  }, [
    job?.logEvicted,
    view.isEmpty,
    view.hasFilter,
    view.matchedLines,
    view.totalLines,
    view.isPrettyJson,
    active,
    logState.truncated,
    logState.totalBytes,
    displayMode,
    shownBytes,
    follow,
  ]);

  return (
    <Modal
      open={open}
      title={job ? `${job.hostName} · ${job.name}` : "任务日志"}
      icon={<Icon name="Terminal" size={16} />}
      onOpenChange={onOpenChange}
    >
      <Modal.Content scrollable={false} contentContainerStyle={MODAL_CONTENT_STYLE}>
        <div className="re-log-sheet">
          {job && (
            <header className="re-log-head">
              <div className="re-log-meta-bar">
                <div className="re-log-meta-left">
                  {jobDot && (
                    <StatusDot
                      status={jobDot}
                      accessibilityLabel={jobStatusLabel(job.status, job.queuePosition)}
                    />
                  )}
                  <Badge
                    size="xs"
                    tone={JOB_BADGE_TONES[job.status]}
                    label={jobStatusLabel(job.status, job.queuePosition)}
                  />
                  {job.exitCode !== null && (
                    <Badge
                      size="xs"
                      tone={job.exitCode === 0 ? "success" : "danger"}
                      label={`exit ${job.exitCode}`}
                    />
                  )}
                  <AgentOwnerBadge
                    owner={job.owner}
                    navigation={navigation}
                    onNavigate={() => onOpenChange(false)}
                  />
                  {syncMeta && (
                    <span className="re-log-meta-chip" title={syncMeta}>
                      {syncMeta}
                    </span>
                  )}
                </div>
                <div className="re-log-meta-right">
                  <ElapsedTime job={job} />
                </div>
              </div>

              <div className="re-log-cmd-bar">
                <span className="re-log-cmd-prompt" aria-hidden>
                  $
                </span>
                <pre
                  className="re-log-cmd-text"
                  data-expanded={cmdExpanded ? "true" : undefined}
                  title={cmdExpanded ? undefined : job.command}
                >
                  {cmdExpanded ? job.command : cmdPreview.firstLine}
                </pre>
                <div className="re-log-cmd-actions">
                  {canExpandCmd && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={cmdExpanded ? "ChevronUp" : "ChevronDown"}
                      onPress={() => setCmdExpanded((v) => !v)}
                    >
                      {cmdExpanded
                        ? "收起"
                        : cmdPreview.extraLines > 0
                          ? `展开 (+${cmdPreview.extraLines} 行)`
                          : "展开"}
                    </Button>
                  )}
                  <CopyButton size="sm" text={job.command} accessibilityLabel="复制命令" />
                </div>
              </div>
            </header>
          )}

          <div className="re-log-body">
            {job?.error && <Alert tone="error" title={job.error} />}
            {logState.error && <Alert tone="error" title={logState.error} />}

            <div className="re-log-well">
              <div className="re-log-controls">
                <div className="re-log-search">
                  <SearchField
                    size="sm"
                    fullWidth
                    value={query}
                    onChangeText={setQuery}
                    placeholder="筛选日志关键字…"
                    accessibilityLabel="筛选日志关键字"
                    clearAccessibilityLabel="清除筛选"
                    clearOnEscape
                  />
                  {view.hasFilter && (
                    <Badge size="xs" label={`${view.matchedLines}/${view.totalLines}`} />
                  )}
                </div>

                <div className="re-log-tools">
                  {(logState.truncated || mode === "head") && (
                    <SegmentedControl
                      size="sm"
                      value={mode}
                      options={[
                        { value: "tail", label: "尾部" },
                        { value: "head", label: "头部" },
                      ]}
                      onValueChange={(v) => switchMode(v as "tail" | "head")}
                    />
                  )}
                  {view.canPrettyJson && (
                    <IconButton
                      icon="Braces"
                      size="sm"
                      label={view.isPrettyJson ? "切回原始日志" : "格式化 JSON"}
                      active={view.isPrettyJson}
                      onPress={() =>
                        setPrettyJsonPref(view.isPrettyJson ? "raw" : "pretty")
                      }
                    />
                  )}
                  <IconButton
                    icon="WrapText"
                    size="sm"
                    label={wrapLines ? "关闭自动换行" : "开启自动换行"}
                    active={wrapLines}
                    onPress={() => setWrapLines((w) => !w)}
                  />
                  {(active || !view.isEmpty) && (
                    <IconButton
                      icon="ArrowDownToLine"
                      size="sm"
                      label={
                        mode === "tail" && follow
                          ? "暂停自动跟随底部"
                          : "切至尾部并跟随底部"
                      }
                      active={mode === "tail" && follow}
                      onPress={toggleFollow}
                    />
                  )}
                  <IconButton
                    icon="RefreshCw"
                    size="sm"
                    label="刷新日志"
                    onPress={() => setRevision((r) => r + 1)}
                  />
                  {!view.isEmpty && (
                    <CopyButton
                      size="sm"
                      text={view.copyText}
                      accessibilityLabel="复制日志"
                    />
                  )}
                </div>
              </div>

              {logState.truncated && !view.isEmpty && (logState.offset > 0 || remainingAfter > 0) && (
                <div className="re-log-slice-banner">
                  <span className="re-log-slice-text">
                    {displayMode === "tail" && logState.offset > 0
                      ? `已省略前 ${formatBytes(logState.offset)}（展示末尾 ${formatBytes(shownBytes)} / 共 ${formatBytes(logState.totalBytes)}）`
                      : `后续还有 ${formatBytes(remainingAfter)} 未展示（展示头部 ${formatBytes(shownBytes)} / 共 ${formatBytes(logState.totalBytes)}）`}
                  </span>
                  <div className="re-log-slice-actions">
                    {canExpandWindow && (
                      <Button size="sm" variant="ghost" onPress={expandWindow}>
                        扩展至 256 KB
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onPress={() => switchMode(displayMode === "tail" ? "head" : "tail")}
                    >
                      {displayMode === "tail" ? "查看头部" : "切到尾部"}
                    </Button>
                  </div>
                </div>
              )}

              <div className="re-log-viewport-wrap">
                <div
                  className="re-log-viewport"
                  ref={viewportRef}
                  onScroll={handleViewportScroll}
                >
                  {view.isEmpty ? (
                    !logState.error && (
                      <div className="re-log-empty-card">
                        <span className="re-log-empty-icon">
                          <Icon name={emptyInfo.icon} size={18} />
                        </span>
                        <div className="re-log-empty-title">{emptyInfo.title}</div>
                        <div className="re-log-empty-hint">{emptyInfo.hint}</div>
                      </div>
                    )
                  ) : view.lines.length === 0 && view.hasFilter ? (
                    <div className="re-log-empty-card">
                      <span className="re-log-empty-icon">
                        <Icon name="Search" size={18} />
                      </span>
                      <div className="re-log-empty-title">没有匹配的日志行</div>
                      <div className="re-log-empty-hint">
                        当前窗口共 {view.totalLines} 行，未匹配到 “{query.trim()}”
                      </div>
                      <Button size="sm" variant="ghost" onPress={() => setQuery("")}>
                        清除筛选
                      </Button>
                    </div>
                  ) : (
                    <LogLinesView
                      lines={view.lines}
                      pattern={view.pattern}
                      digits={digits}
                      linePrefix={linePrefix}
                      wrapLines={wrapLines}
                    />
                  )}
                </div>

                {displayMode === "tail" &&
                  !atBottom &&
                  !view.isEmpty &&
                  view.lines.length > 0 &&
                  !view.hasFilter && (
                    <button
                      type="button"
                      className="re-log-jump-btn"
                      onClick={() => {
                        setFollow(true);
                        scrollToBottom();
                      }}
                    >
                      <Icon name="ArrowDown" size={13} />
                      <span>{active ? "回到底部并跟随" : "回到底部"}</span>
                    </button>
                  )}
              </div>
            </div>
          </div>

          <footer className="re-log-footer">
            <span className="re-log-footer-meta">{footerSummary}</span>
            <div className="re-job-actions">
              {job && active && (
                <Button
                  size="sm"
                  variant="destructive"
                  icon="Square"
                  disabled={busyKill}
                  onPress={() => onKill(job.jobId)}
                >
                  终止任务
                </Button>
              )}
              <Button size="sm" variant="secondary" onPress={() => onOpenChange(false)}>
                关闭
              </Button>
            </div>
          </footer>
        </div>
      </Modal.Content>
    </Modal>
  );
}

export function RemoteExecScreen({
  navigation,
  params,
  store,
}: PluginScreenProps & { store: DashboardStore }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const refreshRpc = useRpc(remoteExecRefreshRpc);
  const killRpc = useRpc(remoteExecKillRpc);
  const clearQuarantineRpc = useRpc(remoteExecClearQuarantineRpc);
  const toast = useToast();

  const [hostFilter, setHostFilter] = useState<HostFilter>("all");
  const [jobFilter, setJobFilter] = useState<JobFilter>("all");
  const [jobQuery, setJobQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [killingIds, setKillingIds] = useState<Set<string>>(() => new Set());
  const [clearingHost, setClearingHost] = useState<string | null>(null);
  const [forceReadyHosts, setForceReadyHosts] = useState<Set<string>>(() => new Set());
  const [hostDetailOpen, setHostDetailOpen] = useState(false);
  const [detailHostName, setDetailHostName] = useState<string | null>(null);
  const [lastDetailHost, setLastDetailHost] = useState<DashboardHostEntry | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [logJobId, setLogJobId] = useState<string | null>(null);
  const [lastLogJob, setLastLogJob] = useState<RemoteJobSnapshot | null>(null);

  const [jobsPaneRatio, setJobsPaneRatio] = useState<number>(readStoredSplitRatio);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const bodyRef = useRef<HTMLElement>(null);
  const jobsPanelRef = useRef<HTMLElement>(null);
  const dragOriginRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
    containerHeight: number;
    latestRatio: number;
  } | null>(null);

  const summary = useMemo(() => summarizeFleet(snapshot), [snapshot]);
  const visibleHosts = useMemo(
    () => (snapshot ? filterHosts(snapshot.hosts, hostFilter) : []),
    [snapshot, hostFilter],
  );
  const visibleJobs = useMemo(
    () => (snapshot ? filterJobs(snapshot.activeJobs, snapshot.historyJobs, jobFilter, jobQuery) : []),
    [snapshot, jobFilter, jobQuery],
  );

  const selectedHost = useMemo(() => {
    if (!detailHostName || !snapshot) return lastDetailHost;
    return snapshot.hosts.find((h) => h.name === detailHostName) ?? lastDetailHost;
  }, [detailHostName, snapshot, lastDetailHost]);

  const selectedHostHistory = useMemo(() => {
    if (!selectedHost || !snapshot) return [];
    return snapshot.historyJobs.filter((j) => j.hostName === selectedHost.name).slice(0, 15);
  }, [selectedHost, snapshot]);

  useEffect(() => {
    if (selectedHost && selectedHost.name === detailHostName) {
      setLastDetailHost(selectedHost);
    }
  }, [selectedHost, detailHostName]);

  const selectedJob = useMemo(() => {
    if (!logJobId || !snapshot) return lastLogJob;
    return (
      snapshot.activeJobs.find((j) => j.jobId === logJobId) ??
      snapshot.historyJobs.find((j) => j.jobId === logJobId) ??
      lastLogJob
    );
  }, [logJobId, snapshot, lastLogJob]);

  useEffect(() => {
    if (selectedJob && selectedJob.jobId === logJobId) {
      setLastLogJob(selectedJob);
    }
  }, [selectedJob, logJobId]);

  function openHostDetail(hostName: string) {
    setDetailHostName(hostName);
    if (snapshot) {
      const found = snapshot.hosts.find((h) => h.name === hostName) ?? null;
      if (found) setLastDetailHost(found);
    }
    setLogOpen(false);
    setHostDetailOpen(true);
  }

  const lastOpenParamRef = useRef<string | null>(null);
  const paramJobId = params?.jobId;
  const paramOpenSeq = params?.openSeq ?? "";

  useEffect(() => {
    if (!paramJobId) return;
    const key = `${paramJobId}:${paramOpenSeq}`;
    if (lastOpenParamRef.current === key) return;
    lastOpenParamRef.current = key;
    openLogs(paramJobId);
  }, [paramJobId, paramOpenSeq]);

  function openLogs(jobId: string) {
    setLogJobId(jobId);
    if (snapshot) {
      const found =
        snapshot.activeJobs.find((j) => j.jobId === jobId) ??
        snapshot.historyJobs.find((j) => j.jobId === jobId) ??
        null;
      if (found) setLastLogJob(found);
    }
    setHostDetailOpen(false);
    setLogOpen(true);
  }

  function handleSplitterPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const bodyEl = bodyRef.current;
    const jobsEl = jobsPanelRef.current;
    if (!bodyEl || !jobsEl) return;
    const containerHeight = bodyEl.getBoundingClientRect().height;
    const startHeight = jobsEl.getBoundingClientRect().height;
    if (containerHeight <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight,
      containerHeight,
      latestRatio: jobsPaneRatio,
    };
    setDraggingSplit(true);
  }

  function handleSplitterPointerMove(event: PointerEvent<HTMLDivElement>) {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const nextRatio = computeSplitRatioFromDelta(
      origin.startHeight,
      origin.startY - event.clientY,
      origin.containerHeight,
    );
    origin.latestRatio = nextRatio;
    setJobsPaneRatio(nextRatio);
  }

  function finishSplitterDrag(event: PointerEvent<HTMLDivElement>) {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    dragOriginRef.current = null;
    setDraggingSplit(false);
    writeStoredSplitRatio(origin.latestRatio);
  }

  function handleSplitterDoubleClick() {
    setJobsPaneRatio(DEFAULT_JOBS_PANE_RATIO);
    writeStoredSplitRatio(DEFAULT_JOBS_PANE_RATIO);
  }

  function handleSplitterKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    let next: number | null = null;
    if (event.key === "ArrowUp") next = clampSplitRatio(jobsPaneRatio + 0.05);
    else if (event.key === "ArrowDown") next = clampSplitRatio(jobsPaneRatio - 0.05);
    else if (event.key === "Home") next = MAX_SPLIT_RATIO;
    else if (event.key === "End") next = MIN_SPLIT_RATIO;
    else if (event.key === "Enter" || event.key === " ") next = DEFAULT_JOBS_PANE_RATIO;
    if (next === null) return;
    event.preventDefault();
    setJobsPaneRatio(next);
    writeStoredSplitRatio(next);
  }

  async function handleRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const res = await refreshRpc({});
      if (res.ok) {
        store.setSnapshot(res.snapshot);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function handleKill(jobId: string) {
    if (killingIds.has(jobId)) return;
    setKillingIds((prev) => new Set(prev).add(jobId));
    try {
      const res = await killRpc({ jobId });
      if (!res.ok) {
        toast.error(res.message);
      } else {
        toast.show(`已发送终止指令：${res.job.name}`, { variant: "success" });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setKillingIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  }

  async function handleClearQuarantine(hostName: string, force: boolean) {
    if (clearingHost) return;
    setClearingHost(hostName);
    try {
      const res = await clearQuarantineRpc({ hostName, force });
      if (!res.ok) {
        toast.error(res.message);
      } else if (res.cleared > 0) {
        setForceReadyHosts((prev) => {
          if (!prev.has(hostName)) return prev;
          const next = new Set(prev);
          next.delete(hostName);
          return next;
        });
        toast.show(`${hostName} 已解除 ${res.cleared} 个隔离资源`, { variant: "success" });
      } else {
        setForceReadyHosts((prev) => new Set(prev).add(hostName));
        toast.show(`${hostName} 仍有未确认退出的远端进程；确认已清理后可点「强制解除」`, {
          variant: "warning",
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingHost(null);
    }
  }

  const busyCount = snapshot
    ? snapshot.hosts.filter((h) => h.capacity.runningCount > 0 || h.capacity.queuedCount > 0).length
    : 0;
  const issueCount = snapshot ? snapshot.hosts.filter((h) => isHostIssue(h)).length : 0;

  return (
    <div className="re-root">
      <header className="re-header">
        <div className="re-header-left">
          <Icon name="Server" size={16} />
          <h1 className="re-title">远程节点</h1>
          {snapshot && summary.totalHosts > 0 && (
            <>
              <Badge
                size="xs"
                tone={
                  summary.quarantinedCount > 0
                    ? "warning"
                    : summary.runningJobs > 0 || summary.queuedJobs > 0
                      ? "accent"
                      : "success"
                }
                label={
                  summary.runningJobs > 0 || summary.queuedJobs > 0
                    ? `${summary.runningJobs} 执行中${summary.queuedJobs > 0 ? ` · ${summary.queuedJobs} 排队` : ""}`
                    : "全部空闲"
                }
              />
              <span className="re-fleet-meta">
                {summary.onlineHosts}/{summary.totalHosts} 在线
                {summary.totalCpus > 0 ? ` · ${summary.totalCpus}c` : ""}
                {summary.totalMemBytes > 0 ? ` · ${formatBytes(summary.totalMemBytes)}` : ""}
                {summary.totalSlots > 0 ? ` · 槽位 ${summary.usedSlots}/${summary.totalSlots}` : ""}
              </span>
            </>
          )}
        </div>

        <div className="re-header-right">
          <SegmentedControl
            size="sm"
            value={hostFilter}
            options={[
              { value: "all", label: `全部 (${summary.totalHosts})` },
              { value: "busy", label: `占用中 (${busyCount})` },
              { value: "issues", label: `异常 (${issueCount})` },
            ]}
            onValueChange={(v) => setHostFilter(v as HostFilter)}
          />
          <Button
            size="sm"
            variant="secondary"
            icon="RefreshCw"
            disabled={refreshing}
            onPress={() => void handleRefresh()}
          >
            {refreshing ? "探测中…" : "刷新探测"}
          </Button>
        </div>
      </header>

      <main
        className="re-body"
        ref={bodyRef}
        data-dragging={draggingSplit ? "true" : undefined}
      >
        {!snapshot ? (
          <div className="re-state-pad">
            <EmptyState title="正在连接远程执行插件…" description="等待实时节点与任务状态同步。" />
          </div>
        ) : !snapshot.runnerAvailable || snapshot.settingsError ? (
          <div className="re-state-pad">
            <Alert
              tone="error"
              title={snapshot.settingsError ?? "远程执行调度器暂不可用"}
            />
          </div>
        ) : snapshot.hosts.length === 0 ? (
          <div className="re-state-pad">
            <EmptyState
              title="尚未配置远程 SSH 主机"
              description="请在插件设置 remote-exec 中添加 hosts（如 DevCloud 域名 *.devcloud.woa.com 或 SSH Host）。"
            />
          </div>
        ) : (
          <>
            <section className="re-hosts-pane" aria-label="远程节点占用总览">
              {visibleHosts.length === 0 ? (
                <EmptyState
                  title={
                    hostFilter === "busy"
                      ? "当前没有被占用的远程节点"
                      : "当前没有异常或被隔离的远程节点"
                  }
                />
              ) : (
                <div className="re-host-grid">
                  {visibleHosts.map((host) => (
                    <HostCard
                      key={host.name}
                      host={host}
                      killingIds={killingIds}
                      clearingHost={clearingHost}
                      forceReadyHosts={forceReadyHosts}
                      navigation={navigation}
                      onOpenDetail={openHostDetail}
                      onOpenLogs={openLogs}
                      onKill={(id) => void handleKill(id)}
                      onClearQuarantine={(name, force) => void handleClearQuarantine(name, force)}
                    />
                  ))}
                </div>
              )}
            </section>

            <div
              className="re-splitter"
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖拽调整节点区与远程任务列表高度（双击重置）"
              aria-valuenow={Math.round(jobsPaneRatio * 100)}
              aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
              aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
              tabIndex={0}
              data-dragging={draggingSplit ? "true" : undefined}
              title="上下拖拽调整高度，双击恢复默认比例"
              onPointerDown={handleSplitterPointerDown}
              onPointerMove={handleSplitterPointerMove}
              onPointerUp={finishSplitterDrag}
              onPointerCancel={finishSplitterDrag}
              onDoubleClick={handleSplitterDoubleClick}
              onKeyDown={handleSplitterKeyDown}
            >
              <span className="re-splitter-grip" aria-hidden="true" />
            </div>

            <section
              className="re-jobs-panel"
              ref={jobsPanelRef}
              aria-label="近期远程任务"
              style={
                { "--re-jobs-pct": `${(jobsPaneRatio * 100).toFixed(2)}%` } as CSSProperties
              }
            >
              <div className="re-jobs-toolbar">
                <h2 className="re-section-title">
                  远程任务（进行中 {snapshot.activeJobs.length} · 历史 {snapshot.historyJobs.length}）
                </h2>
                <div className="re-jobs-tools-right">
                  <SegmentedControl
                    size="sm"
                    value={jobFilter}
                    options={[
                      { value: "all", label: "全部" },
                      { value: "active", label: "进行中" },
                      { value: "failed", label: "失败" },
                    ]}
                    onValueChange={(v) => setJobFilter(v as JobFilter)}
                  />
                  <div className="re-search-wrap">
                    <SearchField
                      size="sm"
                      fullWidth
                      value={jobQuery}
                      onChangeText={setJobQuery}
                      placeholder="搜节点 / Agent / 命令…"
                      accessibilityLabel="搜索远程任务"
                      clearAccessibilityLabel="清除搜索"
                      clearOnEscape
                    />
                  </div>
                </div>
              </div>

              {visibleJobs.length === 0 ? (
                <div className="re-jobs-empty">
                  {jobQuery.trim()
                    ? "没有匹配的远程任务"
                    : jobFilter === "active"
                      ? "当前没有正在执行的远程任务"
                      : "暂无远程任务记录"}
                </div>
              ) : (
                <div className="re-table-scroll">
                  <table className="re-table">
                    <thead>
                      <tr>
                        <th>节点</th>
                        <th>占用 Agent</th>
                        <th>执行命令 / 仓库</th>
                        <th>状态</th>
                        <th>耗时</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleJobs.map((job) => {
                        const preview = formatCommandPreview(job.command);
                        const nameTag = formatJobNameTag(job.name, job.command);
                        const active = isActiveJobStatus(job.status);
                        const scopeText = job.repoName
                          ? `${job.repoName}${job.slotId !== null ? ` · slot-${job.slotId}` : ""}`
                          : job.cwd ?? job.syncMode;
                        return (
                          <tr key={job.jobId}>
                            <td className="re-cell-mono">{job.hostName}</td>
                            <td>
                              <AgentOwnerBadge owner={job.owner} navigation={navigation} />
                            </td>
                            <td className="re-cell-cmd">
                              <div className="re-cell-cmd-main" title={job.command}>
                                {nameTag ? `[${nameTag}] ` : ""}
                                {preview.firstLine}
                                {preview.extraLines > 0 ? ` (+${preview.extraLines})` : ""}
                              </div>
                              <div className="re-cell-cmd-sub" title={job.error ?? scopeText}>
                                {job.error ? (
                                  <span className="re-cell-err">{job.error}</span>
                                ) : (
                                  <>
                                    {scopeText} ·{" "}
                                    {formatRelativeTime(Date.parse(job.enqueuedAt), Date.now(), {
                                      justNow: "刚刚",
                                    })}
                                  </>
                                )}
                              </div>
                            </td>
                            <td>
                              <Badge
                                size="xs"
                                tone={JOB_BADGE_TONES[job.status]}
                                label={jobStatusLabel(job.status, job.queuePosition)}
                              />
                            </td>
                            <td className="re-cell-mono">
                              <ElapsedTime job={job} />
                            </td>
                            <td>
                              <div className="re-job-actions">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon="FileText"
                                  onPress={() => openLogs(job.jobId)}
                                >
                                  日志
                                </Button>
                                {active && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    icon="Square"
                                    disabled={killingIds.has(job.jobId)}
                                    onPress={() => void handleKill(job.jobId)}
                                  >
                                    终止
                                  </Button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </main>

      <HostDetailModal
        open={hostDetailOpen}
        host={selectedHost}
        hostHistory={selectedHostHistory}
        refreshing={refreshing}
        killingIds={killingIds}
        clearingHost={clearingHost}
        forceReadyHosts={forceReadyHosts}
        navigation={navigation}
        onOpenChange={setHostDetailOpen}
        onRefresh={() => void handleRefresh()}
        onOpenLogs={openLogs}
        onKill={(id) => void handleKill(id)}
        onClearQuarantine={(name, force) => void handleClearQuarantine(name, force)}
      />

      <LogInspectorModal
        open={logOpen}
        job={selectedJob}
        busyKill={selectedJob ? killingIds.has(selectedJob.jobId) : false}
        navigation={navigation}
        onOpenChange={setLogOpen}
        onKill={(id) => void handleKill(id)}
      />
    </div>
  );
}
