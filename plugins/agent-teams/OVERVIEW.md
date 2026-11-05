# Agent Teams

Plan a team from the current Paseo chat, approve it, and follow members' tasks in their native sessions.

Enable **Paseo tools** in the host settings, then start a new captain session or reload the existing one. Plugin agent tools use the same native tool-injection setting (`daemon.mcp.injectIntoAgents`) as Paseo's own tools. The panel shows when this setting is off.

Click **Agent Teams** above the composer to open the current chat's team panel. Use `/team <goal>` to ask the current agent for a plan, or `/team` to open the team panel. You can also open **Team** from the Command Center. Natural-language team requests use the same planning tools.

The plan includes members, tasks and dependencies. Members start after you approve the displayed plan version. Return a draft to provide revision requirements; the captain submits a new version of the same plan for review. Discard ends the draft. These actions stop the captain’s planning execution; an unconfirmed stop stays visible with a retry action. The panel shows task results, native session states and pending permission requests. **Open session** takes you to Paseo's chat and permission controls.

Choose **Plan and execute now**, or send `Plan and execute now: <goal>`, to authorize execution as soon as the plan is validated. This authorization is tied to the host-attributed human message. Ordinary goals wait for approval. After discarding a plan, use **Create a new team** or send `Create a new team: <goal>` to begin again.

Return and discard require a Paseo host with confirmed execution controls. Chat approval requires host-attributed human input; the panel also accepts approval.

Members share the captain's workspace and inherit its provider, model and applicable mode and thinking setting. A member can select a different native provider and model. Approval resolves model aliases and defaults and saves each member's final configuration. Later tasks reuse that configuration and session; a native model, mode or thinking change pauses further assignments and guidance until the approved settings are restored. An existing worktree is reused. A task completes only after its member reports an explicit result through the task tool.

Teams support up to 8 active members. Removing a member releases its place after the stop handoff completes; its ID and history remain reserved. Member IDs `captain` and `broadcast` are reserved for team messaging. Independent tasks can run together; dependent tasks wait until every prerequisite is completed. Each member handles one task at a time, takes ready tasks assigned to it before shared tasks, and reuses its session for later work. A member starts a session for ready work or an explicit coordination message. Coordination messages do not claim blocked tasks.

Ask the captain to add follow-up tasks or members to the same team, including after the first tasks finish. Tasks that have never started can be edited with their dependencies. The panel shows the dependency graph and explains which prerequisites block pending tasks.

Send guidance from an active task in the panel, or use `team_guide`. Native steering keeps the current turn. When steering is unavailable, Codex continues in the same session only after its previous turn and tools are confirmed stopped. Other providers need a confirmed-stop adapter for this fallback. Pending guidance keeps its task attempt and shows a retry action with the reason.

Members use `team_claim`, `team_update`, `team_send` and `team_status`. Send directly to `captain` or a member ID; the captain can use `broadcast`. Task-specific messages bind the target attempt, while coordination messages keep team and member identity. Completed and failed task results notify the captain automatically. The mailbox shows persisted, queued, delivered, failed and reconciliation states; delivery does not mean the model has read the message. Retry a saved message with `team_send` and `retryMessageId`, or use **Check and retry** in the panel. Unknown native outcomes remain unresolved until a receipt establishes the result.

Stop the team from its panel with a reason, or ask the captain to stop the team. Stop first saves cancellation of unfinished tasks, revokes previous automatic deliveries, then confirms each owned captain and member execution has stopped. The panel shows pending, confirmed and unconfirmed stops with reasons and a retry action. Human input that has started a newer execution remains independent.

Resume from the panel with a reason, or send `Resume team: reason`. Resume permits new work; cancelled tasks require explicit reassignment. Members whose previous work has not been confirmed stopped remain unavailable. Queries, incoming messages and new tasks do not resume a stopped team. The host must support revocable delivery scopes, message receipts and confirmed execution control; missing capabilities produce an update error.

Once all tasks are terminal and members have no pending team work, use **Archive team** or ask the captain to call `team_archive`. Archiving preserves members, tasks, messages, results and native session links, and ends automatic team work. Unfinished tasks require completion or an explicit Stop first. The panel shows saved history separately from execution cleanup; unconfirmed cleanup has a **Retry archive cleanup** action (`team_retry_archive`). Cleanup checks the plugin's full member list, including detached sessions and sessions with open tabs. Native sessions retain their history. Reading, closing or reopening an archived team does not resume it. After cleanup completes, send `Create a new team: <goal>` in a later human message to start a fresh draft. `team_status` lists earlier teams in `history`; pass an earlier `teamId` to inspect its saved history. The `team.get` RPC accepts the same optional `teamId`.

