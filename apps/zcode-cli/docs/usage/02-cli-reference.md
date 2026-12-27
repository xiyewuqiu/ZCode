# 02 · 命令行参考

## 常用入口

```sh
zcode
zcode --prompt "任务说明" --cwd /absolute/path/to/project --mode yolo --json
zcode doctor --json
zcode skills list --json
zcode commands list --json
zcode plugins list --json
zcode hooks trust status --workspace /absolute/path/to/project --json
```

无参数进入 TUI。`--prompt`/`-p` 必须带非空文本；不要把 `-p` 当作无需值的开关，也不要用裸位置参数替代 prompt。`app-server` 是协议服务入口，不是批量任务的普通问答命令。

### 查看帮助

- `zcode --help` 或 `zcode help` 查看进程命令和参数；`--locale zh-CN`、`--locale en-US` 切换语言。两种帮助入口都先于工作目录检查和 Provider 准备返回，`zcode --locale zh-CN help --workflow-mode onDemand` 与同参数的 `--help` 显示相同内容。
- `zcode commands inspect <name>`、`zcode skills inspect <name>` 可查看具体条目，`zcode hooks trust --help` 查看工作区信任操作。
- `Slash Commands` 列出独立 TUI 当前模式下的内置候选，不扫描项目。TUI 的 `/help` 和 `zcode -p "/help"` 还会列出已发现的自定义命令。`/help <command>` 可查用法和别名，别名不单列。
- 默认关闭动态工作流，`/dwf` 仍可查看和取消已有运行。用 `zcode --workflow-mode onDemand --help` 查看启用后的 `/workflow`。`zcode plan` 管理[工作区共享计划](../../../../docs/specs/dynamic-workflow-plan.md)，不是 `/plan`；切换独立 TUI 权限模式用 `/mode plan`。
- `zcode --enhance "草稿"` 只输出增强结果。独立 TUI 中的 `/enhance <草稿>` 或 Ctrl+P 将结果放回编辑框，不自动提交。

## 接入已运行的执行服务

```sh
zcode attach sess_example --read-only
zcode --service --list-sessions --json
zcode --resume sess_example
zcode --service --continue -p "接着上次的任务" --json
zcode --standalone -p "在本进程中执行并等待结果"
```

