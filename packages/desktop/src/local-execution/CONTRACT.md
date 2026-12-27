# desktop-local-execution

Desktop 适配层。Main 在 `SessionResidentHub` 内按环境发现或登记无窗进程；只通过 fork 参数选择角色，`localExecutionInit` 仅投影进程级启动配置，不扩展 shared wire。

```text
Main → 独立执行根（本地组合、Agent、Worker、受管 worktree、Bot 和归档）
执行根后台 → executionBackgroundRoute → 原 Hub（限物理根，不可借用窗口身份）
窗口 → 私有 route → resident 连接 → 既有 Hub 的窗口 lease
窗口 ← 同一 route 与原页面连接号 ← 原生能力请求
```

- `main/localExecutionProcess.ts` 负责发现、启动及私有端口配对，不能保存业务投影。`main/taskRealtimeBus.ts` 是唯一实时投递入口；其同名目录仅是内部实现拆分。
- `host/sessionResidentBridge.ts` 是驻留能力的 Host 桥公开入口；`host/sessionResidentAgentService.ts` 是每个 attachment 服务门面及执行 client/server 的公开入口。`host/sessionResidentAgentServiceFactory.ts`、`host/sessionResidentAgentServiceExecution.ts` 与 `host/session-resident/` 只承载内部实现，不作为装配方的导入路径。`host/localExecutionSurface.ts` 暴露显式受限的本地管理和根资源接口；反向能力只核验原窗口、原页面或原 Source 连接代，不转交终端、浏览器或远端连接。
- 受管首写只在执行根同进程生成标记。窗口登记终端创建后检查根的删除租约，根取得租约后逐窗等待在途并复核终端清单。
- 启动中的根可连接但须等待 RPC Initialize；退出中的根拒绝，实际 exit 才能替换。断线不重放；最后关窗不停止根。应用退出排空连接、执行和依赖。
- [验收与时序](../../../../docs/specs/local-runtime-composition.md)涵盖并发首窗、崩溃重连、换页失效与在途关闭。
