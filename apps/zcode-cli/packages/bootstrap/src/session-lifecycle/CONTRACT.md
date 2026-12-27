# Session 生命周期 owner

唯一拥有运行实例的生命周期和在途操作。公开接口见 contract.ts；产品语义见
[生命周期规格](../../../../docs/design/v2/session-runtime-lifecycle.md)。

宿主提供存在性读取、初始化、同步停止预检、资源释放和状态观察。模块不访问数据库、
网络、timer 或协议 gateway。每个 session 独立协调；重启覆盖整个关闭和恢复区间。
initialize/dispose 是装配层迁移已有创建、分叉和释放入口的内部接口，不向客户端开放。
调用方保留 operation lease，保证初始化完成后的业务命令不被容量回收抢占。

排队接管必须沿用同一个 flight 的 resolve/reject 与 promise，不另造完成信号。成功前按 owner promise 固定挂接代号；失败只拒绝本次请求及其依赖者。执行检查点只是原预留内的只读恢复依据，不向挂接者授予恢复权或自动重试权。

faulted 隔离当前实例；后续调用不能再次初始化或盲目重试释放。进程重建是上层出口。

启动输入带可选 workspace，flight 固定该上下文；Host 校验发生在 restart 释放前。
close Promise 表达真实完成，等待超时由调用方管理。状态与接口的升级兼容见主规格。

所有内部初始化入口登记 workspace；仅新建入口使用 create 模式，跳过尚无持久记录的恢复校验。
旧无上下文启动的加入者仍在完成后验证归属，不以共享结果替代校验。

## 单代发布与退休的确认点

```text
create / initialize / ensureReady → 同步登记 flight 和 workspace 值副本 → 探测存量、预检
    ├─ 同归属恢复共享该 flight；异连接、第二个 create 拒绝
    └─ starting → 物化完成 + 本代仍在册 + 进程接单 → 唯一一次发布 ready
         └─ 创建失败 → 仅本次 discard → 确认摘除后才允许显式重试；排队的重启同样失败
旧代引用 → 核对 generation + 准入 → 同步占住退休 → 实际释放 + 确认摘除 → unloaded
                                                  └─ 未确认摘除 → faulted
```

- 首次 `hasRuntime` 也在操作登记之后；同步重入不能产生第二个 entry 或抢占创建。存量探测只接纳
  generation 0，之后 registry 仅用于核对，不替代 owner 的 ready。激活返回但未入册不发布；
  退休后仍在册不启动下一代、不重复按 ID 释放。具体 record 的对象身份仍由宿主核对。
- `isReady(id, generation?)` 和内部 `dispose(id, release?, generation?)` 允许延迟回调携带已观察的代号；
  旧代不得取得新代准入或执行清理，过期 dispose 报 conflict。无上下文加入者在归属验证两侧复核准入。
  启动、排队、加入验证都使用登记时的工作区和连接值，不依赖调用方之后对引用的修改。
- 验收：首次探测重入恢复、回调成功但无实例、旧引用跨重启、创建与清理双失败、未摘除的退休、
  等待期间原 workspace 被改写。仍只管理进程内生命周期，不增加协议状态或持久化写入。

## 同名实例替换与在途关闭（桌面演进 §4.1.0）

```text
flight → starting → 宿主原 registry.set + bindRuntime(id, record) → 物化返回 → 核对原引用 → ready
                         │                                      └─ 退出已封写 → 只 discard 原实例
                         └─ 失败 → 核对原引用 → discard → 确认摘除 → unloaded，显式请求可重试
ready → 封写 → stopping 通知 → 再核对原引用 → 宿主按引用摘除并排空 → 确认无替代 → unloaded
```

- `SessionLifecycleHost.runtimeToken?(id)` 同步读取宿主现有 registry 的 record，提供时与内部
  `bindRuntime(id, record)` 配套。宿主入册后、首次可重入操作前绑定；同引用幂等，不接受第二个对象。
  绑定只给当前 starting 代留下核对依据，不准入、不另持持久预留，退出期间仍能绑定以完成清理。
  仅有 `hasRuntime` 的旧宿主保留存在性核对，不能据此证明两个同名对象相同。