- 在启动终端的环境配置已有 External API 的 `ZCODE_EXTERNAL_API_TOKEN`，以及可选的 `ZCODE_EXTERNAL_API_HOST`（默认 `127.0.0.1`，仅回环）和 `ZCODE_EXTERNAL_API_PORT`（默认 `3031`）。不从项目 `.env` 发现服务，不接受命令行 token，不扫描端口，也不启动服务。远端须经可信回环入口传入成对的 `--workspace-identity` 和 `--remote-session-id`；`--cwd` 可指定实际远端 worktree，不在本机查找同名目录。
- 无参数、`tui`、`--resume` 和 `--continue` 在发现服务配置后使用服务；配置缺失时保留原独立模式。`attach <sessionId>` 或 `--service` 强制接入，`--standalone` 强制独立；显式接入、远端或只读请求绝不转为独立执行。配置不完整、认证失败、协议不兼容或连接中断均报错，不回退重发。裸 `-p` 与 `--target` 仍独立执行；`-p` 配合恢复参数时遵循恢复路由。`--enhance` 独立运行，只把终稿写入 stdout，索引等降级原因进入 stderr。
- 挂接 TUI 展示服务会话状态、待审批数和近期已落盘的问答；`/resume` 列出服务会话，`/resume <id>` 切换，`/continue` 选择最近的独立任务。分叉与工作流父任务可独立恢复，不把子代理、辅助对话当成最近任务。未指定会话时，首次提交才创建；缺少创建能力时先展示服务选择器。退出只断开本观察者，不停止任务。`--read-only` 只能观察已有会话；服务未授予输入能力或指定的是 Agent 驱动的子会话时也只读。在原授权端处理审批。当前接入只支持文本，不接受本地 `--attach <path>` 附件、切换模式、目标或本地工具启动参数；`attach` 子命令不是 `--attach`。
- 恢复请求不能混入其他子命令。终端在同一连接协商 `sessions.resume`，按快照水位补读最近的事件；服务返回 `eventEpoch` 时，终端在后续每页读取时带回同一代际标识，不能跨实例续读或重发历史。旧服务只有 `sessions/read` 时会标明只取得已有投影。已协商恢复失败、事件缺口或身份冲突时停止该连接，重新挂接核对，不另建会话。独立 TUI 的 `--resume` / `--continue` 从原 App 恢复并读取历史，不把恢复命令提交给模型。
- 服务模式 `-p` **只返回准入回执，不等于任务完成**，`--json` / `--output-format json` 含 `sessionId`、`commandId` 和 `status`；需要最终回答请挂接观察，或事先选择独立一次性模式。结果未知时记录命令标识、到原服务核对，勿把失败退出当成未执行；不支持 `stream-json`。
- 终端在 `/v1/hello` 声明协议区间 `[1, 2]`，只接受区间内的协商版本。v1 可列举、观察及按 `input.write` 向已有会话提交，不能创建；v2 创建并提交首条输入必须同时授予 `sessions.write` 和 `input.write`。缺能力时不发该写请求，非交互报错退出。终端不发 `sessions/stop`，退出、取消等待和重连都不停止任务；v2 的停止操作需要原执行 ID，不能拿 turn ID 代替。
- `--service --list-sessions` 是非交互发现入口，只协商 `sessions.read`，输出服务返回的最近一页中的独立任务（`--json` 为 `{ "sessions": [...] }`），不启动 TUI、不恢复也不创建会话。它不能混用子命令、恢复或提交参数。`tui` 与 `-p` / `--target` 是不同入口，不能混用。裸一次性输入不变。
- 已挂接 TUI 断线或出现事件缺口后，手动 `/reconnect` 仅重连最后成功绑定的会话；不重选最近任务，不重发任何输入。切换失败、未绑定或有请求在途时不可重连。原只读、已被拒写、写入结果未知时，新连接仍只读；结果未知保留原命令号供核对。新连接必须重新协商，不能把已使用的恢复能力或代际校验静默降级。

### 中央挂接与写入边界

```text
启动环境 + 唯一命令 → 固定执行入口（独立命令不接入服务）
  → hello：仅使用本连接授予的能力，绑定工作区、远端连接和会话
  → resume 快照 → 按同一 eventEpoch + afterSeq 补至水位 → 首屏 → 单路追读
  → 显式文本 → create(firstInput) 或 input/send → owner/lease → CommandInbox → 准入回执
                                                        └ 回执不明：原连接、原键只查一次
  → 断线封写 → 用户 /reconnect → 原端点重新 hello → 原工作区、原会话全新快照与游标 → 替换显示
```

