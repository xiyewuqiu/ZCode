# 本地执行组合根

## 状态

当前实现规格。本文描述 Window Host 本地执行组合和独立 Server Core 共用的服务工厂与释放边界，不改变 Main 启动接线、跨 Host 路由裁决或既有线协议。

## 1. 目标与非目标

本地执行必须由一个与 renderer attachment 解耦的组合根拥有。renderer 重挂、端口增删和 attachment 关闭只能改变连接资源，不能重新创建本地服务、Agent、Worker 或服务级网络传输。

目标：

1. 复用 `createLocalServices` 这一 Server Core/服务工厂；本地 Host 只拥有一个 `ServiceCollection` 组合实例。
2. 组合实例的 `start`、重复 `start` 和 `dispose` 具有幂等语义；并发启动共享同一个 Promise，不能产生第二个 Agent/Worker 或第二个服务级 transport。
3. 现有 session-resident bridge/owner 继续是本地会话写入权的唯一入口。组合根只持有原始执行服务，窗口 attachment 通过 Host 的既有受保护 facade 接入，不能把 attachment、MessagePort、terminal owner 或 Main 回调注入其他窗口。
4. 关闭顺序固定为：撤销 attachment/驻留 owner 写入权 → 停止本地服务接收新工作并等待任务/Agent 排空 → 关闭会话、终端、文件监听和其它服务资源 → 关闭服务级网络传输与剩余运行时资源。重复关闭复用同一 Promise。
5. 初始化失败必须释放已接管的资源，并将失败传给启动屏障；失败的组合不可被后续 renderer 重挂复用。

非目标：

- 不修改 `packages/shared` 中任何协议、schema、消息类型或 wire envelope。
- 不让 Main 持有业务执行状态，不把跨 Host lease/routing 移入服务组合根。
- 不把一个窗口的 MessagePort、attachment capability、terminal scope、browser/CUA bridge 或 remote connection 当作本地组合的共享资源。
- 不新增第二份 session/task 状态、队列、owner/lease 或 renderer 投影。

## 2. 所有者与边界

```text
Main 启动接线 / 跨 Host 路由裁决（外部 owner）
                    │ 仅提供进程启动所需的私有 platform ports
                    ▼
Window Host 本地执行组合根（唯一 owner）
  ├─ createLocalServices / Server Core service factory
  ├─ session-resident bridge + 原始 Agent owner
  ├─ ServiceCollection 级生命周期屏障
  └─ close 顺序与 dispose promise
                    │
                    ▼
每个 attachment 的 connection-scoped facade
  ├─ own MessagePort / connection scope / terminal scope
  └─ 关闭只撤销本 attachment，不释放组合根
```

组合根允许接收的依赖必须是本地 Host 的一次性、进程级或明确 window-scoped platform port；它不得保存 renderer 对象，也不得从参数接受任意窗口身份、connectionId、leaseId 或远程服务集合。session-resident owner 由现有 bridge 判定，服务组合不自行复制 owner 事实。

## 3. 生命周期契约

### 3.1 启动

- 第一次 `start()` 建立一次服务组合；后续并发或串行 `start()` 返回同一结果/同一 Promise。
- 只有组合根成功返回服务集合后，Host 才发布可用的本地 attachment；端口可以先到达并等待启动屏障，但不能触发第二次组合。
- renderer reload 只执行既有 attach；不得再次发送会造成本地组合初始化的路径。
- 初始化期间若收到关闭，组合进入 closing，未完成的启动不得在关闭后晚到创建 Worker、监听或服务资源。
- Desktop 的共享边界是 Host 注入的组合实例，不按路径、窗口或进程缓存 `createLocalServices`。`desktopWindowLifecycle.ts` 的 `resolveLocalService` 命中当前窗口或接回保留进程时，只经 `connectRenderer` 挂接端口；两个同时存活的窗口若分别走 `spawnHostProcess → InitLocal`，各自的 Host 仍会初始化一套服务。要实现跨进程只装配一次，需要 Main 按执行环境路由到同一服务宿主，并将各窗平台端口与其分离；组合实例和进程内启动表均不能提供该保证。
- 只有独立 Server 的 `createServerHostServices` 按本进程的任务库路径和规范 Source 身份合并启动，首次异步准备前占位；同一配置及同一组私有依赖复用服务和身份映射器的 Promise，配置、凭据来源、回查或活动上报口冲突时拒绝，不覆盖原注入。是否可用只看原集合生命周期，关闭中拒绝重开，启动失败完成回收或集合关闭后仅撤销本代。此屏障不持有窗口能力、不判定会话写权。

