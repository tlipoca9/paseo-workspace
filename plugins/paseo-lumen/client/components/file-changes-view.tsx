import { useMemo, useRef } from "react";
import { Badge, Icon } from "@getpaseo/plugin/client/ui";
import { useCollapseMotion } from "../collapse-motion";
import { trackPointerGlow } from "../pointer-glow";
import { buildTrailFileChanges, type groupFileEdits } from "../model";
import { holdRowBeforeExpand } from "../scroll-anchor";
import { CodeBlock, FileLink, type OpenFileHandler } from "./code-block";

type Change = ReturnType<typeof buildTrailFileChanges>[number];

export function ChangeCounts({ added, removed }: { added?: number; removed?: number }) {
  return (
    <>
      {!!added && <Badge tone="success" size="xs" label={"+" + added} />}
      {!!removed && <Badge tone="danger" size="xs" label={"−" + removed} />}
    </>
  );
}

function FileChange({
  change,
  cwd,
  expanded,
  openFile,
}: {
  change: Change;
  cwd?: string;
  expanded: boolean;
  openFile?: OpenFileHandler;
}) {
  const disclosure = useCollapseMotion(expanded);
  const root = useRef<HTMLDivElement>(null);
  const { filePath, editCount, diff, diffLines, code, language } = change;
  const isWrite = change.kind === "create" || change.kind === "write";
  const tone = isWrite ? "lilac" : "accent";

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
    <div ref={root} className="lumen-step-card" data-open={disclosure.mounted ? "true" : undefined}>
      <div className="lumen-step-row" data-interactive="true" onPointerMove={trackPointerGlow}>
        <button
          type="button"
          className="lumen-step-head"
          aria-expanded={disclosure.open}
          onClick={toggle}
        >
          <span className="lumen-step-main">
            <span className="lumen-cat-badge" data-tone={tone} aria-hidden>
              <Icon name={isWrite ? "FilePlus" : "FilePen"} size={13} />
            </span>
            <span className="lumen-verb" data-tone={tone}>{change.verb}</span>
            <span className="lumen-target" title={filePath}>
              {change.basename}
            </span>
            {change.subpath && <span className="lumen-subpath">{change.subpath}</span>}
            {editCount > 1 && <span className="lumen-subpath">×{editCount}</span>}
          </span>
          <span className="lumen-step-meta">
            {change.fileBadge && <span className="lumen-pill">{change.fileBadge}</span>}
            <ChangeCounts added={change.diffAdded} removed={change.diffRemoved} />
          </span>
        </button>
        <div className="lumen-step-actions">
          <FileLink path={filePath} cwd={cwd} compact onOpenFile={openFile} />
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
            <div className="lumen-step-body">
              {diff || code != null ? (
                <CodeBlock
                  path={filePath}
                  cwd={cwd}
                  label={diff ? "diff" : (language ?? "file")}
                  text={diff ?? code ?? ""}
                  diffLines={diffLines}
                  language={language}
                  startLine={1}
                  onOpenFile={openFile}
                />
              ) : (
                <span className="lumen-subpath">No diff available</span>
              )}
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
}

export function FileChangesView({
  files,
  cwd,
  openFile,
}: {
  files: ReturnType<typeof groupFileEdits>;
  cwd?: string;
  openFile?: OpenFileHandler;
}) {
  const changes = useMemo(() => buildTrailFileChanges(files), [files]);
  const added = changes.reduce((sum, change) => sum + (change.diffAdded ?? 0), 0);
  const removed = changes.reduce((sum, change) => sum + (change.diffRemoved ?? 0), 0);
  return (
    <div style={{ display: "grid", gap: 6, paddingBlock: 4 }}>
      {changes.length > 1 && (added > 0 || removed > 0) && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
            color: "var(--paseo-fg-muted)",
          }}
        >
          Changes across {changes.length} files
          <ChangeCounts added={added} removed={removed} />
        </div>
      )}
      {changes.map((change) => (
        <FileChange
          key={change.filePath}
          change={change}
          cwd={cwd}
          expanded={changes.length <= 2}
          openFile={openFile}
        />
      ))}
    </div>
  );
}
