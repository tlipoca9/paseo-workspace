import { stat } from "node:fs/promises";
import path from "node:path";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PRESENT_ARTIFACT_TOOL_NAME,
  presentKindSchema,
  tableFormatSchema,
} from "../shared/present-contracts.ts";
import { parseTableContent } from "../shared/present-csv.ts";
import { inferKindFromTarget, type ArtifactStore } from "./present-store.ts";

export const PRESENT_SYSTEM_PROMPT =
  "[Paseo Present] When delivering wide comparison tables (prefer CSV via `kind: \"table\"`), long Markdown reports/plans, screenshots/images, or standalone HTML previews, write the output to a file (or pass compact inline CSV/Markdown) and call `present_artifact` instead of dumping large walls of Markdown tables into chat. The tool renders an interactive card directly to the user without adding file contents to your context.";

const presentInputSchema = z.object({
  kind: presentKindSchema
    .optional()
    .describe(
      'Artifact type: "table" (CSV/TSV/JSON), "markdown", "image", "html", "file", or "link". Auto-inferred from path/url if omitted.',
    ),
  title: z.string().min(1).describe("Short human-readable title shown on the card header."),
  caption: z.string().optional().describe("Optional one-line subtitle or summary shown under the title."),
  path: z
    .string()
    .optional()
    .describe("Absolute or workspace-relative file path to present. Preferred for large files so content stays out of model context."),
  content: z
    .string()
    .optional()
    .describe("Inline content for small tables (CSV/TSV/JSON), Markdown, or HTML when no file exists on disk."),
  url: z.string().url().optional().describe("HTTP/HTTPS URL to present when kind is \"link\"."),
  format: tableFormatSchema
    .optional()
    .describe('Optional table format override ("csv", "tsv", or "json") when kind is "table".'),
});

export function createPresentArtifactTool(store: ArtifactStore): AgentToolDefinition {
  return defineAgentTool({
    name: PRESENT_ARTIFACT_TOOL_NAME,
    title: "Present Artifact",
    description:
      "Present a rich table (CSV/TSV/JSON), Markdown document, image, HTML preview, file, or link inline to the user without bloating model context.",
    input: presentInputSchema,
    async execute(input, { agent }) {
      const kind = inferKindFromTarget({
        kind: input.kind,
        path: input.path,
        url: input.url,
        format: input.format,
      });

      if (kind === "link") {
        if (!input.url) {
          return {
            isError: true,
            text: 'present_artifact with kind "link" requires a valid url.',
          };
        }
        return {
          text: `Presented link "${input.title}" to the user.`,
          structuredContent: {
            kind,
            title: input.title,
            ...(input.caption ? { caption: input.caption } : {}),
            url: input.url,
          },
        };
      }

      if (!input.path && !input.content) {
        return {
          isError: true,
          text: `present_artifact with kind "${kind}" requires either path or content.`,
        };
      }

      if (input.path) {
        const resolved = path.isAbsolute(input.path)
          ? input.path
          : path.resolve(agent.cwd, input.path);
        try {
          const info = await stat(resolved);
          if (!info.isFile()) {
            return {
              isError: true,
              text: `Cannot present "${resolved}": path is not a regular file.`,
            };
          }
        } catch (error) {
          return {
            isError: true,
            text: `Cannot present "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
          };
        }

        return {
          text: `Presented ${kind} "${input.title}" (${resolved}) to the user.`,
          structuredContent: {
            kind,
            title: input.title,
            ...(input.caption ? { caption: input.caption } : {}),
            path: resolved,
            ...(input.format ? { format: input.format } : {}),
          },
        };
      }

      // Inline content path: validate table early so the model gets immediate feedback on malformed CSV/JSON.
      const inlineContent = input.content!;
      if (kind === "table") {
        try {
          parseTableContent(inlineContent, { format: input.format });
        } catch (error) {
          return {
            isError: true,
            text: `Invalid table content: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      const stored = await store.saveInline({
        kind,
        content: inlineContent,
        format: input.format,
      });

      return {
        text: `Presented ${kind} "${input.title}" (${stored.filePath}) to the user.`,
        structuredContent: {
          artifactId: stored.artifactId,
          kind,
          title: input.title,
          ...(input.caption ? { caption: input.caption } : {}),
          path: stored.filePath,
          ...(input.format ? { format: input.format } : {}),
        },
      };
    },
  });
}
