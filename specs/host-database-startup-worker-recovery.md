# Host database startup: silent worker recovery

## 背景

v4.2.0 覆盖安装后，桌面端启动停在数据库准备阶段：host 的 `tasks-index` 准备 Worker 一帧都没有发出就退出，宿主只收到 `transport_closed`，启动状态永远到不了 `ready`。v4.1.2 同一台机器正常。

隔离复现结论：同一份安装包产物在纯 Node、Electron-Node、Electron `utilityProcess`（真实父进程形态）、繁忙主线程、真实任务库副本与真实 V8 编译缓存下都能跑到 `ready` 并 exit 0。因此失败只出现在真实 host 进程的完整上下文中，且表现为"执行者结果不可信"。

## 产品规则

- Worker 仍是默认执行者；宿主在有帧返回时保持原有校验与上报语义。
- Worker 零帧退出（既无 progress/done/failed，也无 error 事件）时，宿主在主线程内联执行同一份准备逻辑一次，把启动推进到 `ready` 或抛出带真实错误码的失败。
- 只有零帧退出触发兜底。消息校验失败、显式 `failed` 帧、取消（abort）和 `startup_status_timeout` 不触发，避免掩盖协议破损或用户取消。
- 每次兜底都要在 host 日志记录 Worker 退出码与 stderr 尾部（截断到 2 KB），不允许再出现"只有 transport_closed、没有原因"的日志。
- 准备逻辑必须幂等：迁移账本、`markTasksStoragePrepared`、索引维护均以库内状态为准，重跑不产生第二套事实。

## 所有权与边界

`prepareTasksStorage(workerData, onProgress)`（`tasksStoragePreparation.ts`）是唯一执行顺序的拥有者：读 WAL 证据、校验迁移记录、读取旧 settings、迁移并提供准备回调。Worker 入口 `tasksStorageWorker.ts` 只负责 `workerData` → `parentPort` 的帧搬运，不再自带业务顺序。

宿主 `prepareHostStorage`（`storagePreparationProcesses.ts`）拥有 Worker 生命周期、取消、超时和兜底决策；它不重新实现迁移逻辑，只调用同一份 `prepareTasksStorage`。失败帧形状由 `tasksStorageFailureFrame` 统一产出，两条路径共用。

内联兜底在 host 主线程执行，会短暂占用事件循环；仅发生在 Worker 零帧退出这一异常路径上，正常启动不受影响。

```mermaid
sequenceDiagram
    participant Host as Host main thread
    participant Worker as tasksStorageWorker
    participant Prep as prepareTasksStorage
    participant DB as tasks-index.sqlite

    Host->>Worker: new Worker(workerData.path)
    alt 正常路径
        Worker->>Prep: prepareTasksStorage
        Prep->>DB: WAL evidence → migration receipt → settings → migrate
        Prep-->>Worker: progress / ready
        Worker-->>Host: progress… done, exit 0
        Host->>Host: publish ready
    else 零帧退出
        Worker--xHost: exit (0 frames, no error event)
        Host->>Host: log exitCode + stderr tail
        Host->>Prep: inline prepareTasksStorage
        Prep->>DB: 同一顺序，幂等重跑
        Host->>Host: publish ready 或带真实错误码的 failed
    end
```

## 验收场景

1. Worker 正常返回：宿主行为与改动前一致，兜底不执行。
2. Worker 零帧退出（模拟：删除 `out/host/tasksStorageWorker.js` 或让它立即退出）：宿主在日志留下退出码与 stderr，并在主线程完成准备，启动到达 `ready`。
3. Worker 返回 `failed` 帧：宿主按原样上报该错误码，不触发兜底。
4. 启动被取消（abort）或 30 秒无首帧：上报 `transport_closed` / `startup_status_timeout`，不触发兜底。
5. 准备逻辑失败（例如库被锁、损坏）：内联路径抛出真实错误码，UI 显示该失败而不是停在不带原因的启动页。
