# Agent Teams

从当前 Paseo 会话规划团队，批准计划后查看成员任务和原生会话。

先在主机设置中开启 **Paseo 工具**，再新建负责人会话或重新加载已有会话。插件工具沿用原生工具注入设置 `daemon.mcp.injectIntoAgents`。设置关闭时，面板会显示开启提示。

点击输入框上方的 **Agent Teams** 按钮打开当前会话的团队面板。输入 `/team <目标>` 请求当前 agent 提出计划，输入 `/team` 打开团队面板。也可以从 Command Center 打开**团队**，或直接在聊天中提出组建团队的目标。

计划包含成员、任务和依赖。批准面板中的计划版本后，成员开始执行。退回草稿后补充修改要求，负责人会更新同一份计划并重新提交审阅；放弃会结束草稿。这两个操作会停止负责人的规划执行。停止尚未确认时，面板保留原因和重试入口。面板展示任务结果、原生会话状态和待处理权限请求，**打开会话**进入 Paseo 原生聊天和权限界面。

选择**规划并立即执行**，或发送 `立即执行团队任务：<目标>`，可授权计划校验通过后直接启动成员。授权关联宿主确认的人类消息，普通目标仍需批准。放弃后，选择**创建新团队**，或发送 `重新创建团队：<目标>`，可以重新开始。

退回和放弃需要宿主支持执行停止确认。聊天审批需要宿主确认消息来自人类，也可以直接在面板中批准。

成员共享负责人的 workspace，继承 provider、model 及适用的 mode 和推理设置，也可以选择其他原生 provider 和 model。批准时解析模型别名和默认值，保存每名成员的最终配置。后续任务复用该配置和会话；原生模型、mode 或推理设置发生变化时，暂停后续分配和指导，恢复已批准配置后继续。已有 worktree 原样复用。成员通过任务工具提交明确结果后，任务才会完成。

团队最多包含 8 名活动成员。移除成员并完成停止交接后可补充新成员，旧成员 ID 和历史继续保留。`captain` 和 `broadcast` 是团队消息的保留名，不能用作成员 ID。独立任务可以并行执行，有依赖的任务等待全部前置任务完成。每名成员同时执行一项任务，优先领取自己的就绪任务，再领取共享任务，后续工作复用原会话。成员在获得就绪任务或明确协调消息后创建会话；协调消息不领取仍被依赖阻塞的任务。

首批任务完成后，可以继续让负责人向同一团队追加任务和成员。尚未开始的任务及其依赖可以修改。面板展示任务依赖图，并说明哪些前置任务阻塞了待执行任务。

在面板的活动任务中发送指导，或使用 `team_guide`。支持原生 steer 时保持当前轮次；无法 steer 时，Codex 在确认旧轮次及其工具停止后，才在同一会话继续。其他 provider 需要提供停止确认能力才能回退。待处理指导保留原任务及执行尝试，并显示原因和重试入口。

成员使用 `team_claim`、`team_update`、`team_send` 和 `team_status` 四类团队工具。消息可直达 `captain` 或成员 ID，负责人还可使用 `broadcast`。任务专属消息绑定目标执行尝试，协调消息保留团队和成员身份。任务完成或失败后，系统自动通知负责人。收件箱展示已持久化、排队、已投递、失败和待核对状态；已投递不表示模型已读。通过 `team_send` 的 `retryMessageId` 或面板的**核对并重试**处理已保存消息，原生结果未知时继续等待回执核对。

在面板填写原因并确认**停止团队**，或明确要求负责人停止团队。Stop 先保存未完成任务的取消状态并撤销旧自动投递，再逐个确认负责人和成员的团队执行已停止。面板显示停止中、已确认和未确认状态，并保留原因与重试入口。已经开始的新的人类运行保持独立。

恢复时在面板填写原因，或发送 `恢复团队：原因`。Resume 允许新工作；已取消任务仍需显式重新分配，尚未确认停止的成员继续等待。状态查询、消息和新增任务都不会恢复已停止团队。宿主需要支持可撤销投递范围、消息回执及执行停止确认；缺少能力时会提示更新宿主。

全部任务终结且成员没有待处理的团队工作后，可以在面板选择**归档团队**，或由负责人调用 `team_archive`。归档保留成员、任务、消息、结果及原生会话入口，并结束团队自动工作；未完成任务需要先完成或明确 Stop。面板分别显示历史保存与执行清理的结果，未确认的清理可通过**重试归档清理**或 `team_retry_archive` 继续处理。清理按插件的完整成员清单执行，包含已 detach 和仍开着 tab 的成员。原生会话历史继续保留。查询、关闭或重开归档面板不会恢复团队。清理完成后，在后续用户消息中发送 `新建团队：目标`，可开始新的草稿。`team_status` 的 `history` 列出历史团队，传入其中的 `teamId` 可查询该团队；`team.get` RPC 接受相同的可选参数。

