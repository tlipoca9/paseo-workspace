import { memo, useRef } from "react";
import { useRevealedText } from "@getpaseo/plugin/client/react-native";
import { CopyButton, Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useTrailAnimation } from "../animation-gate";
import { useCollapseMotion } from "../collapse-motion";
import { trackPointerGlow } from "../pointer-glow";
import { GEMINI_IDLE_STAR_URI, isGeminiActor } from "../mascot-assets";
import { extractReasoningPreview, type LiveReasoningPayload } from "../model";
import { pickPersonaActionLine, splitTrailingEllipsis } from "../persona-copy";
import { holdRowBeforeExpand } from "../scroll-anchor";

export const ReasoningCard = memo(function ReasoningCard({
  data,
  running,
  actor,
}: {
  data: LiveReasoningPayload;
  running: boolean;
  actor: string;
}) {
  const disclosure = useCollapseMotion(false);
  const root = useRef<HTMLDivElement>(null);
  const streaming = running && data.phase === "streaming";
  const text = useRevealedText(data.text, streaming ? "streaming" : "complete");
  const { excerpt, paragraphs } = extractReasoningPreview(text);
  const count = paragraphs.length;
  const headline = streaming
    ? pickPersonaActionLine(actor, "thinking", String(count))
    : excerpt || "Reasoning";
  const { base, hasEllipsis } = splitTrailingEllipsis(headline);
  useTrailAnimation(root, streaming);

  function toggle() {
    if (!disclosure.open) {
      holdRowBeforeExpand(root.current);
      disclosure.openNow();
    } else {
      disclosure.closeAnimated(disclosure.bodyRef, root, { triggerEdge: "top" });
    }
  }

  function collapse() {
    disclosure.closeAnimated(disclosure.bodyRef, root, {
      triggerEdge: "bottom",
      onFallbackScroll: () => root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    });
  }

  return (
    <div
      ref={root}
      className="lumen-step-card"
      data-thought="true"
      data-open={disclosure.mounted ? "true" : undefined}
      data-active={streaming ? "true" : undefined}
    >
      <div className="lumen-step-row" data-interactive="true" onPointerMove={trackPointerGlow}>
        <button
          type="button"
          className="lumen-step-head"
          aria-expanded={disclosure.open}
          onClick={toggle}
        >
          <span className="lumen-step-main">
            <span className="lumen-cat-badge" data-tone="accent" aria-hidden>
              {isGeminiActor(actor) ? (
                <span
                  className="lumen-star"
                  style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }}
                />
              ) : (
                <span className="lumen-star">✦</span>
              )}
            </span>
            <span className="lumen-target">
              {streaming ? base : headline}
              {streaming && hasEllipsis && (
                <span className="lumen-ellipsis">
                  {" "}
                  <span>.</span>
                  <span>.</span>
                  <span>.</span>
                </span>
              )}
            </span>
          </span>
          <span className="lumen-step-meta">
            {!streaming && count > 0 && (
              <span className="lumen-pill">{`${count} ${count === 1 ? "note" : "notes"}`}</span>
            )}
          </span>
        </button>
        <div className="lumen-step-actions">
          {text && (
            <CopyButton text={text} accessibilityLabel="Copy reasoning" size="sm" />
          )}
        </div>
        <button
          type="button"
          className="lumen-chevron-slot"
          tabIndex={-1}
          aria-hidden
          onClick={toggle}
        >
          <span className="lumen-chevron" data-open={disclosure.open ? "true" : undefined}>
            <Icon name="ChevronRight" size={13} />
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
            <div className="lumen-thought-body">
              <Markdown>{text}</Markdown>
            </div>
            <button type="button" className="lumen-collapse-bar" onClick={collapse}>
              <span className="lumen-collapse-icon" aria-hidden>
                <Icon name="ChevronUp" size={12} />
              </span>
              <span>收起</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
