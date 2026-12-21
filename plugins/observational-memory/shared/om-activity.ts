import type { OmWorkerActivity } from "./om-contracts.ts";

export type ActiveOmWorkerActivity = Exclude<OmWorkerActivity, "idle">;

export type OmActivityLabelKey = `activity.${ActiveOmWorkerActivity}`;

export interface WorkspaceOmActivityInput {
  agentId: string;
  activity: OmWorkerActivity;
}

export interface WorkspaceOmIndicatorState {
  active: boolean;
  tone: "idle" | "running";
  agentId?: string;
  activity: OmWorkerActivity;
  labelKey?: OmActivityLabelKey;
}

const ACTIVITY_PRIORITY: Record<OmWorkerActivity, number> = {
  idle: 0,
  observing: 1,
  dropping: 2,
  reflecting: 3,
  rolling_over: 4,
};

export function isActiveOmActivity(
  activity: OmWorkerActivity,
): activity is ActiveOmWorkerActivity {
  return activity !== "idle";
}

export function deriveWorkspaceOmIndicator(
  agents: readonly WorkspaceOmActivityInput[],
): WorkspaceOmIndicatorState {
  let best: { agentId: string; activity: ActiveOmWorkerActivity; priority: number } | null = null;

  for (const entry of agents) {
    if (!isActiveOmActivity(entry.activity)) continue;
    const priority = ACTIVITY_PRIORITY[entry.activity];
    if (!best || priority > best.priority) {
      best = {
        agentId: entry.agentId,
        activity: entry.activity,
        priority,
      };
    }
  }

  if (!best) {
    return {
      active: false,
      tone: "idle",
      activity: "idle",
    };
  }

  return {
    active: true,
    tone: "running",
    agentId: best.agentId,
    activity: best.activity,
    labelKey: `activity.${best.activity}`,
  };
}