Use **Reassign task** or Retry task in a task card to choose an available member and provide a reason. The captain can also call `team_reassign` with `taskId`, `memberId`, `reason` and a stable `requestId`. Reassignment preserves previous attempts and results, revokes old messages, and waits for confirmed termination before replacement work starts. Completed tasks stay completed; failed and cancelled tasks require this explicit retry. An unfinished handoff shows its previous owner, next owner and reason; Retry handoff or `team_retry_handoff` continues the same handoff.

To have the captain perform one ready task, use **Ask captain to take over** or send `Captain take over: taskId`. The captain takes ownership through the same handoff and performs the task in that user-requested turn. It can own only one unfinished takeover. If the turn ends first, the task returns to the shared queue after its execution stops.

**Remove member** returns the member's unfinished tasks to the shared queue after stopping is confirmed. Completed results, previous attempts and the native session remain available. Removed members receive no further team messages or automatic work.

Reopening the panel or reconnecting loads a fresh snapshot. Plugin reload and re-enabling reconcile saved work with native sessions before scheduling. Unfinished attempts are revoked and retained in history; replacement attempts wait for the same confirmed-stop handoff as reassignment. Available original members retain their tasks; other tasks return to the shared queue. Ordinary session interruption keeps the current attempt, and terminal tasks do not retry automatically.

Recovery requires an available captain on the connected host. Unknown delivery or execution outcomes remain pending with their member and reason; queries and native events check again. A daemon restart cannot by itself confirm that old tools stopped. Stopped and archived teams remain inactive. Closing the panel only releases its view. The host must support durable delivery-scope recovery ownership, including binding the captain's admitted execution before a plan or Resume is saved.

Plans, messages and results are stored in `agent-teams/teams.json` under the daemon's `PASEO_HOME`. Closing the panel leaves the team running.

Ordinary tasks use `work`. Quality tasks use `requirements`, `implementation`, `verification`, `review`, `repair` or `integration`. Each quality task needs an objective and acceptance criteria. Implementation and repair tasks also require allowed paths and verification commands from the project. Scope paths are workspace-relative POSIX paths: a file matches exactly and a trailing `/` includes a directory's descendants. Excluded paths take precedence. Repository metadata and secret paths are excluded from completion.

Quality completion records the contract version, evidence for each acceptance criterion, command results with exit codes, findings, declared changed paths and the member's scope check explanation. Starting a quality task captures its content baseline. Completion compares actual files, including uncommitted additions, modifications and deletions. The scope audit requires all observed changes within the task's scope to be declared. Changes in another task's declared scope are recorded separately; unattributed changes outside the task's scope and overlapping active writers block completion. File ownership comes from task scopes and member declarations. Native permissions control writes.

Verification and review evidence binds the content read when the task began. A changed file, missing coverage, unreadable path, ignored path or symlink within the evaluated scope prevents a passing result. Snapshots include at most 5,000 paths and files up to 16 MiB each; exceeding either limit reports a coverage gap. Non-Git workspaces use the same file-content checks. The panel shows each snapshot's source, covered paths, observed changes and observation gaps. Command outcomes and acceptance explanations remain member reports.

Requirements and reviews complete only with `pass`; `needs_revision` and `reject` retain their findings as failed results. Reviewers must be independent of the implementation and repair authors. Integration checks every required quality task's acceptance, commands, scope and current independent review. A repair can replace stale implementation evidence; a new verification task must name the old task in `coverageOf`, cover its exact criteria and commands, and evaluate the same implementation lineage. Pending downstream dependencies can then reference the new tasks. Historical completed and failed tasks stay intact. **Delivery audit** shows the applicable evidence task and snapshot for every result, including failures that still block delivery. Status queries recheck current content after integration completes until the team is archived. Archived history retains the delivery audit saved at archive time.

The captain can use `team_revise` with a reason and `expectedContractVersion` to replace a nonterminal task's contract. Revisions preserve the before and after contract. The member rereads the contract and submits `in_progress` with the new version to capture its new scope baseline in the same attempt. Passed reviews freeze their covered contracts. The task panel shows contracts, results, rejected evidence, scope declarations, review conclusions and revision history under **View contract and evidence**.

Failed reviews with `needs_revision` open a repair and an independent re-review. Failed verification opens a repair and another verification. Repairs inherit the implementation's scope, acceptance criteria and verification requirements, and add the unresolved findings. When the author has been removed or is the captain, an active member takes the repair while the original author lineage is retained. If repair and independent review cannot both be staffed, the captain receives an escalation. Previously completed verification runs again after a review repair. Pending downstream tasks wait for the new checks; failed gates and their evidence remain in the history. Requirements revisions open another requirements round.

