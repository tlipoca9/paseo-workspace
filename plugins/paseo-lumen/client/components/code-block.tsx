import { memo, useMemo, useState, type CSSProperties } from "react";
import { revealLocalPath } from "@getpaseo/plugin/client";
import { CodeText, CopyButton, Icon } from "@getpaseo/plugin/client/ui";
import { colorizeDiffLines, colorizeLines, stripAnsi, type ColoredSpan } from "../code-color";
import type { StructuredDiffLine } from "../diff";
import { computeLineNumberGutterWidth, maxDiffLineNumber } from "../line-gutter";

export type OpenFileHandler = (path: string, lineStart?: number) => Promise<boolean> | void;

export function FileLink({
  path,
  cwd,
  compact,
  lineStart,
  revealOnly,
  onOpenFile,
}: {
  path: string;
  cwd?: string;
  compact?: boolean;
  lineStart?: number;
  revealOnly?: boolean;
  onOpenFile?: OpenFileHandler;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const openSide = !revealOnly && Boolean(onOpenFile);
  async function activate() {
    if (openSide && onOpenFile) {
      const opened = await Promise.resolve(onOpenFile(path, lineStart)).catch(() => false);
      setUnavailable(opened === false);
      return;
    }
    const revealed = await revealLocalPath(path, cwd).catch(() => false);
    setUnavailable(!revealed);
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, gap: 4 }}>
      <button
        type="button"
        className="lumen-inline-link"
        data-compact={compact ? "true" : undefined}
        title={openSide ? `Open in side pane: ${path}` : path}
        aria-label={openSide ? `Open ${path} in side pane` : `Reveal ${path}`}
        onClick={activate}
      >
        <Icon name={openSide ? "PanelRightOpen" : "FolderOpen"} size={13} />
        {!compact && (
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {path}
          </span>
        )}
      </button>
      {unavailable && <span role="status">{openSide ? "Open unavailable" : "Reveal unavailable"}</span>}
    </span>
  );
}

interface CodeBlockProps {
  text: string;
  label: string;
  path?: string;
  cwd?: string;
  startLine?: number;
  diffLines?: StructuredDiffLine[];
  language?: string;
  mode?: "code" | "output";
  tail?: boolean;
  onOpenFile?: OpenFileHandler;
}

function spanInlineStyle(span: ColoredSpan): CSSProperties | undefined {
  if (!span.rgbFg && !span.rgbBg) return undefined;
  return {
    ...(span.rgbFg ? { color: span.rgbFg } : null),
    ...(span.rgbBg ? { backgroundColor: span.rgbBg } : null),
  };
}

function renderStyledSpan(span: ColoredSpan, key: number) {
  const plain =
    !span.token &&
    !span.ansiFg &&
    !span.ansiBg &&
    !span.rgbFg &&
    !span.rgbBg &&
    !span.bold &&
    !span.dim &&
    !span.italic &&
    !span.underline &&
    !span.strike;
  if (plain) return span.text;
  return (
    <span
      key={key}
      className="lumen-tok"
      data-tok={span.token}
      data-ansi-fg={span.ansiFg}
      data-ansi-bg={span.ansiBg}
      data-bold={span.bold ? "true" : undefined}
      data-dim={span.dim ? "true" : undefined}
      data-italic={span.italic ? "true" : undefined}
      data-underline={span.underline ? "true" : undefined}
      data-strike={span.strike ? "true" : undefined}
      style={spanInlineStyle(span)}
    >
      {span.text}
    </span>
  );
}

function ColoredLineContent({ spans }: { spans: readonly ColoredSpan[] }) {
  // Group contiguous `diffChanged` spans under one `.lumen-diff-hit` wrapper so multi-token
  // word-diff highlights form one smooth continuous pill instead of bumpy per-token pills.
  const nodes = [];
  for (let i = 0; i < spans.length; ) {
    if (spans[i]!.diffChanged) {
      const start = i;
      const run = [];
      while (i < spans.length && spans[i]!.diffChanged) {
        run.push(renderStyledSpan(spans[i]!, i));
        i += 1;
      }
      nodes.push(
        <span key={`d-${start}`} className="lumen-diff-hit">
          {run}
        </span>,
      );
    } else {
      nodes.push(renderStyledSpan(spans[i]!, i));
      i += 1;
    }
  }
  return <span className="lumen-code-text">{nodes}</span>;
}

function Line({
  row,
  spans,
  width,
  diff,
}: {
  row: StructuredDiffLine;
  spans?: readonly ColoredSpan[];
  width: number;
  diff: boolean;
}) {
  const number = row.type === "remove" ? row.oldLine : row.newLine;
  const sign = row.type === "add" ? "+" : row.type === "remove" ? "-" : " ";
  const tone =
    row.type === "add"
      ? "success"
      : row.type === "remove"
        ? "danger"
        : row.type === "hunk"
          ? "info"
          : "default";
  return (
    <div
      className="lumen-code-line"
      data-gutter={width > 0 ? "true" : undefined}
      data-type={row.type !== "context" ? row.type : undefined}
    >
      {width > 0 && (
        <span aria-hidden className="lumen-gutter" style={{ width }}>
          {number}
        </span>
      )}
      {diff && (
        <span aria-hidden className="lumen-diff-sign">
          {sign}
        </span>
      )}
      {spans ? (
        <ColoredLineContent spans={spans} />
      ) : (
        <CodeText tone={tone} size="sm" selectable>
          {row.text}
        </CodeText>
      )}
    </div>
  );
}

