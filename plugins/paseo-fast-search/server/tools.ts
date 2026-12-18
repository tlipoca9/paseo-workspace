import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { outlineFiles } from "./outline.ts";
import { runBatchSearch } from "./search.ts";

export const FAST_SEARCH_SYSTEM_PROMPT =
  "[Paseo Fast Search] Use `fast_search` to run 1-12 fuzzy file lookups, ripgrep searches, or read-only git queries concurrently in a single turn. Use `fast_outline` before reading large (>500-line) or multiple unfamiliar files so you can jump straight to the relevant line ranges.";

const querySchema = z.object({
  kind: z
    .enum(["files", "grep", "git"])
    .describe('"files" for fuzzy path lookup, "grep" for ripgrep content search, "git" for read-only git subcommands (e.g. "log -n 5 --oneline").'),
  query: z.string().min(1).describe("Search terms, ripgrep pattern, or read-only git arguments."),
  path: z.string().optional().describe("Optional relative or absolute subdirectory/file scope."),
  glob: z.string().optional().describe("Optional glob filter (e.g. '*.ts', '!test/**')."),
  maxResults: z.number().int().min(1).max(100).optional().describe("Max results to return (default 20)."),
  caseSensitive: z.boolean().optional().describe("Case-sensitive grep (default smart-case)."),
  filesOnly: z.boolean().optional().describe("Return only matching file paths for grep."),
});

export function createFastSearchTools(): AgentToolDefinition[] {
  const fastSearch = defineAgentTool({
    name: "fast_search",
    title: "Fast Batched Search",
    description:
      "Execute 1-12 fuzzy file searches, ripgrep content searches, or read-only git queries concurrently in one call with bounded, compact output.",
    input: z.object({
      queries: z.array(querySchema).min(1).max(12),
      cwd: z.string().optional().describe("Optional working directory override."),
    }),
    async execute(input, { agent }) {
      const targetCwd = input.cwd || agent.cwd;
      const { outcomes, text } = await runBatchSearch(input.queries, targetCwd);
      const anyFailed = outcomes.some((o) => !o.ok);
      return {
        ...(anyFailed ? { isError: true } : {}),
        text,
        structuredContent: {
          counts: outcomes.map((o) => ({ kind: o.query.kind, query: o.query.query, matchCount: o.matchCount })),
        },
      };
    },
  });

  const fastOutline = defineAgentTool({
    name: "fast_outline",
    title: "Fast File Symbol Outline",
    description:
      "Extract structural symbol outlines with 1-based line numbers for 1-20 files (TS/JS, Go, Python, Rust, Markdown, JSON, YAML) before ranged reads.",
    input: z.object({
      paths: z.array(z.string().min(1)).min(1).max(20),
      maxSymbolsPerFile: z.number().int().min(10).max(300).optional(),
      cwd: z.string().optional().describe("Optional working directory override."),
    }),
    async execute(input, { agent }) {
      const targetCwd = input.cwd || agent.cwd;
      const text = await outlineFiles(input.paths, targetCwd, input.maxSymbolsPerFile ?? 80);
      return { text };
    },
  });

  return [fastSearch, fastOutline];
}