The plan's `reviewPolicy` sets `minRounds` (default 1), `maxRounds` (default 3), `maxRepairAttempts` (default 2) and `requiredReviewerMemberIds` (default empty). Required reviewers are team member IDs, and each must approve the current implementation attempt independently of its authors. Review and verification loops share repair and gate-round counts along the implementation's repair chain. The minimum counts independent reviews; verification rounds do not count toward it. A passing review opens another round when the minimum or required reviewers remain unsatisfied.

`reject`, exhausted limits and an unsatisfiable repair or reviewer assignment require the captain's decision. The panel shows the reason, round, repair evidence and linked follow-up tasks. Escalation leaves the team running and keeps dependent work blocked; it is separate from a user Stop.

## Templates and native policies

Open **Settings → Plugins → Agent Teams → Team templates and models** to edit host-scoped configuration. Select a default template there or choose a template in the team panel before proposing a plan. `team_profiles` lists the same templates for the captain.

Configuration contains `profiles`, optional `defaultProfileId`, and `toolPolicies`. Each profile has `id`, `name`, `mode`, `members`, optional `tasks`, and `maxMembers` (1–8, default 8). `seed` supplies both members and tasks. `captain` supplies members and leaves task planning to the captain. The template expands once; retries and reloads retain its snapshot. The captain adds or edits the resulting draft with `expectedVersion`.

Member rows accept `config: { provider, model, modeId, thinkingOptionId }` and `toolPolicyId`. Use native IDs from Paseo. Selecting another provider without a model uses that provider's advertised default; reasoning is inherited only when the selected model supports it. The panel shows configuration errors before approval, and no member starts if any configuration is invalid. Profiles can also set a default `toolPolicyId` and `reviewPolicy: { minRounds, maxRounds, maxRepairAttempts, requiredReviewerMemberIds }`. An explicit plan policy overrides the template policy. Draft revisions retain the current policy when it is omitted and preserve the previous policy in revision history when the plan is returned.

A policy is an owner-configured `{ id, name, provider, options }` record. Supported restrictions are Codex `sandbox_mode` (`read-only` or `workspace-write`), optional disabled `web_search` and disabled workspace network access; Claude `disallowedTools` for named built-in tools; and OpenCode `permission` entries with `ask` or `deny` for native built-in permissions. For example: `{ "id": "read-only", "name": "Read only", "provider": "codex", "options": { "sandbox_mode": "read-only", "web_search": "disabled" } }`. Unknown policies, unsupported providers and unsupported option keys block approval. Codex `full-access` with a `read-only` policy also blocks approval because that mode denies approval for team coordination tools; select `auto` (Default Permissions) to allow native approval. These are provider-native restrictions with their respective scopes; permission requests remain in native sessions. Approved policy options stay fixed when plugin settings change.

Templates can define `captainInstructions` for the captain's workflow, including project setup checks, requirements discussion, specs, ticket breakdown and phase completion criteria. The panel and `/team` entry ask the captain to read `team_profiles` and complete the selected workflow's prerequisites and user confirmations before creating an execution plan. Existing teams retain the instructions saved at creation. These are model instructions; the captain runs the workflow, while the plugin checks plan approval, task dependencies and quality gates.

## Host compatibility and installation

