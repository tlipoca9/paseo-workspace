import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useTrailAnimation } from "../animation-gate";
import {
  GEMINI_BLINK_OPEN_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_IDLE_STAR_URI,
} from "../mascot-assets";
import {
  buildStepTrailPresentation,
  computeRailSegmentStops,
  computeStepTrailTiming,
  formatStepTrailDuration,
  groupFileEdits,
  reasoningPayload,
  summarizeTrailEntry,
  toolPayload,
  type StepTrailEntrySummary,
  type StepTrailPayload,
} from "../model";
import { splitTrailingEllipsis } from "../persona-copy";
import {
  computeOpenVisibleSlots,
  prefersReducedMotion,
  useCollapseMotion,
} from "../collapse-motion";
import { trackPointerGlow } from "../pointer-glow";
import { holdRowBeforeExpand, holdRowForDisclosure, isElementAtChatBottom } from "../scroll-anchor";
import { type OpenFileHandler } from "./code-block";
import { FileChangesView } from "./file-changes-view";
import { ReasoningCard } from "./reasoning-card";
import { ToolCard } from "./tool-card";

type Presentation = ReturnType<typeof buildStepTrailPresentation>;
const frames = [GEMINI_BLINK_OPEN_URI, GEMINI_BLINK_HALF_URI, GEMINI_BLINK_CLOSED_URI];
const seenLiveTrails = new Set<string>();

function claimLiveArrival(key: string, active: boolean): boolean {
  if (!active || seenLiveTrails.has(key)) return false;
  if (seenLiveTrails.size > 400) seenLiveTrails.clear();
  seenLiveTrails.add(key);
  return true;
}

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
      <span className="lumen-mascot-idle" aria-hidden>
        <span className="lumen-star" style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }} />
      </span>
    );
  }
  return (
    <span className="lumen-mascot-idle" aria-hidden>
      <span className="lumen-star">✦</span>
    </span>
  );
});

function railSegmentStyle(index: number, total: number): CSSProperties | undefined {
  const stops = computeRailSegmentStops(index, total);
  if (!stops) return undefined;
  return {
    "--lumen-rail-from": stops.fromColor,
    "--lumen-rail-mid": stops.midColor,
    "--lumen-rail-to": stops.toColor,
  } as CSSProperties;
}

const TrailNode = memo(function TrailNode({
  entry,
  running,
  index,
  total,
}: {
  entry: StepTrailEntrySummary;
  running: boolean;
  index: number;
  total: number;
}) {
  const active = running && entry.status === "running";
  const rail = useRef<HTMLDivElement>(null);
  useTrailAnimation(rail, active);
  const quiet = entry.status === "failed" || entry.status === "canceled";
  const reasoning = entry.kind === "lumen-reasoning";
  const state = active ? "running" : quiet ? "quiet" : reasoning ? "reasoning" : "done";
  return (
    <div ref={rail} className="lumen-rail" style={railSegmentStyle(index, total)} aria-hidden>
      <span className="lumen-node" data-state={state}>
        {active || quiet ? "●" : reasoning ? "✦" : "✓"}
      </span>
    </div>
  );
});

function TrailHeading({ presentation, count }: { presentation: Presentation; count: string }) {
  const { base, hasEllipsis } = splitTrailingEllipsis(presentation.headline);
  return (
    <span className="lumen-summary-left">
      <MascotBadge mode={presentation.mascotMode} />
      <span className="lumen-summary-text">
        <span>
          {base}
          {hasEllipsis && (
            <span className="lumen-ellipsis">
              {" "}
              <span>.</span>
              <span>.</span>
              <span>.</span>
            </span>
          )}
        </span>
        <span className="lumen-summary-count">{count}</span>
      </span>
    </span>
  );
}

function TrailStatus({ statuses }: { statuses: Presentation["statuses"] }) {
  const muted = statuses.filter(({ kind }) => kind === "canceled");
  if (!muted.length) return null;
  return (
    <span className="lumen-summary-right">
      {muted.map(({ kind, count }) => (
        <span key={kind} className="lumen-status-chip" data-muted="true">
          {`${count} ${kind}`}
        </span>
      ))}
    </span>
  );
}

interface StepTrailProps {
  agentId: string;
  actor: string;
  running: boolean;
  cwd?: string;
  openFile?: OpenFileHandler;
  data: StepTrailPayload;
}

