import {
  ORCHESTRATE_METADATA_KEY,
  ORCHESTRATE_ROLE_LABEL,
  type OrchestrateSettings,
} from "../shared/contracts.ts";

export interface ResolvedExecutorTarget {
  provider: string;
  model: string | null;
  providerSpec: string;
  requestedThinking?: string;
  modeId?: string;
}

export function isExecutorAgent(labels: Readonly<Record<string, string>>): boolean {
  return labels[ORCHESTRATE_ROLE_LABEL] === "executor";
}

export function isOrchestrateActive(
  metadata: Readonly<Record<string, unknown>>,
  settings: OrchestrateSettings,
): boolean {
  const explicit = metadata[ORCHESTRATE_METADATA_KEY];
  if (typeof explicit === "boolean") return explicit;
  return settings.enabledByDefault;
}

export function resolveExecutorTarget(input: {
  parentProvider: string;
  parentModel?: string | null;
  parentModeId?: string | null;
  settings: OrchestrateSettings;
}): ResolvedExecutorTarget {
  const configuredProvider = input.settings.executorProvider.trim();
  const configuredModel = input.settings.executorModel.trim();

  let provider: string;
  let model: string | null;

  if (configuredProvider.includes("/")) {
    const slash = configuredProvider.indexOf("/");
    provider = configuredProvider.slice(0, slash);
    model = configuredProvider.slice(slash + 1) || null;
  } else {
    provider = configuredProvider || input.parentProvider;
    model = configuredModel || (!configuredProvider ? (input.parentModel ?? null) : null);
  }

  const providerSpec = model ? `${provider}/${model}` : provider;
  const requestedThinking = input.settings.executorThinking.trim() || undefined;
  const configuredMode = input.settings.executorModeId.trim();
  // Only inherit parent's modeId when staying on the same provider so cross-provider
  // delegation never passes an incompatible mode id.
  const modeId =
    configuredMode || (provider === input.parentProvider ? (input.parentModeId ?? undefined) : undefined);

  return {
    provider,
    model,
    providerSpec,
    ...(requestedThinking ? { requestedThinking } : {}),
    ...(modeId ? { modeId } : {}),
  };
}

export function buildOrchestratorSystemPrompt(settings: OrchestrateSettings): string {
  const executorLabel = settings.executorProvider
    ? settings.executorModel
      ? `${settings.executorProvider}/${settings.executorModel}`
      : settings.executorProvider
    : "configured executor";

  return [
    "[Paseo Orchestrate] Orchestrate mode is active for this session.",
    "Your role is the Orchestrator: investigate the codebase, clarify consequential design decisions with the user, prepare focused assignments, and review the resulting git diff and check evidence.",
    `Delegate file edits, build/lint/test loops, and iterative debugging to \`execute_task\` (which runs a clean child executor session on ${executorLabel}) instead of clogging this main session with retry logs.`,
    "Keep questions and planning with yourself. After `execute_task` returns, inspect the diff and check results against the user's goal before reporting completion.",
  ].join(" ");
}

export function buildExecutorSystemPrompt(): string {
  return [
    "[Paseo Orchestrate Executor] You are a focused execution subagent delegated a single prepared assignment in this working directory.",
    "Implement only the requested scope, run the specified verification checks, fix any failures you introduced, and finish with a concise structured report covering:",
    "1. Changed files and key edits",
    "2. Verification commands run and exact pass/fail results",
    "3. Residual risks, blockers, or follow-up decisions needed from the orchestrator.",
    "Do not spawn nested subagents.",
  ].join(" ");
}

export function buildExecutorAssignmentPrompt(input: {
  title: string;
  assignment: string;
  files?: string[];
  checks?: string[];
  constraints?: string[];
}): string {
  const sections: string[] = [`# Assignment: ${input.title}`, input.assignment.trim()];

  if (input.files && input.files.length > 0) {
    sections.push(`## Target files\n${input.files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (input.checks && input.checks.length > 0) {
    sections.push(`## Required verification checks\n${input.checks.map((c) => `- ${c}`).join("\n")}`);
  }
  if (input.constraints && input.constraints.length > 0) {
    sections.push(`## Constraints\n${input.constraints.map((c) => `- ${c}`).join("\n")}`);
  }

  sections.push(
    "## Report format\nWhen finished, return a concise report with: (1) Changed files, (2) Checks run & outcomes, (3) Any remaining issues or tradeoffs.",
  );

  return sections.join("\n\n");
}
