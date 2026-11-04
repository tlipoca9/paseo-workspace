# Paseo Conversation Share

将 Paseo 会话保存为独立的只读分享链接。服务端使用 Go 和 SQLite，阅读页内嵌在二进制中。

## 启动

使用匹配服务器架构的发布包并解压；包内程序名为 `paseo-conversation-share`。
持有源码时，可按下文「构建与验证」执行 `make release` 生成发布包。

```sh
./paseo-conversation-share serve \
  --listen :8080 \
  --data-dir ./data \
  --public-url https://share.example.com
```

将示例域名替换为同事实际访问的地址。`--public-url` 只接受 HTTP(S) 根地址，不支持路径前缀。
HTTPS 由反向代理提供，并转发到服务的监听端口；直接访问时也可以填写 `http://服务器地址:8080`。
该命令在前台运行，可交给 systemd 等进程管理器托管。

首次启动会创建 `data/shares.db` 和权限为 `0600` 的 `data/token`。在另一终端读取管理 Token：

```sh
./paseo-conversation-share token --data-dir ./data
```

将服务地址和 Token 填入 Paseo 插件设置并测试连接。
也可以设置 `PASEO_CONVERSATION_SHARE_TOKEN` 环境变量覆盖文件中的 Token；至少 24 个字符，不含空白。
所有使用该 Token 的插件共用管理权限，可以列出和删除该服务上的分享。

## 分享保留规则

- 每次发布生成独立链接，快照内容保持不变。
- 持链接即可只读访问对应快照，无需管理 Token。
- 管理 Token 长期有效。替换 Token 后，已有分享链接仍可使用。
- 默认连续 7 天无人访问就移除。首次计时从创建开始，成功请求阅读页 `GET /s/{id}` 会更新最后访问时间。
- 管理列表、连接测试、静态资源和 `HEAD` 请求不更新访问时间。聊天软件的链接预览若请求阅读页，会计为一次访问。
- 达到闲置时长立即拒绝访问，数据库记录由启动清理或每分钟的后台任务删除；已移除的链接无法恢复。
- 可用 `--idle-retention 168h` 调整闲置时长，最小为 `1s`。

停止服务后备份整个数据目录。升级时替换二进制并使用原数据目录启动。使用本机磁盘，按单实例部署。

## 构建与验证

源码构建需要 Go 1.26 或更新版本。在此目录执行：

```sh
make test
make build
make release
```

`make build` 输出 `dist/paseo-conversation-share`；`make release` 生成 Linux amd64、Linux arm64 和 macOS arm64 的二进制及压缩包。
可用 `DIST=/其他目录 VERSION=0.1.0` 指定输出目录和版本。发布程序不需要 Go、Node.js 或外部数据库运行时。

## HTTP 接口

管理接口使用 `Authorization: Bearer <Token>`。JSON 快照最多 32 MiB、10000 条记录；结构见 `internal/share/model.go`。
创建接口支持 `Content-Encoding: gzip`，压缩请求和解压后的 JSON 均限制为 32 MiB。读取请求体的时限为 5 分钟；反向代理的上传时限需至少覆盖这个时长。
记录中的图片以 Base64 保存在同一个 SQLite 快照中，支持 PNG、JPEG、GIF 和 WebP，每张最多 8 MiB。页面通过 `GET /s/{id}/images/{entry}/{image}` 加载图片，两个索引均从 0 开始；图片与分享一起删除，读取图片不刷新闲置计时。

| 方法与路径 | 行为 |
|---|---|
| `GET /healthz` | 健康检查 |
| `GET /api/v1/status` | 认证检查、API 版本和闲置时长 |
| `POST /api/v1/shares` | 创建快照，返回链接 |
| `PUT /api/v1/shares/{id}` | 使用客户端生成的随机编号创建快照；相同编号、相同内容重试返回原链接，不同内容返回 409 |
| `PUT /api/v1/uploads/{id}` | 用压缩数据的 `size`、`sha256` 创建或恢复上传，返回 `chunkSize`、`received` 分块索引和可选的已完成 `result` |
| `PUT /api/v1/uploads/{id}/chunks/{index}` | 保存 1 MiB 分块，末块可较小；`X-Content-SHA256` 必须匹配请求体，重复发送相同内容返回 204 |
| `POST /api/v1/uploads/{id}/complete` | 检查所有分块、完整 SHA-256、gzip 解压和快照结构，通过后原子保存分享并释放分块 |
| `GET /api/v1/shares?offset=0` | 每页最多 50 条，返回 `nextOffset` |
| `DELETE /api/v1/shares/{id}` | 删除一条分享，重复删除仍返回 204 |
| `GET /s/{id}` | 阅读快照并更新最后访问时间 |

`PUT` 的编号为 32 个随机字节的无填充 Base64URL 编码，共 43 个字符。每次新分享使用新编号；上传重试保留编号，且不刷新已有分享的闲置计时。

分块和接收进度保存在 SQLite 中，服务重启后仍可恢复。完整上传最多 32 MiB，服务最多保留 8 个未完成上传；达到上限返回 429。未完成上传连续 24 小时无上传活动时会被清理，该规则不影响已发布链接的 7 天闲置保留规则。完成响应丢失时，可重复完成请求取回原链接。

会话中的文字、Markdown 和代码块会渲染为页面，工具输入和输出以可折叠文本展示。
原始 HTML 不执行，页面不加载外部图片；复制按钮需要 HTTPS 或 localhost。
