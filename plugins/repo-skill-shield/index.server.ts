import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  REPO_SKILL_SHIELD_DEFAULTS,
  repoSkillShieldSettingsDefinition,
  type RepoSkillShieldConfig,
} from "./server/policy.ts";
import { createRepoSkillShield, type ShieldOutcome } from "./server/shield.ts";

/**
 * Bounded per-hook budget well below Paseo's 30s waiting-hook timeout so slow
 * or contended Git checks never fail `agent.open.before`.
 */
const HOOK_BUDGET_MS = 10_000;

function audit(level: "log" | "warn" | "error", event: string, details: object): void {
  console[level](JSON.stringify({ event: `repo_skill_shield.${event}`, ...details }));
}

function logOutcome(trigger: string, cwd: string, outcome: ShieldOutcome): void {
  if (outcome.action === "applied" || outcome.action === "updated" || outcome.action === "disabled") {
    audit("log", outcome.action, {
      trigger,
      cwd,
      toplevel: outcome.toplevel,
      ruleId: "ruleId" in outcome ? outcome.ruleId : null,
    });
    return;
  }
  if (
    outcome.action === "skipped" &&
    outcome.reason !== "empty_cwd" &&
    outcome.reason !== "missing_cwd" &&
    outcome.reason !== "not_git_repo" &&
    outcome.reason !== "not_worktree" &&
    outcome.reason !== "aborted"
  ) {
    audit("warn", "skipped", {
      trigger,
      cwd,
      reason: outcome.reason,
      ruleId: outcome.ruleId ?? null,
      toplevel: outcome.toplevel ?? null,
      detail: outcome.detail ?? null,
      dirtyPaths: outcome.dirtyPaths ?? null,
    });
  }
}

export default function contribute(server: PluginServerContext) {
  let settingsState:
    | { readonly status: "ready"; readonly config: RepoSkillShieldConfig }
    | { readonly status: "invalid"; readonly error: string } = {
      status: "ready",
      config: REPO_SKILL_SHIELD_DEFAULTS,
    };

  let hasSubscriptionUpdate = false;
  const settings = server.registerSettings(repoSkillShieldSettingsDefinition);
  const applySettings = (state: {
    status: string;
    values?: RepoSkillShieldConfig;
    error?: string;
  }) => {
    if (state.status === "ready" && state.values) {
      settingsState = { status: "ready", config: state.values };
    } else if (state.status === "invalid") {
      settingsState = { status: "invalid", error: state.error ?? "invalid settings" };
      audit("warn", "settings_invalid", { error: settingsState.error });
    }
  };

  const unsubscribeSettings = settings.subscribe((state) => {
    hasSubscriptionUpdate = true;
    applySettings(state);
  });

  const initialSettingsReady = settings
    .read()
    .then((state) => {
      if (!hasSubscriptionUpdate) applySettings(state);
    })
    .catch((err) => {
      if (hasSubscriptionUpdate) return;
      settingsState = {
        status: "invalid",
        error: err instanceof Error ? err.message : String(err),
      };
      audit("warn", "settings_read_failed", { error: settingsState.error });
    });

  const shield = createRepoSkillShield();
  // Track open interactive agents' working directories so a concurrent or later
  // open in another subdir of the same worktree never hides or prunes an active agent's cwd.
  const openAgentCwds = new Map<string, string>();

  async function applyForPath(trigger: string, cwd: string, signal: AbortSignal): Promise<void> {
    await initialSettingsReady;
    if (settingsState.status !== "ready") {
      audit("warn", "skipped_invalid_settings", {
        trigger,
        cwd,
        error: settingsState.error,
      });
      return;
    }

    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(HOOK_BUDGET_MS)]);
    try {
      const outcome = await shield.ensure(cwd, settingsState.config, {
        signal: boundedSignal,
        protectedCwds: [...openAgentCwds.values()],
      });
      logOutcome(trigger, cwd, outcome);
    } catch (err) {
      audit("warn", "hook_error", {
        trigger,
        cwd,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Hook `workspace.create.after` (not `worktree.create.after`) so we receive the
  // exact resolved `workspace.cwd` after Paseo verifies any nested project directory.
  const removeWorkspaceAfter = server.addHook(
    "workspace.create.after",
    async ({ workspace }, { signal }) => {
      if (!workspace.cwd) return;
      await applyForPath("workspace.create.after", workspace.cwd, signal);
    },
  );

  const removeAgentOpenBefore = server.addHook(
    "agent.open.before",
    async ({ request }, { signal }) => {
      if (request.purpose === "history" || !request.cwd) return;
      openAgentCwds.set(request.agentId, path.resolve(request.cwd));
      await applyForPath("agent.open.before", request.cwd, signal);
    },
  );

  const removeAgentCloseAfter = server.addHook("agent.close.after", async ({ agent }) => {
    openAgentCwds.delete(agent.id);
  });

  const removeAgentArchiveAfter = server.addHook("agent.archive.after", async ({ agent }) => {
    openAgentCwds.delete(agent.id);
  });

  // Cleanup only unregisters hooks and subscriptions; Paseo invokes the same
  // cleanup for daemon shutdown, hot reload, and plugin disable within a 2s
  // SIGTERM budget, so durable per-worktree sparse-checkout state is intentionally
  // preserved across restarts and reversed via settings (`enabled: false`),
  // `git config --worktree paseo.repoSkillShield.disabled true`, or
  // `git sparse-checkout disable`.
  return () => {
    removeWorkspaceAfter();
    removeAgentOpenBefore();
    removeAgentCloseAfter();
    removeAgentArchiveAfter();
    unsubscribeSettings();
    openAgentCwds.clear();
  };
}
