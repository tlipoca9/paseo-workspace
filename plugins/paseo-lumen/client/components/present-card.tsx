/**
 * Inline artifact card renderer for `present_artifact` tool results (Markdown,
 * interactive Table, Image, HTML, File, and Link).
 *
 * Derives all visual tokens from Paseo's `PluginTheme` via `buildPresentTokens`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal, Platform, Pressable, Text, View } from "react-native";
import katex from "katex";
import {
  useAgent,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown as PaseoHostMarkdown } from "@getpaseo/plugin/client/ui";
import {
  inspectPathRpc,
  loadArtifactRpc,
  openArtifactRpc,
  renderMermaidRpc,
  type PresentCardData,
  type PresentKind,
  type RenderMermaidOutput,
} from "../../shared/present-contracts.ts";
import { parseTableContent, tableToCsv, tableToMarkdown, type ParsedTable } from "../../shared/present-csv.ts";
import { parseArtifactMarkdown, type MdBlock, type MdInline } from "../present-markdown.ts";
import { buildPresentTokens, ensurePresentStyles, type PresentTokens } from "../present-styles.ts";

const INITIAL_TABLE_ROWS = 20;

interface LoadedArtifactState {
  loading: boolean;
  error: string | null;
  resolvedPath: string | null;
  sizeBytes: number | null;
  table: ParsedTable | null;
  text: string | null;
  truncated: boolean;
  dataUrl: string | null;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through.
  }
  return false;
}

function isNumericValue(raw: string): boolean {
  const clean = raw.replace(/[,%$¥€£\s]/g, "");
  if (!clean) return false;
  return /^[+-]?\d+(?:\.\d+)?(?:[kKmMbB]|ms|s|%)?$/.test(clean);
}

function compareCells(a: string, b: string): number {
  const numA = Number(a.replace(/[%,$¥€£_\s]/g, ""));
  const numB = Number(b.replace(/[%,$¥€£_\s]/g, ""));
  if (a.trim() !== "" && b.trim() !== "" && Number.isFinite(numA) && Number.isFinite(numB)) {
    return numA - numB;
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/* ── Crisp 14px Lumen-style SVG icons ─────────────────────────────────────── */

const iconProps = {
  width: 14,
  height: 14,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.55,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

const smallIconProps = {
  ...iconProps,
  width: 12,
  height: 12,
};

function KindIcon({ kind }: { kind: PresentKind }) {
  switch (kind) {
    case "table":
      return (
        <svg {...iconProps}>
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" />
          <path d="M2.2 6.4H13.8" />
          <path d="M6.4 6.4V13.2" />
        </svg>
      );
    case "markdown":
      return (
        <svg {...iconProps}>
          <path d="M3.5 2.2H9.6L12.5 5.1V13.8H3.5V2.2Z" />
          <path d="M9.6 2.2V5.1H12.5" />
          <path d="M5.6 8.2H10.4" />
          <path d="M5.6 10.7H8.8" />
        </svg>
      );
    case "image":
      return (
        <svg {...iconProps}>
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" />
          <circle cx="5.8" cy="6.2" r="1.1" />
          <path d="M2.6 11.4L6.2 8.2L9.2 10.8L11.2 9.2L13.5 11.4" />
        </svg>
      );
    case "html":
      return (
        <svg {...iconProps}>
          <path d="M5.5 4.8L2.5 8L5.5 11.2" />
          <path d="M10.5 4.8L13.5 8L10.5 11.2" />
          <path d="M8.8 3.6L7.2 12.4" />
        </svg>
      );
    case "link":
      return (
        <svg {...iconProps}>
          <path d="M6.6 9.4L9.4 6.6" />
          <path d="M7.8 5.2L9.2 3.8A2.4 2.4 0 0 1 12.6 7.2L11.2 8.6" />
          <path d="M8.2 10.8L6.8 12.2A2.4 2.4 0 0 1 3.4 8.8L4.8 7.4" />
        </svg>
      );
    default:
      return (
        <svg {...iconProps}>
          <path d="M3.8 2.2H9.5L12.2 4.9V13.8H3.8V2.2Z" />
          <path d="M9.5 2.2V4.9H12.2" />
        </svg>
      );
  }
}

function CopyIcon() {
  return (
    <svg {...smallIconProps}>
      <rect x="5.2" y="5.2" width="8" height="8" rx="1.5" />
      <path d="M3.4 10.4H3A1.2 1.2 0 0 1 1.8 9.2V3A1.2 1.2 0 0 1 3 1.8H9.2A1.2 1.2 0 0 1 10.4 3V3.4" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg {...smallIconProps}>
      <path d="M3.2 8.4L6.4 11.4L12.8 4.6" />
    </svg>
  );
}

function ExternalIcon() {
  return (
    <svg {...smallIconProps}>
      <path d="M9.5 2.5H13.5V6.5" />
      <path d="M13.5 2.5L7.5 8.5" />
      <path d="M11.5 9V12.2A1.3 1.3 0 0 1 10.2 13.5H3.8A1.3 1.3 0 0 1 2.5 12.2V5.8A1.3 1.3 0 0 1 3.8 4.5H7" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg {...smallIconProps}>
      <path d="M2.2 4.2A1.2 1.2 0 0 1 3.4 3H6.4L7.8 4.6H12.6A1.2 1.2 0 0 1 13.8 5.8V11.8A1.2 1.2 0 0 1 12.6 13H3.4A1.2 1.2 0 0 1 2.2 11.8V4.2Z" />
    </svg>
  );
}

function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      {...smallIconProps}
      className={`pp-chevron${collapsed ? " is-collapsed" : ""}`}
    >
      <path d="M4.2 6.2L8 10L11.8 6.2" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg {...smallIconProps}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2L13.4 13.4" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg {...iconProps} style={{ flexShrink: 0, marginTop: 1 }}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5.2V8.4" />
      <circle cx="8" cy="11" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function MaximizeIcon() {
  return (
    <svg {...iconProps}>
      <path d="M9.8 2.5H13.5V6.2" />
      <path d="M13.5 2.5L9.2 6.8" />
      <path d="M6.2 13.5H2.5V9.8" />
      <path d="M2.5 13.5L6.8 9.2" />
    </svg>
  );
}

function ZoomInIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="M13.5 13.5L10.5 10.5" />
      <path d="M7.2 5.2V9.2" />
      <path d="M5.2 7.2H9.2" />
    </svg>
  );
}

function ZoomOutIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="M13.5 13.5L10.5 10.5" />
      <path d="M5.2 7.2H9.2" />
    </svg>
  );
}

function ScanResetIcon() {
  return (
    <svg {...iconProps}>
      <path d="M2.5 5.4V3.8A1.3 1.3 0 0 1 3.8 2.5H5.4" />
      <path d="M10.6 2.5H12.2A1.3 1.3 0 0 1 13.5 3.8V5.4" />
      <path d="M13.5 10.6V12.2A1.3 1.3 0 0 1 12.2 13.5H10.6" />
      <path d="M5.4 13.5H3.8A1.3 1.3 0 0 1 2.5 12.2V10.6" />
    </svg>
  );
}

function CodeViewIcon() {
  return (
    <svg {...iconProps}>
      <path d="M5.4 4.6L2.2 8L5.4 11.4" />
      <path d="M10.6 4.6L13.8 8L10.6 11.4" />
    </svg>
  );
}

function DiagramViewIcon() {
  return (
    <svg {...iconProps}>
      <rect x="2.2" y="2.2" width="4.4" height="4.4" rx="1" />
      <rect x="9.4" y="9.4" width="4.4" height="4.4" rx="1" />
      <path d="M6.6 4.4H8.8A1.2 1.2 0 0 1 10 5.6V7.6A1.2 1.2 0 0 1 8.8 8.8H7.2A1.2 1.2 0 0 0 6 10V11.6H9.4" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg {...smallIconProps}>
      <path d="M4 4L12 12" />
      <path d="M12 4L4 12" />
    </svg>
  );
}

