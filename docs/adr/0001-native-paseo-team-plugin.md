# 以 Paseo 原生能力实现团队协作插件

团队协作功能采用 Paseo 插件方案，产品工作流与默认行为沿用 [dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams)。插件按 Paseo 的模型设计，保留现有 providers，优先复用原生 agent 会话、workspace、worktree、消息、权限和插件扩展接口。维护成本的约束是尽量减少对 Paseo 主仓源码的修改；确有能力缺口时补充通用插件接口，团队业务逻辑由插件维护。

行为基线采用 [dsh-agent-teams 0.1.28 的正常产品流程](https://github.com/NanmiCoder/dsh-agent-teams/tree/3331b903f0e954d59ac69be1a75fd4fd7e1de20e)：

- 当前 agent 担任团队负责人，先提出成员和任务计划，用户批准后执行；成员在有任务或消息时才启动。
- 成员默认共享负责人的 workspace，复用各自会话。任务可显式绑定同一 Git 仓库的原生 worktree workspace，此时每次执行尝试创建新会话；审查和修复默认继承目标任务的工作区，证据按实际 checkout 采集，集成门禁校验合并后的内容。worktree 的创建、合并与清理由负责人使用 Paseo 原生能力和 Git 完成；任务依赖全部完成后才可领取，成员结束一次回复不代表任务完成。
- 任务重分配先撤销旧执行尝试并停止旧成员工作，再启动接手任务；停止失败时保持交接未完成。
- Stop 停止团队并取消未终结任务，保留团队和会话历史；Resume 恢复调度，已取消任务需要显式重分配。
- 恢复由团队活动或状态查询触发，沿用正常入口的负责人可用性要求。

队友消息的接收时机按 Paseo 原生 provider 能力适配，见 [按 provider 能力投递队友消息](0002-provider-native-team-messages.md)。

团队 Stop 和任务重分配的停止保障见 [团队停止先撤销投递，再确认执行停止](0003-team-stop-and-handoff.md)。
