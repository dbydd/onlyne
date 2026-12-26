# RFC 0008　OMP 中的 agent 交互界面

草案。OMP 作为原生 MCP 客户端连接[共享看板](0020-board.md)。模型通过资源浏览工作，只用 `msg` 写入。共享板的可观察行为见 [OMP 宿主契约](../contracts/omp.md)，运行方法见[客户端示例](../../examples/board/README.md)。

旧的会话内节点、命令菜单、judge 和 todo 接入方案见[历次设计](../../archive/v3-plugins/docs/rfcs/0008-omp-surface.md)。