/* ── Web Table View ───────────────────────────────────────────────────────── */

function WebTableView({ table, fullView = false }: { table: ParsedTable; fullView?: boolean }) {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(fullView);
  const [copied, setCopied] = useState<"csv" | "md" | null>(null);

  const numericCols = useMemo(
    () =>
      table.columns.map((_, colIdx) => {
        let nonEmpty = 0;
        let numeric = 0;
        for (const row of table.rows) {
          const val = (row[colIdx] ?? "").trim();
          if (!val || val === "-" || val === "—") continue;
          nonEmpty++;
          if (isNumericValue(val)) numeric++;
        }
        return nonEmpty > 0 && numeric === nonEmpty;
      }),
    [table.columns, table.rows],
  );

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const base = q
      ? table.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : table.rows;
    if (sortCol === null) return base;
    return [...base].sort((a, b) => {
      const cmp = compareCells(a[sortCol] ?? "", b[sortCol] ?? "");
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [filter, sortCol, sortDir, table.rows]);

  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, INITIAL_TABLE_ROWS);
  const hasMore = filteredRows.length > INITIAL_TABLE_ROWS;
  const showSearch = table.rows.length > 5;

  const handleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      if (sortDir === "asc") {
        setSortDir("desc");
      } else {
        setSortCol(null);
      }
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  };

  const handleCopy = async (mode: "csv" | "md") => {
    const out = mode === "csv" ? tableToCsv(table) : tableToMarkdown(table);
    const ok = await copyToClipboard(out);
    if (ok) {
      setCopied(mode);
      setTimeout(() => setCopied(null), 1400);
    }
  };

  return (
    <div className="pp-body">
      {showSearch && (
        <div className="pp-table-toolbar">
          <div className="pp-search-wrap">
            <span className="pp-search-icon">
              <SearchIcon />
            </span>
            <input
              type="text"
              className="pp-search-input"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={`Filter ${table.rows.length} rows…`}
              aria-label="Filter table rows"
            />
            {filter && (
              <button
                type="button"
                className="pp-search-clear"
                onClick={() => setFilter("")}
                aria-label="Clear filter"
              >
                ×
              </button>
            )}
          </div>

          <div className="pp-actions">
            <button
              type="button"
              className={`pp-ghost-btn${copied === "csv" ? " is-active" : ""}`}
              onClick={() => void handleCopy("csv")}
            >
              {copied === "csv" ? <CheckIcon /> : <CopyIcon />}
              <span>{copied === "csv" ? "Copied CSV" : "CSV"}</span>
            </button>
            <button
              type="button"
              className={`pp-ghost-btn${copied === "md" ? " is-active" : ""}`}
              onClick={() => void handleCopy("md")}
            >
              {copied === "md" ? <CheckIcon /> : <CopyIcon />}
              <span>{copied === "md" ? "Copied MD" : "Markdown"}</span>
            </button>
          </div>
        </div>
      )}

      <div className="pp-table-scroll">
        <table className="pp-data-table">
          <thead>
            <tr>
              {table.columns.map((col, idx) => {
                const isSorted = sortCol === idx;
                const cls = [
                  numericCols[idx] ? "pp-num" : "",
                  isSorted ? "is-sorted" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <th key={`${col}-${idx}`} className={cls} onClick={() => handleSort(idx)}>
                    {col}
                    {isSorted ? (sortDir === "asc" ? " ↑" : " ↓") : ""}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                {table.columns.map((_, colIdx) => (
                  <td key={colIdx} className={numericCols[colIdx] ? "pp-num" : undefined}>
                    {row[colIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="pp-table-footer">
        <span>
          {filteredRows.length === table.rows.length
            ? `${visibleRows.length} of ${table.totalRows} rows${table.truncated ? " (preview cap)" : ""}`
            : `${filteredRows.length} matching of ${table.totalRows} rows`}
        </span>
        <div className="pp-actions">
          {!showSearch && (
            <>
              <button
                type="button"
                className={`pp-ghost-btn${copied === "csv" ? " is-active" : ""}`}
                onClick={() => void handleCopy("csv")}
              >
                {copied === "csv" ? <CheckIcon /> : <CopyIcon />}
                <span>{copied === "csv" ? "Copied CSV" : "CSV"}</span>
              </button>
              <button
                type="button"
                className={`pp-ghost-btn${copied === "md" ? " is-active" : ""}`}
                onClick={() => void handleCopy("md")}
              >
                {copied === "md" ? <CheckIcon /> : <CopyIcon />}
                <span>{copied === "md" ? "Copied MD" : "Markdown"}</span>
              </button>
            </>
          )}
          {hasMore && (
            <button
              type="button"
              className="pp-ghost-btn"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "Show fewer" : `Show all ${filteredRows.length}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ── Web Markdown View (pure React AST rendering, zero dangerouslySetInnerHTML) ── */

interface FileLinkTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

type OpenFileHandler = (target: FileLinkTarget, mode: "open" | "reveal") => void;

function usePaseoFileLinkOpener(
  agentId: string,
  onOpenedInPaseo?: () => void,
): OpenFileHandler {
  const cwd = useAgent(agentId, (agent) => agent.cwd);
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  const workspaceRoot = useWorkspace(workspaceId ?? "", (w) => w.directory) ?? cwd ?? undefined;
  const workspaceLayout = useWorkspaceLayout(workspaceId ?? "");
  const inspectPath = useRpc(inspectPathRpc);
  const openArtifact = useRpc(openArtifactRpc);

  return useCallback<OpenFileHandler>(
    (target, mode) => {
      if (mode === "reveal") {
        void openArtifact({
          path: target.path,
          cwd: cwd ?? undefined,
          mode: "reveal",
        }).catch(() => {});
        return;
      }

      const openExternally = (resolvedPath?: string | null) => {
        void openArtifact({
          path: resolvedPath ?? target.path,
          cwd: cwd ?? undefined,
          mode: "open",
        }).catch(() => {});
      };

      void (async () => {
        const info = await inspectPath({
          path: target.path,
          cwd: cwd ?? undefined,
          workspaceRoot,
        }).catch(() => null);

        if (workspaceId) {
          if (info?.kind === "directory") {
            if (info.workspaceRelativePath) {
              try {
                workspaceLayout.open({
                  panelId: "paseo/files",
                  params: { reveal: info.workspaceRelativePath },
                });
                onOpenedInPaseo?.();
                return;
              } catch {
                // Fall back to external opener below.
              }
            }
            openExternally(info.absolutePath);
            return;
          }

          const panelPath = info?.workspaceRelativePath ?? info?.absolutePath ?? target.path;
          try {
            workspaceLayout.open(
              {
                panelId: "paseo/file",
                params: {
                  path: panelPath,
                  ...(target.lineStart !== undefined ? { lineStart: target.lineStart } : {}),
                  ...(target.lineEnd !== undefined ? { lineEnd: target.lineEnd } : {}),
                },
              },
              { placement: { type: "beside" } },
            );
            onOpenedInPaseo?.();
            return;
          } catch {
            // Fall back to external opener when workspace layout cannot open this target.
          }
        }

        openExternally(info?.absolutePath);
      })();
    },
    [cwd, inspectPath, onOpenedInPaseo, openArtifact, workspaceId, workspaceLayout, workspaceRoot],
  );
}

const LOCAL_IMAGE_CACHE = new Map<string, string>();
const MAX_LOCAL_IMAGE_CACHE = 48;

function cacheLocalImage(path: string, dataUrl: string): void {
  if (LOCAL_IMAGE_CACHE.size >= MAX_LOCAL_IMAGE_CACHE) {
    const oldest = LOCAL_IMAGE_CACHE.keys().next().value;
    if (oldest) LOCAL_IMAGE_CACHE.delete(oldest);
  }
  LOCAL_IMAGE_CACHE.set(path, dataUrl);
}

function LocalMarkdownImage({
  localPath,
  alt,
  onOpenFile,
}: {
  localPath: string;
  alt: string;
  onOpenFile?: OpenFileHandler;
}) {
  const loadArtifact = useRpc(loadArtifactRpc);
  const cached = LOCAL_IMAGE_CACHE.get(localPath) ?? null;
  const [dataUrl, setDataUrl] = useState<string | null>(cached);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (LOCAL_IMAGE_CACHE.has(localPath)) {
      setDataUrl(LOCAL_IMAGE_CACHE.get(localPath)!);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setDataUrl(null);
    setFailed(false);
    void loadArtifact({ path: localPath, kind: "image" })
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.dataUrl) {
          cacheLocalImage(localPath, res.dataUrl);
          setDataUrl(res.dataUrl);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [localPath, loadArtifact]);

  if (dataUrl) {
    return (
      <img
        className="pp-md-img"
        src={dataUrl}
        alt={alt || "Image"}
        loading="lazy"
        title={`${localPath} (Click to open in Paseo, ⌘/Alt+Click to reveal)`}
        style={onOpenFile ? { cursor: "pointer" } : undefined}
        onClick={
          onOpenFile
            ? (e) => {
                e.preventDefault();
                onOpenFile({ path: localPath }, e.metaKey || e.altKey ? "reveal" : "open");
              }
            : undefined
        }
      />
    );
  }

  if (failed) {
    return (
      <a
        className="pp-md-img-fallback"
        href={`file://${encodeURI(localPath)}`}
        title={localPath}
        onClick={(e) => {
          if (!onOpenFile) return;
          e.preventDefault();
          onOpenFile({ path: localPath }, e.metaKey || e.altKey ? "reveal" : "open");
        }}
      >
        <span>{alt || "Image"}</span>
        <span className="pp-md-img-path">{localPath.split("/").pop() || localPath}</span>
      </a>
    );
  }

  return <span className="pp-md-img-skeleton" aria-label="Loading image" />;
}

function renderInlines(
  nodes: MdInline[],
  keyPrefix: string,
  onOpenFile?: OpenFileHandler,
): React.ReactNode {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <React.Fragment key={key}>{node.text}</React.Fragment>;
      case "code":
        return (
          <code key={key} className="pp-inline-code">
            {node.code}
          </code>
        );
      case "math":
        return (
          <span
            key={key}
            className="pp-math-inline"
            role="math"
            aria-label={node.tex}
            dangerouslySetInnerHTML={{
              __html: katex.renderToString(node.tex, {
                output: "mathml",
                displayMode: false,
                throwOnError: false,
                trust: false,
              }),
            }}
          />
        );
      case "strong":
        return <strong key={key}>{renderInlines(node.children, key, onOpenFile)}</strong>;
      case "em":
        return <em key={key}>{renderInlines(node.children, key, onOpenFile)}</em>;
      case "del":
        return <del key={key}>{renderInlines(node.children, key, onOpenFile)}</del>;
      case "link":
        return (
          <a
            key={key}
            className="pp-link"
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {node.children ? renderInlines(node.children, key, onOpenFile) : node.label}
          </a>
        );
      case "fileLink": {
        const lineSuffix = node.lineStart
          ? node.lineEnd && node.lineEnd !== node.lineStart
            ? `#L${node.lineStart}-L${node.lineEnd}`
            : `#L${node.lineStart}`
          : "";
        return (
          <a
            key={key}
            className="pp-link"
            href={`file://${encodeURI(node.path)}${lineSuffix}`}
            title={`${node.path}${lineSuffix} (Click to open in Paseo, ⌘/Alt+Click to reveal)`}
            onClick={(e) => {
              if (!onOpenFile) return;
              e.preventDefault();
              onOpenFile(
                {
                  path: node.path,
                  ...(node.lineStart !== undefined ? { lineStart: node.lineStart } : {}),
                  ...(node.lineEnd !== undefined ? { lineEnd: node.lineEnd } : {}),
                },
                e.metaKey || e.altKey ? "reveal" : "open",
              );
            }}
          >
            {node.children ? renderInlines(node.children, key, onOpenFile) : node.label}
          </a>
        );
      }
      case "image":
        if (node.localPath) {
          return (
            <LocalMarkdownImage
              key={key}
              localPath={node.localPath}
              alt={node.alt}
              onOpenFile={onOpenFile}
            />
          );
        }
        return (
          <img
            key={key}
            className="pp-md-img"
            src={node.src}
            alt={node.alt || "Image"}
            loading="lazy"
            title={node.alt || undefined}
          />
        );
    }
  });
}

const CODE_TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|import|export|from|default|type|interface|class|extends|implements|new|async|await|try|catch|finally|throw|true|false|null|undefined|func|package|struct|go|defer|select|chan|range|map|def|elif|pass|None|True|False|lambda|with|as|SELECT|FROM|WHERE|JOIN|ORDER|GROUP|BY|INSERT|UPDATE|DELETE|CREATE|TABLE|AND|OR|NOT|IN|AS)\b|\b\d+(?:\.\d+)?\b)/g;

function highlightCode(code: string): React.ReactNode {
  if (code.length > 20_000) return code;
  const parts: React.ReactNode[] = [];
  const re = new RegExp(CODE_TOKEN_RE.source, "g");
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = re.exec(code)) !== null) {
    if (match.index > cursor) {
      parts.push(code.slice(cursor, match.index));
    }
    const tok = match[0];
    let cls = "pp-tok-kw";
    if (tok.startsWith("//") || tok.startsWith("#") || tok.startsWith("/*")) {
      cls = "pp-tok-cmt";
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      const nextChar = code.slice(match.index + tok.length).match(/^\s*:/) ? true : false;
      cls = nextChar ? "pp-tok-key" : "pp-tok-str";
    } else if (/^\d/.test(tok)) {
      cls = "pp-tok-num";
    }
    parts.push(
      <span key={idx++} className={cls}>
        {tok}
      </span>,
    );
    cursor = match.index + tok.length;
  }

  if (cursor < code.length) {
    parts.push(code.slice(cursor));
  }
  return parts.length > 0 ? parts : code;
}

function MarkdownCodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const highlighted = useMemo(() => highlightCode(code), [code]);
  const handleCopy = () => {
    void copyToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1300);
    });
  };
  return (
    <div className="pp-codeblock">
      <div className="pp-codebar">
        <span className="pp-codelang">{lang}</span>
        <button type="button" className="pp-codecopy" onClick={handleCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="pp-codepre">
        <code>{highlighted}</code>
      </pre>
    </div>
  );
}