在任务卡中选择**转派任务**或重试任务，指定可用成员并填写原因。负责人也可调用 `team_reassign`，传入 `taskId`、`memberId`、`reason` 和稳定的 `requestId`。转派保留旧执行尝试与结果，撤销旧消息，并在确认旧执行停止后启动接手工作。已完成任务保持完成状态，失败和取消任务需要显式重试。未完成交接会展示原负责人、接手者和原因，通过重试交接或 `team_retry_handoff` 继续同一次交接。

需要负责人执行一项就绪任务时，选择**请求负责人接管**，或发送 `负责人接管：任务 ID`。负责人通过相同交接取得任务所有权，并在这次用户请求的轮次执行。负责人同时只能持有一项未完成接管任务；轮次结束仍未完成时，确认执行停止后将任务交回待分配队列。

**移除成员**会在确认停止后，把该成员的未完成任务交回待分配队列。已完成结果、旧执行尝试和原生会话继续保留，移除的成员不再接收团队消息或自动工作。

重开面板或重连时先读取最新快照。插件 reload 或重新启用后，先核对持久状态与原生会话，再允许调度。未完成的旧执行尝试被撤销并保留在历史中，新尝试沿用转派的停止确认条件；原成员可用时保留分工，否则交回待分配队列。普通会话中断保留当前尝试，终态任务不会自动重试。

恢复要求所属主机已连接、负责人会话可用。投递结果或旧执行无法确认时，面板保留对应成员与原因，查询和原生事件会再次核对。daemon 重启后，旧工具仍需独立的停止确认。已停止和归档团队保持不运行，关闭面板只释放视图。宿主须支持持久化投递范围的恢复归属，在保存计划或 Resume 前绑定负责人的已受理执行。

计划、消息和结果保存在 daemon 的 `PASEO_HOME` 下的 `agent-teams/teams.json`。关闭面板后，团队继续运行。

普通任务使用 `work`；质量任务支持 `requirements`、`implementation`、`verification`、`review`、`repair` 和 `integration`。质量任务需要目标与验收标准，实现和修复任务还需要项目中的允许修改路径与验证命令。范围使用 workspace 相对 POSIX 路径：文件路径精确匹配，以 `/` 结尾的目录路径覆盖其子路径。排除范围优先，仓库元数据和密钥路径不能通过完成审计。

质量任务完成时提交合同版本、每条验收标准的证据、命令结果与退出码、发现的问题、声明的修改路径和范围检查说明。开始任务时捕获内容基线，完成时比较实际文件，包含未提交的新增、修改和删除。范围审计要求声明任务范围内观察到的全部变化。属于其他任务范围的变化单独记录；无法归属的范围外变化、活动写入任务的范围重叠会阻止完成。文件归属依据任务范围与成员声明，写入由原生权限控制。

验证与审查证据绑定任务开始时读取的内容。被评判范围内的文件变化、覆盖缺口、不可读取路径、忽略路径或 symlink 会阻止通过。快照最多检查 5,000 个路径，单个文件上限为 16 MiB，超出上限时报告覆盖缺口。非 Git workspace 同样按实际文件内容检查。面板展示快照来源、覆盖路径、观察到的变化及观察未覆盖的路径。命令结果和验收说明由成员报告。

需求与审查只有 `pass` 才能完成；`needs_revision` 和 `reject` 以失败结果保留发现的问题。审查者必须独立于实现和修复的作者。集成核对每项必需质量任务的验收、命令、范围和当前独立审查。修复可以替代过期的实现证据；新验证任务通过 `coverageOf` 关联旧验证任务，覆盖原有验收标准与命令，并验证同一实现谱系。尚未开始的下游依赖可以改接新任务，旧 completed 和 failed 历史保留。**交付核对**为每项结果展示适用的证据任务与快照，以及仍然阻塞交付的原因。集成完成后、团队归档前，状态查询仍会重新核对当前内容。归档历史保留归档时的交付核对结果。

负责人可以使用 `team_revise`，带原因和 `expectedContractVersion` 替换非终态任务的合同。修订保留前后内容。成员重新读取合同，以新版本提交 `in_progress`，在同一执行尝试内捕获新范围的基线。通过的审查会冻结所覆盖的合同。面板中的**查看合同与证据**展示合同、结果、被门禁拒绝的证据、范围声明、审查结论与修订历史。

