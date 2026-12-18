export interface ParsedTable {
  columns: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export type TableFormat = "csv" | "tsv" | "json";

const DEFAULT_MAX_ROWS = 500;

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Parse RFC 4180 CSV or TSV text into rows of string cells.
 * Handles quoted fields, escaped double-quotes (""), CRLF/LF, and embedded newlines.
 */
export function parseDelimitedText(input: string, delimiter: "," | "\t"): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      continue;
    }
    field += ch;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing blank lines.
  while (rows.length > 0) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0]!.trim() === "") {
      rows.pop();
    } else {
      break;
    }
  }

  return rows;
}

export function detectTableFormat(raw: string, hintPath?: string): TableFormat {
  const lower = (hintPath ?? "").toLowerCase();
  if (lower.endsWith(".tsv") || lower.endsWith(".tab")) return "tsv";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv")) return "csv";

  const trimmed = raw.trimStart();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Fall through to delimited detection.
    }
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  const commas = (firstLine.match(/,/g) ?? []).length;
  return tabs > commas ? "tsv" : "csv";
}

function normalizeRows(
  columns: string[],
  rawRows: string[][],
  maxRows: number,
): ParsedTable {
  const colCount = Math.max(
    columns.length,
    ...rawRows.slice(0, maxRows).map((r) => r.length),
  );
  const normalizedCols = Array.from({ length: colCount }, (_, idx) => {
    const name = columns[idx]?.trim();
    return name && name.length > 0 ? name : `col_${idx + 1}`;
  });
  const totalRows = rawRows.length;
  const truncated = totalRows > maxRows;
  const rows = rawRows.slice(0, maxRows).map((raw) =>
    Array.from({ length: colCount }, (_, idx) => raw[idx] ?? ""),
  );
  return { columns: normalizedCols, rows, totalRows, truncated };
}

export function parseTableContent(
  raw: string,
  options: { format?: TableFormat; hintPath?: string; maxRows?: number } = {},
): ParsedTable {
  const format = options.format ?? detectTableFormat(raw, options.hintPath);
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;

  if (format === "json") {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return { columns: [], rows: [], totalRows: 0, truncated: false };
      }
      if (parsed.every((item) => Array.isArray(item))) {
        const matrix = (parsed as unknown[][]).map((r) => r.map(cellToString));
        const [header, ...body] = matrix;
        return normalizeRows(header ?? [], body, maxRows);
      }
      const columns: string[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          for (const key of Object.keys(item as Record<string, unknown>)) {
            if (!seen.has(key)) {
              seen.add(key);
              columns.push(key);
            }
          }
        }
      }
      const body = parsed.map((item) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          return columns.map((col) => cellToString(rec[col]));
        }
        return [cellToString(item)];
      });
      return normalizeRows(columns, body, maxRows);
    }

    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.columns) && Array.isArray(rec.rows)) {
        const columns = rec.columns.map(cellToString);
        const body = rec.rows.map((r) =>
          Array.isArray(r) ? r.map(cellToString) : [cellToString(r)],
        );
        return normalizeRows(columns, body, maxRows);
      }
    }
    throw new Error("JSON table must be an array of objects/rows or { columns, rows }.");
  }

  const delimiter = format === "tsv" ? "\t" : ",";
  const matrix = parseDelimitedText(raw, delimiter);
  if (matrix.length === 0) {
    return { columns: [], rows: [], totalRows: 0, truncated: false };
  }
  const [header, ...body] = matrix;
  return normalizeRows(header ?? [], body, maxRows);
}

function escapeCsvCell(cell: string): string {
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