const MERMAID_RENDER_CACHE = new Map<string, RenderMermaidOutput>();
const MAX_MERMAID_CACHE = 64;

function cacheMermaidRender(code: string, result: RenderMermaidOutput): void {
  if (MERMAID_RENDER_CACHE.size >= MAX_MERMAID_CACHE) {
    const oldest = MERMAID_RENDER_CACHE.keys().next().value;
    if (oldest !== undefined) MERMAID_RENDER_CACHE.delete(oldest);
  }
  MERMAID_RENDER_CACHE.set(code, result);
}

const ARCHIFY_TYPE_LABELS: Record<string, string> = {
  workflow: "流程图",
  architecture: "架构图",
  sequence: "时序图",
  lifecycle: "状态图",
  erd: "实体关系图",
  class: "类图",
  pie: "饼图",
  xychart: "折线/柱状图",
  quadrant: "象限图",
  sankey: "桑基图",
  radar: "雷达图",
  venn: "维恩图",
};

const ZOOM_MIN = 0.35;
const ZOOM_MAX = 3;

function clampZoom(value: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(value.toFixed(2))));
}

function resolveSvgNativeDimensions(result: RenderMermaidOutput | null): { width: number; height: number } {
  if (result?.width && result?.height && result.width > 0 && result.height > 0) {
    return { width: result.width, height: result.height };
  }
  const vb = result?.svg?.match(/\bviewBox=["'][\d.-]+[ ,]+[\d.-]+[ ,]+([\d.]+)[ ,]+([\d.]+)["']/);
  if (vb) {
    const w = Number(vb[1]);
    const h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.round(w), height: Math.round(h) };
    }
  }
  return { width: result?.width || 840, height: result?.height || 460 };
}

