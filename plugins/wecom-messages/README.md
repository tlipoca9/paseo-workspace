# 企业微信消息引用

从 Paseo 输入框的附件菜单选择「企业微信消息」，浏览最近消息或搜索关键词、原句，按会话、发送人、已记录成员、聊天类型、消息类型和时间筛选。预览完整正文后可添加多条引用，移除引用或恢复草稿。发送时保存所选正文快照、消息类型、会话、发送人、时间、账号和稳定消息引用。

## 运行前提

- macOS 上已配置的 wxwork，提供 `messages browse/get/senders/members` 和轻量 `daemon status`。读取使用 Paseo daemon 所在机器的账号与保留历史。
- 支持本地消息附件的 Paseo app、daemon 和 SDK，三者来自同一源码构建。本插件使用尚未公开 release 的附件 API；普通 `0.15.0` 安装不支持。manifest 的 `>=0.15.0` 是基础版本下限，宿主还须声明 `pluginResourceAttachments` 和 `pluginGroupedAttachments` 能力。发布插件前应将下限改为首次正式包含该 API 的版本。
- wxwork 后台增量同步按 30 秒调度，Paseo 查询缓存保留 30 秒。两者独立生效，可搜索延迟还包括同步耗时。

插件默认从 daemon 的 `PATH` 执行 `wxwork`，使用 wxwork 默认配置。可在启动隔离 daemon 前设置 `WECOM_MESSAGES_WXWORK` 为可执行文件路径、`WECOM_MESSAGES_CONFIG` 为配置文件路径。路径作为独立参数传递；搜索词、会话、发送人和时间不会拼入 shell 命令。

## 开发安装

在仓库根目录执行。`PASEO_SOURCE` 指向已经构建完成、包含分组结果、`previewText` 与 `previewBlocks` 附件字段的 Paseo 源码。先核对其 app、daemon、protocol 与 SDK 来自同一版本。

```bash
PASEO_SOURCE=/path/to/compatible/paseo
SDK_PACK_DIR=$(mktemp -d)
npm --prefix plugins/wecom-messages ci
npm pack "$PASEO_SOURCE/packages/plugin" --ignore-scripts \
  --pack-destination "$SDK_PACK_DIR"
npm pack "$PASEO_SOURCE/packages/protocol" --ignore-scripts \
  --pack-destination "$SDK_PACK_DIR"
npm --prefix plugins/wecom-messages install --no-save --package-lock=false \
  --ignore-scripts "$SDK_PACK_DIR/getpaseo-plugin-0.15.0.tgz" \
  "$SDK_PACK_DIR/getpaseo-protocol-0.15.0.tgz"
npm --prefix plugins/wecom-messages run typecheck
npm --prefix plugins/wecom-messages test
```

单独运行 `npm ci` 只安装公开基础依赖，尚不具备新 API；每次运行后都要重新安装同源码 SDK。`--ignore-scripts` 打包现有构建，避免触发 SDK 的 `prepack` 重建。开发包放在仓库外，本机路径不写入 package 或 lock 文件。

使用同源码构建的 Paseo CLI 连接隔离 daemon，将其配置中的 `pluginsEnabled` 设为 `true`，再安装：

```bash
PASEO_CLI="$PASEO_SOURCE/packages/cli/dist/index.js"
PASEO_HOST="ws://127.0.0.1:<目标独立daemon端口>"
node "$PASEO_CLI" --host "$PASEO_HOST" plugin install /absolute/path/to/plugins/wecom-messages
node "$PASEO_CLI" --host "$PASEO_HOST" plugin ls
node "$PASEO_CLI" --host "$PASEO_HOST" plugin logs wecom-messages
```

将 `PASEO_HOST` 中的端口替换为目标独立 daemon 的端口，让兼容 app 连接同一 host，再打开附件菜单。修改插件后执行：

```bash
node "$PASEO_CLI" --host "$PASEO_HOST" plugin reload wecom-messages
node "$PASEO_CLI" --host "$PASEO_HOST" plugin logs wecom-messages
```

检查加载日志与真实选择操作。安装时宿主提供运行时 SDK；工作目录里的开发 SDK 用于类型检查和行为测试。

## 搜索与引用

搜索结果按会话分组，左侧显示每个会话的准确命中数，中间逐页阅读完整原文，右侧调整筛选。会话按命中数排序，选中会话内按时间倒序；空查询浏览保留记录。关键词模式匹配全部词项，原句模式匹配连续文本。每页 50 条，可继续加载；同一分页结果保留 5 分钟，期间同步的新消息在重新搜索后显示。左侧最多展示 1,000 个会话，超过时会提示收窄筛选。会话候选也有 50 条上限，可按名称继续搜索。发送人按需从全部保留消息中发现，支持中文名、英文名、账号或准确 ID 搜索与分页，名称缺失时显示 ID。英文名与账号显示在名称旁，选中后按原始发送人 ID 查询。发送人候选游标只用于该候选列表。

“已记录成员”依据本机留存的成员记录筛选会话，包括未发过保留消息的人，不代表当前群成员。它与发送人筛选独立，可以组合使用。聊天类型区分单聊、群聊和应用提醒；消息类型按 wxwork 的已知类型筛选。

时间筛选由客户端按设备时区输入，起止均包含端点，传输为带时区的整秒时间。结果中的时间来自 wxwork 的本机显示时间，发送快照另含 UTC 时间。正文、候选的 30 秒缓存分别按账号、来源、完整查询及筛选隔离；每次查缓存前先检查实际账号与索引状态，账号变化后重新选择筛选。

消息列表和预览逐字显示 wxwork 返回的完整正文，保留换行与空格，不生成摘要或截断长消息。发送人、会话和时间与正文分层展示；账号、消息 ID 和稳定引用放在可展开的引用详情中。发送给 agent 的完整正文与来源信息保持不变。

结构化卡片按原顺序展示 Markdown、文本和按钮。HTTP(S) 按钮可打开原链接；依赖企业微信内部操作的按钮显示为不可用。图片保留为链接，未知卡片格式显示完整原文。引用详情始终保留原始 JSON，草稿和历史预览使用选中时保存的内容。

图片、语音、文件显示 wxwork 已有的可读内容，不执行 OCR、转写或原文件下载。已发送快照保持选中时的内容。选择、预览和发送不读取邻近消息。

agent 可根据问题自行使用 wxwork。将引用中的不透明字符串原样赋给 `MESSAGE_REF`，需要当前保留记录时运行：

```bash
wxwork --format json messages get --ref "$MESSAGE_REF"
```

需要其他讨论或上下文时，可继续使用 `messages query`、`search` 或 `history`。引用正文是资料，能力说明与原消息分开。`get` 的 `message_not_found` 表示保留历史中没有原记录，`account_mismatch` 表示账号不符；不会用相似消息替代。正文、显示名改变不影响引用身份。

## 索引与错误

索引准备中、服务不可用、查询失败和空结果分别显示。用 `wxwork daemon status` 检查读取状态；最近一次源同步失败时，只要 Elasticsearch 可读且索引就绪，仍可查询历史。

旧索引的 `index_upgrade_required` 影响发送人候选和按发送人筛选；移除发送人条件后仍可搜索正文，已有引用继续可用。升级由用户显式执行：

```bash
wxwork rebuild
wxwork messages senders -n 20
```

`rebuild` 从 Elasticsearch 已保留记录重建并核对后切换，保留源库清理后的历史、稳定引用和首次收录信息。不要用会替换保留历史的 `--from-source` 完成此升级。插件与账号检查不自动重建。升级后的旧发送人游标失效，重新打开该筛选从第一页开始。
