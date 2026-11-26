import React, { memo, useCallback, useMemo } from "react";
import { View } from "react-native";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { useRevealedText } from "@getpaseo/plugin/client/react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { revealPathRpc } from "../shared/file-rpc";
import { isGeminiActor } from "./mascot-assets";
import {
  normalizeToolCall,
  summarizeTrailEntry,
  type LiveReasoningPayload,
  type LiveToolCallPayload,
  type StepTrailPayload,
} from "./model";
import { getLumenTokens, type LumenTokens } from "./theme";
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
  return (
    useAgent(agentId, (agent) => resolveAgentPersonaName(agent.provider, agent.model)) ?? "AI"
  );
}

const ToolCallBody = memo(function ToolCallBody({
  agentId,
  data,
  tokens,
  geminiStyle,
}: {
  agentId: string;
  data: LiveToolCallPayload;
  tokens: LumenTokens;
  geminiStyle: boolean;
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

  return (
    <ToolCard
      tool={normalized}
      tokens={tokens}
      geminiStyle={geminiStyle}
      onRevealPath={handleRevealPath}
    />
  );
});

const ReasoningBody = memo(function ReasoningBody({
  data,
  tokens,
  actor,
  standalone = false,
}: {
  data: LiveReasoningPayload;
  tokens: LumenTokens;
  actor: string;
  standalone?: boolean;
}) {
  const streaming = data.phase === "streaming";
  const revealed = useRevealedText(data.text || "", streaming ? "streaming" : "complete");
  return (
    <ReasoningCard
      text={revealed}
      streaming={streaming}
      actor={actor}
      tokens={tokens}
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
  const actor = useAgentPersonaName(agentId);
  return (
    <View style={{ marginVertical: 3 }}>
      <ToolCallBody
        agentId={agentId}
        data={item.data}
        tokens={tokens}
        geminiStyle={isGeminiActor(actor)}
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
  const actor = useAgentPersonaName(agentId);
  return (
    <View style={{ marginVertical: 3 }}>
      <ReasoningBody data={item.data} tokens={tokens} actor={actor} standalone />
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

  const entries = item.data.entries;
  const trailAnchorId = entries[0]?.sourceId ?? entries[0]?.id ?? item.data.groupKey;
  const summaries = useMemo(() => entries.map(summarizeTrailEntry), [entries]);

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
          />
        );
      }
      return (
        <ToolCallBody
          agentId={agentId}
          data={entry.data as unknown as LiveToolCallPayload}
          tokens={tokens}
          geminiStyle={geminiStyle}
        />
      );
    },
    [entries, agentId, tokens, actor, geminiStyle],
  );

  return (
    <StepTrailCard
      entries={summaries}
      actor={actor}
      isTail={item.data.isTail === true}
      agentRunning={agentRunning}
      seed={trailAnchorId}
      tokens={tokens}
      renderEntry={renderEntry}
    />
  );
});

export function LiveStepTrailRenderer(props: PluginTimelineItemProps<StepTrailPayload>) {
  return <LiveStepTrailRendererMemo {...props} />;
}
