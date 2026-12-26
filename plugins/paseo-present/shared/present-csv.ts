import type { ParsedTable, PresentTableFormat } from "../shared/contracts.ts";

function cell(value: unknown): string {
  if (value == null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export function detectTableFormat(raw: string, hintPath = ""): PresentTableFormat {
  if (/\.(tsv|tab)$/i.test(hintPath)) return "tsv";
  if (/\.json$/i.test(hintPath)) return "json";
  if (/\.csv$/i.test(hintPath)) return "csv";
  if (/^\s*[[{]/.test(raw)) {
    try {
      JSON.parse(raw);
      return "json";
    } catch { /* A CSV header may begin with a bracket. */ }
  }
  const header = raw.split(/[\r\n]/, 1)[0]!;
  return header.split("\t").length > header.split(",").length ? "tsv" : "csv";
}

const maxColumns = 256;

function parseDelimited(text: string, separator: string, limit: number) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  let total = 0;
  let blanks = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c === undefined) throw new Error("Unclosed quoted field");
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') {
        value += '"';
        i++;
      } else state = "closed";
    } else if (c === separator || c === "\r" || c === "\n" || c === undefined) {
      if (row.length >= maxColumns) throw new Error("Table exceeds 256 columns");
      const blank = state === "plain" && row.length === 0 && value === "";
      row.push(value);
      value = "";
      state = "plain";
      if (c === separator) continue;
      if (c === "\r" && text[i + 1] === "\n") i++;
      blanks = blank ? blanks + 1 : 0;
      if (total++ <= limit) rows.push(row);
      row = [];
    } else if (state === "closed") throw new Error("Unexpected character after closing quote");
    else if (c === '"') {
      if (value) throw new Error("Unexpected quote in unquoted field");
      state = "quoted";
    } else value += c;
  }
  rows.length = Math.min(rows.length, total - blanks);
  const [columns = [], ...body] = rows;
  return { columns, body, totalRows: Math.max(0, total - blanks - 1) };
}

function parseJson(raw: string, limit: number) {
  const data = JSON.parse(raw);
  const cells = (row: unknown) => Array.isArray(row) ? row.map(cell) : [cell(row)];
  if (Array.isArray(data)) {
    if (data.every(Array.isArray)) {
      return { columns: cells(data[0] ?? []), body: data.slice(1, limit + 1).map(cells),
        totalRows: Math.max(0, data.length - 1) };
    }
    const keys = new Set<string>();
    for (const row of data) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      for (const key of Object.keys(row)) keys.add(key);
      if (keys.size > maxColumns) throw new Error("Table exceeds 256 columns");
    }
    const columns = [...keys];
    const body = data.slice(0, limit).map(row => row && typeof row === "object" && !Array.isArray(row)
      ? columns.map(key => Object.hasOwn(row, key) ? cell(row[key]) : "") : cells(row));
    return { columns, body, totalRows: data.length };
  }
  if (Array.isArray(data?.columns) && Array.isArray(data.rows)) {
    return { columns: cells(data.columns), body: data.rows.slice(0, limit).map(cells) as string[][],
      totalRows: data.rows.length as number };
  }
  throw new Error("JSON table must be an array of objects/rows or { columns, rows }.");
}

export function parseTableContent(raw: string, options: {
  format?: PresentTableFormat; hintPath?: string; maxRows?: number;
} = {}): ParsedTable {
  const format = options.format ?? detectTableFormat(raw, options.hintPath);
  const limit = options.maxRows ?? 500;
  const text = raw.replace(/^\uFEFF/, "");
  const { columns, body, totalRows } = format === "json"
    ? parseJson(text, limit) : parseDelimited(text, format === "tsv" ? "\t" : ",", limit);
  const width = Math.max(columns.length, ...body.map(row => row.length));
  if (width > maxColumns) throw new Error("Table exceeds 256 columns");
  return {
    columns: Array.from({ length: width }, (_, i) => columns[i]?.trim() || `col_${i + 1}`),
    rows: body.map(row => Array.from({ length: width }, (_, i) => row[i] ?? "")),
    totalRows, truncated: totalRows > limit,
  };
}

export function visibleRows(rows: string[][], query: string, sort?: { index: number; desc: boolean }) {
  const needle = query.trim().toLowerCase();
  const matches = rows.filter(row => !needle || row.some(value => value.toLowerCase().includes(needle)));
  if (!sort) return matches;
  const { index, desc } = sort;
  const numeric = matches.every(row => Number.isFinite(Number(row[index])));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return matches.sort((a, b) => (desc ? -1 : 1) * (numeric
    ? Number(a[index]) - Number(b[index]) : collator.compare(a[index]!, b[index]!)));
}

function escapeCsvCell(cell: string): string {
  if (cell === "") return '""';
  if (/[",\r\n]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

export function tableToCsv(table: Pick<ParsedTable, "columns" | "rows">): string {
  const lines = [
    table.columns.map(escapeCsvCell).join(","),
    ...table.rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  return lines.join("\n");
}

function escapeMdCell(cell: string): string {
  return cell.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

export function tableToMarkdown(table: Pick<ParsedTable, "columns" | "rows">): string {
  if (table.columns.length === 0) return "";
  const header = `| ${table.columns.map(escapeMdCell).join(" | ")} |`;
  const sep = `| ${table.columns.map(() => "---").join(" | ")} |`;
  const body = table.rows.map((row) => `| ${row.map(escapeMdCell).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}