type StagedOpenSlice =
  | { mode: "head"; count: number }
  | { mode: "tail"; startIndex: number }
  | null;

export function StepTrailCard({ agentId, actor, running, cwd, openFile, data }: StepTrailProps) {
  const disclosure = useCollapseMotion(false);
  const [view, setView] = useState<"steps" | "files">("steps");
  const [tabAnimKey, setTabAnimKey] = useState(0);
  const [staged, setStaged] = useState<StagedOpenSlice>(null);
  const summary = useRef<HTMLButtonElement>(null);
  const initialIdsRef = useRef<Set<string>>(new Set());
  const pendingTailPinRef = useRef<{ scroller: HTMLElement; prevScrollHeight: number } | null>(null);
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
  const arrivalKey = `${agentId}:${groupKey}`;
  const arrivedLiveRef = useRef<boolean | null>(null);
  if (arrivedLiveRef.current === null) {
    arrivedLiveRef.current = claimLiveArrival(arrivalKey, presentation.isActive);
  }
  useTrailAnimation(summary, presentation.isActive);
  const stepLabel = (n: number) => `${n} ${n === 1 ? "step" : "steps"}`;
  const duration = !presentation.isActive && formatStepTrailDuration(timing.durationMs);
  const count = stepLabel(presentation.count) + (duration ? " · " + duration : "");
  const canSwitch = entries.length >= 2 && files.size > 0;
  const showTrailCollapse =
    canSwitch && view === "files" ? files.size >= 3 : entries.length >= 4;

  const visibleItemCount = canSwitch && view === "files" ? files.size : entries.length;

  useEffect(() => {
    if (!disclosure.mounted) {
      pendingTailPinRef.current = null;
      setStaged(null);
    }
  }, [disclosure.mounted]);

  useLayoutEffect(() => {
    const pin = pendingTailPinRef.current;
    if (!pin || staged !== null) return;
    pendingTailPinRef.current = null;
    const delta = pin.scroller.scrollHeight - pin.prevScrollHeight;
    if (delta > 0) {
      pin.scroller.scrollTop += delta;
    }
  }, [staged]);

  function toggle() {
    if (!disclosure.open) {
      const anchorBottom = isTail === true && isElementAtChatBottom(summary.current, 64);
      if (!anchorBottom) {
        holdRowBeforeExpand(summary.current);
      }
      initialIdsRef.current = new Set(entries.map((entry) => entry.id));
      setTabAnimKey(0);
      const isStepsView = !(canSwitch && view === "files");
      const visibleSlots = computeOpenVisibleSlots(summary.current);
      const nextStaged: StagedOpenSlice =
        isStepsView && !prefersReducedMotion() && entries.length > visibleSlots
          ? anchorBottom
            ? { mode: "tail", startIndex: Math.max(0, entries.length - visibleSlots) }
            : { mode: "head", count: visibleSlots }
          : null;
      setStaged(nextStaged);
      disclosure.openNow({
        anchorBottom,
        itemCount: visibleItemCount,
        hasDeferredOffscreen: nextStaged !== null,
        onSettled: nextStaged
          ? (scroller) => {
              if (nextStaged.mode === "tail" && scroller) {
                pendingTailPinRef.current = { scroller, prevScrollHeight: scroller.scrollHeight };
              } else if (nextStaged.mode === "head") {
                holdRowForDisclosure(summary.current, "top");
              }
              setStaged(null);
            }
          : undefined,
      });
    } else {
      disclosure.closeAnimated(disclosure.bodyRef, summary, {
        triggerEdge: "top",
        itemCount: visibleItemCount,
      });
    }
  }

  function selectView(next: "steps" | "files") {
    if (next === view || !disclosure.open) return;
    disclosure.settleNow();
    pendingTailPinRef.current = null;
    setStaged(null);
    if (next === "steps") {
      initialIdsRef.current = new Set(entries.map((entry) => entry.id));
    }
    setView(next);
    setTabAnimKey((n) => n + 1);
  }

  function collapse() {
    disclosure.closeAnimated(disclosure.bodyRef, summary, {
      triggerEdge: "bottom",
      itemCount: visibleItemCount,
      onFallbackScroll: () => summary.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    });
  }

  return (
    <div
      className="lumen-trail"
      data-testid="lumen-step-trail"
      data-open={disclosure.mounted ? "true" : "false"}
      data-closing={disclosure.closing ? "true" : undefined}
      data-tail={isTail ? "true" : undefined}
      data-active={presentation.isActive ? "true" : "false"}
      data-arrive={arrivedLiveRef.current ? "true" : undefined}
    >
      <div className="lumen-trail-head" onPointerMove={trackPointerGlow}>
        <button
          ref={summary}
          type="button"
          className="lumen-summary"
          data-testid="lumen-step-trail-summary"
          data-active={presentation.isActive ? "true" : "false"}
          aria-expanded={disclosure.open}
          aria-label={`${presentation.headline} · ${count}`}
          onClick={toggle}
        >
          <TrailHeading presentation={presentation} count={count} />
        </button>
        {canSwitch && disclosure.mounted && (
          <div
            className="lumen-trail-seg"
            data-closing={disclosure.closing ? "true" : undefined}
            role="tablist"
            aria-label="Step trail view"
          >
            <button
              type="button"
              role="tab"
              aria-selected={view === "steps"}
              tabIndex={disclosure.closing ? -1 : undefined}
              className="lumen-seg-btn"
              onClick={() => selectView("steps")}
            >
              Steps <span className="lumen-seg-count">{entries.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "files"}
              tabIndex={disclosure.closing ? -1 : undefined}
              className="lumen-seg-btn"
              onClick={() => selectView("files")}
            >
              Files <span className="lumen-seg-count">{files.size}</span>
            </button>
          </div>
        )}
        <TrailStatus statuses={presentation.statuses} />
        <button
          type="button"
          className="lumen-trail-chevron"
          tabIndex={-1}
          aria-hidden
          onClick={toggle}
        >
          <span className="lumen-chevron" data-open={disclosure.open ? "true" : undefined}>
            <Icon name="ChevronRight" size={14} />
          </span>
        </button>
      </div>
      {disclosure.mounted && (
        <div
          ref={disclosure.bodyRef}
          className="lumen-exit-wrap"
          data-closing={disclosure.closing ?? undefined}
          style={disclosure.exitStyle}
        >
          <div className="lumen-exit-inner">
            <div
              className="lumen-trail-body"
              data-has-foot={showTrailCollapse ? "true" : undefined}
            >
              <div
                key={tabAnimKey > 0 ? `${view}-${tabAnimKey}` : "initial"}
                className={tabAnimKey > 0 ? "lumen-view-pane" : undefined}
              >
                {canSwitch && view === "files" ? (
                  <FileChangesView files={files} cwd={cwd} openFile={openFile} />
                ) : (
                  <div>
                    {(() => {
                      const sliceStart =
                        staged?.mode === "tail" ? Math.min(staged.startIndex, entries.length) : 0;
                      const sliceEnd =
                        staged?.mode === "head" ? Math.min(staged.count, entries.length) : entries.length;
                      return entries.slice(sliceStart, sliceEnd).map(({ id, kind, data }, offset) => {
                        const index = sliceStart + offset;
                        const summaryEntry = summaries[index]!;
                        const stepRunning = running && summaryEntry.status === "running";
                        return (
                          <div
                            key={id}
                            className="lumen-trail-step"
                            data-cascade={initialIdsRef.current.has(id) ? undefined : "live"}
                          >
                            <TrailNode
                              entry={summaryEntry}
                              running={stepRunning}
                              index={index}
                              total={entries.length}
                            />
                            {kind === "lumen-reasoning" ? (
                              <ReasoningCard
                                actor={actor}
                                running={stepRunning}
                                data={reasoningPayload(data)}
                              />
                            ) : (
                              <ToolCard
                                agentId={agentId}
                                running={stepRunning}
                                cwd={cwd}
                                openFile={openFile}
                                data={toolPayload(data)}
                                inTrail
                              />
                            )}
                          </div>
                        );
                      });
                    })()}
                  </div>
                )}
              </div>
            </div>
            {showTrailCollapse && (
              <button
                type="button"
                className="lumen-collapse-bar"
                data-scope="trail"
                onClick={collapse}
              >
                <span className="lumen-collapse-icon" aria-hidden>
                  <Icon name="ChevronUp" size={12} />
                </span>
                <span>
                  {canSwitch && view === "files"
                    ? `收起文件变更 · ${files.size} ${files.size === 1 ? "file" : "files"}`
                    : `收起全部 · ${stepLabel(entries.length)}`}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
