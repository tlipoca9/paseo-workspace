import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { Plan, Team } from "../shared/contracts.ts";
import type { TeamSettings } from "../shared/settings.ts";
import { validatePlan } from "./plan.ts";
import { z } from "zod";

type PaseoApi = AgentToolContext["paseo"];
type NativeAgent = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];

export function configurationChanged(member: Team["members"][number], native: NativeAgent) {
  const expected = member.resolvedConfig;
  if (!expected) return false;
  return (
    expected.provider !== `${native.provider}/${native.model}` ||
    Boolean(expected.modeId && expected.modeId !== native.currentModeId) ||
    Boolean(
      expected.thinkingOptionId &&
        expected.thinkingOptionId !== (native.effectiveThinkingOptionId ?? native.thinkingOptionId)
    )
  );
}

export function expandProfile(input: Plan, existing: Team | undefined, settings: TeamSettings) {
  if (existing) {
    if (input.profileId && input.profileId !== existing.profile?.id)
      throw new Error("The template is already expanded. Edit this draft's members and tasks.");
    return {
      ...input,
      members: input.members.length ? input.members : existing.members,
      profile: existing.profile,
      reviewPolicy: input.reviewPolicy ?? existing.reviewPolicy,
    };
  }
  const profileId =
    input.profileId ?? (!input.members.length ? settings.defaultProfileId : undefined);
  if (!profileId) return input;
  const profile = settings.profiles.find((profile) => profile.id === profileId);
  if (!profile) throw new Error(`profileId: Template '${profileId}' is not configured.`);
  if (input.members.length || (profile.mode === "seed" && input.tasks.length))
    throw new Error(
      "Template members and seed tasks are expanded once. Edit them in the resulting draft."
    );
  if (profile.mode === "captain" && profile.tasks.length)
    throw new Error(`profiles.${profile.id}.tasks: A captain template contains roles only.`);
  const tasks = profile.mode === "seed" ? profile.tasks : input.tasks;
  if (profile.mode === "seed" && !tasks.length)
    throw new Error(`profiles.${profile.id}.tasks: A seed template needs tasks.`);
  validatePlan({ members: profile.members, tasks }, profile.maxMembers);
  return {
    ...input,
    members: profile.members.map((member) => ({
      ...member,
      ...(member.toolPolicyId ?? profile.toolPolicyId
        ? { toolPolicyId: member.toolPolicyId ?? profile.toolPolicyId }
        : {}),
    })),
    tasks,
    profile,
    reviewPolicy: input.reviewPolicy ?? profile.reviewPolicy,
  };
}

const codexRestrictions = z
  .object({
    sandbox_mode: z.enum(["read-only", "workspace-write"]),
    web_search: z.literal("disabled").optional(),
    sandbox_workspace_write: z
      .object({ network_access: z.literal(false).optional() })
      .strict()
      .optional(),
  })
  .strict();
const claudeRestrictions = z
  .object({
    disallowedTools: z
      .array(
        z
          .string()
          .trim()
          .regex(
            /^[A-Z][A-Za-z0-9]*(?:\(.*\))?$/u,
            "Restrict named Claude built-in tools; member coordination tools must remain available."
          )
      )
      .min(1),
  })
  .strict();
const nativePermission = z.union([
  z.enum(["ask", "deny"]),
  z.record(z.string(), z.enum(["ask", "deny"])),
]);
const nativeAction = z.enum(["ask", "deny"]);
const opencodeRestrictions = z
  .object({
    permission: z
      .object({
        read: nativePermission.optional(),
        edit: nativePermission.optional(),
        glob: nativePermission.optional(),
        grep: nativePermission.optional(),
        list: nativePermission.optional(),
        bash: nativePermission.optional(),
        task: nativePermission.optional(),
        external_directory: nativePermission.optional(),
        todowrite: nativeAction.optional(),
        question: nativeAction.optional(),
        webfetch: nativeAction.optional(),
        websearch: nativeAction.optional(),
        codesearch: nativeAction.optional(),
        repo_clone: nativePermission.optional(),
        repo_overview: nativePermission.optional(),
        lsp: nativePermission.optional(),
        doom_loop: nativeAction.optional(),
        skill: nativePermission.optional(),
      })
      .strict()
      .refine(
        (permission) => Object.keys(permission).length > 0,
        "Select at least one native permission."
      ),
  })
  .strict();

