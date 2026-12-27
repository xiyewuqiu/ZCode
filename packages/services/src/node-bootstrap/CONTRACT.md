# node-bootstrap

Isolated local service bootstrap helpers extracted from `packages/services/src/node.ts` (currently hosting Computer Use local runtime assembly).

Host 内部适配器范围还包括 Agent Service 的组装、命令与事件路由，以及 Context Service 的引擎生命周期。拆分文件不是新的包入口。Host 在包内通过 session 的 `automationService.ts`、`automationRepo.ts` 和 `taskIndexRepo.ts` 装配自动化；跨包继续通过 `@zcode/services/node`，浏览器契约入口不加载调度器。

```text
窗口 → Host 服务实例 → 原路由与写租约 → CLI / Runtime 准入
                     └→ 同一实例的请求、订阅与事件投影
```

拆分后的方法共享一次构造产生的服务状态；Context 引擎池仍按原工作区身份和生命周期释放。不得在方法组、窗口或订阅中重新创建执行队列或登记会话成员。

Invariants:

- `cuaLocalRuntime.ts` owns the CUA helper lifecycle manager (`defaultCuaProductHelperLifecycle`), PiP credential resolver, and permission service adapter without importing `node.ts`.
- Active-turn state (`resolveHasActiveTurn`) is queried asynchronously through a caller-supplied callback so service wiring stays acyclic.
- On workspace disposal, calling `defaultCuaProductHelperLifecycle.dispose()` stops any managed helper host and closes the lifecycle against post-dispose restarts.
