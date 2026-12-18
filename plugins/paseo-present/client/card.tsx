import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useAgent, useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import {
  loadArtifactRpc,
  openArtifactRpc,
  type PresentCardData,
  type PresentKind,
} from "../shared/contracts.ts";
import { tableToCsv, tableToMarkdown, type ParsedTable } from "../shared/csv.ts";

const KIND_LABELS: Record<PresentKind, string> = {
  table: "TABLE",
  markdown: "MARKDOWN",
  image: "IMAGE",
  html: "HTML",
  file: "FILE",
  link: "LINK",
};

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

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back below.
  }
  return false;
}

function compareCells(a: string, b: string): number {
  const numA = Number(a.replace(/[%,$_\s]/g, ""));
  const numB = Number(b.replace(/[%,$_\s]/g, ""));
  if (a.trim() !== "" && b.trim() !== "" && Number.isFinite(numA) && Number.isFinite(numB)) {
    return numA - numB;
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function WebTableView({
  table,
  colors,
}: {
  table: ParsedTable;
  colors: PluginTimelineItemProps<PresentCardData>["theme"]["colors"];
}) {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<"csv" | "md" | null>(null);

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const base = q
      ? table.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : table.rows;
    if (sortCol === null) return base;
    const sorted = [...base].sort((a, b) => {
      const cmp = compareCells(a[sortCol] ?? "", b[sortCol] ?? "");
      return sortDir === "asc" ? cmp : -cmp;
    });
    return sorted;
  }, [filter, sortCol, sortDir, table.rows]);

  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, INITIAL_TABLE_ROWS);
  const hasMore = filteredRows.length > INITIAL_TABLE_ROWS;

  const handleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      if (sortDir === "asc") {
        setSortDir("desc");
      } else {
        setSortCol(null);
        setSortDir("asc");
      }
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  };

  const handleCopy = async (kind: "csv" | "md") => {
    const text =
      kind === "csv"
        ? tableToCsv({ columns: table.columns, rows: filteredRows })
        : tableToMarkdown({ columns: table.columns, rows: filteredRows });
    const ok = await copyText(text);
    if (ok) {
      setCopied(kind);
      setTimeout(() => setCopied(null), 1500);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {filteredRows.length}
            {table.truncated ? ` / ${table.totalRows}+` : ""} rows × {table.columns.length} cols
          </span>
          {table.rows.length > 8 && (
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter rows..."
              style={{
                fontSize: 12,
                padding: "3px 8px",
                borderRadius: 6,
                border: `1px solid ${colors.border}`,
                backgroundColor: colors.surface0,
                color: colors.foreground,
                outline: "none",
                width: 160,
              }}
            />
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            onClick={() => void handleCopy("csv")}
            style={{
              fontSize: 11,
              padding: "3px 8px",
              borderRadius: 6,
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface2,
              color: colors.foreground,
              cursor: "pointer",
            }}
          >
            {copied === "csv" ? "Copied CSV" : "Copy CSV"}
          </button>
          <button
            type="button"
            onClick={() => void handleCopy("md")}
            style={{
              fontSize: 11,
              padding: "3px 8px",
              borderRadius: 6,
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface2,
              color: colors.foreground,
              cursor: "pointer",
            }}
          >
            {copied === "md" ? "Copied MD" : "Copy MD"}
          </button>
        </div>
      </div>

      <div
        style={{
          overflowX: "auto",
          maxHeight: expanded ? 560 : 360,
          overflowY: "auto",
          border: `1px solid ${colors.border}`,
          borderRadius: 8,
          backgroundColor: colors.surface0,
        }}
      >
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: 12.5,
            lineHeight: 1.45,
          }}
        >
          <thead>
            <tr>
              {table.columns.map((col, colIdx) => {
                const indicator =
                  sortCol === colIdx ? (sortDir === "asc" ? " ▲" : " ▼") : "";
                return (
                  <th
                    key={`${col}-${colIdx}`}
                    onClick={() => handleSort(colIdx)}
                    style={{
                      position: "sticky",
                      top: 0,
                      zIndex: 1,
                      textAlign: "left",
                      padding: "7px 10px",
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                      cursor: "pointer",
                      userSelect: "none",
                      backgroundColor: colors.surface2,
                      color: colors.foreground,
                      borderBottom: `1px solid ${colors.border}`,
                    }}
                  >
                    {col}
                    {indicator}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                style={{
                  backgroundColor:
                    rowIdx % 2 === 1 ? colors.surface1 : "transparent",
                }}
              >
                {row.map((cell, cellIdx) => (
                  <td
                    key={cellIdx}
                    style={{
                      padding: "6px 10px",
                      verticalAlign: "top",
                      color: colors.foreground,
                      borderBottom: `1px solid ${colors.border}`,
                      maxWidth: 340,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      wordBreak: "break-word",
                    }}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {hasMore && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            alignSelf: "flex-start",
            fontSize: 12,
            padding: "3px 10px",
            borderRadius: 6,
            border: `1px solid ${colors.border}`,
            backgroundColor: colors.surface2,
            color: colors.foreground,
            cursor: "pointer",
          }}
        >
          {expanded
            ? "Show fewer rows"
            : `Show all ${filteredRows.length} rows`}
        </button>
      )}
    </div>
  );
}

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

  const [collapsed, setCollapsed] = useState(false);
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
    if (data.status !== "completed" || data.kind === "link") {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: data.error ?? null,
        resolvedPath: data.path ?? null,
      }));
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
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [cwd, data.artifactId, data.error, data.format, data.kind, data.path, data.status, loadArtifact]);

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

  const isWeb = Platform.OS === "web";
  const hasFileTarget = Boolean(state.resolvedPath || data.path || data.artifactId);

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        backgroundColor: colors.surface1,
        padding: 12,
        gap: 10,
      }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              style={{
                fontSize: 10,
                fontWeight: "700",
                color: colors.accent,
                letterSpacing: 0.5,
              }}
            >
              {KIND_LABELS[data.kind]}
            </Text>
            <Text
              style={{
                fontSize: 13.5,
                fontWeight: "600",
                color: colors.foreground,
                flexShrink: 1,
              }}
              numberOfLines={1}
            >
              {data.title}
            </Text>
            {state.sizeBytes !== null && (
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                {formatBytes(state.sizeBytes)}
              </Text>
            )}
          </View>
          {data.caption ? (
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              {data.caption}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {data.url ? (
            <Pressable
              onPress={() => handleOpen("open")}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, color: colors.foreground }}>Open URL</Text>
            </Pressable>
          ) : null}
          {hasFileTarget ? (
            <>
              <Pressable
                onPress={() => handleOpen("open")}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text style={{ fontSize: 11, color: colors.foreground }}>Open</Text>
              </Pressable>
              <Pressable
                onPress={() => handleOpen("reveal")}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text style={{ fontSize: 11, color: colors.foreground }}>Reveal</Text>
              </Pressable>
            </>
          ) : null}
          {data.kind !== "link" ? (
            <Pressable
              onPress={() => setCollapsed((prev) => !prev)}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                {collapsed ? "Expand" : "Collapse"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Body */}
      {collapsed ? null : data.status === "running" || state.loading ? (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          Loading {data.kind}...
        </Text>
      ) : state.error ? (
        <Text style={{ fontSize: 12, color: colors.statusDanger }}>
          {state.error}
        </Text>
      ) : data.kind === "link" && data.url ? (
        <Text style={{ fontSize: 12, color: colors.accent }} numberOfLines={2}>
          {data.url}
        </Text>
      ) : data.kind === "table" && state.table ? (
        isWeb ? (
          <WebTableView table={state.table} colors={colors} />
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {state.table.totalRows} rows × {state.table.columns.length} cols
          </Text>
        )
      ) : data.kind === "image" && state.dataUrl ? (
        isWeb ? (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              backgroundColor: colors.surface0,
              border: `1px solid ${colors.border}`,
              borderRadius: 8,
              padding: 8,
              overflow: "hidden",
            }}
          >
            <img
              src={state.dataUrl}
              alt={data.title}
              style={{
                maxWidth: "100%",
                maxHeight: 480,
                objectFit: "contain",
                borderRadius: 4,
              }}
            />
          </div>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            Image ready ({state.resolvedPath})
          </Text>
        )
      ) : data.kind === "html" && state.text !== null ? (
        isWeb ? (
          <iframe
            title={data.title}
            srcDoc={state.text}
            sandbox="allow-scripts"
            style={{
              width: "100%",
              height: 420,
              border: `1px solid ${colors.border}`,
              borderRadius: 8,
              backgroundColor: "#ffffff",
            }}
          />
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            HTML preview ready — tap Open to view.
          </Text>
        )
      ) : state.text !== null ? (
        isWeb ? (
          <pre
            style={{
              margin: 0,
              padding: 10,
              maxHeight: 420,
              overflow: "auto",
              borderRadius: 8,
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontSize: 12.5,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontFamily:
                data.kind === "markdown"
                  ? "inherit"
                  : "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            }}
          >
            {state.text}
            {state.truncated ? "\n\n... (truncated, click Open to view full file)" : ""}
          </pre>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foreground }} numberOfLines={20}>
            {state.text}
          </Text>
        )
      ) : null}
    </View>
  );
}