### 3.2 关闭

```text
close requested
  → mark closing / reject new local execution
  → detach attachment ports and revoke resident local owner
  → close services through disposeServiceResourcesAndWait
       封频道和后台输入 → 等待已进服务的 RPC、Bot 取消上传及索引收尾
       → task/syncer → Agent/Worker → terminal/session/file watcher/subagents
       → provider and managed runtime resources
  → dispose service-level network transport and remaining helper/runtime resources
  → settle one shared close Promise
```

`dispose()`（进程 exit 的同步尽力路径）与 `disposeAndWait()`（常规排空路径）必须共享同一关闭屏障；第二次调用不能重复调用服务实例的 dispose，也不能把关闭后的集合重新注册为可用。同步路径不能推迟到微任务才发起，仍须把实际返回的异步清理纳入屏障。窗口摘除不是服务退出，退出裁决沿用[总规格 §4.1.0](desktop-agent-evolution.md#410-多入口并发与退出裁决验收要求不代表已运行)。

### 3.3 工厂移交和失败

```text
createLocalServices → 逐项登记资源 → adopt(集合) → 装配完成且集合 open → ready
       │中断                         │关闭、替换或迟到
       └→ 携带回收屏障的失败          └→ 不发布，按集合身份立即回收一次
                 └──────────→ 等待已知回收结算 → 拒绝 start，禁止重启
```

- 同步工厂尚未返回就抛错时，由工厂启动排空；组合根与异步 Server Core 入口等待这次回收，保留原始异常及回收异常。构造阶段的配置资源随 ProviderRuntime 成功构造才移交；监听、自动归档、增强器、索引每项独立撤销，一项失败不能截断后续清理。
- 非 `desktop-local` 服务注册的原始 Agent 是 Source 连接的 authority，不得替换。HTTP 由可信连接 scope 进入请求上下文，Task、共用 syncer（含 rename/delete）、Session、AppControl 及 worktree 等内部调用在调用时按该 authority 取当前连接的 Agent；不缓存、不把连接写入注册表，事件订阅保持同步。无连接的后台工作仍归原 Agent；桌面只走现有 owner 装饰器。
- 回归场景：同一 Source 两个不同写权的连接交错调用 Task 发送、改名和删除，确认分别命中自己的连接门面；交错插入无连接后台调用仍命中原 Agent。重复订阅同步返回可撤销句柄，断开其中一端不影响另一端。此场景未运行。
- `adopt` 只在本次 starting 期间接收同一 open 集合。拒绝的异物或晚到集合立即交还释放入口，不能覆盖已认领对象；工厂已结束后另行到达的回调不得改写既有终态。关闭先封集合注册、频道发布、旧频道的新调用和订阅，再等执行链和索引停止，最后释放依赖；不借此撤销其他执行环境的归属。

## 4. 验收场景

1. 两次 `start()`（含并发）只调用一次 `createLocalServices`，返回同一个服务集合；只存在一个 Agent/Worker owner。
2. renderer reload 或第二个 attachment 不会重新创建服务组合；原组合继续服务，新的 attachment 只建立自己的 facade。
3. attachment A 关闭不会销毁 attachment B，也不会释放本地组合；最后 owner/Host 关闭才进入组合关闭。
4. attachment A 的 MessagePort、terminal scope、remote capability 或 browser/CUA bridge 不会出现在 attachment B 的 service overrides 中。
5. 组合关闭时先撤销 owner/attachment 写权限，再等待执行资源，最后释放服务级 transport；关闭请求重复到达仍只有一条释放链。
6. 服务工厂中途抛错时，已创建的服务/transport 被释放；后续重挂不能复用半初始化组合。
7. Main 仍负责启动接线与跨 Host 路由；协议文本与现有 session-resident owner/lease 行为保持不变。
8. `start → adopt → close → factory 返回`、`start → close → 迟到 adopt` 和 `adopt → factory 抛错` 都只释放原集合一次；启动失败不得早于已接管资源的清理结算。工厂与清理同时失败需保留两个原因。关闭期间及关闭后再次 start 不得返回曾经成功的集合。
9. `dispose()` 在进程退出的同步栈立即发起已接管资源的 best-effort 释放；常规 `disposeAndWait()` 等待真实收尾。关闭过程中再次请求关闭仍拿到同一 Promise。

10. 装饰 Agent 抛错、增强器创建后装配失败、归档 start 抛错：逐项记录回收次数；注入一个抛错的退订，确认索引、任务和 transport 仍各清理一次，启动保留两个错误。非 Task 的失败不得触发 Task 已关闭的库二次释放。
11. 对已发布的频道保留引用，关闭期间再次发布、调用和订阅都应被拒绝；完成后集合不再持有服务。工厂提前接管 A 却返回 B 时两者都回收，后续迟到 adopt 不得改写结果。
12. 同一 Source 的两个等价启动在准备期间、就绪后各取一次，核对 Promise、集合和映射器身份；不同 Source 不共享，替换回查口不接管；关闭期间拒绝重新装配，完成后可开新代。两个 Desktop 组合的父端口各自注册，装配失败或关闭只移除本组合的广播监听。
13. 在频道调用同步栈内触发关闭并挂起返回，另让 Bot 取消上传等待 Task；两者结束前不释放 Task、Agent 和终端。调用失败只交回原请求，不当作清理失败。重复关停只返回同一屏障；退出路径仍在当前栈发起清理。发布时改变外部 overrides 不得让已经校验的 Agent 退回共享实例，模型服务转调也按连接取 Agent。

### 4.1 可重复的进程内回归片段（验收源码，未执行）

在已有服务依赖的 Node TypeScript 环境中使用；不启动真实 Worker 或数据库。用显式闸门而非定时等待，覆盖关闭重入、迟到移交和失败后重复启动。

```ts
import assert from "node:assert/strict";
import { ServiceCollection } from "@zcode/services";
import { createLocalRuntimeComposition } from "@zcode/services/node";

const created = new ServiceCollection();
const gate = Promise.withResolvers<void>();
const cleanup = Promise.withResolvers<void>();
let starts = 0, closes = 0;
let nested: Promise<void> | undefined;
const owner = createLocalRuntimeComposition<ServiceCollection>({
  dispose: () => assert.fail("不应降级为同步退出"),
  disposeAndWait: () => {
    closes++;
    nested = owner.dispose();
    return cleanup.promise;
  },
});
const start = () => owner.start(async adopt => {
  starts++;
  await gate.promise;
  adopt(created);
  return created;
});
const first = start();
assert.equal(first, start());
const closing = owner.disposeAndWait();
assert.equal(closing, owner.dispose());
gate.resolve();
await gate.promise;
assert.equal(nested, closing);
assert.equal(owner.state, "closing");
cleanup.resolve();
await assert.rejects(first);
await closing;
await assert.rejects(start());
assert.deepEqual([starts, closes, owner.state, owner.services], [1, 1, "closed", undefined]);

const released: ServiceCollection[] = [];
const failed = createLocalRuntimeComposition<ServiceCollection>({
  dispose: () => assert.fail(),
  disposeAndWait: async service => { released.push(service); },
});
let late!: (service: ServiceCollection) => void;
const a = new ServiceCollection(), b = new ServiceCollection();
const failure = failed.start(async adopt => { late = adopt; adopt(a); return b; });
await assert.rejects(failure);
assert.equal(failed.start(async () => b), failure);
assert.throws(() => late(a));
assert.throws(() => late(b));
await failed.disposeAndWait();
const c = new ServiceCollection();
assert.throws(() => late(c));
assert.throws(() => late(c));
assert.equal(released.length, 3);
assert.equal(new Set(released).size, 3);
assert.equal(failed.services, undefined);
```

## 5. 实现落点

| 文件 | 职责 |
| --- | --- |
| `packages/services/src/localRuntimeComposition.ts` | 本地执行组合根：一次性 start、共享 close 屏障、工厂失败回收、组合生命周期状态 |
| `packages/services/src/node.ts` | 公开组合根类型/工厂，继续复用 `createLocalServices` 与既有服务释放入口 |
| `packages/services/src/collection.ts` | 服务集合生命周期守卫，拒绝关闭后注册/重复释放造成的隐式第二条路径 |
| `packages/desktop/src/host/index.ts` | 用组合根替换 InitLocal 内直接持有的服务初始化/释放引用；保留现有驻留 owner、attachment registry、Main 私有桥和远程 registry 边界 |

不得通过本规格引入新的 shared wire contract，也不得修改 Main 侧启动或跨 Host 路由文件。
