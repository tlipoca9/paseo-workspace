import { memo, useMemo, useRef, useState } from "react";
import { Button, Icon, Tabs } from "@getpaseo/plugin/client/ui";
import { useTrailAnimation } from "../animation-gate";
import {
  GEMINI_BLINK_OPEN_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_IDLE_STAR_URI,
} from "../mascot-assets";
import {
  buildStepTrailPresentation,
  computeStepTrailTiming,
  formatStepTrailDuration,
  groupFileEdits,
  summarizeTrailEntry,
  toolPayload,
  type StepTrailEntrySummary,
  type StepTrailPayload,
} from "../model";
import { splitTrailingEllipsis } from "../persona-copy";
import { holdRowBeforeExpand } from "../scroll-anchor";
import { FileChangesView } from "./file-changes-view";
import { ReasoningCard } from "./reasoning-card";
import { ToolCard } from "./tool-card";

type Presentation = ReturnType<typeof buildStepTrailPresentation>;
const frames = [GEMINI_BLINK_OPEN_URI, GEMINI_BLINK_HALF_URI, GEMINI_BLINK_CLOSED_URI];

const MascotBadge = memo(function MascotBadge({ mode }: { mode: Presentation["mascotMode"] }) {
  if (mode === "gemini-active") {
    return (
      <span className="lumen-mascot-active" aria-hidden>
        {frames.map((uri, i) => (
          <span
            key={i}
            className={`lumen-mascot-layer lumen-mascot-f${i + 1}`}
            style={{ backgroundImage: `url("${uri}")` }}
          />
        ))}
      </span>
    );
  }
  if (mode === "gemini-idle") {
    return (
      <span
        aria-hidden
        className="lumen-star"
        style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }}
      />
    );
  }
  return (
    <span aria-hidden className="lumen-star">
      ✦
    </span>
  );
});

function TrailNode({ entry, running }: { entry: StepTrailEntrySummary; running: boolean }) {
  const active = running && entry.status === "running";
  const rail = useRef<HTMLDivElement>(null);
  useTrailAnimation(rail, active);
  const quiet = entry.status === "failed" || entry.status === "canceled";
  const reasoning = entry.kind === "lumen-reasoning";
  const state = active ? "running" : quiet ? "quiet" : reasoning ? "reasoning" : "done";
  return (
    <div ref={rail} className="lumen-rail" aria-hidden>
      <span className="lumen-node" data-state={state}>
        {active || quiet ? "●" : reasoning ? "✦" : "✓"}
      </span>
    </div>
  );
}

function TrailHeading({ presentation, count }: { presentation: Presentation; count: string }) {
  const { base, hasEllipsis } = splitTrailingEllipsis(presentation.headline);
  return (
    <>
      <MascotBadge mode={presentation.mascotMode} />
      <span
        style={{ flex: 1, minWidth: 0, textAlign: "left", lineHeight: 1.4, whiteSpace: "normal" }}
      >
        {base}
        {hasEllipsis && (
          <span className="lumen-ellipsis">
            {" "}
            <span>.</span>
            <span>.</span>
            <span>.</span>
          </span>
        )}
        <small style={{ marginInlineStart: 8, color: "var(--paseo-foreground-muted)" }}>
          {count}
        </small>
      </span>
      {presentation.statuses.map(({ kind, count }) => (
        <small
          key={kind}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            color: kind === "canceled" ? "var(--paseo-foreground-muted)" : "var(--paseo-accent)",
          }}
        >
          {kind !== "canceled" && <span className="lumen-dot-pulse" />}
          {kind === "thinking" ? kind : `${count} ${kind}`}
        </small>
      ))}
    </>
  );
}

interface StepTrailProps {
  agentId: string;
  actor: string;
  running: boolean;
  cwd?: string;
  data: StepTrailPayload;
}

export function StepTrailCard({ agentId, actor, running, cwd, data }: StepTrailProps) {
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<"steps" | "files">("steps");
  const summary = useRef<HTMLButtonElement>(null);
  const { entries, isTail, endedAt, groupKey } = data;
  const summaries = useMemo(() => entries.map(summarizeTrailEntry), [entries]);
  const files = useMemo(() => groupFileEdits(summaries), [summaries]);
  const timing = useMemo(() => computeStepTrailTiming(entries, endedAt), [entries, endedAt]);
  const presentation = buildStepTrailPresentation({
    entries: summaries,
    actor,
    agentRunning: running,
    isTail: isTail === true,
    seed: entries[0]?.sourceId ?? groupKey,
  });
  useTrailAnimation(summary, presentation.isActive);
  const duration = !presentation.isActive && formatStepTrailDuration(timing.durationMs);
  const count = `${presentation.count} ${presentation.unit}` + (duration ? " · " + duration : "");
  const canSwitch = entries.length >= 2 && files.size > 0;

  function toggle() {
    if (!expanded) holdRowBeforeExpand(summary.current);
    setExpanded(!expanded);
  }

  function collapse() {
    setExpanded(false);
    summary.current?.scrollIntoView({ block: "nearest" });
  }

  return (
    <div data-testid="lumen-step-trail" style={{ marginBlock: 2, minWidth: 0 }}>
      <button
        ref={summary}
        type="button"
        className="paseo-btn"
        data-testid="lumen-step-trail-summary"
        aria-expanded={expanded}
        aria-label={`${presentation.headline} · ${count}`}
        onClick={toggle}
        style={{
          display: "flex",
          width: "100%",
          gap: 8,
          alignItems: "center",
          paddingInline: 8,
          height: "auto",
          minHeight: 36,
          fontSize: 13,
          fontWeight: 500,
          backgroundColor: presentation.isActive ? "var(--paseo-accent-tint)" : undefined,
        }}
      >
        <TrailHeading presentation={presentation} count={count} />
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} />
      </button>
      {expanded && (
        <div style={{ padding: "6px 4px 2px 10px", minWidth: 0 }}>
          {canSwitch && (
            <Tabs<"steps" | "files">
              value={view}
              onValueChange={setView}
              options={[
                { value: "steps", label: `Steps (${entries.length})` },
                { value: "files", label: `Files (${files.size})` },
              ]}
            />
          )}
          {canSwitch && view === "files" ? (
            <FileChangesView files={files} cwd={cwd} />
          ) : (
            <div>
              {entries.map(({ id, kind, data }, index) => (
                <div key={id} className="lumen-trail-step">
                  <TrailNode entry={summaries[index]!} running={running} />
                  {kind === "lumen-reasoning" ? (
                    <ReasoningCard
                      actor={actor}
                      running={running}
                      data={{
                        text: typeof data.text === "string" ? data.text : "",
                        phase: typeof data.phase === "string" ? data.phase : undefined,
                      }}
                    />
                  ) : (
                    <ToolCard
                      agentId={agentId}
                      running={running}
                      cwd={cwd}
                      data={toolPayload(data)}
                      inTrail
                    />
                  )}
                </div>
              ))}
            </div>
          )}
          <Button variant="ghost" size="sm" icon="ChevronUp" onPress={collapse}>
            Collapse {count}
          </Button>
        </div>
      )}
    </div>
  );
}