Agent Teams requires the Paseo 0.15.0 fork `tlipoca9/paseo` at commit [26b5c1902](https://github.com/tlipoca9/paseo/commit/26b5c190286f97df3e4e26b9595c2d1afc591fa9) on the `personal` branch. This commit includes execution control and delivery scopes. Stock Paseo 0.15.0 and its published `@getpaseo/plugin` SDK are insufficient.

The manifest's `>=0.15.0` is a version floor. Runtime negotiation also requires `agentExecutionControl`, `agentMessageReceipts`, `deliveryScopes` and `deliveryScopeRecovery`. These provide exact execution stopping, peer-delivery receipts, revocation and persisted recovery ownership. Missing capabilities produce an update error before the affected operation proceeds. The host extensions keep ordinary messages and plugins that do not request them on their existing paths. Existing Paseo providers remain in use; real provider acceptance covers Codex, while capability differences use controlled-provider tests.

For local development, set `PASEO_FORK` to a new checkout directory and `TEAM_PLUGIN` to this plugin. Clone and build the fork so all three SDK packages expose matching declarations. The final install command replaces only development dependencies in `node_modules`; it keeps this plugin's manifest and lockfile unchanged. The matching zod instance avoids incompatible schema types between linked packages.

```sh
PASEO_FORK=/absolute/path/to/paseo
TEAM_PLUGIN=/absolute/path/to/paseo-workspace/plugins/agent-teams

git clone --branch personal https://github.com/tlipoca9/paseo.git "$PASEO_FORK"
cd "$PASEO_FORK"
git switch --detach 26b5c190286f97df3e4e26b9595c2d1afc591fa9
npm ci
npm run build:server
npm run build:daemon-web-ui

cd "$TEAM_PLUGIN"
npm ci --ignore-scripts
npm install --no-save --package-lock=false --ignore-scripts \
  "$PASEO_FORK/packages/plugin" \
  "$PASEO_FORK/packages/client" \
  "$PASEO_FORK/packages/protocol" \
  "$PASEO_FORK/node_modules/zod"
npm run typecheck
npm test
```

A later `npm ci` restores published development packages; repeat the local SDK install afterward. Paseo supplies SDK modules at runtime; installing the plugin does not require its SDK development dependencies.

Use a separate daemon home and an unused port for installation checks. Set `PASEO_BIN` to the built fork's CLI. Install the [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) on the daemon machine and run `codex login` as the same operating-system user; see [Codex authentication](https://learn.chatgpt.com/docs/auth). Paseo uses that CLI's existing authentication. In the app, Settings → Providers → Codex → Refresh checks availability.

```sh
PASEO_BIN="$PASEO_FORK/packages/cli/bin/paseo"
TEAM_DAEMON_HOME=/absolute/path/to/isolated-paseo-home
"$PASEO_BIN" daemon config set pluginsEnabled true --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" daemon config set daemon.mcp.injectIntoAgents true --home "$TEAM_DAEMON_HOME"
PASEO_LISTEN=127.0.0.1:6769 PASEO_WEB_UI_ENABLED=true "$PASEO_BIN" daemon run --home "$TEAM_DAEMON_HOME"
```

In another shell, with the same path variables, install and inspect the plugin:

```sh
"$PASEO_BIN" plugin install "$TEAM_PLUGIN" --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" plugin ls agent-teams --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" plugin logs agent-teams --home "$TEAM_DAEMON_HOME"
# After editing files in "$TEAM_PLUGIN":
"$PASEO_BIN" plugin reload agent-teams --home "$TEAM_DAEMON_HOME"
```

The local install records `$TEAM_PLUGIN` as its source directory; reload reads that directory again. Open `http://127.0.0.1:6769` to use the browser app built with this fork. The bundled app connects to this daemon automatically. See [Paseo web UI](https://paseo.sh/docs/web-ui) for deployment options. Settings → Plugins must show Agent Teams enabled and client-compatible. Check its settings page, `/team` command, Command Center entry, team panel and member-session navigation.

Create a Codex session in a temporary workspace, send `/team Explain this project`, then open `/team`. Check the proposed members and dependencies, confirm no member has started, and select **Approve and start**. Each task’s Open session action opens its member’s native chat. Server load errors appear in plugin logs; client compatibility is checked independently by the connected app. The full public tool/RPC regression suite is `npm test`; it includes plan transitions, ownership, Stop, recovery, automatic repair, current file evidence and independent review.

## Tasks in native worktrees

Create worktree workspaces with Paseo’s native `create_workspace` tool or `paseo.workspaces.create`, then set each task’s `workspaceId` in `team_plan` or `team_extend`. The workspace must be available on the same daemon and belong to the captain’s Git repository. An explicitly bound task gets a fresh native member session for every attempt; tasks without a binding retain shared-workspace session reuse. Reviews, repairs, and verification tasks inherit the workspace of `reviewedTaskId` or `sourceTaskId` unless explicitly overridden.

Attempts retain their native workspace ID and working directory. Messages, guidance, Stop, reassignment, and recovery use the attempt’s session identity. Recovery starts a fresh session in the same worktree and preserves its files. Old attempts remain visible but cannot update their replacements. Captain takeover is limited to tasks in the captain’s workspace.

For an implementation workflow, create an integration branch and one native worktree per ticket. Schedule ready tickets with their workspace IDs; reuse a role by assigning further tasks, which create fresh sessions. Make branch merges an explicit `work` task before the `integration` quality gate. Evidence is captured in each task’s checkout, reviews must match their target content, and integration checks evidence against the actual merged checkout. Stop and team archive retain sessions, worktrees, branches, and uncommitted changes; the captain uses native cleanup after checking the merge and worktree state.