function cloneScopedArchifyForModal(result: RenderMermaidOutput): {
  svg: string;
  styles?: string;
  scopeClass?: string;
} {
  const svg = result.svg ?? "";
  const scope = result.scopeClass;
  if (!scope) {
    return { svg, styles: result.styles, scopeClass: scope };
  }
  const modalScope = `${scope}-zm`;
  return {
    svg: svg.split(scope).join(modalScope),
    styles: result.styles ? result.styles.split(scope).join(modalScope) : undefined,
    scopeClass: modalScope,
  };
}

function MermaidDiagramBlock({
  code,
  cssVars,
}: {
  code: string;
  cssVars?: React.CSSProperties;
}) {
  const normalizedCode = code.trim();
  const renderMermaid = useRpc(renderMermaidRpc);
  const cached = MERMAID_RENDER_CACHE.get(normalizedCode) ?? null;
  const [result, setResult] = useState<RenderMermaidOutput | null>(cached);
  const [loading, setLoading] = useState<boolean>(!cached);
  const [showSource, setShowSource] = useState(false);
  const [inlineZoom, setInlineZoom] = useState(1);
  const [inlineDragging, setInlineDragging] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fitZoom, setFitZoom] = useState(1);
  const [dragging, setDragging] = useState(false);
  const inlineViewportRef = useRef<HTMLDivElement | null>(null);
  const inlineDragRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);
  const zoomStageRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  const nativeDims = useMemo(() => resolveSvgNativeDimensions(result), [result]);
  const modalScoped = useMemo(
    () => (modalOpen && result?.ok && result.svg ? cloneScopedArchifyForModal(result) : null),
    [modalOpen, result],
  );

  useEffect(() => {
    const hit = MERMAID_RENDER_CACHE.get(normalizedCode);
    if (hit) {
      setResult(hit);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void renderMermaid({ code: normalizedCode })
      .then((out) => {
        if (cancelled) return;
        // Cache successful renders and deterministic unsupported-syntax fallbacks,
        // but avoid pinning transient runtime/worker failures in memory.
        if (out.ok || (out.reason && !/not available|rpc failed|timed out/i.test(out.reason))) {
          cacheMermaidRender(normalizedCode, out);
        }
        setResult(out);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        const fallback: RenderMermaidOutput = {
          ok: false,
          engine: "fallback",
          reason: "rpc failed",
        };
        setResult(fallback);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [normalizedCode, renderMermaid]);

  const computeFitZoom = useCallback((): number => {
    const stage = zoomStageRef.current;
    const stageW = stage ? stage.clientWidth : Math.min(1360, window.innerWidth * 0.94);
    const stageH = stage ? stage.clientHeight : Math.min(860, window.innerHeight * 0.88);
    const availW = Math.max(240, stageW - 96);
    const availH = Math.max(200, stageH - 84);
    const rawFit = Math.min(availW / nativeDims.width, availH / nativeDims.height);
    return clampZoom(Math.min(1.85, rawFit));
  }, [nativeDims.height, nativeDims.width]);

  const applyZoom = useCallback(
    (nextZoom: number) => {
      const clamped = clampZoom(nextZoom);
      const stage = zoomStageRef.current;
      if (!stage) {
        setZoom(clamped);
        return;
      }
      const prevZoom = zoom;
      const ratio = prevZoom > 0 ? clamped / prevZoom : 1;
      const centerX = stage.scrollLeft + stage.clientWidth / 2;
      const centerY = stage.scrollTop + stage.clientHeight / 2;
      setZoom(clamped);
      requestAnimationFrame(() => {
        const el = zoomStageRef.current;
        if (!el) return;
        el.scrollLeft = Math.max(0, centerX * ratio - el.clientWidth / 2);
        el.scrollTop = Math.max(0, centerY * ratio - el.clientHeight / 2);
      });
    },
    [zoom],
  );

  // Auto-fit diagram comfortably into the fullscreen canvas on open.
  useEffect(() => {
    if (!modalOpen || Platform.OS !== "web" || typeof window === "undefined") return;
    const raf = requestAnimationFrame(() => {
      const fitted = computeFitZoom();
      setFitZoom(fitted);
      setZoom(fitted);
      const stage = zoomStageRef.current;
      if (stage) {
        stage.scrollLeft = 0;
        stage.scrollTop = 0;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [modalOpen, computeFitZoom]);

  // Capture Escape and zoom hotkeys exclusively for the top-most diagram viewer.
  useEffect(() => {
    if (!modalOpen || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setModalOpen(false);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        applyZoom(zoom + 0.25);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        applyZoom(zoom - 0.25);
      } else if (e.key === "0") {
        e.preventDefault();
        const fitted = computeFitZoom();
        setFitZoom(fitted);
        applyZoom(fitted);
      } else if (e.key === "1") {
        e.preventDefault();
        applyZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modalOpen, zoom, applyZoom, computeFitZoom]);

  // Inline drag-to-pan when zoomed.
  useEffect(() => {
    if (!inlineDragging || Platform.OS !== "web" || typeof window === "undefined") return;
    const onMouseMove = (e: MouseEvent) => {
      const drag = inlineDragRef.current;
      const vp = inlineViewportRef.current;
      if (!drag || !vp) return;
      vp.scrollLeft = drag.scrollLeft - (e.clientX - drag.startX);
      vp.scrollTop = drag.scrollTop - (e.clientY - drag.startY);
    };
    const onMouseUp = () => {
      inlineDragRef.current = null;
      setInlineDragging(false);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [inlineDragging]);

  // Inline modifier-wheel zoom (matches Paseo ZoomableViewport wheelActivation="modifier").
  useEffect(() => {
    if (showSource || Platform.OS !== "web") return;
    const vp = inlineViewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0045);
      setInlineZoom((prev) => clampZoom(prev * factor));
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, [showSource, result]);

  // Fullscreen drag-to-pan pointer listeners.
  useEffect(() => {
    if (!dragging || Platform.OS !== "web" || typeof window === "undefined") return;
    const onMouseMove = (e: MouseEvent) => {
      const drag = dragStateRef.current;
      const stage = zoomStageRef.current;
      if (!drag || !stage) return;
      stage.scrollLeft = drag.scrollLeft - (e.clientX - drag.startX);
      stage.scrollTop = drag.scrollTop - (e.clientY - drag.startY);
    };
    const onMouseUp = () => {
      dragStateRef.current = null;
      setDragging(false);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [dragging]);

  // Fullscreen wheel/pinch zoom (matches Paseo MermaidFullscreenViewer wheelActivation="always").
  useEffect(() => {
    if (!modalOpen || Platform.OS !== "web") return;
    const stage = zoomStageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0045);
      setZoom((prev) => clampZoom(prev * factor));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [modalOpen]);

  const hasArchify = Boolean(result?.ok && result.svg);
  const diagramLabel =
    ARCHIFY_TYPE_LABELS[result?.diagramType ?? ""] ?? result?.diagramType ?? "图表";

  const renderArchifyBody = (override?: { svg: string; styles?: string; scopeClass?: string }) => {
    const svgHtml = override?.svg ?? result?.svg;
    if (!svgHtml || !result) return null;
    if (result.engine === "archify-chart") {
      return (
        <div
          className="pp-archify-chart"
          data-theme="light"
          style={
            !override && result.width
              ? ({ "--pp-af-native-w": `${result.width}px` } as React.CSSProperties)
              : undefined
          }
          dangerouslySetInnerHTML={{ __html: svgHtml }}
        />
      );
    }
    const scopeClass = override?.scopeClass ?? result.scopeClass ?? "";
    const stylesHtml = override ? override.styles : result.styles;
    const stageClasses = [
      "pp-archify-stage",
      scopeClass,
      result.bareLanes ? "pp-af-bare-lanes" : "",
      result.singleLane ? "pp-af-single-lane" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        className={stageClasses}
        data-theme="light"
        data-preset="classic"
        style={
          !override && result.width
            ? ({ "--pp-af-native-w": `${result.width}px` } as React.CSSProperties)
            : undefined
        }
      >
        {stylesHtml ? <style>{stylesHtml}</style> : null}
        <div className="pp-archify-svg" dangerouslySetInnerHTML={{ __html: svgHtml }} />
      </div>
    );
  };

  // Unsupported or failed Archify diagrams fall back cleanly to Paseo's native Mermaid renderer
  // (which brings its own identical floating ZoomableViewport icon toolbar).
  if (!loading && !hasArchify) {
    if (typeof PaseoHostMarkdown === "function") {
      return (
        <div className="pp-mermaid-card is-native">
          <div className="pp-mermaid-native">
            <PaseoHostMarkdown>{`\`\`\`mermaid\n${code}\n\`\`\``}</PaseoHostMarkdown>
          </div>
        </div>
      );
    }
    return (
      <div className="pp-mermaid-card is-source">
        <pre className="pp-codepre">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  const isInlineZoomed = Math.abs(inlineZoom - 1) > 0.02;
  const isNearFit = Math.abs(zoom - fitZoom) < 0.03;

  return (
    <>
      <div className={`pp-mermaid-card${showSource ? " is-source" : ""}`}>
        {hasArchify && (
          <div className="pp-diagram-toolbar" role="toolbar" aria-label={diagramLabel}>
            {showSource ? (
              <button
                type="button"
                className="pp-diagram-icon-btn"
                onClick={() => setShowSource(false)}
                title="查看图表"
                aria-label="查看图表"
              >
                <DiagramViewIcon />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={inlineZoom >= ZOOM_MAX}
                  onClick={() => setInlineZoom((z) => clampZoom(z + 0.25))}
                  title="放大"
                  aria-label="放大"
                >
                  <ZoomInIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={inlineZoom <= ZOOM_MIN}
                  onClick={() => setInlineZoom((z) => clampZoom(z - 0.25))}
                  title="缩小"
                  aria-label="缩小"
                >
                  <ZoomOutIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={!isInlineZoomed}
                  onClick={() => setInlineZoom(1)}
                  title="重置缩放"
                  aria-label="重置缩放"
                >
                  <ScanResetIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  onClick={() => setShowSource(true)}
                  title="查看源码"
                  aria-label="查看源码"
                >
                  <CodeViewIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  onClick={() => setModalOpen(true)}
                  title="全屏查看"
                  aria-label="全屏查看"
                >
                  <MaximizeIcon />
                </button>
              </>
            )}
          </div>
        )}

        {loading ? (
          <div className="pp-mermaid-loading" aria-busy="true">
            <div className="pp-skel-line" style={{ width: "42%" }} />
            <div className="pp-skel-line" style={{ width: "76%" }} />
            <div className="pp-skel-line" style={{ width: "58%" }} />
          </div>
        ) : showSource ? (
          <pre className="pp-codepre">
            <code>{code}</code>
          </pre>
        ) : (
          <div
            ref={inlineViewportRef}
            className={`pp-mermaid-inline-viewport${isInlineZoomed ? " is-zoomed" : ""}${inlineDragging ? " is-dragging" : ""}`}
            onMouseDown={(e) => {
              if (!isInlineZoomed || e.button !== 0) return;
              const vp = inlineViewportRef.current;
              if (!vp) return;
              inlineDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                scrollLeft: vp.scrollLeft,
                scrollTop: vp.scrollTop,
              };
              setInlineDragging(true);
            }}
          >
            {isInlineZoomed ? (
              <div
                className="pp-mermaid-inline-canvas"
                style={{
                  width: `${Math.round(nativeDims.width * inlineZoom)}px`,
                  height: `${Math.round(nativeDims.height * inlineZoom)}px`,
                }}
              >
                {renderArchifyBody()}
              </div>
            ) : (
              renderArchifyBody()
            )}
          </div>
        )}
      </div>

      {modalOpen && hasArchify && modalScoped && (
        <Modal
          visible={modalOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setModalOpen(false)}
        >
          <div
            className="pp-modal-backdrop pp-mermaid-zoom-backdrop"
            style={cssVars}
            onClick={(e) => {
              if (e.target === e.currentTarget) setModalOpen(false);
            }}
          >
            <div
              className="pp-mermaid-zoom-sheet"
              role="dialog"
              aria-modal="true"
              aria-label={diagramLabel}
            >
              <div className="pp-diagram-toolbar" role="toolbar" aria-label="缩放控制">
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={zoom >= ZOOM_MAX}
                  onClick={() => applyZoom(zoom + 0.25)}
                  title="放大 (+)"
                  aria-label="放大"
                >
                  <ZoomInIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={zoom <= ZOOM_MIN}
                  onClick={() => applyZoom(zoom - 0.25)}
                  title="缩小 (-)"
                  aria-label="缩小"
                >
                  <ZoomOutIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  disabled={isNearFit}
                  onClick={() => {
                    const fitted = computeFitZoom();
                    setFitZoom(fitted);
                    applyZoom(fitted);
                  }}
                  title="适应窗口 (0)"
                  aria-label="适应窗口"
                >
                  <ScanResetIcon />
                </button>
                <button
                  type="button"
                  className="pp-diagram-icon-btn"
                  onClick={() => setModalOpen(false)}
                  title="关闭 (Esc)"
                  aria-label="关闭"
                >
                  <CloseIcon />
                </button>
              </div>
              <div
                ref={zoomStageRef}
                className={`pp-mermaid-zoom-stage${dragging ? " is-dragging" : ""}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  const stage = zoomStageRef.current;
                  if (!stage) return;
                  dragStateRef.current = {
                    startX: e.clientX,
                    startY: e.clientY,
                    scrollLeft: stage.scrollLeft,
                    scrollTop: stage.scrollTop,
                  };
                  setDragging(true);
                }}
                onDoubleClick={() => {
                  if (isNearFit) {
                    applyZoom(Math.max(1.5, fitZoom * 1.4));
                  } else {
                    const fitted = computeFitZoom();
                    setFitZoom(fitted);
                    applyZoom(fitted);
                  }
                }}
              >
                <div
                  className="pp-mermaid-zoom-canvas"
                  style={{
                    width: `${Math.round(nativeDims.width * zoom)}px`,
                    height: `${Math.round(nativeDims.height * zoom)}px`,
                  }}
                >
                  {renderArchifyBody(modalScoped)}
                </div>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

interface RenderBlocksOptions {
  onOpenFile?: OpenFileHandler;
  streaming?: boolean;
  cssVars?: React.CSSProperties;
}

function renderBlocks(
  blocks: MdBlock[],
  keyPrefix: string,
  options: RenderBlocksOptions,
): React.ReactNode {
  const { onOpenFile, streaming, cssVars } = options;
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (block.type) {
      case "heading": {
        const children = renderInlines(block.children, key, onOpenFile);
        if (block.level === 1) return <h1 key={key} className="pp-h1">{children}</h1>;
        if (block.level === 2) return <h2 key={key} className="pp-h2">{children}</h2>;
        if (block.level === 3) return <h3 key={key} className="pp-h3">{children}</h3>;
        return <h4 key={key} className="pp-h4">{children}</h4>;
      }
      case "paragraph":
        return (
          <p key={key} className="pp-p">
            {block.lines.map((lineNodes, lineIdx) => (
              <React.Fragment key={`${key}-l${lineIdx}`}>
                {lineIdx > 0 && <br />}
                {renderInlines(lineNodes, `${key}-l${lineIdx}`, onOpenFile)}
              </React.Fragment>
            ))}
          </p>
        );
      case "code":
        if (block.lang.trim().toLowerCase() === "mermaid" && !streaming) {
          return (
            <MermaidDiagramBlock
              key={key}
              code={block.code}
              cssVars={cssVars}
            />
          );
        }
        return <MarkdownCodeBlock key={key} lang={block.lang} code={block.code} />;
      case "math":
        return (
          <div
            key={key}
            className="pp-math-block"
            role="math"
            aria-label={block.tex}
            dangerouslySetInnerHTML={{
              __html: katex.renderToString(block.tex, {
                output: "mathml",
                displayMode: true,
                throwOnError: false,
                trust: false,
              }),
            }}
          />
        );
      case "hr":
        return <hr key={key} className="pp-hr" />;
      case "blockquote":
        return (
          <blockquote key={key} className="pp-quote">
            {renderBlocks(block.blocks, key, options)}
          </blockquote>
        );
      case "ul":
        return (
          <ul key={key} className="pp-ul">
            {block.items.map((item, itemIdx) =>
              item.checked !== undefined ? (
                <li key={`${key}-i${itemIdx}`} className="pp-task-item">
                  <span
                    className={`pp-task-box${item.checked ? " is-checked" : ""}`}
                    aria-hidden="true"
                  >
                    {item.checked ? "✓" : ""}
                  </span>
                  <span>
                    {renderInlines(item.children, `${key}-i${itemIdx}`, onOpenFile)}
                    {item.subBlocks
                      ? renderBlocks(item.subBlocks, `${key}-i${itemIdx}-sub`, options)
                      : null}
                  </span>
                </li>
              ) : (
                <li key={`${key}-i${itemIdx}`}>
                  {renderInlines(item.children, `${key}-i${itemIdx}`, onOpenFile)}
                  {item.subBlocks
                    ? renderBlocks(item.subBlocks, `${key}-i${itemIdx}-sub`, options)
                    : null}
                </li>
              ),
            )}
          </ul>
        );
      case "ol":
        return (
          <ol
            key={key}
            className="pp-ol"
            start={block.start}
            style={
              block.start !== undefined
                ? { counterReset: `pp-ol ${block.start - 1}` }
                : undefined
            }
          >
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-o${itemIdx}`}>
                {renderInlines(item.children, `${key}-o${itemIdx}`, onOpenFile)}
                {item.subBlocks
                  ? renderBlocks(item.subBlocks, `${key}-o${itemIdx}-sub`, options)
                  : null}
              </li>
            ))}
          </ol>
        );
      case "table":
        return (
          <div key={key} className="pp-md-table-wrap">
            <table className="pp-md-table">
              <thead>
                <tr>
                  {block.headers.map((header, colIdx) => {
                    const align =
                      block.alignments[colIdx] ?? (block.numericCols[colIdx] ? "right" : "left");
                    const cls =
                      align === "right"
                        ? "pp-num"
                        : align === "center"
                          ? "pp-center"
                          : undefined;
                    return (
                      <th key={`${key}-h${colIdx}`} className={cls}>
                        {renderInlines(header, `${key}-h${colIdx}`, onOpenFile)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-r${rowIdx}`}>
                    {row.map((cell, colIdx) => {
                      const align =
                        block.alignments[colIdx] ?? (block.numericCols[colIdx] ? "right" : "left");
                      const cls =
                        align === "right"
                          ? "pp-num"
                          : align === "center"
                            ? "pp-center"
                            : undefined;
                      return (
                        <td key={`${key}-r${rowIdx}-c${colIdx}`} className={cls}>
                          {renderInlines(cell, `${key}-r${rowIdx}-c${colIdx}`, onOpenFile)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

function WebMarkdownView({
  text,
  fullView = false,
  cssVars,
  onOpenFile,
}: {
  text: string;
  fullView?: boolean;
  cssVars?: React.CSSProperties;
  onOpenFile?: OpenFileHandler;
}) {
  const [expanded, setExpanded] = useState(fullView);
  const [needsClamp, setNeedsClamp] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const blocks = useMemo(() => parseArtifactMarkdown(text), [text]);

  useEffect(() => {
    if (fullView) {
      setNeedsClamp(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setNeedsClamp(el.scrollHeight > 470);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [blocks, fullView]);

  return (
    <div className="pp-body">
      <div className="pp-md-scroll-wrap">
        <div
          ref={scrollRef}
          className={`pp-md-scroll${!fullView && !expanded ? " is-clamped" : ""}`}
        >
          <div className="pp-md">
            {renderBlocks(blocks, "md", { onOpenFile, cssVars })}
          </div>
        </div>
        {!fullView && needsClamp && !expanded && <div className="pp-md-fade" />}
      </div>
      {!fullView && needsClamp && (
        <div className="pp-expand-bar">
          <button
            type="button"
            className="pp-expand-btn"
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronIcon collapsed={!expanded} />
            <span>{expanded ? "Collapse view" : "Expand full document"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

/* ── Main Card Component ──────────────────────────────────────────────────── */

export function PresentArtifactCard({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<PresentCardData>) {
  const { data } = item;
  const { colors } = theme;
  const cwd = useAgent(agentId, (agent) => agent.cwd);
  const loadArtifact = useRpc(loadArtifactRpc);
  const openArtifact = useRpc(openArtifactRpc);

  const tokens: PresentTokens = useMemo(() => buildPresentTokens(theme), [theme]);
  const tone = tokens.tones[data.kind];

  const [collapsed, setCollapsed] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [imageZoomed, setImageZoomed] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);
  const [state, setState] = useState<LoadedArtifactState>({
    loading: data.status === "completed" && data.kind !== "link",
    error: data.error ?? null,
    resolvedPath: data.path ?? null,
    sizeBytes: null,
    table: null,
    text: null,
    truncated: false,
    dataUrl: null,
  });

  useEffect(() => {
    if (Platform.OS === "web") {
      ensurePresentStyles();
    }
  }, []);

  useEffect(() => {
    if (!modalOpen || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen]);

  useEffect(() => {
    if (data.status !== "completed" || data.kind === "link") {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: data.error ?? null,
        resolvedPath: data.path ?? null,
      }));
      return;
    }

    const buildInlineState = (raw: string): LoadedArtifactState => {
      const sizeBytes = new TextEncoder().encode(raw).length;
      if (data.kind === "table") {
        try {
          const table = parseTableContent(raw, { format: data.format });
          return {
            loading: false,
            error: null,
            resolvedPath: data.path ?? null,
            sizeBytes,
            table,
            text: null,
            truncated: table.truncated,
            dataUrl: null,
          };
        } catch (err) {
          return {
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            resolvedPath: data.path ?? null,
            sizeBytes,
            table: null,
            text: raw,
            truncated: false,
            dataUrl: null,
          };
        }
      }
      return {
        loading: false,
        error: null,
        resolvedPath: data.path ?? null,
        sizeBytes,
        table: null,
        text: raw,
        truncated: false,
        dataUrl: null,
      };
    };

    if (!data.artifactId && !data.path && data.inlineContent !== undefined) {
      setState(buildInlineState(data.inlineContent));
      return;
    }

    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true, error: null }));

    void loadArtifact({
      artifactId: data.artifactId,
      path: data.path,
      cwd: cwd ?? undefined,
      kind: data.kind,
      format: data.format,
    })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok && data.inlineContent !== undefined) {
          setState(buildInlineState(data.inlineContent));
          return;
        }
        setState({
          loading: false,
          error: res.ok ? null : (res.error ?? "Failed to load artifact"),
          resolvedPath: res.resolvedPath ?? data.path ?? null,
          sizeBytes: res.sizeBytes ?? null,
          table: res.table ?? null,
          text: res.text ?? null,
          truncated: Boolean(res.truncated),
          dataUrl: res.dataUrl ?? null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        if (data.inlineContent !== undefined) {
          setState(buildInlineState(data.inlineContent));
          return;
        }
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [
    cwd,
    data.artifactId,
    data.error,
    data.format,
    data.inlineContent,
    data.kind,
    data.path,
    data.status,
    loadArtifact,
  ]);

  const handleOpen = useCallback(
    (mode: "open" | "reveal") => {
      void openArtifact({
        artifactId: data.artifactId,
        path: state.resolvedPath ?? data.path,
        url: data.url,
        cwd: cwd ?? undefined,
        mode,
      }).catch(() => {});
    },
    [cwd, data.artifactId, data.path, data.url, openArtifact, state.resolvedPath],
  );

  const copyableText = useMemo(() => {
    if (state.text) return state.text;
    if (state.table) return tableToCsv(state.table);
    if (data.url) return data.url;
    return null;
  }, [data.url, state.table, state.text]);

  const handleCopySource = useCallback(() => {
    if (!copyableText) return;
    void copyToClipboard(copyableText).then((ok) => {
      if (!ok) return;
      setCopiedSource(true);
      setTimeout(() => setCopiedSource(false), 1400);
    });
  }, [copyableText]);

  const metaSummary = useMemo(() => {
    const parts: string[] = [tone.label];
    if (state.table) {
      parts.push(`${state.table.totalRows} × ${state.table.columns.length}`);
    } else if (state.sizeBytes !== null) {
      parts.push(formatBytes(state.sizeBytes));
    }
    return parts.join(" · ");
  }, [state.sizeBytes, state.table, tone.label]);

  const hasFileTarget = Boolean(state.resolvedPath || data.path || data.artifactId);
  const closeModal = useCallback(() => setModalOpen(false), []);
  const handleOpenFileLink = usePaseoFileLinkOpener(agentId, closeModal);

  if (Platform.OS !== "web") {
    return (
      <View
        style={{
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 12,
          backgroundColor: colors.surface1,
          padding: 12,
          gap: 6,
        }}
      >
        <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
          {data.title}
        </Text>
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{metaSummary}</Text>
        {data.caption ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{data.caption}</Text>
        ) : null}
        {state.error ? (
          <Text style={{ fontSize: 12, color: colors.statusDanger }}>{state.error}</Text>
        ) : state.text ? (
          <Text style={{ fontSize: 12, color: colors.foreground }} numberOfLines={16}>
            {state.text}
          </Text>
        ) : null}
        {hasFileTarget || data.url ? (
          <Pressable onPress={() => handleOpen("open")}>
            <Text style={{ fontSize: 12, color: colors.accent }}>Open</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const cssVars = {
    "--pp-card-bg": tokens.cardBg,
    "--pp-header-bg": tokens.headerBg,
    "--pp-body-bg": tokens.bodyBg,
    "--pp-code-bg": tokens.codeBg,
    "--pp-border": tokens.border,
    "--pp-divider": tokens.divider,
    "--pp-hover-bg": tokens.hoverBg,
    "--pp-fg": tokens.fg,
    "--pp-fg-muted": tokens.fgMuted,
    "--pp-fg-subtle": tokens.fgSubtle,
    "--pp-accent": tokens.accent,
    "--pp-star-blue": tokens.starBlue,
    "--pp-star-blue-bg": tokens.starBlueBg,
    "--pp-star-blue-border": tokens.starBlueBorder,
    "--pp-star-lavender": tokens.starLavender,
    "--pp-star-emerald": tokens.starEmerald,
    "--pp-star-amber": tokens.starAmber,
    "--pp-star-rose": tokens.starRose,
    "--pp-danger": tokens.danger,
    "--pp-danger-bg": tokens.dangerBg,
    "--pp-danger-border": tokens.dangerBorder,
    "--pp-success": tokens.success,
    "--pp-shadow": tokens.shadow,
    "--pp-inset": tokens.insetHighlight,
    "--pp-font-ui": tokens.fontUi,
    "--pp-font-mono": tokens.fontMono,
    "--pp-tone-fg": tone.fg,
    "--pp-tone-bg": tone.bg,
    "--pp-tone-border": tone.border,
  } as React.CSSProperties;

  const isBodyEmpty = data.kind === "link" && !state.error;

  const renderBody = (fullView: boolean) => {
    if (data.status === "running" || state.loading) {
      return (
        <div className="pp-skeleton" aria-busy="true">
          <div className="pp-skel-line" style={{ width: "68%" }} />
          <div className="pp-skel-line" style={{ width: "92%" }} />
          <div className="pp-skel-line" style={{ width: "54%" }} />
        </div>
      );
    }
    if (state.error) {
      return (
        <div className="pp-alert" role="alert">
          <AlertIcon />
          <span>{state.error}</span>
        </div>
      );
    }
    if (data.kind === "table" && state.table) {
      return <WebTableView table={state.table} fullView={fullView} />;
    }
    if (data.kind === "image" && state.dataUrl) {
      return (
        <div className="pp-image-stage">
          <img
            src={state.dataUrl}
            alt={data.title}
            className={imageZoomed ? "is-zoomed" : undefined}
            onClick={() => setImageZoomed((prev) => !prev)}
            style={{
              maxWidth: imageZoomed ? "none" : "100%",
              maxHeight: imageZoomed ? "none" : fullView ? "78vh" : 460,
              objectFit: "contain",
            }}
          />
        </div>
      );
    }
    if (data.kind === "html" && state.text !== null) {
      return (
        <iframe
          className="pp-html-frame"
          title={data.title}
          sandbox="allow-scripts"
          srcDoc={state.text}
        />
      );
    }
    if (data.kind === "markdown" && state.text !== null) {
      return (
        <WebMarkdownView
          text={state.text}
          fullView={fullView}
          cssVars={cssVars}
          onOpenFile={handleOpenFileLink}
        />
      );
    }
    if (state.text !== null) {
      return (
        <pre className="pp-raw-pre">
          {state.text}
          {state.truncated ? "\n\n… (truncated preview)" : ""}
        </pre>
      );
    }
    return null;
  };

  return (
    <>
      <div className="pp-card" data-lumen-agent-id={agentId} style={cssVars}>
        {/* Header */}
        <div className={`pp-header${collapsed || isBodyEmpty ? " is-collapsed" : ""}`}>
          <div className="pp-header-left">
            <div className="pp-icon-badge">
              <KindIcon kind={data.kind} />
            </div>
            <div className="pp-title-col">
              <div className="pp-title-row">
                <span className="pp-title" title={data.title}>
                  {data.title}
                </span>
                <span className="pp-meta-pill">{metaSummary}</span>
              </div>
              {data.caption ? (
                <span className="pp-caption" title={data.caption}>
                  {data.caption}
                </span>
              ) : data.url ? (
                <span className="pp-caption" title={data.url}>
                  {data.url}
                </span>
              ) : null}
            </div>
          </div>

          <div className="pp-actions">
            {copyableText && (
              <button
                type="button"
                className={`pp-ghost-btn${copiedSource ? " is-active" : ""}`}
                onClick={handleCopySource}
                title="Copy content"
              >
                {copiedSource ? <CheckIcon /> : <CopyIcon />}
                <span>{copiedSource ? "Copied" : "Copy"}</span>
              </button>
            )}
            {hasFileTarget && (
              <button
                type="button"
                className="pp-ghost-btn pp-icon-btn"
                onClick={() => handleOpen("reveal")}
                title="Reveal in Finder"
                aria-label="Reveal in Finder"
              >
                <FolderIcon />
              </button>
            )}
            {(hasFileTarget || data.url) && (
              <button
                type="button"
                className="pp-ghost-btn pp-icon-btn"
                onClick={() => handleOpen("open")}
                title={data.url ? "Open URL" : "Open file"}
                aria-label={data.url ? "Open URL" : "Open file"}
              >
                <ExternalIcon />
              </button>
            )}
            {!isBodyEmpty && (
              <button
                type="button"
                className="pp-ghost-btn pp-icon-btn"
                onClick={() => setModalOpen(true)}
                title="Open large view"
                aria-label="Open large view"
              >
                <MaximizeIcon />
              </button>
            )}
            {!isBodyEmpty && (
              <button
                type="button"
                className="pp-ghost-btn pp-icon-btn"
                onClick={() => setCollapsed((prev) => !prev)}
                title={collapsed ? "Expand" : "Collapse"}
                aria-label={collapsed ? "Expand" : "Collapse"}
              >
                <ChevronIcon collapsed={collapsed} />
              </button>
            )}
          </div>
        </div>

        {/* Body */}
        {!collapsed && !isBodyEmpty && renderBody(false)}
      </div>

      {modalOpen && (
        <Modal
          visible={modalOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setModalOpen(false)}
        >
          <div
            className="pp-modal-backdrop"
            style={cssVars}
            onClick={(e) => {
              if (e.target === e.currentTarget) setModalOpen(false);
            }}
          >
            <div className="pp-modal-sheet" data-lumen-agent-id={agentId} role="dialog" aria-modal="true" aria-label={data.title}>
              <div className="pp-header">
                <div className="pp-header-left">
                  <div className="pp-icon-badge">
                    <KindIcon kind={data.kind} />
                  </div>
                  <div className="pp-title-col">
                    <div className="pp-title-row">
                      <span className="pp-title" title={data.title}>
                        {data.title}
                      </span>
                      <span className="pp-meta-pill">{metaSummary}</span>
                    </div>
                    {data.caption ? (
                      <span className="pp-caption" title={data.caption}>
                        {data.caption}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="pp-actions">
                  {copyableText && (
                    <button
                      type="button"
                      className={`pp-ghost-btn${copiedSource ? " is-active" : ""}`}
                      onClick={handleCopySource}
                      title="Copy content"
                    >
                      {copiedSource ? <CheckIcon /> : <CopyIcon />}
                      <span>{copiedSource ? "Copied" : "Copy"}</span>
                    </button>
                  )}
                  {hasFileTarget && (
                    <button
                      type="button"
                      className="pp-ghost-btn pp-icon-btn"
                      onClick={() => handleOpen("reveal")}
                      title="Reveal in Finder"
                      aria-label="Reveal in Finder"
                    >
                      <FolderIcon />
                    </button>
                  )}
                  {(hasFileTarget || data.url) && (
                    <button
                      type="button"
                      className="pp-ghost-btn pp-icon-btn"
                      onClick={() => handleOpen("open")}
                      title={data.url ? "Open URL" : "Open file"}
                      aria-label={data.url ? "Open URL" : "Open file"}
                    >
                      <ExternalIcon />
                    </button>
                  )}
                  <button
                    type="button"
                    className="pp-ghost-btn pp-icon-btn"
                    onClick={() => setModalOpen(false)}
                    title="Close (Esc)"
                    aria-label="Close"
                  >
                    <CloseIcon />
                  </button>
                </div>
              </div>
              <div className="pp-modal-body">{renderBody(true)}</div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

export interface AssistantMessageData {
  text: string;
  phase?: string;
}

function shouldOfferLargeView(text: string, blocks: MdBlock[]): boolean {
  if (text.length >= 600) return true;
  return blocks.some((b) => b.type === "table" || b.type === "code");
}

export function LumenAssistantMessage({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<AssistantMessageData>) {
  const { text, phase } = item.data;
  const tokens: PresentTokens = useMemo(() => buildPresentTokens(theme), [theme]);
  const tone = tokens.tones.markdown;
  const blocks = useMemo(() => parseArtifactMarkdown(text), [text]);
  const [modalOpen, setModalOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const closeModal = useCallback(() => setModalOpen(false), []);
  const handleOpenFileLink = usePaseoFileLinkOpener(agentId, closeModal);

  useEffect(() => {
    if (Platform.OS === "web") {
      ensurePresentStyles();
    }
  }, []);

  useEffect(() => {
    if (!modalOpen || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen]);

  const handleCopy = useCallback(() => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1300);
    });
  }, [text]);

  if (Platform.OS !== "web") {
    return (
      <Text selectable style={{ fontSize: 13.5, lineHeight: 22, color: theme.colors.foreground }}>
        {text}
      </Text>
    );
  }

  const cssVars = {
    "--pp-card-bg": tokens.cardBg,
    "--pp-header-bg": tokens.headerBg,
    "--pp-body-bg": tokens.bodyBg,
    "--pp-code-bg": tokens.codeBg,
    "--pp-border": tokens.border,
    "--pp-divider": tokens.divider,
    "--pp-hover-bg": tokens.hoverBg,
    "--pp-fg": tokens.fg,
    "--pp-fg-muted": tokens.fgMuted,
    "--pp-fg-subtle": tokens.fgSubtle,
    "--pp-accent": tokens.accent,
    "--pp-star-blue": tokens.starBlue,
    "--pp-star-blue-bg": tokens.starBlueBg,
    "--pp-star-blue-border": tokens.starBlueBorder,
    "--pp-star-lavender": tokens.starLavender,
    "--pp-star-emerald": tokens.starEmerald,
    "--pp-star-amber": tokens.starAmber,
    "--pp-star-rose": tokens.starRose,
    "--pp-danger": tokens.danger,
    "--pp-danger-bg": tokens.dangerBg,
    "--pp-danger-border": tokens.dangerBorder,
    "--pp-success": tokens.success,
    "--pp-shadow": tokens.shadow,
    "--pp-inset": tokens.insetHighlight,
    "--pp-font-ui": tokens.fontUi,
    "--pp-font-mono": tokens.fontMono,
    "--pp-tone-fg": tone.fg,
    "--pp-tone-bg": tone.bg,
    "--pp-tone-border": tone.border,
  } as React.CSSProperties;

  const showFloatingActions = phase !== "streaming" && shouldOfferLargeView(text, blocks);

  return (
    <>
      <div className="pp-prose-wrap" data-lumen-agent-id={agentId} style={cssVars}>
        {showFloatingActions && (
          <div className="pp-prose-actions">
            <button
              type="button"
              className={`pp-ghost-btn${copied ? " is-active" : ""}`}
              onClick={handleCopy}
              title="Copy Markdown"
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
            <button
              type="button"
              className="pp-ghost-btn pp-icon-btn"
              onClick={() => setModalOpen(true)}
              title="Open large view"
              aria-label="Open large view"
            >
              <MaximizeIcon />
            </button>
          </div>
        )}
        <div className="pp-md">
          {renderBlocks(blocks, "msg", {
            onOpenFile: handleOpenFileLink,
            streaming: phase === "streaming",
            cssVars,
          })}
        </div>
      </div>

      {modalOpen && (
        <Modal
          visible={modalOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setModalOpen(false)}
        >
          <div
            className="pp-modal-backdrop"
            style={cssVars}
            onClick={(e) => {
              if (e.target === e.currentTarget) setModalOpen(false);
            }}
          >
            <div className="pp-modal-sheet" data-lumen-agent-id={agentId} role="dialog" aria-modal="true" aria-label="Message large view">
              <div className="pp-header">
                <div className="pp-header-left">
                  <div className="pp-icon-badge">
                    <KindIcon kind="markdown" />
                  </div>
                  <div className="pp-title-col">
                    <div className="pp-title-row">
                      <span className="pp-title">Response</span>
                      <span className="pp-meta-pill">Markdown</span>
                    </div>
                  </div>
                </div>
                <div className="pp-actions">
                  <button
                    type="button"
                    className={`pp-ghost-btn${copied ? " is-active" : ""}`}
                    onClick={handleCopy}
                    title="Copy Markdown"
                  >
                    {copied ? <CheckIcon /> : <CopyIcon />}
                    <span>{copied ? "Copied" : "Copy"}</span>
                  </button>
                  <button
                    type="button"
                    className="pp-ghost-btn pp-icon-btn"
                    onClick={() => setModalOpen(false)}
                    title="Close (Esc)"
                    aria-label="Close"
                  >
                    <CloseIcon />
                  </button>
                </div>
              </div>
              <div className="pp-modal-body">
                <WebMarkdownView
                  text={text}
                  fullView
                  cssVars={cssVars}
                  onOpenFile={handleOpenFileLink}
                />
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