- 初始存量、发布、复用、异步加入验证、退休、退出及操作回执均以原代为界。缺失、未绑定或替换导致
  无法确认释放时隔离为 faulted，不按 ID 清理替代实例，宿主在异步摘除前也须复核原 record。
  无实例的启动失败仍可在确认清理后重试。旧代验证只注销自身占用，不向替代实例发送结算回调。
- 验收：并发冷恢复只发布一次；在途退出等晚到绑定和实际释放；物化、通知或预检期间替换不误发、
  不误删；清理成功后并发重试只启动一次。无新协议状态、持久化或第二份 registry。

## 冷恢复预留、挂接与删除交错

```text
同一 session → 同步占住 flight → 宿主取得独占 presence → 物化期间绑定原 record
    ├─ 旧入口未带上下文 → 同一启动、同一 workspace / 连接的挂接共享一次归属校验
    ├─ 未绑定即失败 → 宿主撤销原 presence → 不按 ID 再清理；撤销失败则隔离
    └─ 恢复完成 → 复核会话未删除、原 record 仍在册 → ready；否则只清理本次绑定
原代封写 → 宿主排空执行和投影 → 归还本次 presence → 核对原引用归零且已摘除
    └─ restart 再查存在性 → 仅未删除时进入新启动
```

- `starting` 通知不等于允许绑定；仅实际物化回调期间可绑定，探测 registry 同步重入也不得覆盖已绑定对象。
  恢复失败由该次挂接和排队重启共同观察，不能在失败回执前再次争抢 presence；清理成功后允许显式重试。
- 复用 ready 及无上下文挂接在异步归属验证后也复核存在性。旧代验证既不能加入下一代，
  也不能替它注销占用。首次 create 不以尚未落库的记录作恢复校验。删除事实仍归宿主，不缓存墓碑。
- 原 record 的 `residencyFinalizationCount` 由 session-execution 维护；自动重载在申请和预检结束时都要避让。
  主动关闭可先取消执行，宿主仍须等待原引用归零再归还 presence。若释放返回时原引用仍未结清，
  生命周期拒绝替换并隔离，不维护第二份计数、等待队列或持久预留。
- 无上下文 flight 在发出成功回执前就把本代号交给已登记的挂接校验；更早登记的成功观察者重入时，
  相同工作区和连接仍共享该校验。排队恢复切入物化时沿用同一预留，不能因 Promise 包装再校验一次。
- 正常关闭和物化失败清理成功后，只在原 entry 对已摘除的 record 留弱身份标记；不持有资源、
  不按 ID 查询旧实例或另建运行表。宿主若把旧对象重新入册，拒绝绑定并隔离，不得以旧句柄再次清理。
  `onOperationSettled` 只通知仍在册且可用的原代；已关闭的旧代没有可唤醒的重载观察者。
- 定向回归覆盖同步重入绑定和挂接、失败后的并发重试、物化和释放期间删除、收尾重入与旧代迟到回调。

## 中央执行与旧实例退休（桌面演进 §4.1）

```text
同一 session 的 create / restore / ensureReady → lifecycle 同步预留 → 唯一激活 → ready
stop / restart → 同步封住旧代准入 → 宿主预检 → 旧执行、投影和资源实际排空 → unloaded
    └─ 排队的显式恢复或 restart → 新一代；清理失败 → faulted，隔离且不再自动激活
窗口 detach → Main 保留原 Host → 写代校验 + 原 Host 封写并确认 CLI 空闲释放 → 显式交接
    └─ 无工作、无只读租约、无在途交接 → Main 回收；rebind 只变更窗口路由
```

