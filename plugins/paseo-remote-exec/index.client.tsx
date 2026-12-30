import { useSyncExternalStore } from "react";
import type {
  PluginButton,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Badge, SidebarRow } from "@getpaseo/plugin/client/ui";
import { createSubscriptionStore } from "@paseo-ws/kit/client";
import {
  REMOTE_HOSTS_SCREEN_ID,
  remoteExecSubscribe,
  type RemoteDashboardSnapshot,
} from "./shared/contracts.ts";
import {
  collectAgentComposerPills,
  getSidebarBadge,
  jobStatusLabel,
  type AgentComposerPillSpec,
} from "./client/remote-model.ts";
import { RemoteExecScreen } from "./client/remote-screen.tsx";
import remoteCss from "./client/remote-panel.css";

type DashboardStore = ReturnType<typeof createSubscriptionStore<RemoteDashboardSnapshot | null>>;

function createRemoteSidebarEntry(store: DashboardStore) {
  return function RemoteSidebarEntry({
    currentScreen,
    openScreen,
    closeScreen,
  }: PluginSidebarItemProps) {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const badge = getSidebarBadge(snapshot);
    const active = currentScreen?.screenId === REMOTE_HOSTS_SCREEN_ID;
    return (
      <SidebarRow
        icon="Server"
        label="远程节点"
        active={active}
        trailing={badge ? <Badge label={String(badge.count)} tone={badge.tone} /> : undefined}
        onPress={() =>
          active && closeScreen ? closeScreen() : openScreen({ screenId: REMOTE_HOSTS_SCREEN_ID })
        }
      />
    );
  };
}

function buildComposerPillButton(
  spec: AgentComposerPillSpec,
  openJobLogs: (jobId: string) => void,
  openDashboard: () => void,
): PluginButton<string> {
  if (spec.jobs.length === 1) {
    const only = spec.jobs[0]!;
    return {
      icon: "Server",
      label: spec.label,
      title: spec.title,
      behavior: {
        kind: "action",
        onPress: () => openJobLogs(only.jobId),
      },
    };
  }

  const items: PluginButtonMenuEntry<string>[] = spec.jobs.map((job) => ({
    kind: "item",
    id: `job-${job.jobId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`,
    title: `${job.hostName} · ${job.name} (${jobStatusLabel(job.status)})`,
    icon: "FileText",
    behavior: {
      kind: "action",
      onPress: () => openJobLogs(job.jobId),
    },
  }));
  items.push(
    { kind: "separator", id: "sep-dashboard" },
    {
      kind: "item",
      id: "open-remote-dashboard",
      title: "打开远程节点面板",
      icon: "Server",
      behavior: {
        kind: "action",
        onPress: openDashboard,
      },
    },
  );

  return {
    icon: "Server",
    label: spec.label,
    title: spec.title,
    behavior: {
      kind: "menu",
      items,
    },
  };
}

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("remote-exec", remoteCss);
  const store = createSubscriptionStore<RemoteDashboardSnapshot | null>(null, (publish) =>
    client.subscribe(remoteExecSubscribe, {}, (snapshot) => publish(snapshot)),
  );

  let openSeq = 0;
  const openDashboard = () => client.openScreen({ screenId: REMOTE_HOSTS_SCREEN_ID });
  const openJobLogs = (jobId: string) => {
    openSeq += 1;
    client.openScreen({
      screenId: REMOTE_HOSTS_SCREEN_ID,
      params: { jobId, openSeq: String(openSeq) },
    });
  };

  // Reconcile per-agent composer pills (next to parent/subagent pills above the composer)
  const pillRegistrations = new Map<
    string,
    { reg: PluginButtonRegistration<string>; signature: string }
  >();

  function syncComposerPills(): void {
    const snapshot = store.getSnapshot();
    const desired = collectAgentComposerPills(snapshot?.activeJobs ?? []);

    for (const [key, entry] of [...pillRegistrations.entries()]) {
      if (!desired.has(key)) {
        pillRegistrations.delete(key);
        try {
          entry.reg.remove();
        } catch {
          // Best-effort cleanup
        }
      }
    }

    for (const [key, spec] of desired.entries()) {
      const existing = pillRegistrations.get(key);
      if (existing && existing.signature === spec.signature) continue;
      const button = buildComposerPillButton(spec, openJobLogs, openDashboard);
      if (existing) {
        try {
          existing.reg.update(button);
          existing.signature = spec.signature;
        } catch {
          // Ignore update race during unmount
        }
      } else {
        try {
          const reg = client.addComposerPill({
            id: "remote-exec-active",
            workspaceId: spec.workspaceId,
            agentId: spec.agentId,
            button,
          });
          pillRegistrations.set(key, { reg, signature: spec.signature });
        } catch {
          // Ignore if host lacks composer pill support
        }
      }
    }
  }

  syncComposerPills();
  const unsubPills = store.subscribe(syncComposerPills);

  const removeScreen = client.addScreen({
    id: REMOTE_HOSTS_SCREEN_ID,
    title: "远程节点",
    Component: (props) => <RemoteExecScreen {...props} store={store} />,
  });

  const removeSidebar = client.addSidebarHeaderItem({
    id: REMOTE_HOSTS_SCREEN_ID,
    title: "远程节点",
    Component: createRemoteSidebarEntry(store),
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-remote-hosts",
    context: "global",
    title: "打开远程节点占用面板",
    icon: "Server",
    keywords: ["remote", "ssh", "devcloud", "hosts", "jobs", "远程", "节点", "占用"],
    onSelect: ({ openScreen }) => openScreen({ screenId: REMOTE_HOSTS_SCREEN_ID }),
  });

  return () => {
    unsubPills();
    for (const entry of pillRegistrations.values()) {
      try {
        entry.reg.remove();
      } catch {
        // Best-effort cleanup
      }
    }
    pillRegistrations.clear();
    removeCommand();
    removeSidebar();
    removeScreen();
    store.dispose();
  };
}
