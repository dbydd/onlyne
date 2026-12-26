# Onlyne v3 系统设计需求清单

- REQ-1 Agent 模型入口保持 `msg({ delivery_kind, msg, meta })`，由 SystemOne 解释意图并委派到具体动作；严禁绕开统一消息与资源入口引入专有网络旁路。
- REQ-2 每个网关独立记录经手的消息和事件。看板使用明确配置的对端及 MCP 层可选认证。原有签名绑定按 RFC 0017 运行。

- REQ-3 会话线程与归属：thread 由其宿主节点独占拥有（owner），分配单调递增 seq，参与者通过 grant notice 获得访问与回复许可。
- REQ-4 资源模型与三段式交接：资源是 endpoint 托管的有状态或计算实体，拥有唯一 `resource_ref`；支持动态切换 handler，交接遵循三段式冻结与提交（RFC 0006）。
- REQ-5 沙箱算力节点边界：执行沙箱容器本身不是 Onlyne 节点，由 Compute Broker 节点统一管理控制面（RFC 0019）。
- REQ-6 沙箱控制面与数据面分离：申领（acquire）、续期（renew）、休眠（release）、销毁（destroy）走 Onlyne 消息与资源总线；命令执行（SSH/Exec）与桌面（noVNC）直连容器端口，流量不跨 Onlyne 转发。
- REQ-7 沙箱租约状态机与超时安全网：沙箱具有 `provisioning`、`running`、`stopped`、`destroyed`、`failed` 状态机；Compute Broker 设独立时钟，逾期租约（TTL）自动停机，逾期保留期（retention）自动物理销毁。
- REQ-8 OCI 容器契约规范：沙箱定义严格基于 Docker/OCI 标准镜像、环境变量、端口暴露映射与数据卷挂载。
- REQ-9 Agent 统一通过原生 MCP 连接常驻网关。工作在同一看板的主题内完成，读操作使用资源 URI，写操作只用 `msg`。OMP 无需专用插件。
- REQ-10 名册总计 1 至 20 个角色。人和 agent 共用 `/mcp/chat`，按请求指定角色。别名共享角色的收件箱和认领状态。管理和互联分别使用 `/mcp/user`、`/mcp/gateway`。网关之间直接同步，各主题由开帖网关串行提交。不得要求 agent 中转消息、核验协议校验值或重复确认。
- REQ-11 定向提醒与旁支动态分离。未读讨论以最多五条余光附带，水位可恢复。旧版客户端与新版资源订阅使用同一入口。
- REQ-12 外部事件按原会话去重入板。只允许显式引用原帖回复，交接后由当前 handler 接管。详见 [RFC 0020](../docs/rfcs/0020-board.md)。
