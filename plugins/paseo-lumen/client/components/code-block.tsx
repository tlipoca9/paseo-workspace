import { memo, useMemo, useState } from "react";
import { revealLocalPath } from "@getpaseo/plugin/client";
import { Button, CodeText, CopyButton, Icon } from "@getpaseo/plugin/client/ui";
import type { StructuredDiffLine } from "../diff";
import { computeLineNumberGutterWidth, maxDiffLineNumber } from "../line-gutter";

export function FileLink({
  path,
  cwd,
  compact,
}: {
  path: string;
  cwd?: string;
  compact?: boolean;
}) {
  const [unavailable, setUnavailable] = useState(false);
  async function reveal() {
    const revealed = await revealLocalPath(path, cwd).catch(() => false);
    setUnavailable(!revealed);
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, gap: 4 }}>
      <button
        type="button"
        className={compact ? "paseo-icon-btn" : "paseo-btn"}
        title={path}
        aria-label={`Reveal ${path}`}
        onClick={reveal}
        style={{ minWidth: 0, maxWidth: "100%", gap: 4 }}
      >
        <Icon name="FolderOpen" size={13} />
        {!compact && (
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {path}
          </span>
        )}
      </button>
      {unavailable && <span role="status">Reveal unavailable</span>}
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
  tail?: boolean;
}

function Line({ row, width }: { row: StructuredDiffLine; width: number }) {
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
    <div style={{ display: "flex", lineHeight: "18px", minHeight: 18, whiteSpace: "pre" }}>
      {width > 0 && (
        <span
          aria-hidden
          style={{
            width,
            userSelect: "none",
            textAlign: "right",
            paddingRight: 8,
            boxSizing: "border-box",
            flexShrink: 0,
            color: "var(--paseo-foreground-muted)",
          }}
        >
          {number}
        </span>
      )}
      <CodeText tone={tone} size="sm" selectable>
        {sign}{" "}
        {row.segments?.map(({ text, changed }, i) => (
          <CodeText
            key={i}
            size="sm"
            tone={tone}
            style={changed ? { fontWeight: "700", textDecorationLine: "underline" } : undefined}
          >
            {text}
          </CodeText>
        )) ?? row.text}
      </CodeText>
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
  tail,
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
  const highest = useMemo(() => maxDiffLineNumber(rows), [rows]);
  const width = highest ? computeLineNumberGutterWidth(highest, 12, 8) : 0;
  const limit = tail ? 80 : 100;
  const folded = !showAll && rows.length > limit;
  const head = folded ? (tail ? 14 : limit) : rows.length;
  const rest = folded && tail ? 60 : 0;
  const hidden = rows.length - head - rest;

  return (
    <div className="paseo-card" style={{ minWidth: 0, padding: 8 }}>
      <div
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}
      >
        {path && <FileLink path={path} cwd={cwd} />}
        <CodeText size="xs" tone="muted">
          {label}
        </CodeText>
        <CopyButton text={text} size="sm" accessibilityLabel={`Copy ${label}`} />
      </div>
      <div
        style={{
          overflow: "auto",
          maxHeight: 480,
          fontFamily: "var(--paseo-mono-font)",
          fontSize: 12,
        }}
      >
        <div style={{ width: "max-content", minWidth: "100%" }}>
          {rows.slice(0, head).map((row, i) => (
            <Line key={i} row={row} width={width} />
          ))}
          {folded && (
            <Button size="sm" variant="ghost" onPress={() => setShowAll(true)}>
              {`Show ${hidden} more lines`}
            </Button>
          )}
          {rest > 0 &&
            rows
              .slice(-rest)
              .map((row, i) => <Line key={rows.length - rest + i} row={row} width={width} />)}
        </div>
      </div>
    </div>
  );
});
