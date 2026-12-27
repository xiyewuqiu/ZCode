# CLI 参数解析与 Terminal Attachment

本模块登记 CLI 的两个适配边界：既有 `arguments.ts` 参数解析，以及稳定外部 API 的
`terminal-attachment/client.ts`（控制器文件也只归入本模块）。契约目录只描述公开接口，不创建
另一套解析器或会话执行器；terminal adapter 不依赖 Bootstrap/session-execution 内部实现。

- `parseGlobalArgs` 严格解析全局选项，未知选项仍报错；模式值的业务校验继续由调用方负责。
- `extractDisallowedToolsArgs` 提取并规范化工具禁用规则，返回剩余参数，不修改调用方数组。
- `isProtocolServerInvocation` 只判断协议服务入口，不启动进程，也不修改配置。
- `connectTerminal` 只从启动环境取得 bearer 和回环服务端点，固定 hello 能力协商，按 workspace
  目标读取会话/事件，并将写入递交给稳定外部 API；它不持有第二套 session、queue 或 journal。
- `list` 只发现独立任务；`read` 按协商结果绑定或读取投影。已有会话的 `send` 接受读回的会话摘要，
  按共享种类判定 Agent 子会话只读；仅未选择会话且协商了创建能力时允许提交首条输入。
- 每个观察者独占恢复水位、读游标与近期事件标识。`sessions/resume` 返回不透明 `eventEpoch` 时，
  同一代观察者的每次 `events/read` 都连同 `afterSeq` 原样回传，换会话重新绑定；无代际的旧端
  不推断跨实例连续性。`events` 核对目标、顺序、重复和冲突，首次绑定补至快照水位才发布。
  服务报告缺口、恢复失败或回执不明时关闭当前连接写入口，不换本地执行器。
- `terminalInvocationError` 在本地准备与命令分派前拒绝冲突。`--service --list-sessions` 仅握手协商 `sessions.read`，复用 `list`；`tui` 不接受一次性输入。无发现信息时才允许普通 TUI / 恢复走独立模式，裸一次性调用和显式独立选择不变。
- 只读 attach 不发送写命令；写入必须保留原 commandId/inputId。HTTP 在途过期（有请求 ID）不能当作派发前拒绝；回执、查询与发现结果不得修剪错误的会话 ID 后继续。网络中断或匹配不到回执统一报告 unknown outcome，不能从草稿重建或自动重试；服务端拒绝则保留明确 admission denial。
- `断线封写 → 显式 /reconnect → 新 hello → 原 workspace/会话重新绑定并补齐新快照 → 单路追读`。旧观察者先撤销；不复用旧游标、不再选最近、不创建、不重投。原只读、拒写或结果未知不升级；重连失败、已切换失败或恢复能力降级仍封写。

策略精确覆盖 `arguments.ts`、本契约目录、契约示例和 `terminal-attachment` 的两个精确源文件；
CLI 其他入口仍保持原有归属。
