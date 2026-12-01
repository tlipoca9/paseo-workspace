import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ObservationalMemoryLedgerStore } from "./ledger-store.ts";
import { isValidRecordId, observationToSummaryLine, reflectionToSummaryLine } from "./tokens.ts";

export function createOmRecallTool(store: ObservationalMemoryLedgerStore): AgentToolDefinition {
  return defineAgentTool({
    name: "om_recall",
    title: "Recall Observational Memory",
    description:
      "Retrieve the exact underlying conversation source entries for a 12-character hex observation or reflection id shown in Observational Memory. Use only when exact source detail is needed for precision or traceability.",
    input: z.object({
      id: z
        .string()
        .describe("12-character lowercase hexadecimal observation or reflection id (e.g. 'a1b2c3d4e5f6')."),
    }),
    execute(input, context) {
      const id = input.id.trim().toLowerCase();
      if (!isValidRecordId(id)) {
        return {
          isError: true,
          text: `Invalid observational memory id "${input.id}". Expected a 12-character lowercase hexadecimal id.`,
        };
      }

      const agentId = context.agent.id;
      const obs = store.getObservationById(agentId, id);
      if (obs) {
        const dropped = store.isObservationDropped(agentId, id);
        const sources = store.getSourceEntriesByIds(agentId, obs.sourceEntryIds);
        const header = [
          `Observation ${observationToSummaryLine(obs)}${dropped ? " [dropped from active memory]" : ""}`,
          `Source entry ids: ${obs.sourceEntryIds.join(", ") || "(none)"}`,
        ].join("\n");

        if (sources.length === 0) {
          return {
            text: `${header}\n\n(No cached raw source entries found for this observation.)`,
          };
        }

        const sourceBlocks = sources.map(
          (src) => `--- Source ${src.entryId} (${src.kind}) ---\n${src.rawText}`,
        );
        return {
          text: `${header}\n\n${sourceBlocks.join("\n\n")}`,
        };
      }

      const ref = store.getReflectionById(agentId, id);
      if (ref) {
        const supportingObs = ref.supportingObservationIds
          .map((obsId) => store.getObservationById(agentId, obsId))
          .filter((item): item is NonNullable<typeof item> => item !== null);

        const sourceIdSet = new Set<string>();
        for (const item of supportingObs) {
          for (const srcId of item.sourceEntryIds) sourceIdSet.add(srcId);
        }
        const sources = store.getSourceEntriesByIds(agentId, [...sourceIdSet]);

        const sections: string[] = [
          `Reflection ${reflectionToSummaryLine(ref)}`,
          supportingObs.length > 0
            ? `## Supporting Observations (${supportingObs.length})\n${supportingObs
                .map((item) => {
                  const dropped = store.isObservationDropped(agentId, item.id);
                  return `${observationToSummaryLine(item)}${dropped ? " [dropped]" : ""}`;
                })
                .join("\n")}`
            : "## Supporting Observations\n(none found)",
        ];

        if (sources.length > 0) {
          sections.push(
            `## Source Entries (${sources.length})\n${sources
              .map((src) => `--- Source ${src.entryId} (${src.kind}) ---\n${src.rawText}`)
              .join("\n\n")}`,
          );
        }

        return { text: sections.join("\n\n") };
      }

      return {
        isError: true,
        text: `No observation or reflection found with id "${id}" in this session's Observational Memory ledger.`,
      };
    },
  });
}