- `SessionLifecycleController.hasPendingWork(sessionId?)` 同步查询指定会话或整个进程的生命周期占用。
  预检、启动、等待切代、无上下文加入者的异步归属验证、释放及未确认清理的 faulted 都算占用；
  单独的 ready / unloaded 不算。实际执行、交互、队列、后台工作、操作租约及 publisher 收尾仍由宿主汇总。
- 同工作区、同连接的并发恢复复用一个启动结果；create 必须亲自执行创建回调，不得冒用其他 flight 的结果。
  预检拒绝恢复原实例准入。显式 ensureReady 可等 stop 后重新恢复；旧投影的内部 initialize 在退休阶段
  返回 conflict，不能等正在排空自己的 release。异步归属校验结束时必须仍是同一可用代。
- `hasReleasedRuntime(id)` 是无 store 时的只读成功卸载证据：本 owner 发布过的当前代从 ready 真实释放到
  unloaded，且无错误、无占用、无新实例、未退出。未知、只有投影、启动失败的 discard 不构成该证据。
- `dispose(id, release)` 的显式回调也可排空只有历史投影的 unloaded 会话，同样先占位再调用；
  无回调且 unloaded 时保持幂等。idle restart 在调用宿主前就可由请求取得同一等待句柄。
- `shutdown(sessionIds, release)` 仅供进程资源 owner 调用；`sessionIds` 补充已有但未走过生命周期的实例。
  同步封住新激活、重启和对外准入，重入共享同一关闭结果。`release(id)` 直接释放当前实例，不回调 dispose。
  不复制持久预留：预留只由实际物化的宿主持有，晚到启动走原有失败清理，已在关闭的实例不再二次释放。
  未入册的预留释放失败，由物化宿主抛 `SessionLifecycleError("resourceReleaseFailed", …)` 保留两项原因；
  此时按 ID 清理既不能证明已释放，又可能触及其他实例，直接 faulted，不能继续恢复或报告空闲。

  ```text
  shutdown → 封写 → 已登记 flight（包括已摘除、预检、排队、归属验证）逐个结算
                   ├─ 尚未激活 → 拒绝；已激活未发布 → discard 结算，禁止发布 ready
                   ├─ 已发布 → 直接 release；已关闭 → 跳过；faulted → 保留隔离
                   └─ 所有会话都收尾后统一报告未确认的释放，普通启动失败不算释放失败
  ```

- 常驻池按实例和空闲窗口复核候选；等待旧实例摘除时的请求不取得旧实例的使用权。归还多会话租约
  先结清全部计数，再通知仍无租约的目标；一个回调失败不能跳过其他目标或泄漏进程计数。
  退出时池的 `shutdown()` 与生命周期、进程资源关闭并行发起：同步拒绝新请求及等待中申请，停止
  TTL/LRU 和重载通知，等待已发租约归还及去激活结算；是否安全释放仍由 lifecycle 判定。
- Main 只拥有 Host 路由与租约：进程回调绑定注册实例，写归属按 writeLeaseId 换代，旧回包、退订及失效
  不得影响新代。写前 `acquire(writeOnly: true)` 遇到异主直接拒绝，不唤醒对方创建只读订阅；
  接管请求携带原 writeLeaseId。每次独立只读 acquire 各持 lease，退订按 leaseId 收口在途 subscribe/read/resync；
  desktop-continuous 只透传现有帧，不复制投影、不改 web-remote-replayable 水位。
- `detachHostWindowIfRetained(windowId, hasWork=false)` 在有工作或只读租约时摘除窗口并标记全部 live owner；
  `setHostWorkPending(hostId, hasWork)` 只消费宿主事实，空闲回调可同步重入。交接期间不 rebind 旧 owner，
  请求窗口退出后不把回执交给新窗口。拒绝交接保留原租约，成功须匹配原写代且申请窗口仍在。
- 验收：双入口冷恢复和创建竞争、关闭预检失败、旧投影与关闭互等、跨代验证、未确认释放、
  无订阅但仍在执行、同 Host 多 attachment 单独退订、交接与重绑/退出/迟到消息竞争。场景不是运行记录。
