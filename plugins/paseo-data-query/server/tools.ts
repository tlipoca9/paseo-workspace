import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { runDataQuery } from "./engine.ts";
import {
  DEFAULT_EXPORT_LIMIT,
  DEFAULT_LIMIT,
  DEFAULT_MAX_BYTES,
  MAX_EXPORT_LIMIT,
  MAX_LIMIT,
  MAX_OUTPUT_BYTES,
} from "./format.ts";

export function createDataQueryTools(): AgentToolDefinition[] {
  const dataQuery = defineAgentTool({
    name: "data_query",
    title: "Query Structured Data (DuckDB)",
    description:
      "Read-only DuckDB SQL exploration, querying, and file export over local JSON, JSONL, CSV, TSV, Parquet, YAML, text/log, glob patterns, and SQLite/DuckDB files. Bind paths with `sources` ({ alias: path }); omit `sql` and `queries` to inspect schemas and samples, pass `sql` for one query (optionally writing full output to `outputPath`), or pass `queries` to run 1-12 named queries in one session.",
    input: z.object({
      sources: z
        .record(z.string(), z.string().min(1))
        .optional()
        .describe(
          'SQL alias to file path or glob (e.g. { "logs": "tmp/*.jsonl", "db": "~/.paseo/paseo.db" }). Files become TEMP VIEWs; SQLite/DuckDB databases attach read-only as <alias>.<table>.',
        ),
      sql: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Single read-only DuckDB SQL statement (SELECT, WITH, FROM, VALUES, DESCRIBE, SUMMARIZE, SHOW, EXPLAIN, PIVOT). Omit both `sql` and `queries` to explore bound sources.",
        ),
      queries: z
        .array(
          z.object({
            name: z.string().optional().describe("Short label for this query."),
            sql: z.string().min(1).describe("Read-only DuckDB SQL statement."),
          }),
        )
        .min(1)
        .max(12)
        .optional()
        .describe("1-12 independent read-only SQL queries run in one DuckDB session."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_EXPORT_LIMIT)
        .optional()
        .describe(
          `Maximum rows per query (inline default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}; with outputPath default ${DEFAULT_EXPORT_LIMIT}, max ${MAX_EXPORT_LIMIT}).`,
        ),
      format: z
        .enum(["csv", "tsv", "table", "json", "jsonl"])
        .optional()
        .describe(
          'Output format: "csv" (default RFC-4180 CSV), "tsv", "table" (Markdown), "json", or "jsonl".',
        ),
      outputPath: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional destination file path (single-query `sql` mode only) to write full unclipped results and return a compact summary + preview.",
        ),
      maxBytes: z
        .number()
        .int()
        .min(512)
        .max(MAX_OUTPUT_BYTES)
        .optional()
        .describe(
          `UTF-8 byte budget for inline output or preview (default ${DEFAULT_MAX_BYTES} for queries, 4096 for explore; max ${MAX_OUTPUT_BYTES}).`,
        ),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(120)
        .optional()
        .describe("Execution timeout in seconds (default 15, max 120)."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory override for resolving relative source and output paths."),
    }),
    async execute(input, { agent, signal }) {
      const result = await runDataQuery({
        sources: input.sources,
        sql: input.sql,
        queries: input.queries,
        limit: input.limit,
        format: input.format,
        outputPath: input.outputPath,
        maxBytes: input.maxBytes,
        timeoutSeconds: input.timeoutSeconds,
        cwd: input.cwd || agent.cwd,
        signal,
      });

      return {
        ...(result.ok ? {} : { isError: true }),
        text: result.text,
        structuredContent: {
          ok: result.ok,
          mode: result.mode,
          durationMs: result.durationMs,
          queryCount: result.queryCount,
          warnings: result.warnings,
          ...(result.outputPath
            ? {
                outputPath: result.outputPath,
                writtenRows: result.writtenRows,
                writtenBytes: result.writtenBytes,
              }
            : {}),
        },
      };
    },
  });

  return [dataQuery];
}
