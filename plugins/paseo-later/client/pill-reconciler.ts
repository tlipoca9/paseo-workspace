import type { ComponentType } from "react";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type {
  PluginButtonContentProps,
  PluginButtonIcon,
  PluginButtonRegistration,
  PluginComposerPillContribution,
  PluginText,
} from "@getpaseo/plugin/client";
import { LATER_PILL_ID } from "../shared/contracts.ts";

export type AgentIdleState = Pick<PluginAgentSnapshot, "status" | "attentionReason">;

export interface ResolveLaterPillIconColorInput {
  readonly openCount: number;
  readonly isIdleReady: boolean | null | undefined;
  readonly accentColor?: string;
  readonly defaultColor: string;
}

export function isAgentIdleReady(agent: AgentIdleState | null | undefined): boolean {
  if (!agent) return false;
  return (
    agent.status === "idle" &&
    agent.attentionReason !== "permission" &&
    agent.attentionReason !== "error"
  );
}

export function resolveLaterPillIconColor(input: ResolveLaterPillIconColorInput): string {
  if (input.openCount > 0 && input.isIdleReady === true) {
    const accent = input.accentColor?.trim();
    if (accent) return accent;
  }
  return input.defaultColor;
}

export interface PillTarget {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly openCount: number;
}

export interface PillReconcilerOptions {
  readonly id?: string;
  readonly addComposerPill: (
    contribution: PluginComposerPillContribution<PluginText>,
  ) => PluginButtonRegistration<PluginText>;
  readonly icon: PluginButtonIcon;
  readonly Content: ComponentType<PluginButtonContentProps>;
  readonly formatLabel: (openCount: number) => PluginText;
  readonly formatTitle: (openCount: number) => PluginText;
}

export interface PillReconciler {
  sync(targets: ReadonlyMap<string, PillTarget>): void;
  dispose(): void;
}

interface RegisteredPill {
  workspaceId: string;
  openCount: number;
  handle: PluginButtonRegistration<PluginText>;
}

export function createPillReconciler(options: PillReconcilerOptions): PillReconciler {
  const pillId = options.id ?? LATER_PILL_ID;
  const registered = new Map<string, RegisteredPill>();
  let disposed = false;

  function safeRemove(handle: PluginButtonRegistration<PluginText>) {
    try {
      handle.remove();
    } catch (error) {
      console.warn("paseo-later: pill removal failed", error);
    }
  }

  return {
    sync(targets: ReadonlyMap<string, PillTarget>): void {
      if (disposed) return;

      for (const [agentId, entry] of registered) {
        if (!targets.has(agentId)) {
          safeRemove(entry.handle);
          registered.delete(agentId);
        }
      }

      for (const [agentId, target] of targets) {
        const existing = registered.get(agentId);
        if (existing && existing.workspaceId === target.workspaceId) {
          if (existing.openCount === target.openCount) continue;
          existing.handle.update({
            title: options.formatTitle(target.openCount),
            label: options.formatLabel(target.openCount),
          });
          existing.openCount = target.openCount;
          continue;
        }

        if (existing) {
          safeRemove(existing.handle);
          registered.delete(agentId);
        }

        const handle = options.addComposerPill({
          id: pillId,
          workspaceId: target.workspaceId,
          agentId: target.agentId,
          button: {
            title: options.formatTitle(target.openCount),
            label: options.formatLabel(target.openCount),
            icon: options.icon,
            behavior: {
              kind: "popover",
              Content: options.Content,
            },
          },
        });

        registered.set(agentId, {
          workspaceId: target.workspaceId,
          openCount: target.openCount,
          handle,
        });
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of registered.values()) {
        safeRemove(entry.handle);
      }
      registered.clear();
    },
  };
}