export const CodeBlock = memo(function CodeBlock({
  text,
  label,
  path,
  cwd,
  startLine,
  diffLines,
  language,
  mode = "code",
  tail,
  onOpenFile,
}: CodeBlockProps) {
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo<StructuredDiffLine[]>(
    () =>
      diffLines?.length
        ? diffLines
        : text
            .replace(/\r?\n$/, "")
            .split(/\r?\n/)
            .map((line, i) => ({
              type: "context",
              text: line,
              newLine: startLine == null ? undefined : startLine + i,
            })),
    [diffLines, text, startLine],
  );
  const isDiff = Boolean(diffLines?.length);
  const coloredRows = useMemo(
    () =>
      isDiff
        ? colorizeDiffLines(rows, language)
        : colorizeLines(
            rows.map((row) => row.text),
            { language, mode },
          ),
    [isDiff, rows, language, mode],
  );
  const copyText = useMemo(() => (mode === "output" ? stripAnsi(text) : text), [mode, text]);
  const highest = useMemo(() => maxDiffLineNumber(rows), [rows]);
  const width = highest ? computeLineNumberGutterWidth(highest, 12, 8) : 0;
  const limit = tail ? 80 : 100;
  const foldable = rows.length > limit;
  const folded = !showAll && foldable;
  const head = folded ? (tail ? 14 : limit) : rows.length;
  const rest = folded && tail ? 60 : 0;
  const hidden = rows.length - head - rest;

  return (
    <div className="lumen-code-box">
      <div className="lumen-code-head">
        {path ? (
          <FileLink path={path} cwd={cwd} lineStart={startLine} onOpenFile={onOpenFile} />
        ) : (
          <CodeText size="xs" tone="muted">
            {label}
          </CodeText>
        )}
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {path && (
            <CodeText size="xs" tone="muted">
              {label}
            </CodeText>
          )}
          <CopyButton text={copyText} size="sm" accessibilityLabel={`Copy ${label}`} />
        </div>
      </div>
      <div className="lumen-code-scroll">
        <div className="lumen-code-lines">
          {rows.slice(0, head).map((row, i) => (
            <Line key={i} row={row} spans={coloredRows?.[i]} width={width} diff={isDiff} />
          ))}
          {folded && rest > 0 && (
            <button
              type="button"
              className="lumen-code-fold"
              onClick={() => setShowAll(true)}
              aria-label={`展开中间省略的 ${hidden} 行（共 ${rows.length} 行）`}
            >
              <span className="lumen-code-fold-inner">
                <span className="lumen-code-fold-icon" aria-hidden>
                  <Icon name="UnfoldVertical" size={13} />
                </span>
                <span>{`已省略中间 ${hidden} 行`}</span>
                <span className="lumen-code-fold-sep" aria-hidden>
                  ·
                </span>
                <span className="lumen-code-fold-action">{`展开全部（${rows.length} 行）`}</span>
              </span>
            </button>
          )}
          {rest > 0 &&
            rows
              .slice(-rest)
              .map((row, i) => {
                const idx = rows.length - rest + i;
                return (
                  <Line
                    key={idx}
                    row={row}
                    spans={coloredRows?.[idx]}
                    width={width}
                    diff={isDiff}
                  />
                );
              })}
        </div>
      </div>
      {folded && rest === 0 && (
        <button
          type="button"
          className="lumen-code-foot"
          onClick={() => setShowAll(true)}
          aria-label={`展开剩余 ${hidden} 行（共 ${rows.length} 行）`}
        >
          <span className="lumen-code-fold-icon" aria-hidden>
            <Icon name="ChevronsDown" size={12} />
          </span>
          <span>{`展开剩余 ${hidden} 行`}</span>
          <span className="lumen-code-fold-sep" aria-hidden>
            ·
          </span>
          <span className="lumen-code-foot-meta">{`共 ${rows.length} 行`}</span>
        </button>
      )}
      {!folded && foldable && (
        <button
          type="button"
          className="lumen-code-foot"
          data-expanded="true"
          onClick={() => setShowAll(false)}
          aria-label={`收起多余行（共 ${rows.length} 行）`}
        >
          <span className="lumen-code-foot-icon" aria-hidden>
            <Icon name="ChevronUp" size={12} />
          </span>
          <span>收起多余行</span>
          <span className="lumen-code-fold-sep" aria-hidden>
            ·
          </span>
          <span className="lumen-code-foot-meta">{`共 ${rows.length} 行`}</span>
        </button>
      )}
    </div>
  );
});
