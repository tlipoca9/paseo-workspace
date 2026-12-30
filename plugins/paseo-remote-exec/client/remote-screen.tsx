import {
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
  filterLogLines,
  formatCommandPreview,
  formatJobNameTag,
  formatToolchainChips,
  hostStatusLabel,
  isActiveJobStatus,
  isHostIssue,
  jobStatusLabel,
  shortAgentFallback,
  sortToolchains,
  summarizeFleet,
  type HostFilter,
  type JobFilter,
} from "./remote-model.ts";

type DashboardStore = ReturnType<typeof createSubscriptionStore<RemoteDashboardSnapshot | null>>;

const MODAL_CONTENT_STYLE = { padding: 0, gap: 0, flex: 1 };
const LOG_PAGE_BYTES = 65_536;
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
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [logState, setLogState] = useState<{
    content: string;
    totalBytes: number;
    truncated: boolean;
    error: string | null;
  }>({ content: "", totalBytes: 0, truncated: false, error: null });
  const viewportRef = useRef<HTMLDivElement>(null);

  const jobId = job?.jobId ?? null;
  const active = job ? isActiveJobStatus(job.status) : false;

  useEffect(() => {
    setQuery("");
    setMode("tail");
    setLogState({ content: "", totalBytes: 0, truncated: false, error: null });
  }, [jobId]);

  useEffect(() => {
    if (!open || !jobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function fetchLogs() {
      try {
        const res = await readLogs({
          jobId: jobId!,
          tail: mode === "tail",
          maxBytes: LOG_PAGE_BYTES,
        });
        if (cancelled) return;
        if (res.ok) {
          setLogState({
            content: res.content,
            totalBytes: res.totalBytes,
            truncated: res.truncated,
            error: null,
          });
        } else {
          setLogState((prev) => ({ ...prev, error: res.message }));
        }
      } catch (err) {
        if (!cancelled) {
          setLogState((prev) => ({
            ...prev,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }
      if (!cancelled && active) {
        timer = setTimeout(() => void fetchLogs(), 1_500);
      }
    }
    void fetchLogs();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [open, jobId, mode, active, revision, readLogs]);

  const { lines, totalLines, hasFilter } = useMemo(
    () => filterLogLines(logState.content, query),
    [logState.content, query],
  );

  useEffect(() => {
    if (open && mode === "tail" && !hasFilter && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }, [open, mode, hasFilter, logState.content]);

  const digits = Math.max(2, String(totalLines).length);
  const jobDot = job ? statusDotForJob(job.status) : null;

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
            <>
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
                </div>
                <div className="re-log-meta-right">
                  <ElapsedTime job={job} />
                  <CopyButton text={job.command} accessibilityLabel="复制命令" />
                </div>
              </div>
              <div className="re-log-cmd-banner" title={job.command}>
                $ {job.command}
              </div>
            </>
          )}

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
              {hasFilter && <Badge size="xs" label={`${lines.length}/${totalLines}`} />}
            </div>
            <SegmentedControl
              size="sm"
              value={mode}
              options={[
                { value: "tail", label: "尾部" },
                { value: "head", label: "头部" },
              ]}
              onValueChange={(v) => setMode(v as "tail" | "head")}
            />
            <IconButton
              icon="RefreshCw"
              size="sm"
              label="刷新日志"
              onPress={() => setRevision((r) => r + 1)}
            />
          </div>

          <div className="re-log-viewport" ref={viewportRef}>
            {logState.error ? (
              <Alert tone="error" title={logState.error} />
            ) : lines.length === 0 ? (
              <div className="re-log-empty">
                {hasFilter ? "没有匹配的日志行" : active ? "等待远端输出…" : "暂无日志输出"}
              </div>
            ) : (
              lines.map((line) => (
                <div key={line.num} className="re-log-line">
                  <span className="re-log-ln" style={{ width: `${digits}ch` }}>
                    {line.num}
                  </span>
                  <span className="re-log-txt">{line.text || " "}</span>
                </div>
              ))
            )}
          </div>

          <footer className="re-log-footer">
            <span className="re-fleet-meta">
              {logState.totalBytes > 0
                ? `${formatBytes(logState.totalBytes)}${logState.truncated ? "（已截断展示）" : ""}`
                : job?.error
                  ? job.error
                  : "0 B"}
            </span>
            <div className="re-job-actions">
              {logState.content && (
                <CopyButton text={logState.content} accessibilityLabel="复制日志" />
              )}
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
