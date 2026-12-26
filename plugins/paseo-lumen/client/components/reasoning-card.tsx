import { memo, useRef, useState } from "react";
import { useRevealedText } from "@getpaseo/plugin/client/react-native";
import { Badge, CopyButton, Disclosure, Markdown } from "@getpaseo/plugin/client/ui";
import { useTrailAnimation } from "../animation-gate";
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
  const [open, setOpen] = useState(false);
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

  const label = (
    <span style={{ display: "flex", alignItems: "center", minWidth: 0, gap: 6 }}>
      {isGeminiActor(actor) ? (
        <span
          aria-hidden
          className="lumen-star"
          style={{ backgroundImage: `url("${GEMINI_IDLE_STAR_URI}")` }}
        />
      ) : (
        <span aria-hidden className="lumen-star">
          ✦
        </span>
      )}
      <span
        style={{ minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}
      >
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
      {!streaming && count > 0 && (
        <Badge size="xs" label={`${count} ${count === 1 ? "note" : "notes"}`} />
      )}
    </span>
  );

  return (
    <div ref={root} style={{ minWidth: 0 }}>
      <Disclosure
        open={open}
        label={label}
        onOpenChange={(next) => {
          if (next) holdRowBeforeExpand(root.current);
          setOpen(next);
        }}
      >
        {open && (
          <div style={{ paddingInline: 8, overflowWrap: "anywhere" }}>
            <Markdown>{text}</Markdown>
            <CopyButton text={text} accessibilityLabel="Copy reasoning" size="sm" />
          </div>
        )}
      </Disclosure>
    </div>
  );
});
