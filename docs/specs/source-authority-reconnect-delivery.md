# C9-5/6：重连交付与逻辑隔离（2026-12-28）

补充 [Source Authority §7 第 5、6 项](./source-authority-reconnect.md) 与 [远端主链 §5、§6.3](./remote-source-authority-reconnect.md)。这是待验收契约，不是运行记录。不扩展 shared 消息，不复制成员、队列、lease 或游标。

```text
Manager 同源认证、准入、新 services → Registry 只在当前 entry/epoch 串行准备
  ├─ 单目录失败 → 保留原离线 scope；只重试仍属本代、可重试且未提交的项
  └─ Controller + Registry 提交 session/generation → 唤醒等待者按本目录重查
       ├─ Main 当前窗口/Host/descriptor → continuous 端口 → 本端精确 ACK 一次
       └─ 手机独立 replayable 挂接 → 原 SessionLease/投影 → 按已应用基线补帧或快照
```

## 5. 三条交付边界

- 桌面 ready 只收 preload 发出的两个原样协议键 `sessionId`、`attachmentId`，拒绝空白污染、NUL、额外字段和非对象；路由所有者仍核对发送窗口、Host、descriptor 引用及待确认 attachment。旧 ACK、重复 ACK 或手机投递均不能替桌面换代。
- 手机定向页恢复走原 controller 的 reconnect。只发布当前尝试实际返回的、未撤销且与 controller 当前对象和代号一致的挂接。旧 ready、offline 和只读通知不得替换后继或解锁页面。普通工作台同样只接受当前 replayable SDK 连接。连接 ready 不等于已补齐；不换 pane 的逻辑 key，不从 ACK、最大已见序号或桌面进度推进游标，不重发副作用。
- Registry 的 recovery 等待是进度通知，不是所有目录成功的屏障。物理离线时等待；上线后仅仍有对应离线 owner 待换代的请求等待，已提交 sibling 和无关目录可独立准入。单项 `retryable: false` 本轮只报告一次即停止；其它失败项沿用既有串行 flight、退避和预算。物理换代清除上轮失败，旧 timer 不得把新 services 冒充旧代重试。关闭最后一个待重试项立即结束空等。

## 6. 身份与释放

- 线路/Profile 只参与初始准入；Manager 和 Adapter 分别独占物理 Source、target lease。不同 Profile 已认证到同一 Source、同一稳定工作区时，按既有契约 join **唯一**已提交 logical owner，不以 Profile 再造 session。临时 wrapper 的取消、迟到关闭与旧路由别名不得拆掉或代答后继。异源同路径、同源异工作区不能互借 scope。显式 session 必须原样匹配，不能修剪或为空时降级成按身份查找。
- 同一稳定工作区不允许另一 session 通过 bind 抢占。准备中的新目录与仍可回滚的旧目录都不得被另一个请求发布为第二个 owner。不同 scope 在等待目录准备前拒绝，等待后仍需核对原对象、代号和准备 Promise。文件 IO 保留原路径。

## 可重复交错（待运行）

1. 沿用桌面 R3A-REC-08 扣住 B ACK，交叉 A/B 两键、分别污染首尾、插入 NUL 或多余字段；只有原始 B 能发布一次。真实手机暂停补帧，在已应用 n 后先到 n+2，桌面可独立完成；补交 n+1 和重复帧或权威快照后只应用一次。反过来扣住桌面，手机可补齐。进入后台再恢复，投递旧代 offline/ready，不得撤销新代或重复发送输入。
2. 同源 X、Y、Z 断开后 X 成功，Y 首次可重试失败，Z 返回不可重试。扣住 Y 重试，X 的既有及新 join 均能取 X 新 id，Z 只通知一次；放行 Y，只有 Y 再准备。重做时关闭 Y 或先换物理代，旧回调不再提交。
3. 两条 Profile 先后及并发连同一 Source 的 X，再连同源 Y、异源同路径 X。检查同源同键唯一、其它 id 独立；撤销临时 join、迟到关闭与跨目录错误 bind 不影响原 owner。保持 Y→空目录的 bind 在途，尝试抢占新旧两键并回滚；原 Y 仍唯一。用旧 id、空白 id、异源或错误工作区请求端口和释放，均不得影响当前作用域。