- `attach`、`--service`、远端与只读选择不能和 `--standalone` 混用。`tui` 不接受多余位置参数；不能把 `-p`、`--target` 或恢复选项塞进其他子命令绕过路由。`--stdio`、`--prepare-storage` 仅用于协议服务。重复指定目标、远端身份或 prompt 会报错，不按最后一个值悄悄改投。
- 挂接首屏最多保留近期 200 行。切换先撤销旧观察；翻页和实时追读共用本次绑定的游标，刷新投影不换代。仅接受同会话的有序事件；相同序号与标识只展示一次。带代际时跳号、跨页冲突、补不到快照水位或切换中断都停止写入。`/continue` 不接受参数，指定会话用 `/resume <id>`。
- `rejected`、`stale`、`noop` 和可确认的服务入口拒绝不当成成功，也不重投；`failed` 不能证明没有副作用。回执不明时仅接受原请求对应的确定受理记录，否则报告 `outcome unknown` 与原命令标识。即使查询确认受理，也需重新挂接才能继续写。服务报错不回显请求正文、凭据或原始诊断。
- 独立 TUI 启动时，订阅、元数据和首次输入必须等同一次恢复及历史读取。失败不另选最近会话、不新建、不提交。验收以 CLI 用例覆盖入口互斥、首屏补页和换代、断线封写、拒绝与未知结果、独立恢复并发为准。
- `input.write` 表示能请求准入，不是持有会话写权。只能向本次连接已绑定的当前会话发送；收到与请求 ID 匹配的 HTTP 403 `fault.sessionResident.readonly` 后，本次终端只读，保留观察与会话选择，不查账、不重发、不借其他连接写入。非交互返回 `1`。无关联的错误不能据此推断未提交。
- 终端退出先撤销本地写入口，再取消观察和未决 HTTP 等待。迟到的回调不再发布；请求已发但未确认时只报告原命令号。HTTP v1 没有主动注销握手的接口，服务端连接写权由服务端在注销或到期、在途操作结算后回收，退出终端不代表立即可由另一个连接接管。
- `-p` 不能把 `/resume` 或 `/continue` 当模型输入；用 `--resume <id>` 或 `--continue` 加正文。独立模式用 `zcode --standalone --resume sess_example -p "/fork latest"` 在既有父会话上分叉；不指定父会话不新建空壳。挂接模式可恢复已存在的分叉，但本版 External API 不支持创建分叉，`/fork` 直接拒绝，不调用本地 App。独立恢复若返回其他会话 ID，立即关闭该实例，不向其提交。
- 服务模式的 `attach <sessionId>` 和 `--resume <sessionId>` 要用原始会话 ID，含空白的参数会在握手前被拒绝。独立 `-p` 的 `/fork` 与 `/rewind fork`（含前导空白）同样要求已有父会话；恢复或分叉命令不能被误发成普通输入。
- 验收：启动环境残缺或握手失败，不进入本地 App；列举只发 hello 与 list；原连接派发前无请求 ID 的过期拒绝与派发中带请求 ID 的过期分开处理，后者只查原键，查不明即封写。会话 ID 不接受空白归一化后的假匹配。断线后只接受显式重连，新连接同会话换代不拼旧行，旧端或重连失败不能恢复写入。

## 参数

