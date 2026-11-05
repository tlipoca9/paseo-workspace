import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { profileInputSchema } from "./contracts.ts";

export const teamSettings = defineSettings({
  id: "teams",
  scope: "host",
  version: 1,
  schema: z
    .object({
      profiles: z.array(profileInputSchema).default([]),
      defaultProfileId: z.string().optional(),
      toolPolicies: z
        .array(
          z
            .object({
              id: z.string().trim().min(1),
              name: z.string().trim().min(1),
              provider: z.string().trim().min(1),
              options: z.record(z.string(), z.json()),
            })
            .strict()
        )
        .default([]),
    })
    .strict()
    .superRefine((settings, context) => {
      const ids = new Set<string>();
      for (const [index, profile] of settings.profiles.entries()) {
        if (ids.has(profile.id))
          context.addIssue({
            code: "custom",
            path: ["profiles", index, "id"],
            message: "Template IDs must be unique.",
          });
        ids.add(profile.id);
      }
      if (settings.defaultProfileId && !ids.has(settings.defaultProfileId))
        context.addIssue({
          code: "custom",
          path: ["defaultProfileId"],
          message: "Choose a configured template.",
        });
      const policyIds = new Set<string>();
      for (const [index, policy] of settings.toolPolicies.entries()) {
        if (policyIds.has(policy.id))
          context.addIssue({
            code: "custom",
            path: ["toolPolicies", index, "id"],
            message: "Policy IDs must be unique.",
          });
        policyIds.add(policy.id);
      }
    }),
});
export type TeamSettings = z.infer<typeof teamSettings.schema>;
export const getConfiguration = defineRpc({
  name: "team.configuration",
  input: z.object({}).strict(),
  output: teamSettings.schema,
});
