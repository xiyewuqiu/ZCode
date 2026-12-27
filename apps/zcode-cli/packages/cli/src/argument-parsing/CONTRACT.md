# CLI 参数、进程命令与 Terminal Attachment

`run.ts` 负责选路，`arguments.ts` 是唯一的全局解析器。`cli-types.ts` 组合运行时、命令依赖和会话类型；`commands/index.ts` 聚合普通 CLI 命令与工作区命令 discovery，分组内部实现共用 `RunDependencies` 的可注入 Bootstrap loader。
`workflow-plan/index.ts` 是计划命令、计划类型和存储能力的唯一对外入口，`FilePlanStore` 仍是计划唯一写入者。
`terminal-attachment/client.ts` 对接稳定外部 API，不依赖 Bootstrap/session-execution 内部实现。

```text
argv → 私有入口 / hooks 专用解析，或全局解析 → 帮助 / 选路 → 挂接服务或独立命令
独立模式 → plan run → runPrompt(/workflow) → 既有运行时 → 计划命令独占结果输出
命令中心注册项 + workflow mode → TUI 内置候选、/help 和中英文 --help 的 slash 列表
```

- 全局帮助只展示公开的进程命令、参数和当前独立 TUI 的内置 slash 命令；不加载工作区、发现服务、创建会话或列举用户命令。TUI 和 `/help` 继续按原来源追加自定义命令。
- `commands/custom.ts`、`commands/skills.ts` 与 `commands/discovery.ts` 都优先消费 `CommandDependencies.loadBootstrapModule` 和专用注入函数；缺省时才惰性加载 `@zcode/bootstrap`，不能让 discovery 绕过命令依赖的注入边界。
- `help` 作为首个位置参数与 `--help` 共用提前返回点。两者都读取语言和工作流模式，不做执行入口的模式作用域检查，不解析工作目录，也不准备 Provider。`--cwd help` 和 `--prompt help` 中的值不是位置命令。
- 进程准备与命令分派按全局解析后的位置参数识别 `plan run`。只有此计划操作复用独立 prompt 的 Provider 环境；全局选项在前或穿插其间不影响识别。`plan show run`、`plan validate`、其他计划操作和 `plan run --help` 均不读取 Provider 资源。
- 中英文 `--help` 的 slash 名称、顺序与用法必须与相同模式的 TUI 内置候选一致。别名只参与解析与命令详情，不单列；缺省不列 `/workflow`，开启后列出，`/dwf` 仍可见。`plan` 是进程子命令，不注册 `/plan`。

- `parseGlobalArgs` 严格解析全局选项，未知选项仍报错；模式值的业务校验继续由调用方负责。
- `extractDisallowedToolsArgs` 提取并规范化工具禁用规则，返回剩余参数，不修改调用方数组。
- `isProtocolServerInvocation` 只判断协议服务入口，不启动进程，也不修改配置。
- `connectTerminal` 只从启动环境取得 bearer 和回环服务端点，固定 hello 能力协商，按 workspace
  目标读取会话/事件，并将写入递交给稳定外部 API；它不持有第二套 session、queue 或 journal。
- hello 使用共享 `minProtocolVersion` 至 `protocolVersion` 区间；拒绝越界 ACK 和 v1 声明 `sessions.write` 的矛盾握手。仅 v2 且同时协商创建和输入能力才能创建并提交首条输入；原会话输入只认本连接 `input.write`。不提供 stop，不从 turn 推导执行 ID。
- `list` 只发现独立任务；`read` 按协商结果绑定或读取投影。已有会话的 `send` 接受读回的会话摘要，
  按共享种类判定 Agent 子会话只读；仅未选择会话且协商了创建能力时允许提交首条输入。
- 每个观察者独占恢复水位、读游标与近期事件标识。`sessions/resume` 返回不透明 `eventEpoch` 时，
  同一代观察者的每次 `events/read` 都连同 `afterSeq` 原样回传，换会话重新绑定；无代际的旧端
  不推断跨实例连续性。`events` 核对目标、顺序、重复和冲突，首次绑定补至快照水位才发布。
  服务报告缺口、恢复失败或回执不明时关闭当前连接写入口，不换本地执行器。
- `terminalInvocationError` 在本地准备与命令分派前拒绝冲突。`--service --list-sessions` 仅握手协商 `sessions.read`，复用 `list`；`tui` 不接受一次性输入。无发现信息时才允许普通 TUI / 恢复走独立模式，裸一次性调用和显式独立选择不变。
- 只读 attach 不发送写命令；写入必须保留原 commandId/inputId。HTTP 在途过期（有请求 ID）不能当作派发前拒绝；服务模式的 `attach`、`--resume` 参数与绑定读取、回执、查询和发现结果都按原会话 ID 校验，不修剪后改投。网络中断或匹配不到回执统一报告 unknown outcome，不能从草稿重建或自动重试；服务端拒绝则保留明确 admission denial。
- `断线封写 → 显式 /reconnect → 新 hello → 原 workspace/会话重新绑定并补齐新快照 → 单路追读`。旧观察者先撤销；不复用旧游标、不再选最近、不创建、不重投。原只读、拒写或结果未知不升级；重连失败、已切换失败或恢复能力降级仍封写。

模块还覆盖 `sea-keyring-runtime.ts` 的 CLI 启动准备。`help.ts` 和 `tui-command.ts` 都通过 `command-center/slash-commands.ts` 的同一可见注册表生成 slash 列表；`workflowMode` 只负责过滤 `/workflow`，不改变 `parseSlashCommand` 的内置命令识别。`run.ts` 与 TUI 入口是路由/组合消费者，不因此扩大 `cli-arguments` 的模块边界。终端控制器只在选中挂接路由后动态加载；计划和命令分组内部实现不作为跨模块入口。