function policyOptions(member: Team["members"][number], provider: string, settings: TeamSettings) {
  if (!member.toolPolicyId) return undefined;
  const path = `members.${member.id}.toolPolicyId`;
  const policy = settings.toolPolicies.find((policy) => policy.id === member.toolPolicyId);
  if (!policy) throw new Error(`${path}: Policy '${member.toolPolicyId}' is not configured.`);
  if (policy.provider !== provider)
    throw new Error(
      `${path}: Policy '${policy.id}' is unsupported for '${provider}'; it requires '${policy.provider}'.`
    );
  const schema =
    provider === "codex"
      ? codexRestrictions
      : provider === "claude"
      ? claudeRestrictions
      : provider === "opencode"
      ? opencodeRestrictions
      : null;
  if (!schema) throw new Error(`${path}: Native restrictions are unsupported for '${provider}'.`);
  const parsed = schema.safeParse(policy.options);
  if (!parsed.success)
    throw new Error(`${path}: Unsupported native policy options: ${parsed.error.message}`);
  return parsed.data;
}

export async function resolveMembers(
  team: Pick<Team, "cwd" | "members" | "model">,
  paseo: PaseoApi,
  settings: TeamSettings
) {
  if (team.members.every((member) => member.resolvedConfig)) return team.members;
  const catalog = await paseo.providers.waitForReady({ cwd: team.cwd });
  const [captainProvider, ...captainModelParts] = team.model.provider.split("/");
  const captainModel = captainModelParts.join("/");
  return team.members.map((member) => {
    if (member.resolvedConfig) return member;
    const requested = member.config;
    const providerId = requested?.provider ?? captainProvider;
    const provider = catalog.entries.find((entry) => entry.provider === providerId);
    if (!provider || !provider.enabled || provider.status !== "ready")
      throw new Error(
        `members.${member.id}.config.provider: Provider '${providerId}' is unavailable.`
      );
    const sameProvider = providerId === captainProvider;
    const modelId = requested?.model ?? (sameProvider ? captainModel : undefined);
    const models = provider.models?.filter((model) => model.isSelectable !== false) ?? [];
    const model = modelId
      ? models.find((model) => model.id === modelId || model.aliases?.includes(modelId))
      : models.find((model) => model.isDefault) ?? models[0];
    if (!model)
      throw new Error(
        `members.${member.id}.config.model: Model '${
          modelId ?? "default"
        }' is unavailable for '${providerId}'.`
      );
    const inheritedMode =
      sameProvider && provider.modes?.some((mode) => mode.id === team.model.modeId)
        ? team.model.modeId
        : undefined;
    const modeId = requested?.modeId ?? inheritedMode ?? provider.defaultModeId ?? undefined;
    if (modeId && !provider.modes?.some((mode) => mode.id === modeId))
      throw new Error(
        `members.${member.id}.config.modeId: Mode '${modeId}' is unavailable for '${providerId}'.`
      );
    const inheritedThinking =
      sameProvider &&
      model.thinkingOptions?.some((option) => option.id === team.model.thinkingOptionId)
        ? team.model.thinkingOptionId
        : undefined;
    const thinkingOptionId =
      requested?.thinkingOptionId ?? inheritedThinking ?? model.defaultThinkingOptionId;
    if (
      thinkingOptionId &&
      !model.thinkingOptions?.some((option) => option.id === thinkingOptionId)
    )
      throw new Error(
        `members.${member.id}.config.thinkingOptionId: Thinking option '${thinkingOptionId}' is unavailable for '${providerId}/${model.id}'.`
      );
    const options = policyOptions(member, providerId!, settings);
    if (
      providerId === "codex" &&
      modeId === "full-access" &&
      options &&
      "sandbox_mode" in options &&
      options.sandbox_mode === "read-only"
    )
      throw new Error(
        `members.${member.id}.config.modeId: Codex full-access mode with a read-only policy blocks team coordination tools. Choose auto (Default Permissions) to allow native approval.`
      );
    return {
      ...member,
      resolvedConfig: {
        provider: `${providerId}/${model.id}`,
        ...(modeId ? { modeId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(options ? { options } : {}),
      },
    };
  });
}
