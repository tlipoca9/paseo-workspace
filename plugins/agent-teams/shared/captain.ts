export const captainPlanningInstructions =
  "Use team_status to check for an existing team and resume its current stage using the saved profile. " +
  "For a new team, call team_profiles first, select the requested profile or configured default, and follow its captainInstructions before creating an execution plan. " +
  "Complete the workflow's prerequisite stages and required user confirmations before team_plan. " +
  "When ready to plan execution, expand the profile once; for captain mode, add tasks to the returned draft using expectedVersion. " +
  "Without captainInstructions, propose a team plan for the goal. Present members, tasks and dependencies for approval before member work unless the user explicitly authorized immediate execution. Workflow-specific confirmations still apply.";
