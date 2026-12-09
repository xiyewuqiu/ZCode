# Host database startup: silent worker recovery

## 根因

真机运行时把安装目录的 `resources/app.asar` 解包成 `resources/app` 目录后用同一份产物启动，`tasks-index` 准备阶段通过（失败点前移到与本次无关的 session storage）；把同一份 `out/host` 放回 asar 内启动则回到 `transport_closed`。因此根因是 **Electron 44 从 asar 内路径加载 ESM Worker** 这条路径：Worker 一帧不发就退出，宿主只看到 `transport_closed`。同一份产物在纯 Node、Electron-Node、`utilityProcess`（父脚本在普通目录）下都正常，只有"父模块也在 asar 内"这一组合失败。

修复分两层：打包侧把 `out/host/**` 加入 `asarUnpack`，让 Worker 与它的 chunk 走真实文件路径，从根上不再依赖 asar 内 ESM Worker 加载；运行时侧保留下面的宿主兜底，作为同类失败的第二道防线。

## 背景

v4.2.0 覆盖安装后，桌面端启动停在数据库准备阶段：host 的 `tasks-index` 准备 Worker 一帧都没有发出就退出，宿主只收到 `transport_closed`，启动状态永远到不了 `ready`。v4.1.2 同一台机器正常。

隔离复现结论：同一份安装包产物在纯 Node、Electron-Node、Electron `utilityProcess`（真实父进程形态）、繁忙主线程、真实任务库副本与真实 V8 编译缓存下都能跑到 `ready` 并 exit 0。因此失败只出现在真实 host 进程的完整上下文中，且表现为"执行者结果不可信"。

## 产品规则

- Worker 仍是默认执行者；宿主在有帧返回时保持原有校验与上报语义。
- Worker 未给出可信结论（零帧退出、帧形状破损、`error` 事件、首帧超时）时，宿主在主线程内联执行同一份准备逻辑一次，把启动推进到 `ready` 或抛出带真实错误码的失败。
- 取消（abort）与显式 `failed` 帧不触发兜底：前者要尊重取消语义，后者是真实数据/迁移错误，重跑无意义。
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