审查以 `needs_revision` 失败后，系统追加修复与独立复审；验证失败后，系统追加修复与重新验证。修复继承原实现的范围、验收标准和验证要求，并加入未解决的问题。原作者已移除或为负责人时，系统选择活动实现者，保留原作者谱系；无法同时安排修复与独立审查时升级给负责人。审查要求修复后，之前通过的验证也会重新执行。尚未开始的下游任务等待新门禁，旧失败任务及证据保留在历史中。需求修订会开启下一轮需求任务。

计划中的 `reviewPolicy` 配置 `minRounds`（默认 1）、`maxRounds`（默认 3）、`maxRepairAttempts`（默认 2）和 `requiredReviewerMemberIds`（默认空数组）。必需审查者使用团队成员 ID，必须独立于作者并审查当前实现的执行尝试。验证与审查沿同一实现修复链累计修复次数和门禁轮次；最少审查轮次按独立审查计数，验证轮次不计入。审查通过后，如果最少轮次或必需审查者尚未满足，会继续下一轮审查。

`reject`、达到上限、无法满足的修复合同或审查者安排会升级给负责人。面板展示原因、轮次、修复依据和关联后续任务。升级处理保留团队运行状态，下游继续等待；它与用户主动 Stop 分别记录。

## 模板与原生策略

在 **设置 → 插件 → Agent Teams → 团队模板与模型** 中编辑主机配置。可以在设置中选默认模板，也可以在团队面板生成计划前选择模板。负责人通过 `team_profiles` 查看相同的模板。

配置包含 `profiles`、可选的 `defaultProfileId` 和 `toolPolicies`。模板包含 `id`、`name`、`mode`、`members`、可选的 `tasks` 和 `maxMembers`（1–8，默认 8）。`seed` 同时提供成员和任务；`captain` 提供成员角色，由负责人规划任务。模板只展开一次，重试和重开面板复用快照。负责人通过 `expectedVersion` 为已有草稿补充或修改任务。

模板可通过 `captainInstructions` 定义负责人的流程，包括项目配置检查、需求讨论、规格、任务拆分和阶段完成条件。面板与 `/team` 入口要求负责人先读取 `team_profiles`，按所选模板完成前置阶段和用户确认，再创建执行计划。已有团队沿用创建时保存的流程指令。该字段提供模型指令，流程推进仍由负责人执行；计划审批、任务依赖和质量门禁由插件检查。

成员支持 `config: { provider, model, modeId, thinkingOptionId }` 和 `toolPolicyId`，填写 Paseo 原生 ID。选择其他 provider 且省略 model 时，使用该 provider 公布的默认模型；推理设置仅在所选模型支持时继承。面板显示配置错误，任一成员配置无效时都不会启动。模板也可设置默认 `toolPolicyId` 和 `reviewPolicy: { minRounds, maxRounds, maxRepairAttempts, requiredReviewerMemberIds }`。计划显式指定的审查策略覆盖模板策略；修改草稿时省略策略会沿用当前值，退回计划的修订历史保留原策略。

工具策略由用户预配置为 `{ id, name, provider, options }`。支持 Codex 的 `sandbox_mode`（`read-only` 或 `workspace-write`）、关闭 `web_search` 与 workspace 网络访问，Claude 的具名内置工具 `disallowedTools`，以及 OpenCode 的内置 `permission` 项（`ask` 或 `deny`）。例如：`{ "id": "read-only", "name": "只读", "provider": "codex", "options": { "sandbox_mode": "read-only", "web_search": "disabled" } }`。未知策略、不支持的 provider 或选项会阻止批准。Codex 的 `full-access` 与 `read-only` 策略组合也会阻止批准，因为该模式拒绝团队协调工具所需的审批；选择 `auto`（Default Permissions）可启用原生审批。限制范围由对应 provider 的原生能力决定，权限请求仍在原生会话处理；批准后的策略选项不会随插件设置变化。

## 宿主兼容与安装

