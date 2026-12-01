import React, { memo, useCallback, useEffect, useMemo } from "react";
import { Platform, View } from "react-native";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { useRevealedText } from "@getpaseo/plugin/client/react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { revealPathRpc } from "../shared/file-rpc";
import { reportObservedAgentId, requestBtwWithQuote } from "./btw-controller";
import { isGeminiActor } from "./mascot-assets";
import {
  classifyEntryToolKind,
  computeStepTrailTiming,
  normalizeToolCall,
  summarizeTrailEntry,
  type LiveReasoningPayload,
  type LiveToolCallPayload,
  type StepTrailPayload,
} from "./model";
import { getLumenTokens, type LumenTokens } from "./theme";
import { FileChangesView } from "./components/file-changes-view";
import { ReasoningCard } from "./components/reasoning-card";
import { StepTrailCard } from "./components/step-trail";
import { ToolCard } from "./components/tool-card";

function resolveAgentPersonaName(provider?: string | null, model?: string | null): string {
  const m = (model ?? "").toLowerCase();
  const p = (provider ?? "").toLowerCase();
  if (m.includes("gemini") || p === "antigravity" || p === "gemini") return "Gemini";
  if (m.includes("claude") || p === "claude") return "Claude";
  if (m.includes("gpt") || m.includes("codex") || p === "codex") return "Codex";
  if (p === "cursor") return "Cursor";
  if (p === "pi") return "Pi";
  return "AI";
}

function useAgentPersonaName(agentId: string): string {
  useEffect(() => {
    reportObservedAgentId(agentId);
  }, [agentId]);
  return (
    useAgent(agentId, (agent) => resolveAgentPersonaName(agent.provider, agent.model)) ?? "AI"
  );
}

const ToolCallBody = memo(function ToolCallBody({
  agentId,
  data,
  tokens,
  geminiStyle,
  agentRunning,
  inTrail = false,
}: {
  agentId: string;
  data: LiveToolCallPayload;
  tokens: LumenTokens;
  geminiStyle: boolean;
  agentRunning: boolean;
  inTrail?: boolean;
}) {
  const revealPath = useRpc(revealPathRpc);
  const cwd = useAgent(agentId, (agent) => agent.cwd);
  const normalized = useMemo(() => normalizeToolCall(data), [data]);

  const handleRevealPath = useCallback(
    (path: string) => {
      void revealPath({ cwd: cwd ?? "", path }).catch(() => {});
    },
    [cwd, revealPath],
  );

  const handleAskBtw = useCallback(
    (quote: string, mode: "fast" | "inspect") => {
      requestBtwWithQuote({ agentId, quote, mode: mode === "inspect" ? "plan" : "chat-only" });
    },
    [agentId],
  );

  return (
    <ToolCard
      tool={normalized}
      tokens={tokens}
      geminiStyle={geminiStyle}
      agentRunning={agentRunning}
      quietFailure={inTrail}
      subtle={
        inTrail &&
        (normalized.category === "read" ||
          normalized.category === "search" ||
          normalized.category === "fetch")
      }
      onRevealPath={handleRevealPath}
      onAskBtw={handleAskBtw}
    />
  );
});

const ReasoningBody = memo(function ReasoningBody({
  data,
  tokens,
  actor,
  agentRunning,
  standalone = false,
}: {
  data: LiveReasoningPayload;
  tokens: LumenTokens;
  actor: string;
  agentRunning: boolean;
  standalone?: boolean;
}) {
  const streaming = data.phase === "streaming" && agentRunning;
  const revealed = useRevealedText(data.text || "", streaming ? "streaming" : "complete");
  return (
    <ReasoningCard
      text={revealed}
      streaming={streaming}
      actor={actor}
      tokens={tokens}
      agentRunning={agentRunning}
      standalone={standalone}
    />
  );
});

