// Keep the preview primary, metadata muted and file actions secondary. Use host surfaces and 8/16px gaps.
import { useEffect, useMemo, useState } from "react";
import {
  openExternalUrl, openLocalPath, revealLocalPath, useAgent, useRpc, type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Alert, Badge, Button, CopyButton, Icon, Markdown, Modal } from "@getpaseo/plugin/client/ui";
import { formatBytes } from "@paseo-ws/kit/shared";
import { loadArtifactRpc, type Artifact, type ParsedTable, type PresentCardData } from "../shared/contracts.ts";
import { parseTableContent, tableToCsv, tableToMarkdown, visibleRows } from "../shared/present-csv.ts";

function Table({ table, title }: { table: ParsedTable; title: string }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ index: number; desc: boolean }>();
  const rows = useMemo(() => visibleRows(table.rows, query, sort), [table, query, sort]);
  const { columns } = table;
  if (!columns.length) return <Alert title="Empty table" />;
  return <>
    <div className="present-row">
      <input className="paseo-input" type="search" aria-label="Filter rows" placeholder="Filter rows"
        value={query} onChange={event => setQuery(event.target.value)} />
      <span role="status">{rows.length} / {table.totalRows}</span>
      <CopyButton size="sm" label="CSV" text={tableToCsv({ columns, rows })} />
      <CopyButton size="sm" label="Markdown" text={tableToMarkdown({ columns, rows })} />
    </div>
    <div className="present-grid" tabIndex={0} role="region" aria-label={title}>
      <table aria-label={title}>
        <thead><tr>{columns.map((label, index) => {
          const active = sort?.index === index;
          return <th key={index} scope="col" aria-sort={active ? sort.desc ? "descending" : "ascending" : undefined}>
            <button type="button" className="paseo-btn" onClick={() => setSort({ index, desc: active && !sort.desc })}>
              {label} <Icon size={14} name={active ? sort.desc ? "ArrowDown" : "ArrowUp" : "ArrowUpDown"} />
            </button>
          </th>;
        })}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) =>
          <td key={j} className={cell && Number.isFinite(+cell) ? "present-number" : undefined}>{cell}</td>
        )}</tr>)}</tbody>
      </table>
      {!rows.length && <p>{query ? "No matching rows" : "No data rows"}</p>}
    </div>
  </>;
}

function Preview({ data, payload }: { data: PresentCardData; payload: Artifact }) {
  const { title, kind } = data;
  if (payload.error) return <Alert tone="error" title="Preview unavailable" description={payload.error} />;
  if (payload.table) return <Table table={payload.table} title={title} />;
  if (kind === "image") return <img alt={title} src={payload.dataUrl ?? undefined} />;
  if (kind === "html") return <iframe title={title} sandbox="allow-scripts" referrerPolicy="no-referrer"
    srcDoc={payload.text ?? ""} />;
  if (kind === "markdown") return <Markdown>{payload.text ?? ""}</Markdown>;
  if (kind === "link") return <span>{data.url}</span>;
  return payload.text ? <pre>{payload.text}</pre> : null;
}

function inlinePreview(data: PresentCardData): Artifact {
  const text = data.inlineContent;
  if (!text || data.kind === "image") return { ok: false, error: "Missing artifact path" };
  if (data.kind === "table") {
    const table = parseTableContent(text, { format: data.format });
    return { ok: true, table, truncated: table.truncated };
  }
  return { ok: true, text };
}

function Content({ data, cwd }: { data: PresentCardData; cwd?: string }) {
  const { artifactId, path, title, kind, format, url } = data;
  const load = useRpc(loadArtifactRpc);
  const [payload, setPayload] = useState<Artifact>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let current = true;
    async function read() {
      if (kind === "link") return { ok: true };
      if (artifactId || path) {
        const payload = await load({ artifactId, path, cwd, kind, format });
        if (payload.ok || payload.resolvedPath || !data.inlineContent) return payload;
      }
      return inlinePreview(data);
    }
    void read().then(value => {
      if (current) setPayload(value);
    }).catch(reason => {
      if (current) setPayload({ ok: false, error: String(reason) });
    });
    return () => { current = false; };
  }, [load, data, cwd, artifactId, path, kind, format]);

  const local = payload?.resolvedPath;
  async function open(reveal = false) {
    setError("");
    try {
      if (kind === "link" && url && /^https?:\/\//i.test(url)) return await openExternalUrl(url);
      if (!local || !await (reveal ? revealLocalPath : openLocalPath)(local)) {
        setError("Open or reveal requires a supported local file on Paseo Desktop.");
      }
    } catch (reason) { setError(String(reason)); }
  }

  if (!payload) return <span role="status">Loading preview…</span>;
  const copy = payload.text || local || url;
  const preview = <Preview data={data} payload={payload} />;
  return <>
    <div className="present-preview">{preview}</div>
    {payload.truncated && <Alert tone="warning" title="Showing a partial preview" />}
    {local && <small>{local} · {formatBytes(payload.sizeBytes ?? 0)}</small>}
    <div className="present-row">
      {payload.ok && kind !== "link" && <Button size="sm" variant="secondary" icon="Expand"
        onPress={() => setExpanded(true)}>Expand</Button>}
      {(local || kind === "link") && <Button size="sm" variant="ghost" icon="ExternalLink"
        onPress={() => void open()}>Open</Button>}
      {local && <Button size="sm" variant="ghost" icon="FolderOpen" onPress={() => void open(true)}>Reveal</Button>}
      {copy && <CopyButton text={copy} size="sm" label={copy === local ? "Copy path" : "Copy"} />}
    </div>
    {error && <Alert tone="error" title={error} />}
    {expanded && <Modal title={title} open onOpenChange={setExpanded}>
      <Modal.Content><div className="present-preview present-expanded">{preview}</div></Modal.Content>
    </Modal>}
  </>;
}

export function PresentCard({ item: { data }, agentId }: PluginTimelineItemProps<PresentCardData>) {
  const cwd = useAgent(agentId, agent => agent.cwd);
  if (typeof document === "undefined") return <Markdown>{data.error ?? data.inlineContent ?? data.path ?? data.url ?? data.title}</Markdown>;
  return <section className="paseo-card present-card">
    <div className="present-row"><strong>{data.title}</strong><Badge label={data.kind} /></div>
    {data.caption && <small>{data.caption}</small>}
    {data.error ? <Alert tone="error" title={data.error} /> : data.status === "completed"
      ? <Content key={data.artifactId ?? data.path ?? data.url ?? data.inlineContent} data={data} cwd={cwd ?? undefined} />
      : <Badge label={data.status} />}
  </section>;
}