Agent Teams 需要 Paseo 0.15.0 fork `tlipoca9/paseo` 的 `personal` 分支提交 [26b5c1902](https://github.com/tlipoca9/paseo/commit/26b5c190286f97df3e4e26b9595c2d1afc591fa9)，其中包含执行控制和投递范围能力。发布版 Paseo 0.15.0 及其 `@getpaseo/plugin` SDK 尚不能满足要求。

manifest 中的 `>=0.15.0` 是版本下限。运行时还会协商 `agentExecutionControl`、`agentMessageReceipts`、`deliveryScopes` 和 `deliveryScopeRecovery`，分别提供精确执行停止、同伴消息回执、投递撤销和持久化恢复归属。缺少能力时，相关操作会返回更新宿主的错误。宿主扩展保留普通消息和未使用这些能力的插件原有行为，继续使用 Paseo 现有 providers。真实 provider 验收使用 Codex，能力差异通过可控 provider 测试覆盖。

本地开发时，将 `PASEO_FORK` 设置为新 checkout 的目录，`TEAM_PLUGIN` 设置为插件目录。克隆并构建 fork，使三个 SDK 包提供匹配的类型声明。最后一条安装命令只替换 `node_modules` 中的开发依赖，保留插件 manifest 和锁文件；使用相同的 zod 实例可避免链接包之间的 schema 类型冲突。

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

再次运行 `npm ci` 会恢复发布版开发依赖，之后需重新安装本地 SDK。插件运行时由 Paseo 提供 SDK 模块，无需另外安装插件的 SDK 开发依赖。

安装检查使用独立 daemon home 和未占用端口。`PASEO_BIN` 指向已构建 fork 的 CLI；在 daemon 所在机器安装 [Codex CLI](https://learn.chatgpt.com/docs/codex/cli)，使用运行 daemon 的操作系统用户执行 `codex login`，参见 [Codex 认证](https://learn.chatgpt.com/docs/auth)。Paseo 沿用该 CLI 的认证；在 app 的**设置 → Providers → Codex → Refresh** 中检查可用性。

```sh
PASEO_BIN="$PASEO_FORK/packages/cli/bin/paseo"
TEAM_DAEMON_HOME=/absolute/path/to/isolated-paseo-home
"$PASEO_BIN" daemon config set pluginsEnabled true --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" daemon config set daemon.mcp.injectIntoAgents true --home "$TEAM_DAEMON_HOME"
PASEO_LISTEN=127.0.0.1:6769 PASEO_WEB_UI_ENABLED=true "$PASEO_BIN" daemon run --home "$TEAM_DAEMON_HOME"
```

在另一个 shell 中设置相同路径变量，再安装并检查插件：

```sh
"$PASEO_BIN" plugin install "$TEAM_PLUGIN" --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" plugin ls agent-teams --home "$TEAM_DAEMON_HOME"
"$PASEO_BIN" plugin logs agent-teams --home "$TEAM_DAEMON_HOME"
# 修改 "$TEAM_PLUGIN" 中的文件后：
"$PASEO_BIN" plugin reload agent-teams --home "$TEAM_DAEMON_HOME"
```

本地安装保存 `$TEAM_PLUGIN` 作为源码目录，reload 会重新读取该目录。打开 `http://127.0.0.1:6769`，使用随 fork 构建的浏览器 app。内置 app 会自动连接这个 daemon；其他部署方式见 [Paseo web UI](https://paseo.sh/docs/web-ui)。**设置 → 插件**中应显示 Agent Teams 已启用、客户端兼容。检查设置页、`/team` 命令、Command Center 入口、团队面板和成员会话导航。

在临时 workspace 中创建 Codex 会话，发送 `/team 说明这个项目`，再输入 `/team` 打开面板。检查成员和依赖，确认批准前成员尚未执行，再选择**批准并开始**。任务的“打开会话”会进入对应成员的原生聊天。服务端加载错误显示在插件日志中，已连接 app 独立检查客户端兼容性。`npm test` 执行完整公开工具／RPC 回归，包含计划变更、任务所有权、Stop、恢复、自动修复、当前文件证据及独立审查。

## 原生 worktree 中的任务

先通过 Paseo 原生 `create_workspace` 工具或 `paseo.workspaces.create` 创建 worktree 工作区，再在 `team_plan` 或 `team_extend` 中设置任务的 `workspaceId`。工作区必须在同一 daemon 上可用，并属于负责人的 Git 仓库。显式绑定工作区的任务每次执行尝试都会创建新的原生成员会话；未绑定的普通任务保留共享工作区和复用会话的行为。审查、修复和验证任务默认继承 `reviewedTaskId` 或 `sourceTaskId` 对应任务的工作区，也可显式指定。

执行尝试保存原生工作区 ID 和工作目录。消息、引导、Stop、重分配和恢复都按执行尝试的会话身份处理。恢复会在原 worktree 创建新会话，并保留已有文件；旧尝试保留在历史中，不能提交替代它的新尝试的结果。负责人只能接管自己工作区中的任务。

实现流程应先建立集成分支，再为每张 ticket 创建原生 worktree。负责人按依赖调度任务并填写工作区 ID；同一角色可承担后续任务，每次使用新会话。分支合并作为独立的 `work` 任务，完成后再运行 `integration` 质量门禁。证据采集读取任务所在 checkout，审查必须对应目标内容，集成门禁对照实际合并后的文件检查证据。Stop 和团队归档保留会话、worktree、分支及未提交修改；负责人检查合并和工作区状态后，通过原生能力清理。
