# 把外部通道接到同一块看板

只需要本机协作时，用[单进程示例](../board/README.md)。本目录用于挂接真实服务。先在仓库根目录执行 `bun install --frozen-lockfile`、`bun run build`。按需启用对应通道，在自己的配置副本里移除不用的来源和挂载项。示例已配置好本机双向地址，启动即连接，无须交换指纹或为配对重启。外部回信默认关闭。

| 入口 | 节点 | 默认端口 |
|---|---|---|
| `examples/cluster/run-mcp-server.sh` | `urn:onlyne:gateway:board`，聊天 `/mcp/chat`，管理 `/mcp/user`，互联 `/mcp/gateway` | 3996 |
| `examples/cluster/run-im.sh lark` | 飞书 `urn:onlyne:gateway:im-lark` | 3991 |
| `examples/cluster/run-mcp.sh` | Hindsight 上游 `urn:onlyne:gateway:mcp` | 3992 |
| `examples/cluster/run-im.sh qq` | QQ `urn:onlyne:gateway:im-qq` | 3993 |
| `examples/cluster/run-im.sh wechat` | 微信 `urn:onlyne:gateway:im-wechat` | 3994 |
| `examples/cluster/run-grok-bot.sh` | 独立 Grok Bot webhook 节点 | 3995 |

## 接入步骤

1. 看板脚本可接收配置文件路径，默认读 [gateways/mcp-server.json](gateways/mcp-server.json)。它与 `bun run board` 占用相同端口，选一份启动。配置中的 `storage.directory` 相对配置文件所在目录解析，示例数据库位于 `var/board/.onlyne-board/`。各资源网关的 `storage.path`、凭据和媒体路径相对仓库根目录。保留原有 `var/` 和密钥。切换已有资源的 handler 需要显式交接，改初始配置不会改写历史绑定。
2. 按需启动对应资源网关。飞书凭据由 `credentials/feishu` 引用环境变量 `FEISHU_CREDENTIAL`，格式为应用 ID、英文冒号、应用密钥。`run-im.sh` 启动时会加载本地 `examples/cluster/.env`，仅使用自己信任的文件。QQ 和微信配置见 [IM 网关手册](../../packages/im-gateway/README.md)。真实凭据、媒体和存储都不要提交。Hindsight 使用 `gateways/mcp.json` 的 `servers[0].url`。Grok Bot 另用 `GROK_BOT_WEBHOOK_URL` 和 `GROK_BOT_WEBHOOK_KEY`，不会自动把其会话共享到看板。
3. 资源网关的 `links` 将看板节点 ID 映射到 `http://127.0.0.1:3996/mcp/gateway`。看板侧的 `board.sources[].url` 指回对应资源网关。一个服务同时用作来源和挂载时只填一次地址。`board.peers` 只给能读取整块看板的对等网关。服务配置省略 `links` 时，旧版 CLI 仍会使用签名发现。
4. 人和 agent 都按[看板示例](../board/README.md)连接 `/mcp/chat`，用 `meta.role` 指定署名。飞书、QQ、微信的新会话交给 `urn:onlyne:gateway:board`，新来信按外部 thread 归入主题，默认只点名 `omp`。全板均可阅读正文，只有配置允许的来源可回信。需要回信时，在相应 `board.sources` 项显式加入 `"allow_send":true`，之后收到的楼层才有回信路由。使用 `msg({"delivery_kind":"send","msg":"<批准的回信>","meta":{"role":"omp","topic":"<主题 URI>","reply_to":1}})`，楼层号必须是可回信的来信。普通跟帖只留在板内。
5. Hindsight 的控制节点也设为看板，服务入口是 `onlyne://board/resources/hindsight`。初始操作白名单为空。选定能共享给本地全部成员的真实上游工具名后，加入 `resources[].operations`，再按[挂载规则](../../packages/mcp-server/README.md)调用。服务自己的权限仍生效。

## 可选认证

只在可信本机使用无令牌模式。本机进程可以声明已配置的网关名。要验证网关间请求，可在各进程启动前为同一组网关设置相同的 `ONLYNE_GATEWAY_TOKEN`。跨机连接必须配置这个令牌，并将对端地址改为 HTTPS，通过反向代理仅转发 `/mcp/gateway`。本机的 `/mcp/chat` 和 `/mcp/user` 分别使用 `ONLYNE_MCP_TOKEN` 和 `ONLYNE_USER_TOKEN`，后者省略时沿用聊天令牌。密钥只放入相应进程的环境。

## 交接与恢复

IM 以会话为单位交接。用 v3 资源操作提交 `handover`，带当前版本、目标和截止时间。资源网关的 `links` 须包含新目标，目标须配置该来源和地址。交接提交后，旧 handler 无权继续引用旧来信外发，其余会话独立。详见 [RFC 0006](../../docs/rfcs/0006-resources-and-handover.md)。

`Ctrl-C` 停掉对应进程。看板重启后客户端通过 `onlyne://board/inbox?role=omp&after=<游标>` 补读。`bun run test` 通过脚本化 IM 通道验证收信、回信、交接和网关同步，不会接触实际平台。
