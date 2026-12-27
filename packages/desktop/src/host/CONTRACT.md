# Desktop Host Session Resident CONTRACT

本目录承载桌面 Host 的 session-resident 适配层。共享协议仍由 `@zcode/shared/session-resident` 所有，main 的 `SessionResidentHub` 仍是跨 Host 写 owner/lease 的唯一权威；本模块不复制任务、会话投影或写租约事实。

## Owner 与边界

- `sessionResidentBridge.ts` 只负责 Host↔main 的消息、pending 生命周期、只读 lease 映射和本地 emitter。
- `sessionResidentOwnerBridge.ts` 只负责当前 Host 已获 main 授权的 owner 对象、可信 v4 订阅、owner lease 的帧转发、撤销和空闲接管握手。
- `sessionResidentAgentService.ts` 是每个 attachment 的服务门面。每个 attachment 只保存自己的订阅与本地 grant 绑定；不能借用其他 attachment 的订阅或权限。
- `sessionResidentHostUtils.ts` 只放目标规范化、可信 carrier 清理和错误构造，不持有状态。

## 写准入不变量

- 所有带 session 目标的写入口必须经过同一个 `runLocalOperation → withOwner` 路径；readonly lease、owner 正在撤销/释放、旧 owner 已被撤销时，均不得调用真实 `agentService`。
- 无 ID 的 `createSession` 与 `sendConversationCommandV4(createSession)` 必须通过 services 的 `withSessionCreationAdmission`，在持久层给出真实 sessionId 后先取得 owner，再投递首条写请求。
- 删除、关闭会话使用 `runOwnerRelease`：先封住同一 owner 的并发写，只有真实删除/关闭成功才通知 main 撤销 owner；失败不能清掉写权。
- `sessionResidentOwnerBridge` 的异步回调只能校验并操作捕获的 owner 对象及 `writeLeaseId`。迟到 ACK、旧 takeover 请求和旧 Host 回调不得影响新 owner。

## 只读与接管

- 只读订阅、resync 和白名单查询沿用 owner Host 的可信 v4 connection；它们不拥有输入、审批、设置、附件上传或 runtime 控制能力。
- 接管是显式动作，不由只读订阅自动升级。owner 必须先通过 `releaseIdleSessionForTakeover`，且所有在途 owner 操作、订阅退订和运行实例状态满足 §13 的空闲边界；`ready` 或窗口 detach 本身不是空闲证明。
- owner 被撤销后，旧 attachment 的写调用返回 `sessionResidentOwnerRevoked`，不能因为残留 readonly 映射降级为普通只读或旁路到本地 base。

## 事件顺序

```text
attachment 写请求
  → bridge.runLocalOperation
  → main acquire / 当前 owner 校验
  → owner grant 与 attachment 绑定
  → 真实 agentService 写入口

显式 takeover
  → main 串行 takeover
  → 旧 owner 同步封写
  → releaseIdleSessionForTakeover + 退订结算
  → main 替换 writeOwner
  → 新 owner 重新 subscribe 后恢复写入
```

## §13 异步结算与失败边界

```text
原端口 + workspace + session → 本次 acquire → 原 grant / readonly lease → 原订阅 ACK
撤订 / 断线 → 立即停转帧 → 等原订阅返回 → 仅退原连接 → 结算原请求
交接 / 主动关闭、删除 → 同步封整树 → 叶到根核对原 Worker → 退订排空 → 一次提交
                                  ↘ 部分失败：保留原写代，已卸载的投影失效，显式重挂
```

- `getSessionAccess`、查询或同 Host 的接管结果不授予端口写权。显式接管只接受本端口仍有效的桌面只读路由；旧端口退订、被替换或断线后不能借新 grant。进程内后台调用只复用当前已发布的 grant。
- 无窗保留时，进程内后台订阅与写入都复用原 Host 已发布且未封写的 grant，不为已绑定 child 再发普通 acquire；没有当前授权时仍由 Main 裁决。端口不走该捷径。断开一个端口只撤该端口的连接、帧与在途回执，不撤销同宿主后台执行或其他端口的订阅。
- 接管的每个节点必须收到本轮 `released: true`。主动关闭、删除的后代同样先走空闲释放，根以本次真实关闭或删除成功为准，历史重放不作释放证明。关闭成功不可因退订失败重新开写；整树同时撤销后只用根的原写代通知 Main 级联。
- 验收：子节点已释放而父仍忙、Worker 换代或退订失败时，不换主、不丢绑定、不复用上轮证明；未受影响的观察者继续收帧。取消中的订阅即使 ACK 晚到，退订也只结算一次且不能提前答复成功；旧 lease 的查询、帧和撤销不得污染新连接。桌面连续投递与移动可重放投递沿用各自可信连接，不改信封。

## Child Runtime 归属（H44）

- `fork` 与 `selection_side_chat` child Runtime 由父 owner Host 创建；child 只继承父 `writeLeaseId`，不向 main Hub 申请第二份写租约，也不因“尚无 child session 记录”走 first-wins。
- child 必须在 durable commit 且 Runtime 已 materialize 后，携带 `parentSessionId`、`childSessionId`、`kind`、workspace identity/path、父 `writeLeaseId` 向 Main 登记 binding。Host 本地同时保存返回的 `bindingGeneration`，所有异步 bind/unbind/写回调按该代校验。
- child 的所有写、Cron 目标和 owner revoke 都沿父 owner admission；父 owner takeover 必须把 child binding 的执行、排队、交互和排空事实纳入 busy 判定。旧 Host/旧 binding 不能在父 lease 交接后继续写 child。
- retained detached Host 已有 child binding 时，Cron 直接复用该 Host/Runtime，先撤销 idle probe 并标记 Host work；不重复 acquire、不新建 Runtime、不 fallback 到其他 Host。binding 缺失或代际失效只返回 transient。

Main 只在原 `sessions` 表内为 child 登记临时 `childOf`，不增设独立 owner 或持久化表。`session-resident/acquire` 的严格 `writeOnly:true + childOf:{parentSessionId,parentWriteLeaseId,kind}` 分支只做继承登记；普通 acquire 不得走此分支。成功时 `writeLeaseId` 槽位承载此次绑定 generation，唯有原父代仍有效时才可写。解绑复用 `OwnerUnavailable` / `OwnerRelease`，匹配 Host、工作区、child 和原 generation。转发、Cron 路由和只读 lease 复用同一记录；不得单独接管继承中的 child。

CLI 通过 `session/bindChild` 在注册 Runtime 后、首输入前反向等待绑定。由服务按发起命令的 Worker、父会话、commandId 和一次性关联号匹配原回调，不在 Renderer 暴露绑定 API。关闭、删除或接管时封住整棵子树，按子优先顺序确认空闲，未获得释放证明不可换主。

