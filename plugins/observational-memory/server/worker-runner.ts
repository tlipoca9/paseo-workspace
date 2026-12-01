import type { PaseoApi } from "@getpaseo/client";
import type { OmResolvedRoute, OmWorkerRole } from "../shared/om-contracts.ts";
import { parseProviderModelTarget } from "../shared/om-contracts.ts";

export const OM_WORKER_LABEL = "observational-memory.worker";
export const OM_PARENT_LABEL = "observational-memory.parent";

export interface WorkerExecutionRequest {
  role: OmWorkerRole;
  parentAgentId: string;
  workspaceId: string | null;
  cwd: string;
  systemPrompt: string;
  userPrompt: string;
  route: OmResolvedRoute;
  timeoutMs?: number;
}

export interface WorkerExecutionResult {
  text: string;
  usedTarget: string;
  usedFallback: boolean;
}

export interface OmWorkerRunner {
  run(request: WorkerExecutionRequest): Promise<WorkerExecutionResult>;
  dispose(): void;
}

const DEFAULT_WORKER_TIMEOUT_MS = 120_000;

export function isOmWorkerLabels(labels: Readonly<Record<string, string>> | undefined): boolean {
  if (!labels) return false;
  return Boolean(labels[OM_WORKER_LABEL]);
}

export function createPaseoWorkerRunner(getPaseo: () => PaseoApi | null): OmWorkerRunner {
  const readOnlyModeCache = new Map<string, string | null>();
  const activeWorkerIds = new Set<string>();

  async function resolveReadOnlyModeId(paseo: PaseoApi, provider: string): Promise<string | null> {
    if (readOnlyModeCache.has(provider)) {
      return readOnlyModeCache.get(provider) ?? null;
    }
    try {
      const result = await paseo.providers.listModes(provider);
      const modes = result.modes ?? [];
      const preferred =
        modes.find((m) => m.id === "ask") ??
        modes.find((m) => m.id === "read-only") ??
        modes.find((m) => m.id === "plan") ??
        null;
      const modeId = preferred?.id ?? null;
      readOnlyModeCache.set(provider, modeId);
      return modeId;
    } catch {
      readOnlyModeCache.set(provider, null);
      return null;
    }
  }

  async function runOnce(input: {
    role: OmWorkerRole;
    parentAgentId: string;
    workspaceId: string | null;
    cwd: string;
    systemPrompt: string;
    userPrompt: string;
    target: string;
    thinkingOptionId: string | null;
    timeoutMs: number;
  }): Promise<string> {
    const paseo = getPaseo();
    if (!paseo) {
      throw new Error("Paseo SDK handle is not yet available for background worker execution");
    }
    const parsed = parseProviderModelTarget(input.target);
    if (!parsed) {
      throw new Error(`Invalid worker target: "${input.target}"`);
    }
    const modeId = await resolveReadOnlyModeId(paseo, parsed.provider);
    const providerOptions =
      parsed.provider === "codex" ? { sandbox_mode: "read-only" } : undefined;

    const createOptions = {
      config: {
        provider: input.target,
        ...(modeId ? { modeId } : {}),
        ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
        ...(providerOptions ? { options: providerOptions } : {}),
        systemPrompt: input.systemPrompt,
        mcpServers: {},
      },
      cwd: input.cwd,
      title: `[om-${input.role}]`,
      background: true,
      labels: {
        [OM_WORKER_LABEL]: input.role,
        [OM_PARENT_LABEL]: input.parentAgentId,
      },
    };

    const handle = input.workspaceId
      ? await paseo.workspaces.ref(input.workspaceId).agents.create(createOptions)
      : await paseo.agents.create(createOptions);

    activeWorkerIds.add(handle.id);
    const deniedPermissionIds = new Set<string>();

    // Deny any accidental tool permission requests immediately so workers stay read-only.
    const unsubscribeUpdates = handle.subscribe((update) => {
      if (update.kind !== "upsert") return;
      for (const req of update.agent.pendingPermissions ?? []) {
        if (deniedPermissionIds.has(req.id)) continue;
        deniedPermissionIds.add(req.id);
        void handle
          .respondToPermission({
            requestId: req.id,
            response: {
              behavior: "deny",
              message:
                "Do not call any tools. Output ONLY the <om-json>...</om-json> block directly from the provided prompt.",
            },
          })
          .catch(() => {});
      }
    });

    try {
      const result = await handle.run(input.userPrompt, { timeoutMs: input.timeoutMs });
      if (result.status !== "idle") {
        throw new Error(
          result.error ?? `Worker ${input.role} finished with unexpected status "${result.status}"`,
        );
      }
      const text = (result.lastMessage ?? "").trim();
      if (!text) {
        throw new Error(`Worker ${input.role} returned an empty response`);
      }
      return text;
    } finally {
      unsubscribeUpdates();
      activeWorkerIds.delete(handle.id);
      await handle.archive().catch(() => {});
    }
  }

  return {
    async run(request: WorkerExecutionRequest): Promise<WorkerExecutionResult> {
      const timeoutMs = request.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
      try {
        const text = await runOnce({
          role: request.role,
          parentAgentId: request.parentAgentId,
          workspaceId: request.workspaceId,
          cwd: request.cwd,
          systemPrompt: request.systemPrompt,
          userPrompt: request.userPrompt,
          target: request.route.target,
          thinkingOptionId: request.route.thinkingOptionId,
          timeoutMs,
        });
        return { text, usedTarget: request.route.target, usedFallback: false };
      } catch (primaryErr) {
        if (!request.route.fallbackTarget) {
          throw primaryErr;
        }
        const text = await runOnce({
          role: request.role,
          parentAgentId: request.parentAgentId,
          workspaceId: request.workspaceId,
          cwd: request.cwd,
          systemPrompt: request.systemPrompt,
          userPrompt: request.userPrompt,
          target: request.route.fallbackTarget,
          thinkingOptionId: request.route.thinkingOptionId,
          timeoutMs,
        });
        return { text, usedTarget: request.route.fallbackTarget, usedFallback: true };
      }
    },

    dispose(): void {
      const paseo = getPaseo();
      if (paseo) {
        for (const workerId of activeWorkerIds) {
          void paseo.agents.ref(workerId).archive().catch(() => {});
        }
      }
      activeWorkerIds.clear();
    },
  };
}