const LiveToolCallRendererMemo = memo(function LiveToolCallRendererMemo({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<LiveToolCallPayload>) {
  const tokens = getLumenTokens(theme.colors);
  const agentRunning = useAgent(agentId, (agent) => agent.status === "running") === true;
  const actor = useAgentPersonaName(agentId);
  return (
    <View
      style={{ marginVertical: 3 }}
      {...(Platform.OS === "web" ? ({ dataSet: { lumenAgentId: agentId } } as object) : {})}
    >
      <ToolCallBody
        agentId={agentId}
        data={item.data}
        tokens={tokens}
        geminiStyle={isGeminiActor(actor)}
        agentRunning={agentRunning}
      />
    </View>
  );
});

/** Paseo plugin evaluation requires `typeof Component === "function"`. */
export function LiveToolCallRenderer(props: PluginTimelineItemProps<LiveToolCallPayload>) {
  return <LiveToolCallRendererMemo {...props} />;
}

const LiveReasoningRendererMemo = memo(function LiveReasoningRendererMemo({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<LiveReasoningPayload>) {
  const tokens = getLumenTokens(theme.colors);
  const agentRunning = useAgent(agentId, (agent) => agent.status === "running") === true;
  const actor = useAgentPersonaName(agentId);
  return (
    <View
      style={{ marginVertical: 3 }}
      {...(Platform.OS === "web" ? ({ dataSet: { lumenAgentId: agentId } } as object) : {})}
    >
      <ReasoningBody
        data={item.data}
        tokens={tokens}
        actor={actor}
        agentRunning={agentRunning}
        standalone
      />
    </View>
  );
});

export function LiveReasoningRenderer(props: PluginTimelineItemProps<LiveReasoningPayload>) {
  return <LiveReasoningRendererMemo {...props} />;
}

const LiveStepTrailRendererMemo = memo(function LiveStepTrailRendererMemo({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<StepTrailPayload>) {
  const tokens = getLumenTokens(theme.colors);
  const agentRunning = useAgent(agentId, (agent) => agent.status === "running") === true;
  const actor = useAgentPersonaName(agentId);
  const geminiStyle = isGeminiActor(actor);
  const revealPath = useRpc(revealPathRpc);
  const cwd = useAgent(agentId, (agent) => agent.cwd);

  const entries = item.data.entries;
  const trailAnchorId = entries[0]?.sourceId ?? entries[0]?.id ?? item.data.groupKey;
  const summaries = useMemo(() => entries.map(summarizeTrailEntry), [entries]);
  const timing = useMemo(
    () => computeStepTrailTiming(entries, item.data.endedAt),
    [entries, item.data.endedAt],
  );

  const fileCount = useMemo(() => {
    const paths = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== "lumen-tool-call") continue;
      const status = typeof entry.data.status === "string" ? entry.data.status.toLowerCase() : "";
      if (status === "failed" || status === "error" || status === "canceled" || status === "cancelled") {
        continue;
      }
      const kind = classifyEntryToolKind(entry);
      if (kind !== "edit" && kind !== "write") continue;
      const detail = entry.data.detail as Record<string, unknown> | undefined;
      const input = detail?.input as Record<string, unknown> | undefined;
      const fp =
        (typeof detail?.filePath === "string" && detail.filePath) ||
        (typeof input?.filePath === "string" && input.filePath) ||
        (typeof input?.path === "string" && input.path) ||
        "";
      if (fp) paths.add(fp);
    }
    return paths.size;
  }, [entries]);

  const handleRevealPath = useCallback(
    (path: string) => {
      void revealPath({ cwd: cwd ?? "", path }).catch(() => {});
    },
    [cwd, revealPath],
  );

  const renderEntry = useCallback(
    (index: number): React.ReactNode => {
      const entry = entries[index];
      if (!entry) return null;
      if (entry.kind === "lumen-reasoning") {
        return (
          <ReasoningBody
            data={entry.data as unknown as LiveReasoningPayload}
            tokens={tokens}
            actor={actor}
            agentRunning={agentRunning}
          />
        );
      }
      return (
        <ToolCallBody
          agentId={agentId}
          data={entry.data as unknown as LiveToolCallPayload}
          tokens={tokens}
          geminiStyle={geminiStyle}
          agentRunning={agentRunning}
          inTrail
        />
      );
    },
    [entries, agentId, tokens, actor, geminiStyle, agentRunning],
  );

  const renderFilesView = useCallback(
    () => (
      <FileChangesView entries={entries} tokens={tokens} onRevealPath={handleRevealPath} />
    ),
    [entries, tokens, handleRevealPath],
  );

  return (
    <View {...(Platform.OS === "web" ? ({ dataSet: { lumenAgentId: agentId } } as object) : {})}>
      <StepTrailCard
        entries={summaries}
        actor={actor}
        isTail={item.data.isTail === true}
        agentRunning={agentRunning}
        seed={trailAnchorId}
        tokens={tokens}
        startedAtMs={timing.startedAtMs}
        totalDurationMs={timing.durationMs}
        fileCount={fileCount}
        renderEntry={renderEntry}
        renderFilesView={renderFilesView}
      />
    </View>
  );
});

export function LiveStepTrailRenderer(props: PluginTimelineItemProps<StepTrailPayload>) {
  return <LiveStepTrailRendererMemo {...props} />;
}
