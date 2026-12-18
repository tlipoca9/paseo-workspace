import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  EXECUTE_TASK_TOOL_NAME,
  ORCHESTRATE_PARENT_LABEL,
  ORCHESTRATE_ROLE_LABEL,
  type OrchestrateSettings,
} from "../shared/contracts.ts";
import { resolveValidatedThinkingOption } from "./catalog.ts";
import {
  buildExecutorAssignmentPrompt,
  buildExecutorSystemPrompt,
  resolveExecutorTarget,
} from "./policy.ts";

const executeTaskInputSchema = z.object({
  title: z
    .string()
    .min(1)
    .describe("Short descriptive title for the executor subagent (e.g. 'Fix parseDate leap-year bug')."),
  assignment: z
    .string()
    .min(1)
    .describe(
      "Focused, self-contained instructions describing the exact goal, design decisions, and acceptance criteria.",
    ),
  files: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional list of relevant file paths to focus the executor on."),
  checks: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional verification commands the executor must run (e.g. 'npm run typecheck', 'npm test')."),
  constraints: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional guardrails or non-goals the executor must respect."),
});

export function createExecuteTaskTool(
  getSettings: () => OrchestrateSettings,
): AgentToolDefinition {
  return defineAgentTool({
    name: EXECUTE_TASK_TOOL_NAME,
    title: "Execute Task (Orchestrate)",
    description:
      "Delegate a focused implementation, debugging, or test-fix assignment to a clean visible executor subagent running on the configured executor model. Returns the executor's concise report so you can review the diff and checks.",
    input: executeTaskInputSchema,
    async execute(input, { agent, paseo, signal }) {
      const settings = getSettings();
      const parentRef = paseo.agents.ref(agent.id);
      const parentSnapshot = parentRef.current() ?? (await parentRef.refresh())?.agent ?? null;
      const workspaceId = parentSnapshot?.workspaceId ?? agent.workspaceId;

      if (!workspaceId) {
        return {
          isError: true,
          text: "Cannot delegate execute_task: current agent is not attached to a workspace.",
        };
      }

      const target = resolveExecutorTarget({
        parentProvider: parentSnapshot?.provider ?? agent.provider,
        parentModel: parentSnapshot?.model ?? null,
        parentModeId: parentSnapshot?.currentModeId ?? null,
        settings,
      });

      // Validate requested thinking level against target model's live capabilities so
      // unsupported options never fail unpredictably.
      let thinkingOptionId = target.requestedThinking;
      let fallbackNote: string | null = null;
      if (target.requestedThinking) {
        const modelsRes = await paseo.providers
          .listModels(target.provider as never)
          .catch(() => null);
        if (modelsRes?.models) {
          const matchedModel = target.model
            ? modelsRes.models.find((m) => m.id === target.model)
            : modelsRes.models.find((m) => m.isDefault) ?? modelsRes.models[0];
          const validated = resolveValidatedThinkingOption({
            requested: target.requestedThinking,
            modelId: matchedModel?.id ?? target.model,
            thinkingOptions: matchedModel?.thinkingOptions ?? [],
            defaultThinkingOptionId: matchedModel?.defaultThinkingOptionId ?? null,
          });
          thinkingOptionId = validated.thinkingOptionId;
          fallbackNote = validated.fallbackNote;
        }
      }

      const assignmentPrompt = buildExecutorAssignmentPrompt(input);
      const childHandle = await paseo.workspaces.ref(workspaceId).agents.create({
        config: {
          provider: target.providerSpec as never,
          ...(target.modeId ? { modeId: target.modeId } : {}),
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
          systemPrompt: buildExecutorSystemPrompt(),
        },
        parent: agent.id,
        title: `[Executor] ${input.title.slice(0, 64)}`,
        labels: {
          [ORCHESTRATE_ROLE_LABEL]: "executor",
          [ORCHESTRATE_PARENT_LABEL]: agent.id,
        },
      });

      const onAbort = () => {
        void childHandle.detach().catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        const timeoutMs = settings.timeoutMinutes * 60_000;
        const result = await childHandle.run(assignmentPrompt, { timeoutMs });
        const summary =
          (result.lastMessage ?? "").trim() ||
          `(Executor finished with status "${result.status}" and produced no text summary.)`;

        const thinkingSuffix = thinkingOptionId ? `, thinking=${thinkingOptionId}` : "";
        const noteLine = fallbackNote ? `\nNote: ${fallbackNote}` : "";
        const header = `Executor "${input.title}" (${childHandle.id.slice(0, 8)}, ${target.providerSpec}${thinkingSuffix}) finished with status: ${result.status}.${noteLine}`;
        return {
          ...(result.status === "error" || result.status === "timeout" ? { isError: true } : {}),
          text: `${header}\n\n${summary}`,
          structuredContent: {
            childAgentId: childHandle.id,
            provider: target.providerSpec,
            ...(thinkingOptionId ? { thinkingOptionId } : {}),
            ...(fallbackNote ? { fallbackNote } : {}),
            status: result.status,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          text: `Executor "${input.title}" (${childHandle.id.slice(0, 8)}) failed: ${message}`,
          structuredContent: {
            childAgentId: childHandle.id,
            provider: target.providerSpec,
            status: "error",
          },
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  });
}
