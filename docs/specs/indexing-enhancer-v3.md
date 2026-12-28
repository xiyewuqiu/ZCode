# 索引与提示词增强边界 v3

> 状态：C8 缺陷收口（2026-12-27）。范围覆盖 `packages/context-engine/**` 的索引状态/授权代合同与 `packages/services/src/prompt-enhancer/**` 的增强器接线；不新增索引实现或产品能力。

## 1. 目标与非目标

本轮只修复增强器与索引状态边界上的已知缺陷，不扩展工具、协议、模型能力或索引产品功能：

- 调度门禁必须由同一份可见的索引状态事实驱动，不能用恒真的条件继续查询或生成；增强器不得等待索引构建、创建索引或阻塞会话。
- 文件读取的 `truncated`、`bytesRead`、`sizeBytes` 必须来自同一打开句柄的有界读取事实；读到上限或句柄确认仍有剩余字节时标记截断，不能把前缀冒充完整上下文。
- 删除索引必须先冻结删除目标的授权代；后续排队、清盘、发布都只能复核并使用这一个原代，不能清掉重开后的新代，也不能以路径相同替代授权。
- 每个模型生成跳、工具执行后的下一跳和终稿守卫前都复核原授权代；失权后清理索引清单、索引引用和模型回放，只保留现场与真实直读证据，不重借新代。
- `index_disabled`、`building`、`partial`、`unavailable`、`empty` 必须通过进度和最终 `metadata.indexStatus` 对调用方可见；降级不代表发生过直读，也不得把空结果说成仓库无命中。

非目标：不修改 `packages/shared/**`、CLI、UI、RPC 或其他服务模块；不增加测试、命令或新的索引目录。

## 2. 状态所有者与调用链

```text
Host IContextService（索引开关/授权代/只读状态事实）
  -> PromptEnhancerService（冻结请求代，绑定 workspace/remote）
    -> 共享增强 runner（每跳复核，证据失权后降级）
      -> 文本生成器（只收到当前代可用证据）
  -> onDidEnhanceEvent：started -> progress/delta -> done 或 error
```

- `IContextService.readIndexEnablementId(workspacePath)` 是可选授权代读取入口；服务在等待模型选择之前读取并固定本请求的原代。
- `listIndexStatuses([workspacePath], { startIndexing: false })` 只读状态，不得因增强器查询而启动索引。
- `PromptEnhancerService` 是 Host 装配责任方：验证工作区/远端绑定、注入只读索引与文件能力、将断连/身份不符终止为 `prompt_enhance_service_unavailable`。
- 共享 runner 是证据和跳次复核责任方；本目录不缓存索引清单、不在失权后请求新授权、不把旧证据写入后继请求。

## 3. 状态与降级规则

| 状态 | 含义 | 同轮行为 |
| --- | --- | --- |
| `index_disabled` | 当前原代未启用 | 跳过索引，保留可执行直读回退并报告状态 |
| `building` | 首建未完成，尚无完成代 | 不等待、不轮询，直读已知文件并报告状态 |
| `partial` | 截断、失败文件或通道不全 | 索引结果仅作线索；每跳继续复核，直读核实 |
| `unavailable` | 引擎/状态读取普通失败 | 不重试索引，保留现场和直读回退 |
| `empty` | 已启用且完成的索引没有数据 | 不把零命中升级为“仓库不存在”，保留回退 |

身份矛盾、远端断连、服务释放、取消和授权代失配不是普通索引降级：必须终止当前请求，不能伪装为 `unavailable` 后继续交付旧证据。

## 4. 验收场景

1. 模型选择等待期间关闭再开启索引：请求固定旧代；后续复核发现失权，不能读取或交付新代 ready 数据。
2. 外部资料、进度回调、直读、工具结果和末帧监听器分别跨过关停点：每次生成前及终稿守卫前复核，失权后不重发旧请求，最终状态可见。
   - Host 复现：先在同代将状态降为 `unavailable`，挂起末帧后的只读批查；关闭再开启索引后，让旧批查分别返回空数组或普通读取错误。两种结果都须先复核原授权代，旧请求只发 `prompt_enhance_index_authorization_changed` 错误终态，不发 `done`、不重跑模型。原代未变时空数组或普通故障仍按 `unavailable` 降级；断连仍终止。
3. `listIndexStatuses` 返回 `building`、`partial`、`empty` 或普通故障：增强器不等待索引、不启动索引；事件至少报告一次降级，`done.metadata.indexStatus` 与实际状态一致。
4. 状态读取出现身份不符或远端断连：请求返回服务不可用错误，不把旧路径、旧清单或旧引用交给模型。
5. 文件边界读取在句柄内观察到剩余字节：正文带截断标记且元数据为 `truncated: true`；未观察到剩余字节才允许 `false`。
6. 删除在排空旧借用期间遇到新代启用：删除只允许原代完成或拒绝，不摘新代、不删除新代目录、不发布旧代零值覆盖新状态。
7. 末帧 `delta` 或 `progress` 分发时，首个监听器同步取消或按同一 `requestId` 重开后继请求，后续监听器必须按原 `Run` 的 active-owner 校验跳过已撤销请求的待发帧；旧终态必须先于同号后继的 `started`，订阅代校验仍阻止同步替换出的新订阅接收当前帧，旧回调不能取消或改写后继请求。

## 5. C8 Host 落地约束

- `PromptEnhancerService` 只调用 `listIndexStatuses([workspacePath], { startIndexing: false })` 读取现状；缺少该只读批查能力时直接暴露 `unavailable`，不回退到可能懒建引擎的 `getStatus`，不启动、不等待、不轮询索引。
- 请求创建时同步冻结 `readIndexEnablementId` 的结果。后续状态复核若发现原代被删除、关闭、重新启用或服务已换代，必须以终态错误结束；不得把代失配伪装成 `unavailable`，也不得把新代快照、旧索引清单或旧引用继续交给模型。删除动作本身仍由 `IContextService` 的删除所有者负责，本目录不新增删除实现。
- `read_symbol_slice` 在 Host 层只进行一次有界 `readTextFile`；`content`、`bytesRead`、`totalBytes` 与 `truncated` 必须来自同一次读取。读到上限或确认仍有剩余字节时，输出 `…（截断）` 事实；该标记和 EOF/错误文本不写入 `range.body` 证据。文件服务必须先打开句柄，再在该句柄内完成有界读取与边界探测，不能用打开前的 `stat` 拼接截断事实。
- 共享 runner 继续负责生成前、工具执行后的下一跳和终稿守卫前的逐跳复核；本目录只提供冻结代、只读状态和真实文件切片，不复制 runner 的证据缓存或调度队列。

## 6. 注释与验证约束

涉及本轮缺陷的代码注释使用：`修复原因（2026-12-27）：…`。本轮不跑测试、构建、typecheck、lint、架构、freshness 或脚本，不安装依赖；交付前仅静态审阅错误路径、降级可见性、导入闭合、TODO/FIXME/冲突标记和临时文件。
