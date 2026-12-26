import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PRESENT_ARTIFACT_TOOL_NAME,
  inferKind,
  presentKindSchema,
  tableFormatSchema,
} from "../shared/contracts.ts";
import type { ArtifactStore } from "./present-store.ts";

export const PRESENT_SYSTEM_PROMPT =
  "[Paseo Present] Use `present_artifact` for wide tables (CSV), long reports, images, or HTML previews instead of dumping them into chat.";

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
    description: "Present a table, Markdown, image, HTML preview, file or link inline without bloating chat.",
    input: presentInputSchema,
    async execute(input, { agent }) {
      const kind = inferKind(input);
      const { title, caption, format } = input;
      try {
        const target = await store.present({ ...input, kind, cwd: agent.cwd });
        return {
          text: `Presented ${kind} "${title}" (${target.url ?? target.path}) to the user.`,
          structuredContent: {
            kind, title, ...target, ...(caption && { caption }), ...(format && { format }),
          },
        };
      } catch (error) {
        return { isError: true, text: `Cannot present "${title}": ${String(error)}` };
      }
    },
  });
}