- `--cwd <path>`：本次调用的有效工作目录，用于项目配置、技能发现和会话归属。
- `--mode plan|build|edit|yolo|guarded`：显式指定权限模式。`--prompt` 缺省为 `yolo`；旧构建可能缺少 guarded。
- `--attach <path>`：添加本地附件，可重复。实际媒体支持还受所选模型限制。
- `--resume <sessionId>`：恢复指定会话；`--continue`/`-c` 恢复当前目录最近的会话。两者互斥。
- `--target <objective>`：设置或推进会话目标，与 `--prompt` 互斥；替换已有目标使用 `--target-replace`。
- `--disallowed-tools <names>` / `--disallowedTools <names>`：本次运行移除整项工具，逗号或空格分隔；不持久化。`Bash(git *)` 仍移除整个 `Bash`，不是命令匹配规则。
- `--json`：命令支持时输出 JSON；并非所有子命令或错误路径都返回 JSON。
- `--output-format text|json|stream-json`：控制普通 prompt 的输出，优先于 `--json`。
- `--workflow-mode disabled|onDemand|alwaysOn`：用于独立 prompt、target、TUI 和 `plan run`；默认 `disabled`。例如 `zcode plan run release --workflow-mode onDemand --json`。其他 `plan` 子命令不接受此参数。`plan run` 消费真实工作流进度，标准输出只由计划命令写一次，不混入普通 prompt 的结果或事件流。
- 在 `plan` 子命令中，只有 `plan run` 通过 `runPrompt` 执行工作流，启动时与独立 `--prompt` 共用内置和个人 Provider 配置。全局选项可放在 `plan` 前或 `plan` 与 `run` 之间。`plan show`、`plan validate` 和其他不执行工作流的计划操作不加载 Provider；`help`、`--help`、`--version` 也不加载，即使参数中带有 `plan run`。
- `--memory-bench`：仅配合 `--prompt`，开启自动记忆提取并等待提取结束；须先启用记忆。
- `--total-tokens-reminder on|off`：用于 prompt、target 和 TUI，默认 `off`。打开后 system 末尾带固定的 token 预算行，收集输入附件时附带剩余量提醒；只控制提醒，不限制实际用量。只对本次启动有效，不写入会话，`app-server` 拒绝此参数。`--resume` / `--continue` 恢复的会话，system 跟随 prompt 快照：关闭时写下的会话在下次压缩或换模型前不带预算行，打开时写下的会话在此之前保留预算行；剩余量提醒按本次参数收集。
- `--agent-always-background on|off`：用于 prompt、target 和 TUI，默认 `on`。打开时 Agent 工具没有 `run_in_background` 参数，子代理总在后台运行，结果经完成通知在之后的回合送回；关闭时回到可选 `run_in_background`、省略时前台运行的形态。只对本次启动有效，不写入会话，`app-server` 拒绝此参数；同一进程里模型用 CreateSession 新建的根会话不继承它，按缺省开启。规则见 [07-subagent.md](../design/v2/tool/07-subagent.md)「ZCode 当前实现」。不论开关取值，`--prompt` 与 `--target` 都等后台工作（Agent、Bash、workflow）结束、通知回合跑完后才输出结果并退出，不设超时，见 [自动化](13-automation.md)。
- `--browser-use=headless`：显式启用 CLI 管理的无界面浏览器；可用 `--browser-executable <absolute-path>` 指定浏览器。后者不能单独使用。
- `--browser-state <path>`：配合 `--browser-use=headless`，在每个会话的浏览器上下文中注入只读的 Playwright storage state 登录态文件；相对路径按启动目录解析。不传时自动加载 `~/.zcode/cli/browser-state.json`（存在时），`--no-browser-state` 关闭默认加载。文件可用 `playwright open --save-storage <file> <url>` 在登录后关闭窗口生成；会话中的登录变化不会写回文件。
- `--locale auto|en-US|zh-CN`、`--no-color`、`--verbose`：语言、颜色与附加诊断。
- `--version`/`-v`：版本；`-v` 不是 verbose。

插件命令还支持 `--scope`、`--available`、`--all`、`--keep-data` 等选项，见[插件](10-plugins.md)。`--force-mcs` 是 Anthropic 接口的专项诊断选项，不是通用评测开关。

不要使用未经解析器支持的 `--print`、`--model`、`--settings`、`--max-turns`、`--allowed-tools` 或 `--permission-mode`。若需要运行时限，由评测进程管理器控制。除只控制提醒的 `--total-tokens-reminder` 外，没有 CLI token 或轮数预算参数，不要杜撰。

## JSON 与流式输出

普通 prompt 的 JSON 示例仅展示结构，具体字段可随构建变化：

```json
{
  "sessionId": "sess_example",
  "traceId": "trace_example",
  "response": "ready",
  "eventCount": 4,
  "projection": { "status": "idle", "turnCount": 1 }
}
```

`stream-json` 是 NDJSON：逐行输出事件，正常结束时输出 `type: "result"` 的结果行。逐行 `JSON.parse`，不要把整个文件当作一个 JSON 对象。遇到未知事件类型应保留原始记录；不要按固定事件数量判断成功。

`--prompt "/help"` 等本地命令可以提前返回文本，即使传了 `--output-format json` 也不代表一定有普通 prompt 的结果结构。此类调用只能验证参数被接受，不能验证完整输出协议。

stdout 保存业务输出，stderr 单独保存诊断。异常路径可能只有 stderr；先检查进程退出状态，再解析结果。进程成功结束也不等于任务评分通过，须结合工具执行、文件产物和独立判题结果。

## 退出与取消

常见参数或运行错误返回退出码 `1`；成功入口通常返回 `0`。信号取消要记录原始 exit code、signal 和超时标记，不要只归一化为“没有输出”。权限拒绝可能作为工具错误交给模型后继续一轮，因此也不能只靠进程退出码检测工具失败。

恢复、goal 和后台工作流的结束语义见[会话](06-sessions.md)。
