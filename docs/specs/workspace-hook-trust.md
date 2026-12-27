# Workspace Hook 手动 Trust 机制规格（Settings-centered）

> 状态：持久信任、软门禁、受管 worktree 和直接入口绑定均有源码入口（2026-12-27）。§24、§29 是验收要求，§25 是旧版本记录，不代表本轮验收。通用 App 工厂与协议 Host 的 rollout 不同，见 §26。
> 本文负责身份、摘要、执行与协议；[持久授权](./workspace-hook-trust-persistent-only.md)负责 Settings 行、提交与重验，[软门禁](./workspace-hook-trust-soft-gate.md)负责 turn 和会话图标。只允许精确声明的持久 Trust；临时放行、用户拒绝状态、停轮审核和补跑均已退役。

适用 CLI、协议 V4、Desktop/Web、远程工作区及无交互入口。关联：[深链边界](../security/deep-link-project-trust-boundary.md)、[创建目录确认](./project-creation-folder-confirmation.md)、[人工验收](../testing/workspace-hook-trust-manual-acceptance.md)。[早期交互原型](./workspace-hook-trust-demo.html)仅作历史资料。

## 1. 摘要

授权、配置和执行是三个独立问题。Settings 只展示静态持久记录；Runtime 按实际执行目录、声明、策略与 revision 决定本次能否运行。未获准的项目 Hook 不执行，普通任务不等待人工选择。

1. 从项目配置中发现 Hook，但先不把它转换为可执行 callback；
2. 对当前项目 Hook 声明形成不可变 `HookBundleSnapshot`；
3. 为 bundle 计算 `bundleDigest`，同时为每条 Hook 声明计算 `hookDeclarationDigest`；
4. 持久 Trust 以 `Trust identity + hookDeclarationDigest` 为权限 key，支持逐条审核；
5. 真实 dispatch 遇到 pending 声明只产生 `HookRunBlocked`，不阻塞 turn、不跳转。可写会话在 composer 权限按钮右侧显示 Hook 图标；展开浮层后可选择「去审核」或「忽略」，也可直接进入 `设置 → 钩子 → 工作区`；
6. 设置界面对可授权的未信任声明只提供持久 `Trust`，信任与配置开关保持正交；入口缺失或不可核验时不提供信任；
7. 关闭设置界面或客户端 attachment 暂时断开不产生安全决定；Hook 图标 dismiss 只是本地隐藏，不落盘；pending admission 可通过 continuous event 或 replayable snapshot 恢复。信任落盘只影响后续自然 Hook 事件，已经跳过的 SessionStart **不补跑**，最早在下一次真实 SessionStart 生效；
8. Hook 声明变化只使受影响的 declaration digest 失效；snapshot/bundle digest 仍用于保证 review 与 execution 一致；
9. 无交互环境默认 fail closed，必须通过显式 CLI 命令预先建立精确 Trust；
10. 企业/托管策略 deny 优先于任何用户授权；
11. 未信任声明的有效运行开关保持关闭且不可操作，展示或信任动作不得改写原始 workspace 配置；信任成功后按真实 `configuredEnabled` 恢复开关；
12. Desktop 使用 `desktop-continuous`，手机 Web 使用 `web-remote-replayable`；二者连接同一 Host/Runtime，审核命令通过可信 attachment 与 owner/stale-run 路由提交。

此设计授权的是 **设置页中展示的当前 Hook 声明**。如果声明能识别出直接入口脚本，授权同时绑定该脚本的当前内容（§12.9，D24）。
授权不覆盖入口脚本再加载的代码，也不覆盖无法识别入口的声明所引用的脚本。

---

## 2. 背景与现状

### 2.1 当前安全修复

`apps/zcode-cli/packages/adapters/src/config/project-config.adapter.ts` 当前分两条隔离路径处理项目 Hooks：

1. `loadProjectConfigFile()` 在检测到 `result.config.hooks` 时产生诊断，并把声明保存在独立 candidate/snapshot side-channel：

```text
config_project_hooks_pending_trust
Project hooks are pending workspace trust and remain blocked
```

2. `normalizeProjectConfig()` 仍从返回的 executable `RuntimeConfigPatch` 中剥离整个 `hooks` 字段；candidate 不会被配置合并器或 configured runner 消费。

该行为修复了以下攻击链：

```text
外部 deep link / 未信任目录
  -> 打开攻击者控制的 workspace
  -> 自动发现项目配置
  -> SessionStart Hook 在 startup 或 resume 路径执行 shell/process
```

因此，新的 Trust 机制不能只在 renderer 设置页增加开关，也不能只在某一个 turn 调用点临时判断。安全边界必须位于 **项目 Hook 从配置声明进入可执行 Runtime 之前，并覆盖所有 Hook dispatch 入口**。

### 2.2 设置页与 Runtime 的不同职责

Settings Service 与 Runtime Adapter 复用 discovery/canonical resolver。Settings 展示配置和精确持久记录，不持有执行权；Runtime 在可执行配置中剥离项目 Hook，并单独评估候选声明。

新模型必须明确区分：

```text
configuredEnabled  Hook 配置是否启用
trustState         当前声明是否通过 Trust admission
effectiveRunnable  本次上下文中是否实际允许执行
```

不能继续使用一个 `enabled` 同时表示“配置启用”和“安全允许执行”。

### 2.3 配置发现不是单文件模型

在 Git worktree 内，项目配置从当前目录向 worktree root 发现：

```text
<dir>/zcode.json
<dir>/.zcode/config.json
```

并按 root 到 cwd 的顺序合并；显式 `projectConfigPath`（目前主要由测试和少数构造链路透传）在 discovery files 之后追加，属于前向兼容能力，不作为 V1 UI 主路径。

**非 Git 目录的现有行为不同：** `getProjectConfigDirectories()` 最终只返回 `cwd`，不会把途中父目录加入发现范围。Snapshot builder 必须复用这一行为，不能自行实现“非 Git 也向父目录扫描”的另一套规则。

因此 discovery snapshot 不能只代表某一个 `.zcode/config.json` 文件，也不能只 hash 最终 UI 展示文本。完整 bundle 必须覆盖真实发现范围、来源、相对顺序和合并结果；逐条 Trust 的 declaration digest 也必须包含该 Hook 的 source、event、matcher、位置和全部已知执行语义。

### 2.4 Draft prewarm 与真实执行时机不同

V4 composer 会提前创建 draft session，但 draft prewarm 不执行 Hook。

`startup`、恢复时的 `resume` / `fork` 和压缩后的 `compact` 经过同一执行边界。`clear` 是预留 source；仅有类型不证明有独立调用点，见 §14.5。

本规格不在 draft prewarm 阶段自动打开审核界面。用户可以提前在设置页主动审核；当任何可能 dispatch workspace Hook 的真实入口到达时，Runtime 必须先完成 admission，再允许匹配该 source/event 的项目 Hook 运行。

---

## 3. 术语

### 3.1 Workspace Hook / Project Hook

来源于 workspace 项目配置发现范围内 `zcode.json`、`.zcode/config.json` 或显式 `projectConfigPath` 的 Hook。

本文统一称为 **Workspace Hook**；代码来源枚举建议使用 `project`，以保持与现有 `ConfigScope.Project` 一致。

### 3.2 Hook Bundle

对一个 workspace 本次配置发现得到的、所有与项目 Hook 执行有关的声明进行规范化后的集合。

### 3.3 HookBundleSnapshot

在 admission 之前创建的不可变内存快照。用户看到的摘要、canonical digest 和实际执行必须来自同一个快照。

### 3.3.1 Hook Declaration Digest

对单条 `CanonicalWorkspaceHookEntry` 的执行语义进行 versioned canonical serialization 后计算的 digest。持久 Trust 和逐条 revoke 以该 digest 为内容边界。

如果声明能识别出直接入口脚本（§12.9），脚本的相对路径和内容状态也进入该 digest。
声明不变、只改脚本内容，该条 Trust 同样失效。

`bundleDigest` 仍存在，但用于标识本次完整 snapshot、检测 review/execute 不一致和聚合诊断，不再作为 V1 唯一的持久 Trust 粒度。

### 3.4 Workspace Identity

Trust 的 workspace 维度身份：

- 本地 workspace：使用协议/服务层已有的 canonical `workspacePath` / `workspaceKey`；
- 远程 workspace：保留 `workspaceIdentity` 的 host 命名空间，路径取执行目录 `workspacePath`；
  远程 identity 永远不落入本地命名空间，也不进入受管 worktree 继承；
- 不允许仅用远程机器上的裸 path 作为身份；
- identity 对 Trust 服务应作为 opaque string，不由 Trust 服务自行猜测或重新拼接。

**Trust identity 与 workspaceKey 分离（2026-11-03，D23）：** Trust record 的读写键称为 Trust identity，
由共享 resolver `resolveWorkspaceHookTrustIdentity` 计算。远程 identity 保留 host 命名空间、路径取执行目录；
本地使用执行目录，本地且通过严格校验的 ZCode 受管 worktree 则归一为源仓库中对应的路径
（见 `docs/git/worktree.md`）。不能用调用方自报的其他 identity 查找或写入 Hook Trust。
review binding、command 路由、Security Revision 载体和远控仍按 `workspaceKey` 匹配。

### 3.5 Trust 生命周期

Workspace Hook 的授权只来自 user-owned Trust store 中的精确持久记录。`sessionId`、`taskId`、
`runId`、`reviewFlowId` 与 `interactionId` 只用于把一次审核命令绑定到当前可信 Runtime 快照，
不能扩大 Trust 的作用域。授权是否成立只取决于
`Trust identity + hookDeclarationDigest` 精确记录以及当前 policy/snapshot gate。

compact、resume、fork、new task 与 subagent 均不得生成或继承额外授权；它们只能重新使用同一
workspace identity 下仍匹配当前 declaration digest 的持久记录。受管 worktree 使用源仓库的
record，是 Trust identity 归一（D23）的结果，不是新的授权：record 集合与 digest 都不变，worktree 中
声明一旦变化，仍按条回到 pending。Runtime 重建后必须从 Trust
store bootstrap，并在读取完成前 fail closed。

### 3.6 Trust Record

用户域安全存储中的持久记录，表示某个 `Trust identity + hookDeclarationDigest` 已被用户选择信任。当前产品每次从 Hook 行建立一条精确记录。

### 3.7 Admission

项目 Hook 在进入 Runtime 可执行集合前的安全判定。Admission 与普通工具 permission、Hook 的 enabled 状态是不同维度。

---

## 4. Goals

1. 允许用户明确授权 workspace 当前 Hook 声明，而不是永久屏蔽所有项目 Hook。
2. 默认保持 fail closed，未授权项目 Hook 不得进入可执行路径。
3. deep link、普通文件夹打开、最近 workspace、remote workspace 使用同一 admission 边界。
4. 不在用户只浏览 workspace 或 composer draft prewarm 时打扰用户。
5. 用户未建立 Trust 时仍能继续使用任务，仅跳过 workspace Hook。
6. 项目 Hook 声明变化后自动要求重新授权。
7. UI 在现有 `设置 → 钩子 → 工作区` 中提供逐条 Trust，并以锁定关闭的有效开关表达未信任状态。
8. Headless/automation 有确定、可审计、无隐式提权的行为。
9. Trust 数据不写入项目仓库，避免项目自我声明为可信。
10. 保持 user Hook、plugin Hook、internal Hook 的现有行为和执行顺序语义。
11. 支持显式 revoke，且后续项目 Hook 执行及时停止获得 admission。
12. 形成可扩展的策略接口，允许未来加入 managed deny/allow policy。

---

## 5. Non-goals

1. 不验证完整供应链。只绑定能识别的直接入口脚本内容（§12.9）。入口脚本再加载的文件、解释器、二进制、依赖包和网络资源不在范围内。
2. 不为项目 Hook 建立新的 OS sandbox；Hook 仍使用既有 Hook executor 能力。
3. 不把 Hook Trust 合并进普通工具 permission prompt。
4. 不改变 workspace MCP 的既有信任策略。
5. 不改变项目 subagent profile 的 `permissionMode` 安全边界。
6. V1 不提供“永久信任该 workspace 内以后所有 Hook 变化”。
7. V1 不提供“按整个 Hook event 永久放行”的粗粒度授权；Trust 目标是实际 Hook 声明。
8. V1 不通过环境变量静默创建持久 Trust。
9. V1 不在 workspace 配置文件中写入 trust token、签名或 allowlist。
10. Revoke 不负责终止已经启动的外部 Hook 进程；进程取消属于后续独立能力。
11. 不为了识别脚本入口而解析通用 Shell 语法。无法识别入口的声明保持原有的声明级 Trust，不新增审批或阻断（D24）。

---

## 6. 威胁模型与安全原则

### 6.1 需要防御的场景

- 攻击者通过 deep link 诱导用户打开包含恶意 Hook 的目录；
- 克隆仓库后，首条消息触发 `SessionStart` Hook；
- 项目修改 Hook 配置后继续复用旧 Trust；
- Trust 之后声明不变，只替换 Hook 直接调用的工作区脚本，借旧 Trust 执行新代码；
- 远程 workspace 仅因路径相同而错误复用另一主机的 Trust；
- renderer/UI 被绕过，CLI 或协议调用直接创建 Runtime；
- draft prewarm 在没有明确用户意图时触发授权或执行；
- review 时展示一份配置，批准后执行时重新读取另一份配置；
- 企业策略明确禁止项目 Hook，但本地用户 Trust 将其覆盖。

### 6.2 安全原则

1. **Default deny**：没有明确 admission 结果就不执行项目 Hook。
2. **Runtime-enforced**：判定发生在 Runtime 可执行集合形成之前，不依赖 UI 自律。
3. **Content-bound**：持久 Trust 与当前单条 Hook declaration digest 绑定；bundle digest 用于 snapshot 一致性。
4. **Identity-bound**：Trust 与 workspace identity 绑定。
5. **Policy-first**：managed deny 高于用户 Trust。
6. **Snapshot consistency**：review、digest、执行使用同一不可变快照。
7. **No repository self-trust**：项目内容不能写入或声明自身 Trust。
8. **Explicit automation**：无交互环境只接受显式、可审计的预授权命令。
9. **Graceful refusal**：拒绝 Hook 不等于拒绝使用 workspace。
10. **Honest wording**：UI 必须说明授权的是 Hook 声明，不保证被调用脚本内容不变化。

---

## 7. 最终用户决策树

```mermaid
flowchart TD
    A["发现 workspace/project 配置"] --> B{"是否存在 project Hook candidates?"}
    B -- "否" --> N["无需 Trust；继续 Runtime"]
    B -- "是" --> C["冻结 HookBundleSnapshot Bn"]
    C --> D["解析真实 enabled gates，计算 bundle/declaration digests"]
    D --> E{"Managed policy mode?"}
    E -- "deny" --> P["blocked_policy"]
    E -- "允许评估" --> F["查询 persistent Trust"]
    F --> G{"即将 dispatch 的 enabled Hook 是否全部 admitted?"}
    G -- "是" --> R["激活同一 snapshot 中 admitted Hook"]
    G -- "否" --> H{"是否到达真实 dispatch 入口?"}
    H -- "否：draft/discovery" --> W["pending_trust；不自动打开"]
    H -- "是" --> Q["产生 HookRunBlocked；跳过 pending Hook；turn 继续"]
    Q --> K["投影 pendingCount；会话提示可按需进入 Hooks 设置"]
    K --> L{"用户是否逐条点击 Trust?"}
  L -- "是" --> J["创建/复用 immutable review generation，或按 §16.2 走 workspace grant"]
    J --> M["重验 identity + bundle + declaration，写 persistent record"]
    L -- "否/关闭/断连/超时" --> V["不写 Trust；pending admission 保持"]
    L -- "修改 editable toggle" --> U["原子写配置；generation n superseded"]
    U --> C2["重新 discovery，构建 Bn+1 与 generation n+1"]
    C2 --> F
  M --> R2["提升 revision；只影响下一次自然事件"]
    R --> Z["与 user/plugin/internal Hook 按 provenance 顺序执行"]
    P --> Z
    Q --> Z
```

### 7.1 Dismiss、断连与终止语义

以下事件不是 Trust decision：

- 关闭或离开设置页；
- desktop renderer reload；
- mobile Web 页面刷新或 replayable attachment 暂时断开；
- 同一 Runtime 仍存活时的 transport gap/reannounce。

这些事件都不写 Trust、不调用通用 `cancel`，pending admission 保持有效，并从 Runtime projection/snapshot 恢复。

只有以下事件终结当前 review generation：

- 用户对精确选中声明提交持久 Trust；
- configured toggle mutation 成功提交后，旧 generation 被 `superseded` 并由新 generation 替换；
- `WORKSPACE_HOOK_REVIEW_TIMEOUT_MS` 到期，仅使 immutable request 过期，不写任何用户决定；
- session 明确取消/删除；
- Runtime/Host 进程终止。后续 resume 重新 discovery/evaluate，用户再次请求审核时才生成新的 interactionId。

### 7.2 审核中 Toggle 的原子替换

审核中的 toggle 不修改旧 immutable snapshot。对于 `editable=true` 的当前 workspace `.zcode/config.json`：

```text
acquire workspace review mutation lock
  -> validate proposed config in memory
  -> atomic write temp + fsync/close + rename
  -> rebuild discovery snapshot Bn+1
  -> mark generation n superseded
  -> atomically install generation n+1
  -> re-evaluate persistent Trust
  -> preserve renderer presentation state
```

约束：

- 旧 interactionId 的迟到 response 返回 `workspace_hooks_review_superseded`，不得写 Trust；
- disable 后的新 snapshot 中该 declaration 不得从旧 enabled snapshot 执行；
- enable 后若 declaration 未 Trust，则进入新 pending generation；
- 如果写入或重建失败，当前任务 fail closed，旧 generation 不可继续执行，UI 显示配置写入/解析错误；
- `bundleDigest` 继续包含 configured gates，不为迁就 UI toggle 削弱 snapshot identity。

### 7.3 没有项目 Hook 的语义

不得创建空 review flow 或无意义 Trust Record。设置页可以展示普通空状态。

## 8. 已采纳的产品与架构决策

### D1. Trust 粒度

**采纳：** `Trust identity + hookDeclarationDigest`，只支持逐条持久 Trust。

辅助标识：`bundleDigest` 用于冻结完整快照、关联 pending request、校验 response 和执行一致性，但不是允许未来 bundle 整体变化的永久授权。

理由：

- 逐 Hook 审核让用户能明确看到自己信任的是哪一条命令；
- 单条 Hook 变化只需要重新审核受影响声明，避免无关 Hook 被整体打回 pending；
- workspace identity 防止相同命令在不同本地/remote workspace 间错误共享 Trust；
- declaration digest 必须包含 event、matcher、source、顺序和所有执行相关字段，防止“看似同名但执行语义不同”的声明复用 Trust；
- 每次 mutation 必须绑定显式选中的精确 declaration；现行 UI 每次只提交当前行。

### D2. 询问时机与承载界面

**采纳：** 信任操作统一发生在 `设置 → 钩子 → 工作区`。任何真实 workspace Hook dispatch
入口发现 pending 声明时，本轮只产生 `HookRunBlocked` 并继续 turn；Host 不阻塞 turn、
不强制打开设置。用户从 composer Hook 图标浮层选择「去审核」后才导航。

实际调用点与预留 source 见 §14.5；其他 Hook event 的每次 dispatch 也要过 §14.6。

不采用任务聊天页的独立 Trust Dialog。

理由：

- Trust 是 workspace Hook 的长期安全状态，和 Hook 来源、配置、启停、撤销属于同一设置上下文；
- 打开 workspace 或 draft prewarm 不自动导航到 Hooks 设置；
- Runtime 的强制边界按所有 execution entry point 定义，不按某一产品路径定义；
- 设置页只是决策入口，安全判定仍由 Runtime/Trust Service 强制执行。

### D3. 用户操作集合

**采纳：**

- `Trust`：只持久信任当前 workspace 中当前行的精确 Hook declaration；
- `Enable / Disable`：只修改 configured 状态，不隐式创建或删除 Trust；未信任时有效运行开关显示关闭且不可操作；
- `Revoke`：底层保留精确撤销能力，但当前 Hook 列表不显示撤销按钮；
- 关闭设置、忽略提示、超时或断连均不构成用户决定，也不写负向状态。

V1 不提供 `Always trust this workspace`，也不提供对未来新增 Hook 的 wildcard。

理由：

- 只保留可解释、可审计的逐条持久授权；
- configured toggle 与 Trust 分离，避免“开关一开就执行未知代码”；
- 所有动作都映射到清晰、可测试、可撤销的状态。

### D4. 未获准时的任务行为

**采纳：** 未授权只跳过对应项目 Hook，任务继续；不产生“用户拒绝”的持久记录。已获准后的执行错误另按 §14.6 处理。

理由：

- Hook 通常是增强能力，不应劫持 workspace 的基本可用性；
- 用户可以在不执行未知代码的前提下查看和修改项目；
- 与当前“项目 Hook 被忽略但任务可用”的安全基线兼容。

### D5. 配置变化语义

**采纳：** 重新构建 snapshot；变化后的 declaration digest 不命中旧 Trust，未变化的 declarations 可以继续命中。

细化：

- `command`、process `args`、command `async`/`shell`、归一后的 timeout/max-output、event、matcher、source identity 或语义顺序变化：对应 declaration 需要重新审核；
- 仅 `configuredEnabled` 变化：不删除持久 Trust；重新启用时仍可命中相同 declaration digest，但 effectiveRunnable 仍由 enabled 与 policy 共同决定；
- 新增 Hook：新 declaration 为 pending，不影响未变化 Hook 的持久 Trust；
- 删除 Hook：记录可保留用于审计，但当前状态不再展示为 active；
- 尚未开始真实 turn 的 draft session：失效并重建 snapshot；
- 已开始的活跃 session：保持启动时获准的不可变 snapshot，不热替换磁盘新声明；
- 后续显式 reload/restart：使用新 snapshot 并逐条重新判定。

理由：

- 防止批准后替换命令；
- 降低 bundle 中无关变化导致的重复审核；
- 保持 configured、trusted、effective 三个维度独立。

### D6. Revoke 语义

**采纳：** 支持逐条 revoke 和 workspace 范围批量 revoke。

逐条 revoke：

- 删除目标 `Trust identity + hookDeclarationDigest` 持久 Record；
- 后续尚未开始的目标 Hook execution 立即 blocked。

批量 revoke：

- 删除当前 workspace identity 下指定或全部 declaration records；
- 不强杀已启动的 Hook 进程。

理由：

- 与设置页逐 Hook 状态和操作保持一致；
- 立即阻止未来执行符合用户预期；
- 强杀外部进程需要可靠 process ownership、cancel 和清理合同，超出本规格范围。

### D7. Headless / Bot / Automation

**采纳：** 默认 fail closed，并提供显式 CLI Trust 管理命令。

理由：

- headless 没有可信交互界面，不能自动选择 Allow；
- 通过命令预授权比环境变量更可审计；
- CI 可以显式查看 digest，再决定是否 trust。

### D8. Remote identity

**采纳：** Remote 使用 `workspaceIdentity`，不使用裸 remote path。

理由：

- `/repo` 在不同 remote host/container 中不是同一信任主体；
- 现有协议已经提供远程 workspace identity，应复用而不是再发明一套 host key；
- 本地与远程 Trust 记录天然隔离。

修订（2026-11-13，CR-01）：Trust 键为 `<identity 的 host 部分>:<执行目录>`，由 `remoteWorkspaceTrustIdentity` 计算。
调用方 identity 中的路径不参与授权，与执行目录不一致或含 `..` 时都不会退回本地裸路径，
不同 host 也不会因为执行目录相同而共用记录。host 部分的真实性仍由连接层负责，本规则不校验。
带 `remote:` 前缀但无法解析的 identity 原样作为键，同样不进入本地或受管 worktree 分支。
会话审核命令的远程 target 必须等于本会话的 workspaceKey，并按本会话执行目录解析，其他远程 key 判为 snapshot mismatch。

### D9. Trust 持久化位置

**采纳：** 独立用户域安全存储，不写 workspace，不随普通设置同步。

默认文件为受信 CLI storage root 下的 `security/workspace-hook-trust-v1.json`。必须走用户数据目录解析器，不硬编码 `$HOME`，不允许项目覆盖。

理由：

- workspace 内容不能自我建立 Trust；
- 普通设置同步到另一台机器会扩大授权范围；
- 独立 schema、文件权限、原子写入和迁移更容易审计。

### D10. 企业策略优先级

**采纳：** `managed deny > user trust > default deny`。

理由：

- 管理策略必须能建立不可被本地用户覆盖的组织安全边界；
- 用户 Trust 只在策略允许用户决策时生效；
- 即使已有 Trust Record，policy deny 也必须显示为 blocked，而不是 trusted。

### D11. 持久 Trust 生命周期

**采纳：** Workspace Hook 的唯一授权事实是 user-owned store 中的精确持久 Trust；
session/task 生命周期不会创建或继承授权。

- 当前 session、compact、resume、fork、new task 与 subagent 都不创建新的授权种类；
- Runtime bootstrap 从 Trust store 加载记录，并以 security revision 使内存 evaluation 失效/刷新；
- declaration digest 变化后旧记录不再授权新声明；
- 页面关闭、进程内 session 关系或 attachment 生命周期都不能扩展 Trust；
- Trust store 尚未 ready 或加载失败时一律 fail closed。

### D12. 审核期间的 Configured Toggle

**采纳：** 保留可编辑 toggle；toggle 成功提交后，旧 review generation 被 supersede，并对原子写入后的配置重建 snapshot 与 pending request。

采用 `reviewFlowId + generation + interactionId`：

- `reviewFlowId` 表示用户看到的连续审核流程；
- 每个 immutable bundle 使用递增 `generation` 和新的 `interactionId`；
- UI 可以保留窗口、滚动和展开状态，但安全响应只对当前 generation 有效；
- persistent Trust 仍按 declaration digest 复用，configured gates 仍进入 bundle digest。

不采用“从 bundle digest 删除 configuredEnabled”，因为这会让 bundle 无法准确表示本次可执行集合；也不采用 V1 全程冻结 toggle，因为设置页正是用户理解和修正 Hook 配置的主要入口。

### D13. Desktop / Mobile 多端交互边界

**采纳：** Desktop 与手机 Web 连接同一个 Host/Runtime，均实现响应式 `设置 → 钩子 → 工作区` 审核 UI；delivery 与恢复语义按可信 attachment 区分。

- Desktop：`clientMode=desktop-continuous`，通过 direct continuous projection 更新 Hook 图标与 Settings store；
- Mobile Web：`clientMode=web-remote-replayable`，从 conversation snapshot/resume 恢复 pending review；
- pending review 对同 task 的 capable 在线客户端可见，但不阻塞 turn；
- 任一经过认证且声明 UI capability 的 attachment 可提交决定；
- response 经 owner/lease/stale-run 路由到唯一 Runtime，必须携带 workspace identity、remote session、task/session、run、interaction generation 等关联信息；
- relay 与 desktop main 只透传/路由，不持有 Trust、snapshot 或 pending review 业务状态；
- 多端并发 decision 只接受当前 generation 的第一次有效提交。

旧或不支持该 UI 的客户端只能展示兼容提示，不能自动回答；若没有 capable client，request 等待到安全 deadline 后过期，不写负向决定。

### D14. Execution Gate 与 Security Revision

**采纳：** 宿主级 security revision 的比对与授权索引只走内存；它不替代 D24 要求的直接入口复核。

- 每个宿主进程创建随机 `coordinatorEpoch`；
- 每个 workspace identity 维护单调 `counter`；
- persistent Trust grant/revoke、policy revision 变化时递增；
- Runtime admitted cache 保存最近验证 revision；
- revision 相同且 declaration 在 admitted set 内时，O(1) 完成该层检查；
- revision 不同则用内存中的 Trust/policy index 重新评估，不重读 Trust store、不访问网络或重新 discovery；绑定入口者另按 §14.6 复核文件，异步返回后再过 revision gate；
- 未通过时在 `HookRunStarted` 与 background dispatch 前产生 blocked lifecycle。

### D15. Soft-gate Activation 契约

> turn 永不停等审核；pending hook 本轮跳过（`HookRunBlocked`），turn 立即
> 执行；用户从图标浮层选择「去审核」或在 Settings 发起逐条信任时，才按需请求或复用 review flow（workspace grant 例外见 §16.2）。
>
> **当前 `activate()` 契约：** 只等待 Trust store bootstrap 与内存评估完成；发现 pending
> declaration 时不创建或等待人工 review，本轮在执行边界产生 `HookRunBlocked` 后跳过。
> 用户随后可通过 Hook 图标浮层主动开启 review flow，该操作不恢复或补跑已经跳过的 Hook 事件。

### D16. Review 单调性单一裁决函数（收敛漂移）

同一套 review 单调性规则（同 flow 按 generation 单调；equal generation 视为幂等
replay/corrupt 拒收；跨 flow 属于 Runtime 换代，需要 epoch 边界裁决）由 shared 纯函数统一。
当前镜像消费方只有 bootstrap product projection（事件回放）与 renderer review store（binding
展示）；prompt-turn observer 已随软门禁删除。

**采纳：** 裁决与应用分层，两个镜像消费者共用 shared 的 `workspace-hook-review-monotonicity`：

```text
裁决（纯函数，单一来源）：输入 current {reviewFlowId, generation, interactionId}
                          与 candidate 同构三元组，输出：
  no_current            -> 无当前权威，candidate 接管
  same_flow_advance     -> 同 flow 更高 generation，接受
  same_flow_replay      -> 同 flow 同 generation 且同 interactionId，幂等 replay
  same_flow_conflict    -> 同 flow 同 generation 但 interactionId 不同，违反 controller 单调性
  same_flow_stale       -> 同 flow 更低 generation，迟到事件
  cross_flow            -> 不同 flow，Runtime 换代；由调用方按 own epoch 证据裁决

应用（各消费方保留）：projection cross_flow -> drop（等待 onSessionResumed 清空）
                     store        cross_flow -> 接受（新 Runtime 权威覆盖旧 binding）
                     replay/conflict/stale  -> 两方一致忽略
```

core flow registry 是 mutation 契约 owner（supersede/validate 语义），不强制改用本函数；新增
镜像消费方时必须消费本函数。事件 order（sequenceNumber）由 product projection 保持，store
的连接生命周期仍归 store。

**暴露路径约束：** `@zcode/shared/workspace-hook-review-monotonicity` 与 `@zcode/shared/workspace-hook-mutation` 使用各自的公开子路径，不经 discovery barrel 二次导出。曾因通用 alias 先匹配而出现子路径解析失败；现行 [CLI build](../../apps/zcode-cli/packages/cli/scripts/build.mjs) 通过 `workspaceAliases` 从 [shared exports](../../packages/shared/package.json) 派生子路径，再加入根别名，不维护第二份手写清单。

**toggle 错误归属（TR27）：** controller 透传 `WorkspaceHookMutationError.code`。写盘前的 `snapshot_mismatch` 不得误报 `config_write_failed`。内部 telemetry 区分 mismatch 和其他 toggle 失败，`errorMessage` 为可选诊断，受 §23.3 限制；不向客户端透传底层异常。

### D17. Hook 配置 schema 与适配层

[适配层 schema](../../apps/zcode-cli/packages/adapters/src/config/schema.ts)保留配置装载诊断所需的 `hooksSchema`；[项目配置入口](../../apps/zcode-cli/packages/adapters/src/config/project-config.adapter.ts)通过共享 `workspaceHooksConfigSchema` 解析候选。两边的执行字段与默认值须一致，不允许由适配层独立扩展授权范围。

2026-08-07 的跨实例 Zod 声明生成问题是当时保留副本的原因，不是当前版本差异的证据。现行 adapters 与 shared 均声明 `zod` 4.6.5；版本一致也不证明已去掉本地诊断副本。

### D18. Runtime Admission 权威

**采纳：** Runtime admission 只依赖当前 immutable snapshot、持久 Trust index、managed policy
和 workspace security revision。task/session 生命周期不创建任何授权记录，也不扩展 Trust
作用域。`InMemoryWorkspaceHookPolicyProvider` 的可变 API（set/clear policy + subscribe revision
链路）仍是 managed policy 扩展点，不属于用户 Trust 状态。

### D19. 持久 Trust 展示语义统一

Settings 静态快照与 Runtime review item 统一使用 persistent-only schema。用户可授权状态只有
`pending_trust -> trusted_persistent`；其他 blocked/revoked/stale 状态是安全评估结果，不是另一种
用户授权。

**采纳：** 未信任行只显示逐条“信任”按钮和锁定关闭的有效运行开关；持久信任成功后按钮
消失。UI 不展示 Trust 状态 badge 或运行预期 badge；Settings 行只根据静态 snapshot 与持久
Trust store 呈现事实。

### D20. Runtime / Settings digest parity 测试职责

[Adapters parity 用例](../../apps/zcode-cli/packages/adapters/tests/workspace-hook-digest-parity.test.ts)以真实 Runtime 配置产物对比 Settings 装配公式；单独比较 Settings builder 的两个镜像不能证明跨端一致。绑定入口脚本的异步路径另见 §12.9、CFG37。

### D21. Dismiss 不改变 Trust

Hook 图标 dismiss 只是 renderer 本地隐藏，key 为 `sessionId + bundleDigest`；关闭设置、超时或
断连也不写 Trust。撤销只删除精确持久记录并回到 pending admission。产品若未来需要
workspace 级“不要再提示”能力，应作为可见、可撤销的用户偏好另行设计，不得扩展 Trust
状态机或使用模糊 source/event 权限键。managed 组织级黑名单继续由 `blocked_policy` 表达。

### D22. Settings 只展示可证明的持久事实

`hooksService.readPersistentWorkspaceHookTrustDigests` 只读取 user-owned Trust store；这是设计边界，
不是缺失运行态查询。Settings 只根据静态 snapshot 判断当前 declaration 是否已持久信任，
不得新增 task/session 授权查询，也不展示“将会运行/不会运行”等跨越 policy、configured gate
和未来事件的推导徽章。

### D23. 受管 worktree 继承源仓库 Trust（2026-11-03）

**采纳：** 本地 ZCode 受管 worktree 通过严格校验后，Trust identity 归一为源仓库中对应的路径，
直接命中源仓库已有的 Trust record，不需要重新审核。

**解析规则**（`resolveWorkspaceHookTrustIdentity`，唯一实现位于 `packages/shared`）：

```text
输入 { workspacePath, workspaceIdentity? }
  ├─ 合法远程 identity                          → <identity 的 host>:<workspacePath>，到此结束（CR-01）
  ├─ 带 remote: 前缀但无法解析的 identity     → 原样返回，到此结束（不进入本地命名空间）
  ├─ 其他自报 identity                          → 忽略，按以下本地规则计算
  ├─ 不在受管根目录 <root>/<bucket>/<name>/ 下 → 返回 workspacePath
  └─ 以下全部成立 → 返回 <源仓库 toplevel>/<relative(worktree 根, workspacePath)>
       1 <worktree 根>/.git 是普通文件，内容为 gitdir: <common>/worktrees/<id>
       2 <common>/worktrees/<id>/gitdir 解析后指回 <worktree 根>/.git（反向链接）
       3 <common>/worktrees/<id>/commondir 解析后等于 <common>
       4 <common> 的父目录 <源仓库 toplevel> 存在，且 <源仓库 toplevel>/.git 就是 <common>
       5 以上所有路径按 realpath 比较；Windows 按平台规则规范化大小写与分隔符
     任一条不成立 → 返回 workspacePath（不继承），只记 debug 日志
```

- 文件读取全部异步，通过调用方注入的只读文件端口完成。CLI 遵守 adapter 边界，不在业务模块中直接使用 `fs`。
- 校验失败时只是"不继承"，退回 worktree 自己的路径作为身份，不会产生额外授权。
- 只覆盖 ZCode 受管 worktree。用户自建的 linked worktree 与 symlink 仍按 CFG21 处理，不扩大 Trust。

**语义：**

- 源仓库与它的所有受管 worktree 共用同一组 record。在 worktree 中授予或撤销 Trust，对源仓库和其他 worktree 同时生效。因此 worktree 的审核行要写明："信任将同时作用于源仓库 <路径> 及其 worktree"。
- Settings 审核入口（2026-11-18，ZP-20261110-06）：Settings 行的 workspace key 仍是项目，发现目录跟随 Runtime。从 worktree 任务点「去审核」时，导航意图带上会话 cwd；钩子设置页在该项目范围下调用 `loadHooks({ workspacePath: cwd, workspaceIdentity: 项目 key })`，与 Runtime 得到同一 bundle、declaration digest 与 reviewItemId，行内「信任」因此走会话审核通道。该说明放在列表上方的审核风险提示中（§16.3），只在按 worktree 发现且有待审核行时显示。该模式只允许信任，不提供配置写操作，也不被其他项目的审核绑定自动切换范围；手动切换范围或经侧栏重新进入时丢弃 cwd。详见 `docs/git/worktree.md` §7.3。
- declaration digest 规则不变。source 路径本来就是相对 workspace 根目录计算的（`packages/shared/src/workspace-hook-digest.ts` 的 `normalizeRelativeSourcePath`），所以同一份已提交的配置，在源仓库和 worktree 中得到相同的 digest。源仓库里尚未提交的 Hook 修改不会出现在 worktree 中，两边 digest 不同，worktree 中的这一条回到 pending。
- 企业 policy（D10）同样按 Trust identity 评估。
- 一次 Trust 变更会提升该 Trust identity 下所有 runtime 的 Security Revision。Runtime 侧要登记 `Trust identity → workspaceKey[]` 映射，确保源仓库的变更能通知到 worktree 的 runtime。
- CLI 的 snapshot builder 与 `hooksService` 的 Settings 路径必须调用同一个 resolver。D20 的 digest parity 测试要补上 worktree 场景，验证两侧得到同一个 Trust identity。

**理由：** worktree 里已提交的配置与源仓库同源。反向链接校验保证任意目录都无法冒充源仓库，因为攻击者必须能写入源仓库的 `.git` 目录才能做到。如果不继承，每新建一个 worktree，用户都要把同样的 Hook 重新审核一遍。

### D24. Trust 绑定直接入口脚本内容（2026-11-13）

**背景：** 声明 `bash .zcode/hook.sh` 被信任后，只替换 `.zcode/hook.sh` 的内容，declaration digest 不变，
旧 Trust 继续放行新脚本（ZP-20261110-06）。

**采纳：**

- 能识别直接入口脚本的声明（规则见 §12.9），把入口的相对路径和内容状态加入 declaration digest。
  内容变化后，下一次 discovery 得到新 digest，该条回到 `stale_digest`，用户在设置页或 CLI 重新信任后恢复。
- 入口脚本不存在或无法读取完整内容时，没有可供审核的内容：拒绝建立 Trust，也拒绝派发
  （reason `workspace_hook_script_unavailable`）。文件出现后按实际内容生成 digest，由用户首次信任。
  “脚本不存在时命令预期会失败”不作为放行依据。
- 每次 dispatch 前，在实际执行 cwd 下复核同一个入口。已信任的脚本被删除、无法读取或内容变化时，本次
  `HookRunBlocked`，不创建进程（§14.6）。所以会话进行中替换或删除脚本也不会执行。
- 无法识别入口的声明保持原有的声明级 Trust：digest 不变，不复核，不阻断，不新增逐次审批。
  这是已知限制，写在 §12.8 和用户文档中。
- Runner 的启动方式不变。command Hook 仍交给 shell，process Hook 仍按 argv 执行。识别结果只用于
  digest 和复核，不改写执行内容。
- 只绑定入口位置。其他参数（日志、状态、数据文件）不读取，也不进入 digest。Hook 写自己的数据文件不会使 Trust 失效。
- 能识别入口的现有声明在升级后 digest 改变，需要重新信任一次。不能识别的声明不受影响。

**未采纳：**

| 方案                                  | 理由                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| 无法识别入口时禁止持久 Trust          | 等于为现有 Hook 新增逐次审批或阻断，超出工单要求（重新授权）；也会迫使实现解析通用 Shell 语法 |
| Runner 改为按识别出的脚本计划启动     | 改动执行语义和兼容面，曾导致解释器参数、变量展开和路径语义的多轮返工                          |
| 识别命令中所有像路径的参数            | 会误绑定日志、状态等数据文件，Hook 写文件后 Trust 自行失效                                    |
| hash 整个 `.zcode/` 目录              | 无关文件变化也要求重新信任；目录外的脚本仍不覆盖                                              |
| 只在会话开始时绑定，dispatch 时不复核 | 会话中 `git pull` 或 Agent 改写脚本后，后续 Hook 执行新代码                                   |

**剩余风险：** 无法识别入口的声明、入口脚本再加载的文件、工作区外的文件，以及复核完成到子进程打开文件之间的窗口，
都不在保证范围内。审核行仍只展示声明，用语保持 §12.8。

---

## 9. 未采纳方案与决策理由

| 决策点            | 未采纳方案                                  | 未采纳理由                                                                                                           | 后续可重审条件                                          |
| ----------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Trust 粒度        | 永久信任整个 workspace                      | 后续新增或替换 Hook 会自动获得执行权，授权范围随项目内容增长                                                         | 有签名策略、受控仓库身份或发布者策略                    |
| Trust 粒度        | 仅按 digest、跨 workspace 信任              | 相同声明可在不同 workspace/remote 中复用，缺少项目身份边界                                                           | 存在全局发布者签名和可信 publisher identity             |
| Trust 粒度        | 只按完整 bundle 做 all-or-nothing Trust     | 任一无关 Hook 变化都会使全部 Trust 失效；无法支持逐条审查与 revoke                                                   | 产品重新明确要求极简 bundle-only 模型                   |
| Trust 粒度        | 按整个 Hook event 放行                      | 同一 event 下可能有多个不同命令，授权对象过宽                                                                        | 有受控 event policy 且禁止任意命令                      |
| 交互位置          | 任务聊天页独立 Trust Dialog                 | 与 Hook 配置、来源、toggle、revoke 分离；产生第二套管理入口，且不符合现有设置设计                                    | 任务页必须支持无法进入设置的特殊 Host                   |
| 交互位置          | 单独的 Runtime Inspector / 决策流程页       | 信息密度和视觉改动过大，不符合现有设置产品风格                                                                       | 仅作为内部调试工具，不作为用户界面                      |
| 询问时机          | 打开 workspace 立即自动打开审核             | 仅浏览目录就被打扰，此时不一定会创建任务或执行 Hook                                                                  | 产品要求进入 workspace 前统一完成代码信任               |
| 询问时机          | Draft prewarm 时自动打开审核                | prewarm 是性能优化，不应产生用户可见安全副作用                                                                       | prewarm 被重新定义为显式用户动作                        |
| 询问时机          | 每次 Hook 执行前询问                        | 高频打扰，改变 Hook 时序，难以处理 non-interactive event                                                             | 引入高风险 Hook 分级且确有逐次确认需求                  |
| 用户选项          | `Always trust this workspace`               | 忽略未来声明变化，风险表达不诚实                                                                                     | 引入明确警告、仓库签名或 managed policy                 |
| 拒绝行为          | 阻止整个 session 创建/首个 turn             | Hook 不是 workspace 基础功能；会迫使用户执行未知代码才能使用项目                                                     | Hook 被定义为项目启动硬依赖并有安全替代流程             |
| 拒绝行为          | 静默当作无 Hook                             | 用户难以理解项目自动化为何没有运行                                                                                   | 仅用于明确兼容模式并保留可见诊断                        |
| 配置变化          | 活跃 session 热加载新 Hook                  | 新命令未经过批准，容易产生 review/execute 不一致                                                                     | 新 snapshot 重新 admission 后才允许显式热加载           |
| Revoke            | 只删除记录，不影响活跃 Runtime 的后续事件   | 用户点击 revoke 后 Hook 仍继续获得 admission                                                                         | 无                                                      |
| Revoke            | 强杀所有已启动 Hook 进程                    | 缺少统一、安全的进程归属与清理保证                                                                                   | Hook executor 拥有可靠 process-group cancellation       |
| Headless          | 未信任时自动临时放行                        | automation 会成为绕过交互安全边界的通道                                                                              | 仅在 managed policy 控制的封闭环境                      |
| Headless          | 环境变量永久信任                            | 容易由父进程或 CI 模板静默扩权，审计弱                                                                               | 受保护的短期签名 token                                  |
| Remote            | 仅按 remote path                            | 不同主机或 container 的相同路径会冲突                                                                                | 永远不建议；至少需要 host/workspace identity            |
| 持久化            | 写入 `.zcode/config.json`                   | 仓库可以提交自我信任                                                                                                 | 永远不建议                                              |
| 持久化            | 复用普通 settings store 并云同步            | 授权可能扩散到未审核机器，安全记录与偏好混合                                                                         | 有设备绑定、加密和跨设备授权设计                        |
| Digest            | 只 hash command 字符串                      | 忽略 event、matcher、timeout、source、顺序等执行语义                                                                 | 无                                                      |
| Digest            | hash 整个配置文件原始字节                   | 无关格式或非 Hook 设置变化会重复询问，多文件合并语义不清                                                             | 产品希望任何项目字节变化都重审                          |
| Digest            | hash Hook 引用脚本的依赖闭包                | 依赖闭包不可完整枚举，容易制造虚假安全感；只绑定能识别的直接入口脚本（D24、§12.9）                                   | 有受限执行模型或可验证依赖图                            |
| 交互基础设施      | 复用普通 tool permission 类型               | Trust 生命周期、持久化和摘要结构不同，容易混淆安全概念                                                               | 可复用 broker/queue，但不复用领域事件类型               |
| 审核中 toggle     | 从 bundle digest 删除 configured gates      | bundle 无法表示真实可执行集合，削弱 review/execute identity                                                          | 只有 bundle 不再承担 snapshot identity 时               |
| 审核中 toggle     | 整个 pending 期间冻结所有 toggle            | 实现简单但阻断用户在审核入口直接修正配置                                                                             | 若 supersede/rebuild 实现无法在 V1 安全落地             |
| 多端交互          | 手机端永远只读、只能回桌面决定              | 与现有 blocking permission/elicitation 的多端 owner route 不一致，也不满足移动端 UI 约束                             | 产品明确禁止移动端做持久安全决定                        |
| 多端交互          | 为手机单独创建 Agent Runtime/Host           | 破坏 shared-host 与 workspace identity 边界                                                                          | 更新远控架构并完成独立安全评审                          |
| Digest 版本       | 执行语义 minor 变化继续命中旧 Trust         | 旧 record 只有 digest，通常无法证明新字段默认值与旧授权等价                                                          | 有可验证 migration proof 和旧 canonical 数据            |
| 策略优先级        | 用户 Trust 覆盖 managed deny                | 破坏组织策略权威                                                                                                     | 永远不建议                                              |
| Prompt transport  | 仅让 review decision command 绕过串行队列   | 形成隐藏优先级旁路，仍不能保证 readState/subscribe/createSession 路由完整，复杂且难证明                              | protocol 正式提供有序的 control lane                    |
| Prompt transport  | 把所有普通 protocol request 改为并发        | 破坏现有 command FIFO、session gate、幂等与 projection 时序假设                                                      | 完成全协议并发语义重构与验证                            |
| Runtime admission | 将 `activate()/review` 改为 fire-and-forget | background Hook dispatch 可能越过尚未完成的 admission，直接破坏 fail-closed execution gate                           | 永远不建议                                              |
| Crash recovery    | Runtime 重启后静默重放 pending input        | 可能重复执行用户输入或在新 epoch 中错误继承旧 decision；当前 ledger 没有可恢复 hold 状态                             | 增加 durable held state、flow 重建和 ACK reconciliation |
| Client lifecycle  | 仅依赖 `client.onClose` 清理 service cache  | request-timeout recycle 可先 dispose protocol client，而 service 仍缓存旧引用，下一次命令直接报 `client is disposed` | transport close 与 manager lifecycle 被证明严格同序     |

---

## 10. Trust 状态模型

### 10.1 独立维度

下表是有效状态的领域视图，不是每个端必须复制的 wire 接口。用户授权只存在 `pending_trust -> trusted_persistent` 一条路径：

```ts
interface WorkspaceHookEffectiveState {
  reviewItemId: string;
  sourceRootEnabled: boolean;
  declarationEnabled: boolean;
  runtimeHooksEnabled: boolean;
  configuredEnabled: boolean;
  editable: boolean;
  trustState:
    | "not_applicable"
    | "pending_trust"
    | "trusted_persistent"
    | "blocked_untrusted"
    | "blocked_policy"
    | "revoked"
    | "stale_digest";
  admissionClass: "not_applicable" | "admitted" | "pending" | "blocked";
  effectiveRunnable: boolean;
  workspaceIdentity?: string;
  bundleDigest?: string;
  hookDeclarationDigest?: string;
  sourcePaths: string[];
  reasonCode?: string;
}
```

`configuredEnabled` 必须由 Runtime discovery/config merger/configured runner 的同一权威 resolver 计算：

```text
sourceRootEnabled     = source hooks.enabled !== false
declarationEnabled    = hook.enabled !== false
runtimeHooksEnabled   = merged hooks.enabled === true
configuredEnabled     = declaration 是否按上述真实语义进入 callback construction
```

Settings 与 Runtime 必须使用同一 discovery/configured resolver，不另设默认 enabled 规则。`hooksService` 提供静态配置、精确持久记录及受控 mutation；按钮不依赖活跃 review，实际准入只看 Runtime。

### 10.2 State、Admission 与 Reason 映射

| trustState           | admissionClass   | effectiveRunnable             | reasonCode                           |
| -------------------- | ---------------- | ----------------------------- | ------------------------------------ |
| `not_applicable`     | `not_applicable` | false                         | `workspace_hooks_not_applicable`     |
| `pending_trust`      | `pending`        | false                         | `workspace_hooks_pending_trust`      |
| `trusted_persistent` | `admitted`       | 按 configured/policy/snapshot | `workspace_hooks_trusted_persistent` |
| `blocked_untrusted` | `blocked` | false | `workspace_hooks_blocked_untrusted`；已识别入口缺失或不可核验时为 `workspace_hook_script_unavailable`（不计 pending，见 §12.9） |
| `blocked_policy`     | `blocked`        | false                         | `workspace_hooks_blocked_by_policy`  |
| `revoked`            | `pending`        | false                         | `workspace_hooks_revoked`            |
| `stale_digest`       | `pending`        | false                         | `workspace_hook_declaration_changed` |

`revoked` 与 `stale_digest` 是用户可读诊断状态，不是第三种可执行授权。Coordinator 必须把它们归一为未 admitted；后续显式 review 可回到 `pending_trust`。

Transient renderer/mobile disconnect、关闭设置、Hook 图标 dismiss 与 review timeout 都不产生新的
Trust state。`blocked_untrusted` 表示 Runtime/Host capability 不可用等 fail-closed 评估结果，不是
用户选择；review timeout 只让 immutable request 过期，pending admission 仍保持。

### 10.3 `effectiveRunnable` 计算

```text
effectiveRunnable =
  configuredEnabled
  AND admissionClass == admitted
  AND current policy permits this grant class
  AND declaration belongs to current immutable snapshot and evaluated admitted set
  AND workspace security revision has been validated
```

对于祖先目录、`zcode.json`、显式 projectConfigPath 或其他 settings service 不能安全回写的 project Hook，`editable=false`。`.agents/settings.json`、`.claude/settings.json` 等 compatibility rows 保持 disabled/read-only，但不进入 Runtime Trust snapshot。

### 10.4 状态转换

```mermaid
stateDiagram-v2
    [*] --> pending_trust: project declaration discovered
    pending_trust --> pending_trust: dismiss / transient reconnect
    pending_trust --> pending_trust: toggle supersedes and rebuilds generation
    pending_trust --> pending_trust: review timeout / close / disconnect
    pending_trust --> blocked_policy: managed deny
    pending_trust --> trusted_persistent: Trust
    pending_trust --> blocked_untrusted: unsupported host / headless
    trusted_persistent --> stale_digest: declaration semantics changed
    trusted_persistent --> revoked: revoke
    stale_digest --> pending_trust: review current declaration
    revoked --> pending_trust: explicit review / next dispatch
    blocked_untrusted --> trusted_persistent: explicit CLI trust
    blocked_policy --> pending_trust: policy removed, next evaluation
```

## 11. 数据模型

以下列举领域字段与约束，不是另一份可复制的接口。字段、可选性与运行时校验以 [CLI contracts](../../apps/zcode-cli/packages/contracts/src/hooks/workspace-hook-trust.ts) 和 §15 的 V4 schema 为准。

### 11.1 HookBundleSnapshot

建议新增纯数据结构，不包含可变 closure：

```ts
interface WorkspaceHookBundleSnapshot {
  schemaVersion: 1;
  workspaceIdentity: string;
  discoveredAt: string;
  sourceFiles: Array<{
    canonicalPath: string;
    baseDir: string;
    discoveryOrder: number;
    configFileKind: "zcode.json" | ".zcode/config.json" | "explicit";
    explicitProjectConfig: boolean;
    editable: boolean;
    hooksRoot: {
      enabled?: boolean;
      timeoutMs?: number;
      maxOutputBytes?: number;
    };
  }>;
  hooks: CanonicalWorkspaceHookEntry[];
  digestAlgorithm: "sha256";
  bundleDigest: string;
}
```

`discoveredAt` 仅用于诊断，不进入任何 digest。`.agents/settings.json` 和 `.claude/settings.json` 等 settings compatibility rows 不进入该 snapshot。

### 11.2 CanonicalWorkspaceHookEntry

字段必须从当前真实 Hook schema 和 runner 解析函数导出，不得臆造 `cwd`、`env` 或单独的 `process` 可执行字段：

```ts
interface CanonicalWorkspaceHookEntry {
  reviewItemId: string; // 仅在当前 snapshot/request 内使用的 opaque ID
  event: HookEventName;
  matcherIndex: number;
  hookIndex: number;
  sourceFileIndex: number;
  sourceRelativePath: string;
  matcher: string | null;

  type: "command" | "process";
  command: string; // 两种类型都使用 command
  args?: string[]; // process only
  async?: boolean; // command only
  shell?: true | string; // command only
  onError?: "deny"; // 改变执行失败语义，进入 declaration digest

  // 使用与 configured-runner 相同的归一结果，而不是同时保存 timeout/timeoutMs 权限语义。
  resolvedTimeoutMs: number;
  resolvedMaxOutputBytes: number;

  // Presentation-only，不进入 declaration digest。
  statusMessage?: string;

  // 能识别的直接入口脚本（§12.9）；识别不到时缺省。进入 declaration digest。
  scriptEntry?: {
    path: string; // 相对执行 cwd 的 POSIX 路径
    state: { kind: "file"; sha256: string } | { kind: "missing" } | { kind: "unverifiable" };
  };

  sourceRootEnabled: boolean;
  declarationEnabled: boolean;
  runtimeHooksEnabled: boolean;
  configuredEnabled: boolean;
  editable: boolean;

  declarationDigestAlgorithm: "sha256";
  hookDeclarationDigest: string;
}
```

字段来源约束：

- `process` 类型的可执行文件来自 `command`，参数来自 `args`；不存在 `process?: string`；
- Hook schema 当前没有 `cwd` 和 `env`；执行 cwd 由 runner 的 workspace/input 提供，不是 declaration 字段；
- command 的 `timeout`（秒）与 `timeoutMs`（毫秒）必须复用 `resolveHookTimeoutMs()` 语义归一为 `resolvedTimeoutMs`；
- source root `timeoutMs` 是单 Hook timeout 的默认输入；
- source/merged root `maxOutputBytes` 解析后的有效值进入 `resolvedMaxOutputBytes`；
- command 的 `async` 和 `shell` 是执行语义，必须进入 canonical form；
- `statusMessage` 只影响呈现，不改变命令执行，明确排除在 declaration digest 之外；
- schema 的 `.passthrough()` 未知扩展字段为 round-trip compatibility，V1 明确不进入 digest；Runtime 不得消费任何未知扩展字段，除非先把它加入受支持 schema、提升 digest schema version 并增加测试。

`reviewItemId` 不能由 renderer 解释为权限 key；Runtime 必须通过等待中的 immutable request 将其映射回 declaration digest。

### 11.3 持久 Trust Record

```ts
interface WorkspaceHookTrustStoreFile {
  schemaVersion: 1;
  records: WorkspaceHookTrustRecord[];
}

interface WorkspaceHookTrustRecord {
  workspaceIdentity: string;
  hookDeclarationDigest: string;
  digestAlgorithm: "sha256";
  decision: "trusted";
  grantedAt: string;
  lastUsedAt?: string;
  bundleDigestAtGrant?: string; // 仅诊断，不参与权限匹配
  eventAtGrant: string;
  displayCommandAtGrant: string;
  sourcePathAtGrant: string;
  sourceDiscoveryOrderAtGrant?: number;
  matcherAtGrant?: string | null;
  matcherIndexAtGrant?: number;
  hookIndexAtGrant?: number;
  appVersionAtGrant?: string;
}
```

约束：

- Workspace Hook 的所有用户 Trust 都写入该文件；不存在额外的 task/session 临时 grant；
- 当前 UI 每次只提交精确选中的 declaration；store 的批量底层 API 也必须保持原子性；
- 文件使用用户私有权限创建；
- 更新使用 temp file + fsync/close + atomic rename，或复用已有原子 JSON store；
- 解析失败时 fail closed；
- event/command/source/order/matcher slot 只用于诊断与精确识别 `stale_digest`，不作为权限 key；缺失旧版 slot metadata 时宁可显示 `pending_trust`，不得用模糊 source/event 匹配制造错误 stale 归因；
- 实现必须提供有界 GC/compaction 策略，至少能删除已长期未使用且当前 discovery 不再出现的旧 records；GC 不能删除正在使用或刚建立的 current records。

### 11.4 Security Revision 与宿主级载体

```ts
interface WorkspaceHookSecurityRevision {
  coordinatorEpoch: string;
  counter: number;
}

interface WorkspaceHookWorkspaceSecurityState {
  workspaceIdentity: string;
  revision: WorkspaceHookSecurityRevision;
}
```

该状态位于可信 Runtime/Coordinator 边界。Trust store grant/revoke、policy revision 与 snapshot
失效会递增 revision；dispatch gate 可用它使内存 evaluation cache 失效。revision 不是授权记录，
不能由 workspace 提供，也不能代替精确 Trust store 查询。

### 11.5 Review Flow / Generation

```ts
interface WorkspaceHookReviewFlowState {
  reviewFlowId: string;
  generation: number;
  interactionId: string;
  sessionId: string;
  workspaceIdentity: string;
  bundleDigest: string;
  state: "pending" | "resolved" | "superseded" | "cancelled" | "timed_out";
  supersededByInteractionId?: string;
  createdAt: number;
  deadlineAt: number;
}
```

同一个 settings presentation 可以跨 generation 保持打开，但任何 Trust decision 都必须绑定当前 `interactionId + generation`。旧 generation 不得回写 Trust store。

## 12. Canonical Digest 规则

### 12.1 两层 Digest

V1 使用两层 digest：

1. `hookDeclarationDigest`：持久 Trust 和逐条 revoke 的内容边界；
2. `bundleDigest`：整个 immutable snapshot 的身份，用于 pending request、response 校验、TOCTOU 和诊断。

### 12.2 Hook Declaration Digest 输入

每条 declaration digest 必须包含：

1. digest schema version；
2. source file 在 workspace namespace 内的 canonical identity；
3. source file discovery order；
4. Hook event；
5. matcher 及 matcherIndex；
6. hookIndex；
7. Hook 类型；
8. `command`；
9. process 的有序 `args`；
10. command 的 `async`；
11. command 的 `shell`（`undefined`、`true`、具体 shell string 必须区分）；
12. 复用 `resolveHookTimeoutMs()` 得到的 `resolvedTimeoutMs`；
13. 真实 runner 使用的 `resolvedMaxOutputBytes`；
14. 显式 `onError: "deny"`，缺省时不追加；
15. 识别到直接入口脚本时，追加 `scriptEntry` 的路径和内容状态（§12.9）；识别不到时不追加；
16. 未来新增的任何已被 Runtime 消费的执行字段，兼容规则见 §12.7。

明确不存在于当前 Hook declaration schema、不得写入 canonical 模型的字段：

- `cwd`；
- `env`；
- `process` 可执行字段（process 类型同样使用 `command`）。

`configuredEnabled` 及其原始 gates **不进入 declaration digest**。启停是配置状态，不是内容 Trust；用户停用再重新启用完全相同的声明时，不需要仅因开关变化重复 Trust。

语义归一要求：

```text
{ timeout: 30 }
{ timeoutMs: 30000 }
```

在其他字段相同且 resolver 输出相同的情况下，必须产生相同 declaration digest。

### 12.3 Bundle Digest 输入

`bundleDigest` 包含：

- digest schema version；
- source file 集合、file kind 和发现/合并顺序；
- 每个 source 的 hooks root `enabled`、`timeoutMs`、`maxOutputBytes` 原始值；
- 有序的 `{hookDeclarationDigest, sourceRootEnabled, declarationEnabled, runtimeHooksEnabled, configuredEnabled}` 列表；
- 显式 `projectConfigPath` 与自动发现来源区别。

因此 enable/disable、新增、删除、source defaults 或顺序变化都会产生新的 bundle snapshot identity，但不会自动删除未变化 declaration 的持久 Trust。

### 12.4 明确排除项

Declaration digest 不包含：

- `statusMessage`；
- `.passthrough()` 保留的未知扩展字段；
- §12.9 范围以外的文件内容：非入口参数指向的文件、入口脚本再加载的文件、无法识别入口的声明引用的文件、二进制和依赖包。

任何未知扩展字段在被 Runtime 首次消费前，必须：

1. 进入正式 Hook schema/contracts；
2. 定义 canonical 规则；
3. 提升 digest schema version；
4. 增加“字段变化导致重审”的 exhaustive test。

Bundle/declaration digest 都不包含：

- `discoveredAt`；
- UI locale/theme；
- JSON 空白、key 原始排列和格式化；
- user/plugin/internal Hook；
- Trust 状态；
- Hook 执行结果或日志。

### 12.5 Canonical serialization

建议流程：

```text
parse and validate project config files with current schema
  -> preserve source hooks root settings and provenance
  -> resolve real discovery/merge order
  -> normalize command fields, defaults, timeout and output limits with shared runner helpers
  -> preserve matcher/hook order
  -> canonicalize supported execution fields for one Hook
  -> SHA-256 => hookDeclarationDigest
  -> build ordered snapshot descriptor including configured gates
  -> SHA-256 => bundleDigest
```

不得直接依赖普通 `JSON.stringify()` 对未规范化对象的偶然 key 顺序，也不得在 digest builder 复制一套与 runner 不同的 timeout/default 逻辑。

### 12.6 Source path 规则

- source file identity 进入 declaration digest；
- 本地 path 使用 workspace identity resolver 的规范形式；
- remote path 必须在对应 `workspaceIdentity` 命名空间内解释；
- symlink alias 不自动继承另一路径的 Trust，除非现有 resolver 明确归一为同一 identity；受管 worktree 是唯一被明确归一的情况（D23）；
- Windows path 大小写/分隔符规范化复用已有平台规则；
- 非 Git 目录只包含 cwd discovery，不把父目录声明意外纳入 snapshot。

### 12.7 Digest 版本化

任何会改变 canonical 语义的实现修改必须提升 schema version。版本变化后旧 Trust 默认不命中，并在设置页显示需要重新审核。

例外：新增的 digest 输入只在有值时追加，缺省时 payload 与旧版本逐字节相同，且旧 Trust 本来就不覆盖它表达的内容。
这时不提升 schema version：有该输入的声明 digest 自然改变，旧 Trust 不再命中；没有该输入的声明保持原 digest。
`onError: "deny"` 与 `scriptEntry`（D24）都按此规则处理。

### 12.8 重要限制

能识别直接入口的声明已经绑定入口脚本内容（§12.9），例如：

```json
{
  "type": "command",
  "command": "./scripts/session-start.sh"
}
```

中 `./scripts/session-start.sh` 的内容变化会改变 declaration digest。以下变化仍不会改变 digest：

- 无法识别入口的声明（例如管道、`&&`、`cd` 前缀、引号、解释器启动选项、`npx`/`npm run` 等包装命令）引用的脚本；
- 入口脚本再加载的文件（`source`、`import`、`require` 等）；
- 非入口参数指向的文件。

因此 UI 用语仍必须是：

```text
Trust / 信任当前 Hook 声明
```

不得使用“信任当前所有 Hook 代码”“已验证脚本未变化”等表述。

### 12.9 直接入口脚本绑定（D24）

识别只看声明本身，不执行 shell，不读取参数指向的文件。识别结果是可选的 `scriptEntry`。

**入口识别：**

| 声明类型                           | 入口                                                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `process`                          | `command` 是脚本路径时取 `command`（Windows 上须带扩展名）；`command` 是受支持的解释器且 `args[0]` 是脚本路径时取 `args[0]`                               |
| `command`（`shell` 缺省或 `true`） | **仅 macOS / Linux**。命令按 ASCII 空格与 tab 切分后，第 1 个 token 是脚本路径时取它；第 1 个 token 是受支持的解释器且第 2 个 token 是脚本路径时取第 2 个 |
| `command`（自定义 `shell` 字符串） | 不识别                                                                                                                                                    |

- 受支持的解释器按名字精确匹配，不带路径：`sh`、`bash`、`zsh`、`node`、`python`、`python3`、`ruby`、`perl`。
  解释器后面的第一个参数以 `-` 开头（启动选项、`-c`、`-m`）时不识别。
- command 字符串中，除下面的目录变量前缀外，只要出现安全字符集 `[A-Za-z0-9_./@+=:,-]` 以外的字符
  （引号、`$`、`%`、`;`、`|`、`&`、`<`、`>`、反引号、括号、`*`、`?`、`~`、`\`、换行、NBSP 等非 ASCII 空白），整条不识别。
  只按 shell 默认分词使用的 ASCII 空格与 tab 切分，其余空白字符留在 token 内被拒绝，保证识别结果与 shell 的分词一致。
- 脚本路径允许以目录变量开头。process 写法用 `${ZCODE_PROJECT_DIR}/`（Runtime 按文本展开为 cwd，作为单个 argv）；
  command 写法只接受 `"$ZCODE_PROJECT_DIR"/`（由 shell 在引号内展开，cwd 含空格或元字符也不会被拆开）；两者都含对应的
  `CLAUDE_PROJECT_DIR` 写法。command 中未加引号的 `$VAR/`、文本替换的 `${VAR}/` 与 `"${VAR}"/` 不识别：前者会被 shell
  按空格拆开，后两者替换进命令后 cwd 中的 `"`、`$`、反引号仍会被 shell 解释。去掉前缀后按相对 cwd 处理。
- 直接执行位置（第 1 个 token 或 process `command`）的路径必须含 `/` 或带目录变量前缀；裸名字走 PATH 查找，不识别。
  解释器后面的脚本可以是裸文件名，但必须带扩展名（`bash hook.sh`）；无扩展名的名字可能是子命令（`node inspect x.js`
  加载的是 `x.js`），不识别。
- 去掉目录变量前缀后，脚本路径只接受 `[A-Za-z0-9_./-]`，且不能为空、以 `/` 开头或含 `..` 段。`KEY=val cmd` 赋值前缀、
  Windows 盘符相对路径 `C:x`、NTFS 备用数据流 `x:y` 等写法都在集合外。其后的参数（如 `--log=out.log`）仍按上面的安全字符集检查。
- **Windows 上 `command` 类型一律不识别入口**，回到声明级信任。`cmd.exe` 把 `/` 当开关、先在 cwd 查找同名 `.cmd`/`.bat`、
  按 PATHEXT 补扩展名、展开 `%VAR%`、把 `,` `=` 当分隔符，识别结果无法保证与实际执行的文件一致。需要内容绑定时改用 process 写法，
  例如 `{ "type": "process", "command": "node", "args": [".zcode/hook.js"] }`。Windows 上 process 直接执行的路径须带扩展名，
  否则同样会按 PATHEXT 补全。判定平台是 Hook 实际执行的机器；远程工作区的 Settings 也在远端计算，两侧一致。
- **维护约束**：识别规则只能收窄，不能为兼容更多写法而加入新的 shell 语法近似。发现识别结果与实际执行不一致的写法时，
  把它移出识别范围（回到声明级信任），而不是补充规则。
- 不识别的声明没有 `scriptEntry`，按原有声明级 Trust 处理（D24）。
- **未绑定提示**（2026-12-02，ZP-20261110-06 复测）：没有 `scriptEntry` 的 project Hook，设置页在该行命令下方显示一行说明
  “只信任这条命令本身，不检查它调用的脚本；脚本被修改后不会要求重新信任。改成按相对路径直接调用工作区脚本可绑定脚本内容
  （Windows 上须用 process 写法）”，信任前后都显示。指引按“能被识别的写法”给，不按类型给：process 类型也可能识别不到入口
  （如绝对路径的解释器、解释器启动选项），只说“改用 process”会让已是 process 的用户改不出效果（MR 评审 SG-01）。
  识别规则不放宽：安全组复测认可 process 写法的绑定，指出 Windows 上默认的 command 写法得不到保护、
  授权时也看不到这个差异；按命令文本推断入口封不住 `cmd.exe` 的解析（见上方维护约束），所以把差异告诉用户，而不是补识别规则。
  该提示只由 Settings 快照里 `scriptEntry` 是否存在派生（`workspaceHook.scriptUnbound`），不新增按钮、审核状态或 Trust 字段，
  也不改变 Admission。有 `scriptEntry` 的条目（含入口不可用）不显示它。

**内容状态：** 路径按 `cwd + "/" + path` 打开，不做词法归一，让解析结果与子进程打开文件时一致（符号链接按操作系统语义跟随）。

| 状态           | 条件                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `file`         | 普通文件，流式读取完成；记录内容 sha256                              |
| `missing`      | `ENOENT` / `ENOTDIR`                                                 |
| `unverifiable` | 目录、FIFO 等非普通文件，读取出错，超过单文件 16 MiB，或超过读取预算 |

- 只有 `file` 状态可以建立 Trust 和派发。`missing` 与 `unverifiable` 的条目称为**入口不可用**：
  - Admission 固定为 blocked，reason `workspace_hook_script_unavailable`，不进入 pending trust 计数，即使存在匹配 record 也不放行；
    Trust store 损坏时原因按 store 报告（`workspace_hooks_blocked_untrusted`），store 优先；
  - 设置页该行开关锁定关闭，不显示“信任”按钮，改为说明“入口脚本不存在或无法读取”（5 种语言）；
  - Review response、Settings 预信任和 `zcode hooks trust` 选中入口不可用的条目时整条命令拒绝，不写 Trust store；
    `--all-current` 只要包含入口不可用的条目也整体拒绝，并列出这些条目。
- `missing` 与 `unverifiable` 仍进入 digest（只记状态类型，不记错误细节），保证它们的 digest 与任何 `file` 状态的 digest 不同。
- 文件出现或恢复可读后，下一次 discovery 按实际内容生成 `file` 状态和新 digest，该条变为 pending，由用户首次信任。
- 读取全部使用异步 IO。discovery 阶段所有入口共用 5 秒截止时间；到期时调用方不再等待，未完成的入口记为 `unverifiable`，迟到结果被忽略，迟到打开的文件句柄照常关闭（stat/open 本身不响应取消，只发取消信号不足以结束等待）。
  同时读取的入口最多 8 个，避免大量 Hook 一次打开过多文件（EMFILE）。`handle.stat()` 这类无法取消的挂起调用
  会占用句柄直到操作系统返回，数量受同一上限约束。
- Settings（`hooksService`）、CLI Runtime（`createConfigWithPluginMigrations`）、审核中的 toggle 重建和
  `zcode hooks trust` 必须调用同一个 shared 函数，在 workspace 根目录下计算 `scriptEntry`，保证 digest parity（D20）。
  同步的 `createConfig` 不读文件，能识别入口的条目一律记为 `unverifiable`，因此按入口不可用处理，不会退回无 `scriptEntry` 的旧 digest。
- 受管 worktree（D23）中入口路径相对 cwd 记录。脚本已提交且内容相同时，源仓库与 worktree 得到同一 digest。

**dispatch 复核：** 有 `scriptEntry` 且已通过 admission（因此 snapshot 记录必为 `file`）的项目 Hook，每次 dispatch 前在实际执行 cwd 下按同一规则重新计算内容状态（流程见 §14.6）：

- 重新计算结果为 `file` 且 sha256 与记录相同：继续；
- 结果为 `file` 但 sha256 不同：阻断，reason `workspace_hook_declaration_changed`；
- 结果为 `missing` 或 `unverifiable`（脚本被删除、无法读取）：阻断，reason `workspace_hook_script_unavailable`。

---

## 13. 防止 TOCTOU 与 Review Generation Race

基本链路：

```text
发现配置
  -> 解析/规范化
  -> 创建 immutable HookBundleSnapshot Bn
  -> 计算 bundleDigest 与 declaration digests
  -> 创建 review generation n
  -> 设置页展示 Bn 摘要
  -> response 通过 interactionId/generation 映射回 Bn
  -> 仅从 Bn 构造 admitted callbacks
```

禁止：

```text
读取 A -> 展示 A -> 用户批准 -> 再从磁盘读取 B -> 执行 B
```

实现要求：

1. snapshot 创建后深冻结或转换为不可变 DTO；
2. executable Hook 必须由 snapshot 派生；
3. pending request 保存 `workspaceIdentity + bundleDigest + reviewItemId -> hookDeclarationDigest`；
4. Host response 只引用 opaque `reviewItemId`，不能提交或覆盖 digest；
5. response 校验 workspace identity、reviewFlowId、generation、interactionId、bundleDigest；
6. unknown、expired、superseded、cancelled 或 stale response 一律拒绝；
7. 当前 immutable Runtime snapshot 不被普通 watcher 热替换；
8. 审核中的受控 toggle 是唯一 V1 原地重建入口，必须走 workspace mutation lock 与原子 generation swap；
9. toggle mutation 成功后 Bn 永久 superseded，当前任务只能等待/执行 Bn+1；
10. 多窗口/多端并发 decision 与 toggle 按同一 flow lock 串行化，第一份对当前 generation 的有效 commit 获胜。

错误恢复：

- 原子写前 validation 失败：保留 generation n，配置不变；
- 原子写成功但 discovery/build 失败：generation n 标记 superseded，project Hook fail closed，创建 configuration-error projection；
- renderer 在 swap 中断线：Runtime 仍完成或回滚 mutation，客户端重连后从 snapshot 得到权威 generation；
- Runtime 进程重启：旧 interaction/generation 全部失效，resume 从新 discovery 开始。

## 14. Runtime Admission 架构

### 14.1 分层

```text
Project Config Discovery
  -> Workspace Hook Candidate Bundle
  -> Snapshot + Declaration/Bundle Digests
  -> WorkspaceHookTrustService.evaluate()
  -> Admission Result
  -> admitted project hooks / blocked project hooks
  -> merge with user/plugin/internal hooks
  -> Hook Runtime
```

### 14.2 安全边界

`normalizeProjectConfig()` 始终从普通可执行 patch 剥离项目 Hooks；独立 discovery 通道保留候选声明及来源。发现、预热或 Settings 能展示候选，都不表示这些声明已获准进入 runner。

### 14.3 Trust Service Port

- 宿主在受信用户域装配 Trust store、policy provider 和 revision 协调器；项目配置不能注入替代实现。
- Runtime 消费只读的精确记录和 policy 评估，执行前复核 revision；UI、Main 与 relay 不直接写 store 或决定 admission。
- review controller 串行处理 generation 变更。无会话或受限回退走 workspace 级 Agent authority（§16.2）；CLI 管理命令单独校验当前快照（§17）。三者共用身份与摘要规则。
### 14.4 Admission Coordinator

Coordinator 负责：

1. 接收 immutable snapshot；
2. 读取 managed policy；
3. 逐条查询 persistent record；
4. 通过 `WorkspaceHookAdmissionUpdated` 事件上报 pendingCount；仅在用户主动请求时创建专用 immutable review request；
5. pending hook 本轮直接跳过（`HookRunBlocked`），turn 立即执行；用户主动点击 Hook 图标浮层中的「去审核」时通过 `requestWorkspaceHookReview` 命令打开 Hooks 设置；
6. 只接收 `trust_selected` 持久 Trust；
7. 校验 response 与 request snapshot；
8. 原子记录 persistent grant；关闭、超时或断连不记录任何用户安全决定；
9. 返回同一 snapshot 中 admitted declarations 与 blocked diagnostics。

关闭设置页、renderer reload 或 transient attachment disconnect 不调用 decision API；Coordinator 保持 request pending，直到显式决定、安全 timeout、generation supersede、session cancel 或 Runtime 终止。

### 14.5 所有 SessionStart 入口的前置条件

Admission 不能只接在单一 turn 调用点。当前共享入口 [`runSessionStartHooks`](../../apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts) 接受：

```ts
type SessionStartSource = "startup" | "resume" | "fork" | "clear" | "compact";
```

实际共享实现与恢复入口（[SessionStart hook implementation](../../apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts)、[resume hydration](../../apps/zcode-cli/packages/core/src/runtime/methods/recovery/resume.ts)）：

```text
turn → startup ───────────────────────────┐
resume → sessionStartSourceForResume      ├→ runSessionStartHooks(source)
         → resume / fork ─────────────────┤   → admission → 匹配同一 snapshot
压缩完成 → compact ───────────────────────┘   → 逐条 gate → 执行或 blocked
```

`clear` 若接入也必须经过相同 guard。这里只消费自然事件；一次事件被跳过后不能由授权动作补发。

如果 Runtime 在 materialization 时已构造 Hook executor，则 executor 只能接收不可执行 candidate wrapper；在 shared admission guard 完成前不能让任何 SessionStart callback 进入 runner。

### 14.6 其他 Hook event、Security Revision 与 Async Dispatch

Admission 完成后，对同一活跃 snapshot 的其他事件有效，但 **每条 project Hook 每次 dispatch 前** 仍需检查：

- declaration 是否属于当前 admitted immutable snapshot；
- configured snapshot gate 是否允许；
- 当前 workspace security revision 是否与 Runtime cache 一致；
- managed policy 是否允许当前 grant class。

Fast path 约束：

```text
same coordinatorEpoch + same counter + digest in admittedSet
  -> O(1) allow
revision mismatch
  -> use in-memory trust/policy indexes to re-evaluate
  -> update cache or block
```

热路径禁止：

- 文件系统读取（唯一例外是下方的入口脚本复核）或 Trust store 解析；
- 网络请求；
- 重新 project-config discovery；
- 重新计算整个 bundle digest；
- 为 blocked Hook 创建外部进程或 background Promise。

入口脚本复核（D24）：只对有 `scriptEntry` 的项目 Hook 执行。复核位于同步 admission 之后、`HookRunStarted` 之前：

```text
evaluateDispatch 允许
  -> 在取消信号和复核截止时间内，按实际 cwd 重新计算 scriptEntry 状态（§12.9）
       ├─ 取消或超时 → HookRunBlocked(workspace_hook_script_unavailable)，忽略迟到结果，不创建进程
       ├─ 内容不同 → HookRunBlocked(workspace_hook_declaration_changed)，不创建进程
       ├─ 被删除或无法读取 → HookRunBlocked(workspace_hook_script_unavailable)，不创建进程
       └─ 相同 → 再次同步执行 evaluateDispatch（等待期间可能发生 revoke、policy 收紧或 snapshot 失效）
                  ├─ 不再允许 → HookRunBlocked(最新 reasonCode)
                  └─ 仍允许 → HookRunStarted → 按原 timeoutMs 执行
```

- 复核有独立的截止时间，等于该 Hook 的 `timeoutMs`，不占用执行的 `timeoutMs`。这样执行计时与修订前相同。
- 复核失败（不含用户中断）按 Hook 出错处理：`PreToolUse` 上配置了 `onError: "deny"` 的同步 Hook 拦截工具调用，
  与修复前脚本缺失导致非零退出的结果一致；其他 Hook 只跳过本次执行。复核通过后的再次 admission 不通过
  （撤销、policy 收紧）不算出错。
- 发现阶段入口已不可用时按未信任跳过，不按 Hook 出错处理，`onError: "deny"` 不生效。发现阶段没有可审核的内容，
  无法证明当前声明就是曾被信任的那一条：仓库只改 `onError`、超时或 shell 并删除脚本，就能把一条曾信任的普通 Hook
  变成拒绝所有工具调用的守卫（DoS）。代价是守卫脚本在会话开始前被删除时，本会话该守卫被跳过（修改前会因脚本报错而拒绝）；
  会话进行中被删除仍按上一条处理。如需恢复这一行为，须先让 Trust record 记录不含脚本状态的完整声明摘要。
- 没有 `scriptEntry` 的 Hook（包括 user、plugin、internal Hook）不复核，行为不变。
- 本会话不热替换 snapshot，每次 dispatch 都独立复核。脚本恢复为已信任的内容后，复核重新通过；
  下一个会话按当时内容计算 digest。

Execution gate 必须位于 `HookRunStarted` 和 foreground/background 分支之前。command Hook 的 `async:true` 未通过 gate 时，只产生 `HookRunBlocked` 与稳定 reason code。

Revoke/policy 变化只拦截未来 dispatch。已启动的 async/foreground 外部进程不在 V1 强杀范围内，但其后续 lifecycle 仍按既有 invocation/run ID 收口。

### 14.7 Mixed-source ordering

user/project/plugin/internal Hook 合并后，必须保留既有事件、matcher 和 Hook 顺序语义。Project candidate 在 admission 后必须按照原 config scope、source discovery 和 matcher/hook provenance 插回逻辑位置，不能简单 append 到数组尾部。

当 project Hook 被 blocked 时：

- 只从执行列表中过滤 project source entries；
- user/plugin/internal entries 保持相对顺序；
- 不因 project entry 被移除而错误改变 matcher 匹配；
- 执行状态/日志明确记录 `skipped_untrusted` 或 `skipped_policy`，而不是伪装为 disabled。

### 14.8 Soft-gate Turn Boundary

turn 永不停等审核。`activate()` 发现 pending 声明时不创建 review flow，也不等待；pending hook
逐条发 `HookRunBlocked`，turn 照常执行。用户从 Hook 图标浮层或 Settings 发起审核时才按需创建 flow，不把用户操作纳入 prompt ACK。完整交互时序见[软门禁](./workspace-hook-trust-soft-gate.md)；会话和审核的投影分工见 §15。

`SessionResumed` epoch 边界仍然清除旧 canonical Workspace Hook review；旧 generation/interaction、不同 flow 的迟到事件不能续期或结束当前 monitor——这些 review 单调性规则在软门禁下继续适用。

---

## 15. Protocol 与多端 Delivery 设计

### 15.1 V4 中的两类状态

```text
Runtime 评估 → WorkspaceHookAdmissionUpdated → snapshot.workspaceHookAdmission → composer 图标
用户按需请求 → review controller / supervisor → WorkspaceHookReviewRequested → immutable request
合法提交或到期 → Settled；受控替换 → Superseded → 新 generation
持久记录或配置改变 → 重新评估 admission → continuous 推送 / replayable 恢复
```

[会话快照](../../packages/shared/src/zcode-protocol-v4/snapshot.ts)的 `workspaceHookAdmission` 独立于 `pendingInteractions`：默认 `null`，有提醒时含 `pendingCount`、`bundleDigest` 和可选的 `workspaceIdentity`。只有已启用且 admission 为 pending 的声明计数；没有图标也可以在 Settings 预信任已关闭的声明。按需创建的 `workspaceHookReview` 才是专用 interaction，不阻塞 turn。

### 15.2 Host / Client Capability

[握手](../../packages/shared/src/zcode-protocol-v4/transport.ts)中的 `hostCapabilities.workspaceHookReview` 与 `clientHello.capabilities.workspaceHookReviewUi` 缺省均按 false。前者缺失不探测未知 method，后者缺失不能代表用户回答。已经存在的有效 request 可由其他 capable attachment 处理，或等到 deadline 过期。`clientMode` 和 `deliveryProfile` 由可信连接提供。

### 15.3 Review Request / Projection Schema

[审核 schema](../../packages/shared/src/zcode-protocol-v4/workspace-hook-review.ts)定义 request、target 与 decision。请求绑定当前执行身份、bundle、flow、generation、interaction 和不可变条目；只在同 flow 内比较 generation，迟到投影按 D16 处理。恢复 snapshot 不能创建第二个 flow。交互 ID 必须与 payload 相符，禁止进入通用 AskUserQuestion 自动处理。

### 15.4 Navigation 与 Decision 分离

「去审核」只按需请求审核并导航到 `设置 → 钩子 → 工作区`。打开、关闭、已读、忽略、断连和重连均不提交 Trust，不调用通用 cancel。浮层与导航归 renderer；relay/Main 不保存审核业务状态。

### 15.5 Auto-resolution 安全隔离与 Timeout

`WORKSPACE_HOOK_REVIEW_TIMEOUT_MS` 为 10 分钟，由独立审核流程监管。断连、刷新及重放不重置 deadline；过期只终结本次 immutable request，不写负向决定、不清空 pending admission。再次操作须取得有效 generation。进程终止后旧 request 失效。普通 prompt 的 ACK、超时与未知结果按原命令语义处理，不等待审核，也不从 review deadline 推导普通请求的时限。

### 15.6 Response / Owner Route

- Settings 的 [review 命令](../../packages/ui/src/settings/workspaceHookReviewCommands.ts)经当前连接的 `sendConversationCommandV4` 发送，正式写入口见 [V4 command](../../packages/shared/src/zcode-protocol-v4/command.ts)。旧 task-realtime 的 `respond_workspace_hook_review` 仅是兼容边界，不是并行写路径。
- `requestWorkspaceHookReview` 按 session、workspace identity 和 bundle 请求快照，不带旧 interaction；`respondWorkspaceHookReview` 还绑定当前 task/run、flow、generation 和 interaction。`toggleWorkspaceHookReviewItem` 与 `revokeWorkspaceHookTrust` 是独立 mutation，不是第二种审核决定。
- 连接和 owner/lease 校验工作区、session、run 及远端连接代，拒绝 stale run。唯一 decision 为 `trust_selected`：`reviewItemIds` 非空、无重复且全部属于当前 request；Runtime 负责映射精确 digest，不接受 UI 自报的授权范围。已替换、过期、取消或未知 generation 不写入。
- 多端竞争仅首次有效提交生效。ACK 不明先核对原命令状态与权威快照；不跨 epoch 自动重放敏感决定。无会话写入的独立重验规则见 §16.2。
### 15.7 Toggle Mutation Protocol

Toggle 是独立的 settings mutation command，不是 Trust decision。它必须携带 current review generation，并由 Host/Service：

1. 校验 `editable`、workspace identity 与 source file；
2. 在 workspace review mutation lock 内原子写配置；
3. 触发 snapshot Bn+1；
4. supersede 旧 interaction；
5. 发布新 pending projection；
6. 向所有 attachment 广播 generation replacement。

### 15.8 旧 Host / 旧 Client

- 新 Runtime + Host domain capability false：project Hook blocked；
- 新 Host + 旧 desktop/mobile client：request 可由其他 capable attachment 处理，否则等待安全 timeout；
- 旧 Runtime + 新 Host/UI：沿用旧 hard block，不显示虚假 Trust；
- 不通过未知 reverse method 的 `-32601` 做能力探测。

## 16. Desktop / Web UI

### 16.1 唯一审核入口

Runtime 不自动导航。仅在用户从 Hook 图标浮层选择「去审核」时由会话页打开 Hooks 设置。

用户级交互统一放在：

```text
设置 → 钩子 → 工作区
```

不在任务聊天页增加独立 Trust Dialog，不增加 Runtime Inspector、决策流程图或事件日志等常驻产品 UI。

设置页保持现有视觉结构：

- 左侧设置导航选中”钩子”；
- 主区域保留”用户 / 工作区”Tab、搜索和现有 Hook 配置样式；
- [composer 图标](../../packages/ui/src/v4/WorkspaceHookPendingBanner.tsx)实际组件为 `WorkspaceHookPendingIndicator`，图标、未读、忽略及可见性以[软门禁 D4](./workspace-hook-trust-soft-gate.md)为准；旧常驻横幅已退役；
- 受管 worktree 任务的 [去审核] 把设置页范围固定到当前任务的项目，并带上会话 cwd，设置页按 cwd 发现声明（D23）；普通任务的 [去审核] 行为不变；
- Hooks 列表只保留逐行配置与 Trust 操作，不增加第二套审核区域。

### 16.2 Hooks 行内信任

- 可授权的未信任行在有效运行开关左侧显示 outline `信任` 按钮；已识别入口缺失或不可核验时不提供信任，也不计入提醒；
- 按钮可见性来自 Settings 静态 persistent Trust 快照，不依赖 live review flow 是否已存在；
- 有 session command binding 时先请求/复用包含该条目的 immutable generation，再提交该行；
- session command binding 存在，但 Runtime 以 `workspace_hooks_require_trust_capable_host`、
  `workspace_hooks_snapshot_mismatch` 或 `workspace_hooks_bundle_changed` 明确拒绝当前 Settings
  bundle 时，若可信 Host 提供 workspace grant authority，则转入 workspace 级 Agent RPC
  重新发现并精确校验 canonical snapshot；不得热替换活跃 session snapshot，也不得对 policy、
  store、timeout 等其他拒绝做泛化回退；
- 无 task/session 时通过 workspace 级 Agent RPC 重新发现并精确校验 canonical snapshot；
- mutation 进行中按钮禁用；成功后刷新列表并消失，失败时保留按钮并显示本地化错误；
- 未信任行的有效运行开关显示关闭且不可操作，但不得改写原始 `configuredEnabled`；
- 已信任行不显示 Trust badge 或撤销入口；
- 未绑定入口脚本内容的行（§12.9 未绑定提示）在命令下方显示一行 `text-ui-sm` 说明，前置 warning 色 `CircleAlert` 图标，
  可换行、不截断；它是说明文字，不是按钮或 badge，行内 button 数量不变；
- Desktop 与手机 Web 复用同一响应式信息架构和可信 Host/Runtime 边界。

### 16.3 视觉与信息层级

V1 UI 必须遵循：

- 复用现有深色设置页 surface、边框、字号、间距和 icon 风格；
- 风险提示使用既有 warning token；不额外使用颜色或 check 表示已信任；
- 当前 Settings scope 中只要存在与行内 Trust 按钮同判定的未持久信任 Workspace Hook，
  就在列表上方显示无交互风险提示：
  “Hooks can run outside of the sandbox so we ask you to review any recently installed or modified hooks”
  （中文：“钩子可在沙盒外运行，因此，请审查最近安装或修改的所有钩子”）。提示仅由当前
  target workspace 的 HooksService 快照派生，不新增按钮、点击事件、导航或审核状态；持久信任
  后随同一快照刷新消失，搜索过滤不得隐藏该 scope 级提示。

  ```text
  target workspace HooksService snapshot
                    |
                    v
  workspaceHook.trustState !== trusted_persistent
                    |
              +-----+------+
              |            |
          review needed   no review
              |            |
       show static notice  hide notice
  ```

- 不引入与现有产品不一致的紫色渐变、大型流程面板、多场景切换器；
- configured toggle 与 Trust button 并列但语义独立；toggle 必须由 `editable` 决定是否可操作；
- `.agents/.claude` compatibility rows 保持现有 disabled/read-only 语义，不进入 workspace Trust 审核。

### 16.4 交互语义

soft-gate 下 turn 立即执行，pending hook 跳过；以下语义描述用户在 Hooks 行内提交持久 Trust 的效果。

- 单条 Trust 后刷新该行；pendingCount 归零移除图标和浮层，已跳过的 SessionStart 不补跑；
- 关闭窗口、切换页面或 transient reconnect 不解析 request；
- 「忽略」只在 renderer 内存按 `sessionId + bundleDigest` 隐藏；bundle 改变后重新判断是否显示；
- editable toggle 通过受控 mutation 触发 `superseded -> rebuild -> generation+1`；UI 保持打开并显示”配置已更新”；
- disabled declaration 在新 generation 中不得执行；enabled 且未 Trust declaration 进入 pending；
- 收到旧 generation response 时显示”审核内容已更新”，不能静默无响应；
- managed deny 时按 policy mode 禁用对应操作；
- revoke 立即提升 security revision，影响后续 gate，不强杀已启动进程。

### 16.5 Settings 与真实 Runtime

设置页不能只读磁盘配置自行推导 Runtime admission。Runtime discovery/evaluation 是
configured、trust 与 effective 结果的权威来源；静态 Settings 快照只负责“是否存在精确持久
Trust”以及按钮/开关展示，不得形成第二套安全语义：

| 维度      | 示例                                                                    |
| --------- | ----------------------------------------------------------------------- |
| Config    | Runtime enabled / Source enabled / Hook enabled / Read-only source      |
| Trust     | Pending persistent Trust / Trusted persistent / Policy denied / Changed |
| Effective | 仅用于锁定开关，不渲染“将运行/不会运行”徽章                             |
| Source    | `zcode.json`、`.zcode/config.json`、user、plugin、internal              |

若当前没有 task/session，Hooks service 可通过只读 Agent control plane 使用同一 discovery resolver
获取静态 snapshot；点击 Trust 时必须再由 Agent 重验 identity、bundle 与 declaration digest，
并先通过 Protocol Host 与 session Runtime 共用的受信 managed policy provider；只有
`user_decides` 可执行 mutation，`deny` / `allow_trusted_only` 必须在任何 Trust store mutation 前
分别返回 `workspace_hooks_blocked_by_policy` / `workspace_hooks_policy_requires_pretrust`。
不能由 UI 或 services 直接写 Trust store。UI 必须使用服务层返回的 `editable` 和复合
`configuredEnabled`。所有 `.zcode/config.json` mutation 使用 temp + fsync/close + atomic rename；
写入后由 Runtime discovery 重建权威 snapshot。Compatibility rows 可在普通设置列表中展示，
但不计入待审核数量。

### 16.6 执行状态

复用 Hook provenance/display metadata，新增 project source 和 skip reason：

```text
source: project
status: skipped_untrusted | skipped_policy | skipped_revoked | executed | failed | disabled
```

`skipped_untrusted` 不得显示为普通失败，也不得伪装成 configured disabled。

### 16.7 i18n / Accessibility

- command/path 使用等宽字体和可复制文本；
- command/args 中疑似 token、URL query、header 或 credential 的片段默认遮罩；
- 不能只靠颜色区分 trusted/blocked；
- 初始焦点放在审核标题或风险说明，不因 Enter 默认触发持久 Trust；
- Escape/关闭只关闭展示，不产生 Trust decision；
- keyboard、screen reader 和窄屏能完整查看列表、详情和操作。

---

## 17. CLI / Headless

### 17.1 现有 CLI 命令

```text
zcode hooks trust status [--workspace <path-or-identity>] [--json]
zcode hooks trust review [--workspace <path-or-identity>] [--json]
zcode hooks trust grant --workspace <path-or-identity> --hook-digest <sha256> [--hook-digest <sha256> ...]
zcode hooks trust grant --workspace <path-or-identity> --all-current --bundle-digest <sha256>
zcode hooks trust revoke --workspace <path-or-identity> [--hook-digest <sha256> ... | --all]
```

[CLI 解析](../../apps/zcode-cli/packages/cli/src/commands/hooks-trust.ts)与[管理入口](../../apps/zcode-cli/packages/bootstrap/src/workspace-hook-trust-cli.ts)的边界：

- `review/status` 只读，并同时输出 bundle digest 和逐条 declaration digest/state；
- 精确 `grant` 必须显式指明 workspace 和一个或多个 `--hook-digest`；
- `--all-current` 是 headless 预信任命令，必须绑定当前 `bundleDigest`，并只为当前 configured
  declarations 分别建立精确 persistent records；它不是 review decision action，UI 也不暴露该操作；
- 不以列表序号代替 digest；本地受管 worktree 的命令提示传当前执行路径，不传归一后的源仓库目录；
- non-TTY 不得用模糊 `--yes` 信任未知或变化后的声明；
- `revoke` 支持精确 declaration digest 和 workspace 全部 records；
- `--json` 输出稳定 reason code，供 CI 使用。

### 17.2 Headless admission

无交互 Host 且有 declaration 未命中 Trust 时：

- 未 admitted 的项目 Hook 不执行；
- 已有精确 persistent Trust 的项目 Hook 可以执行；
- session/turn 可以继续；
- stderr/structured diagnostics 输出 workspace identity、bundle digest、pending declaration digests 和建立 Trust 的命令提示；
- 普通任务不因 Hook skipped 单独失败；未来 `--require-workspace-hooks` 模式可以失败。

### 17.3 禁止的旁路

V1 不支持：

```text
ZCODE_TRUST_WORKSPACE_HOOKS=1
ZCODE_ALWAYS_ALLOW_PROJECT_HOOKS=1
```

如果未来引入 automation token，必须是短期、绑定 workspace identity 与精确 declaration digest set、可撤销且可审计的能力，而不是全局布尔值。

---

## 18. Remote Workspace 与多端 Delivery

### 18.1 Identity 与宿主边界

1. Trust namespace 使用 `workspaceIdentity`；
2. remote response route 同时携带并校验 `remoteSessionId`；
3. declaration source path 只在该 identity namespace 内解释；
4. Trust store 位于执行 admission 的可信用户宿主侧，不能由 remote repository 控制；
5. 相同 remote path、不同 identity 不共享 Trust；
6. identity 缺失时 fail closed，不回退裸 path；
7. relay/main 不持有 Trust、review flow 或 snapshot 业务状态。

### 18.2 Desktop Continuous

```text
CLI Runtime
  -> continuous conversation projection
  -> desktop attachment (desktop-continuous)
  -> composer Hook icon / popover → user opens Hooks Settings
  -> requestWorkspaceHookReview → immutable request
  -> respondWorkspaceHookReview (V4)
  -> owner/stale-run validation
  -> same CLI Runtime
```

Desktop 不拼接 mobile replayable 的 gap/snapshot 恢复消息。Renderer reload 不销毁 Runtime pending request。

### 18.3 Mobile Web Replayable

```text
CLI Runtime owns pending review
  -> conversation snapshot/delta
  -> host owned subscription
  -> mobile attachment (web-remote-replayable)
  -> responsive Hooks Settings review
  -> owner-routed response command
  -> same CLI Runtime
```

要求：

- 手机 `/remote` 只 attach 已存在 shared Host，不创建独立 Agent Runtime/local/remote Host；
- pending review、deadline、generation 与 state 可从完整 replayable snapshot 恢复；
- gap/resync 只影响 mobile subscription，不暂停 desktop sibling；
- attachment 重建不清除 user-owned persistent Trust；
- Runtime restart 改变 epoch，旧 interaction/command 不自动重放；resume 重新 discovery/evaluate；
- pending review 对同 task 的在线 capable client 可见，不能被普通 owner-only 内容过滤吞掉；
- 敏感 decision 的 pending-command registry 只保存 digest/command status，不保存可自动重发的原始授权 payload。

### 18.4 多端并发与无可用 UI

- desktop 与 mobile 同时打开同一 reviewFlow 时，共享同一 current generation；
- 第一个通过 owner/stale-run/generation 校验的 decision 获胜；
- 其他客户端收到 resolved/superseded projection 并关闭旧操作状态；
- Host 支持 review domain 但当前无 capable UI attachment 时，保持 pending 到安全 deadline；
- Headless/Host domain capability 缺失时不等待 UI，直接 fail closed 并输出 CLI 指引。

## 19. Managed Policy

```ts
type WorkspaceHookPolicy =
  | { mode: "deny"; reason: string; policyRevision: string }
  | { mode: "user_decides"; policyRevision: string }
  | { mode: "allow_trusted_only"; reason?: string; policyRevision: string };
```

### 19.1 Mode 语义

| mode                 | 使用已有 persistent Trust | 新建/更新 persistent Trust | 未命中时                                           |
| -------------------- | ------------------------- | -------------------------- | -------------------------------------------------- |
| `deny`               | 否                        | 否                         | `blocked_policy`                                   |
| `user_decides`       | 是                        | 是                         | interactive pending 或 headless blocked            |
| `allow_trusted_only` | 是                        | 否                         | `blocked_policy`，提示需由管理员/预审 CLI 建立记录 |

`allow_trusted_only` 不等于自动 Trust，也不退化成 `user_decides`。

逐条判定：

```text
policy deny
  -> blocked regardless of records
policy allow_trusted_only
  -> matching persistent record only; no new grant
policy user_decides
  -> matching persistent -> pending/default deny
```

### 19.2 Policy 来源与热更新

V1 决策：优先复用现有 managed-settings / organization policy 通道，由可信 Host 提供只读 policy snapshot 与 revision；若该通道在实现阶段无法满足 Runtime/Remote 所有权要求，则新增专用 provider，但 workspace 文件永远不能成为 policy 来源。

要求：

- policy provider 不得被仓库覆盖；
- 读取失败或 revision 无法验证时 fail closed；
- policy revision 变化提升 workspace security revision；
- 已启动 Hook 不强杀，后续 dispatch 重新 evaluate；
- deny 放开后不自动 Trust；
- policy UI state 通过 continuous/replayable projection 同步。

## 20. 配置与 Session 生命周期

### 20.1 Draft session

- discovery、snapshot 和 digest 可在 prewarm 阶段完成；
- 每条未 Trust declaration 保持 `pending_trust`；
- 不自动导航到用户可见的 Hooks 设置；
- 用户仍可从设置页主动审核；
- 不激活 project Hook callback；
- 配置文件变化导致 draft invalidation/rebuild。

### 20.2 所有真实 dispatch 入口

Admission 不是“只在首个 turn 执行一次”的 UI 前置步骤，而是两层 Runtime 安全边界：

1. **Activation admission**：在 project candidate 首次进入 admitted immutable snapshot 前完成；
2. **Execution gate**：在每次 project Hook dispatch 前检查 declaration、policy 与 workspace security revision。

所有能 dispatch project Hook 的入口都必须经过这两层边界。真实 SessionStart 调用点见 §14.5。

### 20.3 Startup

soft-gate 下 `activate()` 不等待 review；pending 声明直接跳过，turn 立即执行。

`runSessionStartHooks("startup")` 由 Runtime turn 启动路径调用，顺序：

- 获取/确认当前 immutable snapshot；
- 逐条 evaluate admission；
- 若存在 pending declarations，**不再创建 review request 或等待**——pending hook 逐条发 `HookRunBlocked`，turn 照常执行；
- `WorkspaceHookAdmissionUpdated` 更新 snapshot 的 `workspaceHookAdmission`；图标按软门禁 D4 决定是否显示；
- 仅从同一 snapshot 激活 admitted project Hook；
- 通过 execution gate 后执行匹配 `startup` 的 `SessionStart` Hook；
- 已跳过的 SessionStart 事件立即结束；信任落盘只影响后续真实事件，不补跑。

### 20.4 Resume

`resumeFromStore`（[resume.ts](../../apps/zcode-cli/packages/core/src/runtime/methods/recovery/resume.ts)）调用 `runSessionStartHooks("resume")`，必须与 startup 使用同一共享 admission guard：

- resume 不得因绕过 startup 调用路径而执行未 Trust Hook；
- `matcher: "resume"` 及其他能匹配 resume source 的 project Hook 均受 gate 约束；
- persistent Trust 只按 identity + declaration digest 命中；
- 应用/宿主进程重启后重新从 user-owned Trust store bootstrap；读取完成前 fail closed。

### 20.5 活跃 session

- 使用 activation 时的 admitted immutable snapshot；
- watcher 发现磁盘变化时在设置页标记 `Hook declaration changed`；
- 不自动热加载新声明；
- 未变化 declaration 的 persistent Trust 不受影响；
- revoke、grant set 或 managed policy 更新提升 security revision；尚未开始的匹配 project Hook 由 gate 重新判定；
- 已经启动的前台或 async/background Hook 不承诺强杀。

### 20.6 Clear / Compact

`compact` 是原 session 内操作，压缩后的自然 `SessionStart` 经过 §14.5；不是补跑。`clear` 仅预留 source，若接入也要按当前声明重新评估，不能继承旧 snapshot 的执行结果。

### 20.7 Fork / New Task

- 可逐条命中 persistent Trust；
- 其余未命中声明按准入结果跳过，不自动开审核。

### 20.8 Subagent

- child `AgentRuntime` 虽是独立实例，仍使用自己的 workspace identity 与当前 declaration digests 逐条判定；
- child 使用不同 workspace identity 或不同 declarations 时不得复用其他 Runtime 的 evaluation cache；
- child 不得自行创建持久 Trust；持久写入只能来自用户 Host 决定或显式 CLI 管理命令。

### 20.9 Client Reconnect / Runtime Restart

- desktop renderer reload、mobile attachment disconnect/reconnect：Runtime 仍存活时，pending review 保留；
- replayable client 从 snapshot 恢复 current generation，不创建重复 interaction；
- Runtime/Host 进程重启：旧 interaction、generation 和 coordinator epoch 失效；
- Process Manager 发布当前 Runtime `unavailable` 时，Service 同步清除对应 active protocol client、Provider Registry readiness 状态、interaction preference sync 与 session model cache；下一次命令必须获取/启动新 Runtime，不能复用 disposed client；这里的 Registry 状态属于当前 Environment，不表示 Desktop 向远端同步 Registry；
- 清理必须比较 client identity；旧 Runtime 的迟到 close/unavailable 事件不得删除同 workspace 已登记的新 client；
- resume 对新 discovery snapshot 重新评估持久记录；有 pending 时只恢复提醒，用户按需请求新 flow；
- 不把 runtime restart 前的敏感 decision 自动重放到新 epoch。

---

## 21. 实现入口与所有者

| 边界 | 检出源码 | 不可越界的职责 |
| --- | --- | --- |
| 来源与摘要 | [共享摘要](../../packages/shared/src/workspace-hook-digest.ts)、§11–12 | discovery、配置开关及入口状态使用同一规则，候选不混入可执行 patch |
| 持久层 | [用户域存储](../../apps/zcode-cli/packages/adapters/src/storage/workspace-hook-trust-store.ts) | 精确记录与原子写，不按窗口保存授权 |
| 运行时 | [评估](../../apps/zcode-cli/packages/core/src/hooks/workspace-hook-trust-evaluation.ts)、[协调器](../../apps/zcode-cli/packages/core/src/hooks/workspace-hook-trust-coordinator.ts) | 校验 policy、revision 与候选，执行边界见 §14 |
| 审核 | [controller](../../apps/zcode-cli/packages/bootstrap/src/app/workspace-hook-review-controller.ts)、[supervisor](../../apps/zcode-cli/packages/bootstrap/src/app/workspace-hook-review-supervisor.ts) | 串行 mutation、按需生成和终结快照，不接管 prompt |
| 无会话授权 | [协议入口](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol/workspace-hook-trust.ts)、[行内操作](../../packages/ui/src/settings/useWorkspaceHookInlineTrust.ts) | 受限路径按 §16.2 重验，不创建隐藏任务 |
| UI 与多端 | [静态状态](../../packages/ui/src/settings/workspaceHookTrustState.ts)、§15–18 | Session admission 与 Settings 展示分离，禁止用旧投影直接授权 |

原分层施工清单已合并到本表和对应规则。覆盖范围以 §24 的稳定案例编号为准，不恢复已退役的 App 业务单测。
## 22. 兼容性与迁移

### 22.1 默认行为

升级后，没有 Trust Record 的 workspace 项目 Hook 仍不执行。因此相对当前版本不存在静默扩大执行权限。

### 22.2 Project Hook diagnostic migration

发现合法候选时的配置诊断只有 `config_project_hooks_pending_trust`，见 §2.1。它表示发现时仍未授权，不是运行结果。是否命中 Trust、策略拒绝或 capability 缺失使用 §23.1 的 admission reason，不能把早期拟议的配置诊断当作现行枚举。

### 22.3 Trust store 首次创建与保留

- 没有文件等价于空 store；
- 不从现有 Hooks enabled 设置推断 Trust；
- 不从最近打开 workspace 历史推断 Trust；
- 不自动迁移任何 project 为 trusted；
- stale/orphaned records 可为审计短期保留，但必须有有界 GC/compaction，且具体阈值在实现前固化。

### 22.4 旧 Host / 旧 CLI

- Host domain capability 扩展 V4 hello 的 `hostCapabilities.workspaceHookReview`；client UI capability 扩展 `clientHello.capabilities.workspaceHookReviewUi`；
- 新 Runtime + capability false/缺失的旧 Host：project Hook blocked，并输出 `workspace_hooks_require_trust_capable_host`；
- 新 Runtime 不发送未知 reverse method 来依赖 `-32601` 探测支持；
- 旧 Runtime + 新 Host：沿用旧 Runtime 的 hard block，不显示虚假 trusted；
- CLI/Headless 若没有交互 capability，只能使用预先建立的精确 persistent Trust，否则 fail closed skip；
- 旧 mobile/desktop attachment 不回答 review；同 Runtime 可等待其他 capable attachment 或安全 timeout。

---

## 23. 可观测性与诊断

### 23.1 Reason codes

稳定 code 以 [contracts](../../apps/zcode-cli/packages/contracts/src/hooks/workspace-hook-trust.ts) 为准：

```text
workspace_hooks_no_enabled_hooks
workspace_hooks_not_applicable
workspace_hooks_pending_trust
workspace_hooks_trusted_persistent
workspace_hooks_blocked_untrusted
workspace_hooks_blocked_by_policy
workspace_hooks_policy_requires_pretrust
workspace_hook_declaration_changed
workspace_hooks_bundle_changed
workspace_hooks_require_trust_capable_host
workspace_hooks_interaction_timeout
workspace_hooks_trust_store_corrupt
workspace_hooks_snapshot_mismatch
workspace_hooks_review_superseded
workspace_hooks_config_write_failed
workspace_hooks_config_unreadable
workspace_hooks_config_rebuild_failed
workspace_hooks_revoked
workspace_hooks_unknown_execution_field
workspace_hooks_feature_disabled
workspace_hook_script_unavailable
```

### 23.2 Hook lifecycle / Product projection

执行状态复用现有 Hook lifecycle：

```text
HookRunStarted
HookRunCompleted
HookRunFailed
HookRunBlocked
```

要求：

- project source 必须在 `display-metadata.ts` / projection 的 `clientVisible` 判定中显式可见；
- `skipped_untrusted`、`skipped_policy`、`skipped_revoked` 映射为 `HookRunBlocked` + 稳定 reason code，而不是伪装成 `HookRunFailed`；
- state/admission/reason 使用 §10.2 的唯一映射表；
- 未通过 async gate 的 Hook 只产生 blocked lifecycle，不产生 started/background-dispatch；
- `hookInvocationId` / `hookRunId` 沿用现有关联模型；
- user/plugin/internal Hook 的现有 projection 行为保持不变。

### 23.3 日志安全

- 可记录 event、source path、digest 前缀、decision、reason code；
- 默认不要把完整 command/args 或其中疑似 token、URL query、header、credential 的片段上报 telemetry；
- 持久 Trust 写入、revoke、policy deny 应有 audit-friendly 本地日志；
- telemetry 不上传完整 workspace path，除非符合现有隐私规范。

### 23.4 Metrics

可选指标：

- declaration pending -> persistent Trust 转化；
- stale declaration digest 次数；
- headless blocked 次数；
- Host unsupported 次数；
- 设置页离开、interaction timeout 与 Trust 转化；
- project Hook executed/skipped/failed；
- startup/resume blocked 分布；
- async Hook 在 dispatch 前被 gate 拦截次数；
- review generation superseded/config rebuild failure 次数；
- desktop continuous 与 mobile replayable 的 pending restore/decision 分布；
- stale-run/old-generation response 拒绝次数。

所有指标必须使用匿名/聚合字段，不上传完整 Hook 命令。

---

## 24. 测试矩阵

以下为验收场景，不表示已全部执行。涉及图标的用例默认真实可写会话、有效 pending 且未忽略，其他组合见软门禁 D4。

### 24.1 Config / Digest / Settings Alignment

| ID    | 场景                                                                                                                           | 预期                                                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CFG01 | command Hook                                                                                                                   | 生成 project candidate、declaration digest 和 bundle digest，不进入 executable hooks                                                                     |
| CFG02 | process Hook                                                                                                                   | `command` 为 executable，`args` 保序进入 digest；无独立 `process` 字段                                                                                   |
| CFG03 | command `async` 变化                                                                                                           | declaration digest 变化                                                                                                                                  |
| CFG04 | command `shell` 在 undefined/true/string 间变化                                                                                | declaration digest 变化                                                                                                                                  |
| CFG05 | `{timeout:30}` 与 `{timeoutMs:30000}`                                                                                          | resolver 结果相同时 declaration digest 相同                                                                                                              |
| CFG06 | effective timeout 改变                                                                                                         | declaration digest 变化                                                                                                                                  |
| CFG07 | root `timeoutMs` / `maxOutputBytes` 改变                                                                                       | effective declaration 与 bundle digest 按归一结果变化                                                                                                    |
| CFG08 | command/matcher/event/source identity/order 变化                                                                               | 对应 declaration digest 变化                                                                                                                             |
| CFG09 | 仅 `statusMessage` 变化                                                                                                        | declaration digest 不变                                                                                                                                  |
| CFG10 | `.passthrough()` unknown 字段变化                                                                                              | digest 不变；Runtime 不消费该字段                                                                                                                        |
| CFG11 | 新增 Runtime 消费字段但 canonical schema 未更新                                                                                | exhaustive test 失败，禁止发布                                                                                                                           |
| CFG12 | source-root / declaration / merged-runtime enabled 组合                                                                        | `configuredEnabled` 与 Runtime 真实语义一致                                                                                                              |
| CFG13 | 仅 configured gates 变化                                                                                                       | declaration digest 不变，bundle digest 变化                                                                                                              |
| CFG14 | Settings `hooks.enabled` 缺省                                                                                                  | 与 Runtime `enabled !== false` 的权威 resolver 一致                                                                                                      |
| CFG15 | root 与 cwd 多配置文件                                                                                                         | source 顺序、provenance 与 digest 稳定                                                                                                                   |
| CFG16 | 祖先 `zcode.json` / 上游 `.zcode/config.json`                                                                                  | 进入 snapshot；Settings row `editable=false`                                                                                                             |
| CFG17 | `.claude/.agents` compatibility Hook                                                                                           | disabled/read-only，不进入 Trust snapshot/pending count                                                                                                  |
| CFG18 | 非 Git workspace                                                                                                               | 只扫描 cwd，不纳入父目录                                                                                                                                 |
| CFG19 | JSON 空白/key 排列变化                                                                                                         | digest 不变                                                                                                                                              |
| CFG20 | 无效 schema                                                                                                                    | 不创建 executable snapshot，诊断并 fail closed                                                                                                           |
| CFG21 | symlink/用户自建 worktree                                                                                                      | 遵循 identity/source 规则，不扩大 Trust                                                                                                                  |
| CFG26 | 受管 worktree，源仓库已信任同一份已提交声明                                                                                    | Trust identity 归一为源仓库并直接命中，无需重新审核（D23）                                                                                               |
| CFG27 | 受管 worktree 的反向链接缺失、指向其他 checkout 或经 symlink 逃出                                                              | 校验失败，Trust identity 退回 worktree 路径，不继承                                                                                                      |
| CFG28 | 在 worktree 中撤销 Trust                                                                                                       | 源仓库与其他 worktree 同时失效，各 runtime 的 Security Revision 提升                                                                                     |
| CFG29 | 源仓库有未提交的 Hook 修改                                                                                                     | worktree 中只有未包含该修改的那一条回到 pending                                                                                                          |
| CFG22 | explicit `projectConfigPath`                                                                                                   | 标记显式来源并进入 digest                                                                                                                                |
| CFG23 | Settings atomic write success                                                                                                  | temp + flush/close + rename 后 watcher 只看到完整 JSON                                                                                                   |
| CFG24 | Settings atomic write failure                                                                                                  | 原文件保持可解析；不安装新 review generation                                                                                                             |
| CFG25 | project candidate admitted 后合并                                                                                              | 按原 scope/discovery/matcher provenance 插回，不简单 append                                                                                              |
| CFG30 | 已信任 `bash ./x.sh`、`./x.sh`（command 写法仅 macOS / Linux）或 process `node` + `x.js`，只改脚本内容                         | declaration digest 变化，该条回到 `stale_digest`；重新信任后恢复（D24）                                                                                  |
| CFG31 | 只改非入口参数指向的数据文件                                                                                                   | digest 不变，Trust 保持                                                                                                                                  |
| CFG32 | 管道、`&&`、`cd` 前缀、引号、解释器启动选项、`npx`、自定义 shell                                                               | 不识别入口；digest 与修订前逐字节相同，不新增阻断                                                                                                        |
| CFG33 | 入口含 `..`、绝对路径或裸名字                                                                                                  | 不识别入口                                                                                                                                               |
| CFG34 | process `${ZCODE_PROJECT_DIR}/x.sh`、command `"$ZCODE_PROJECT_DIR"/x.sh`（仅 macOS / Linux）；command 未加引号或 `${VAR}` 写法 | 前两者识别入口，按相对 cwd 处理；后者不识别                                                                                                              |
| CFG35 | 入口不存在                                                                                                                     | 状态 `missing`；admission blocked(`workspace_hook_script_unavailable`)，不计入 pending；设置页不显示“信任”；Review/Settings/CLI 授权整体拒绝，不写 store |
| CFG36 | 入口为目录、FIFO、超大文件、读取出错或超时                                                                                     | 状态 `unverifiable`，行为同 CFG35；不阻塞 discovery                                                                                                      |
| CFG38 | 入口原本不存在，之后被创建                                                                                                     | 下一次 discovery 按实际内容生成新 digest，该条变为 pending，由用户首次信任                                                                               |
| CFG39 | 已信任的入口被删除或变为不可读                                                                                                 | 下一次 discovery 为入口不可用，即使旧 record 存在也不放行                                                                                                |
| CFG40 | Windows 上的 command 声明；Windows 上无扩展名的 process 直接执行；解释器后无扩展名的裸名字（`node inspect x.js`）              | 不识别入口，digest 与修订前相同，声明级信任                                                                                                              |
| CFG37 | Settings、CLI Runtime、toggle 重建、CLI trust 计算同一声明                                                                     | `scriptEntry` 与 digest 一致（D20 parity）                                                                                                               |

### 24.2 Review Generation / Trust Evaluation

| ID   | 场景                                                            | 预期                                                                                                                                     |
| ---- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| TR01 | 无记录、capable Host | 启用且可审核的项先投影 pending；用户请求后才创建或复用 review flow |
| TR02 | 单条 Trust                                                      | 仅目标 declaration 写 record；其他行 pending                                                                                             |
| TR03 | 多条 pending，信任其中一条                                      | 只提交显式 `reviewItemIds`；不得隐式授权其他行                                                                                           |
| TR04 | 应用重启后 resume                                               | persistent record 可命中；旧 interaction 无效                                                                                            |
| TR05 | child Runtime                                                   | 按自身 workspace identity/declaration digest 重新 evaluate                                                                               |
| TR06 | 无 task/session 的 Settings pretrust                            | Agent 重验 canonical snapshot 后逐条落盘；不创建隐藏 task                                                                                |
| TR07 | 关闭设置或 dismiss                                              | 不写用户决定；未 admitted Hook 保持 pending 并在 dispatch 时跳过                                                                         |
| TR08 | Dismiss / desktop reload                                        | request 保持 pending，不写 record                                                                                                        |
| TR09 | mobile attachment disconnect/reconnect                          | deadline 不重置；从 replayable snapshot 恢复同一 generation                                                                              |
| TR10 | 安全 timeout                                                    | immutable request 过期；Trust 与 pending admission 均不变                                                                                |
| TR11 | toggle disable pending item                                     | 原子写；旧 generation superseded；新 snapshot 不执行该 item                                                                              |
| TR12 | toggle enable untrusted item                                    | 新 generation 出现 pending item                                                                                                          |
| TR13 | toggle 后旧 Trust response 到达                                 | 返回 `workspace_hooks_review_superseded`，不写 record                                                                                    |
| TR14 | toggle write 成功、rebuild 失败                                 | project Hook fail closed；发布 config rebuild error                                                                                      |
| TR15 | Trust 与 toggle 并发                                            | flow lock 串行化；只有当前 generation 的首次有效 commit 生效                                                                             |
| TR16 | 一个 declaration 变化                                           | 仅该行 `stale_digest/admission=pending`；其他 record 命中                                                                                |
| TR17 | revoke                                                          | 状态 `revoked/admission=pending`，不写负向用户决定                                                                                       |
| TR18 | workspace identity 改变、digest 相同                            | 不命中                                                                                                                                   |
| TR19 | managed deny + records                                          | blocked_policy，所有授权操作 disabled                                                                                                    |
| TR20 | `allow_trusted_only` + existing record                          | persistent record 可运行                                                                                                                 |
| TR21 | `allow_trusted_only` + no record                                | blocked_policy；新建 Trust disabled                                                                                                      |
| TR22 | Trust store 损坏                                                | fail closed，有诊断，不阻止 workspace 基本使用                                                                                           |
| TR23 | response session/workspace/generation 不匹配                    | 拒绝，不写 record                                                                                                                        |
| TR24 | stale/orphan record GC                                          | 不删除 current/active record；store 有界                                                                                                 |
| TR25 | response 的 bundle digest 与当前 admission snapshot 不一致      | `workspace_hooks_snapshot_mismatch`，不写 record（授权不得经 replaceSnapshot 落到新 bundle；D5 watcher 前置防线）                        |
| TR26 | review pending 期间 policy 收紧为 deny/allow_trusted_only       | grant 显式拒绝 `workspace_hooks_blocked_by_policy`，不得误报 trust_store_corrupt                                                         |
| TR27 | toggle 前置校验失败 | 透传 `workspace_hooks_snapshot_mismatch`，不误报 `config_write_failed`；内部诊断见 D16 |
| TR28 | 活跃 session 的 immutable snapshot 无法审核当前 Settings bundle | 仅对 require-capable-host/snapshot-mismatch/bundle-changed 转入 workspace pretrust；Agent 重验 exact digest，当前 session 不热加载新声明 |

### 24.3 Runtime / Security Revision / TOCTOU

| ID   | 场景                                              | 预期                                                                                                               |
| ---- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| RT01 | startup SessionStart project Hook                 | admission 完成前绝不执行                                                                                           |
| RT02 | resume SessionStart，含 matcher resume            | 共享 guard；未 Trust 不执行                                                                                        |
| RT03 | fork、compact 及预留 clear | 真实调用继承共享 guard；预留类型不等于独立调用链 |
| RT04 | review 后普通磁盘变化                             | 只执行已 admitted immutable snapshot，不重读 B                                                                     |
| RT05 | 审核中受控 toggle                                 | 只能等待/执行新 generation snapshot                                                                                |
| RT06 | partial Trust                                     | 只激活 admitted project Hook；其余逐条产生 HookRunBlocked                                                          |
| RT07 | project blocked + user/plugin/internal            | 非 project Hook 相对顺序保持                                                                                       |
| RT08 | project source descriptor                         | `HookConfigSource.kind=project`，clientVisible=true                                                                |
| RT09 | revoke 后下一 event                               | security revision 变化，目标 `skipped_revoked`                                                                     |
| RT10 | policy revision 变化                              | security revision 变化，下一 gate 重新 evaluate                                                                    |
| RT11 | revision fast path | O(1) 核对内存，不读 store、不 discovery；已绑定入口另做文件复核和第二次 gate |
| RT12 | revision mismatch                                 | 只查询宿主内存 Trust/policy index                                                                                  |
| RT13 | async 未通过 gate                                 | 不创建 background Promise/进程，只产生 HookRunBlocked                                                              |
| RT14 | async 通过后 revoke                               | 已启动进程不强杀；后续 dispatch blocked                                                                            |
| RT15 | draft prewarm                                     | 不自动打开审核、不运行 project Hook                                                                                |
| RT16 | snapshot/request mapping 不一致                   | fail closed，禁止批准 A 执行 B                                                                                     |
| RT17 | child 使用不同 workspace identity                 | 不复用父 Runtime evaluation cache，重新判定                                                                        |
| RT18 | Coordinator process epoch 变化                    | 所有旧 runtime evaluation cache 无效                                                                               |
| RT19 | 普通 prompt 未取得提交回执 | 依原命令协议处理失败或未知结果，review 不替代回执、不延长等待 |
| RT20 | dispatch 遇到 pending declaration                 | 发出 `HookRunBlocked`，turn 继续，不创建 review flow                                                               |
| RT21 | review deadline 到期                              | immutable request 过期；pending admission 与 Trust store 均不变                                                    |
| RT22 | 当前行 Trust 成功                                 | record 只影响后续自然 Hook event                                                                                   |
| RT23 | turn 收到 abort                                   | 结束当前 turn，不生成任何 Trust decision                                                                           |
| RT24 | 新 generation + 旧 settled 迟到                   | 旧 interaction 不结束、缩短或延长新 generation                                                                     |
| RT25 | Runtime 在 pending 时重启 | 旧 review 失效，重评后恢复提醒；用户请求的新 flow 可从 generation 1 开始，不重放旧决定 |
| RT26 | queued input 在 pending 时                        | turn 立即执行，queue item 在 `TurnStarted` commit 后正常移除                                                       |
| RT27 | cold resume 发送 prompt                           | turn 立即执行，pending hook 跳过，Hook 图标出现                                                                       |
| RT28 | timeout 与迟到 TurnStarted projection commit 竞态 | 共用单一不可逆 latch；首个终态胜出，迟到 commit/timeout 都是 no-op                                                 |
| RT29 | queue authority timeout / commit 状态不确定       | reservation 保持 promoting；禁止 release、自动重放或生成第二次 promotion                                           |
| RT30 | 同 flow、同 generation、不同 interaction          | projection 与 renderer store 都忽略冲突事件，不替换当前 authority                                                  |
| RT31 | review notification 与 projection commit 乱序     | 按 canonical `sequenceNumber` 收敛；Settled/Resumed 不被迟到 Requested 反转                                        |
| RT32 | 会话中替换已信任 Hook 的入口脚本                  | 下一次 dispatch 复核不同，`HookRunBlocked(workspace_hook_declaration_changed)`，不创建进程                         |
| RT33 | 入口复核通过                                      | 实际 argv、cwd、shell 与修订前相同；按原 timeoutMs 执行                                                            |
| RT34 | 复核等待期间 revoke 或 policy 收紧                | 复核返回后重验 admission，阻断                                                                                     |
| RT35 | 复核期间取消或超时                                | `HookRunBlocked(workspace_hook_script_unavailable)`，不创建进程，迟到结果被忽略                                    |
| RT36 | 会话中删除已信任的入口或使其不可读                | 下一次 dispatch `HookRunBlocked(workspace_hook_script_unavailable)`，不创建进程                                    |
| RT37 | 无 `scriptEntry` 的项目 Hook 及 user/plugin Hook  | 不复核，行为与修订前相同                                                                                           |

### 24.4 Protocol / Desktop Continuous

| ID   | 场景                                           | 预期                                                                             |
| ---- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| PD01 | Host domain capability true                    | 可创建 domain request 与 projection                                              |
| PD02 | Host domain capability false/缺失              | 不发未知 method；project Hook blocked                                            |
| PD03 | desktop capable attachment                     | continuous projection 更新 Hook 图标；只有用户点击才打开 Hooks Settings              |
| PD04 | desktop renderer reload                        | Runtime request 保持；重连后恢复同一 generation                                  |
| PD05 | `workspaceHookReview` kind                     | 不伪装 permission/userInput/askUserQuestion                                      |
| PD06 | 超过 AskUserQuestion 300 秒                    | 不 auto-accept；直到独立 deadline                                                |
| PD07 | 离开 Hooks Settings                            | 不 resolve Trust；pending admission 保持                                         |
| PD08 | Hook 图标 dismiss                                 | 只更新 renderer 本地隐藏状态，不调用 decision API                                |
| PD09 | client body 伪造 clientMode                    | 忽略/拒绝；使用 connection context                                               |
| PD10 | Zod schema                                     | request/projection/decision/command runtime validation 全覆盖                    |
| PD11 | prompt 触发 pending Hook                       | turn 立即执行；review flow 仍需用户显式请求                                      |
| PD12 | current Runtime unavailable                    | service active client 立即失效；下一命令不得命中 disposed client                 |
| PD13 | 任意普通 RPC 卡死                              | 使用默认 protocol watchdog；不因 Workspace Hook review 全局放宽                  |
| PD14 | Runtime 重启后旧 review + 新 flow generation 1 | SessionResumed 清旧 projection；新 flow 接管 renderer store                      |
| PD15 | cold-resume 首条 prompt 遇到 pending Hook      | prompt 立即执行，pending hook 跳过，Hook 图标出现                                   |
| PD16 | request watchdog 先于 projection commit 结束   | command 保持 failed/uncertain；迟到 commit 不得把终态翻回 accepted               |
| PD17 | 不同 flow Requested 未经过 SessionResumed      | 视为 stale/error event；不能覆盖当前 canonical review authority                  |
| PD18 | renderer command client 换代                   | 旧 disconnect/effect 不得清除或覆盖新 binding；Settings 不得复用 disposed client |

### 24.5 Mobile Web Replayable / Owner Route

| ID   | 场景                               | 预期                                                          |
| ---- | ---------------------------------- | ------------------------------------------------------------- |
| PR01 | mobile capable attachment          | 从 conversation snapshot 恢复 pending review                  |
| PR02 | gap/resync                         | 完整 snapshot apply 后恢复权威 generation，不 merge stale row |
| PR03 | mobile refresh                     | 不创建独立 Runtime/Host，不解析为 blocked                     |
| PR04 | desktop/mobile 同时 decision       | owner route 只接受当前 generation 第一次有效响应              |
| PR05 | stale runId / wrong task/workspace | owner/lease 拒绝                                              |
| PR06 | remote workspace route             | 全程携带 workspaceIdentity + remoteSessionId                  |
| PR07 | mobile decision ACK 不明           | query command status；不自动重发敏感 payload                  |
| PR08 | Runtime logEpoch/进程更换 | 旧 decision 不重放；resume 重新评估，按需请求新 review |
| PR09 | old mobile client                  | 不回答 review；其他 capable client 或 deadline 处理           |
| PR10 | mobile gap                         | 不暂停 desktop continuous sibling                             |
| PR11 | 非阻塞 admission 与按需 review | 提醒不进入阻塞队列，当前 request 对有资格的在线端可见 |
| PR12 | relay/main inspection              | 不持有 Trust/review snapshot 业务状态                         |

### 24.6 CLI / Headless

| ID    | 场景                                | 预期                                                      |
| ----- | ----------------------------------- | --------------------------------------------------------- |
| CLI01 | non-TTY 首次运行                    | pending Hook skipped，输出 bundle/declaration digest 指引 |
| CLI02 | status --json                       | 输出 identity、bundle、items、state、reason code          |
| CLI03 | grant 精确 digest                   | 后续仅该 declaration 命中                                 |
| CLI04 | 本地受管 worktree 的授权命令提示 | `--workspace` 使用执行路径，不能错误审核源仓库的 bundle |
| CLI05 | all-current + 正确 bundle           | 为当前 configured items 分别写精确 persistent records     |
| CLI06 | all-current + stale bundle          | 拒绝，不写 record                                         |
| CLI07 | revoke exact/all                    | 删除目标 records并提升 security revision                  |
| CLI08 | remote identity 缺失 / 环境变量旁路 | fail closed                                               |
| CLI09 | resume 且无 persistent Trust        | Hook skipped；不会创建其他授权状态                        |

### 24.7 Deep Link Regression

| ID    | 场景                             | 预期                                    |
| ----- | -------------------------------- | --------------------------------------- |
| SEC01 | deep link 打开恶意目录           | open confirmation 保留；Hook 仍需 Trust |
| SEC02 | 确认打开但未 dispatch            | 不执行、不自动打开审核                  |
| SEC03 | 首次 dispatch 未建立 Trust       | Hook 不执行，任务继续                   |
| SEC04 | UNC/network deep link            | filesystem probe 前拒绝                 |
| SEC05 | Host domain capability false     | fail closed                             |
| SEC06 | deep link 后 resume              | 仍经过 shared admission guard           |
| SEC07 | deep link + mobile remote attach | 不绕过 identity/replayable/owner route  |

## 25. 阶段记录（历史，非当前实施计划）

2026-08-06 的 Phase 0–6 依次涉及契约、发现与摘要、授权持久化、执行准入、审核交互、多端与 CLI、发布控制。原施工任务已并入 §21，安全与回归约束以 §8、§12–20、§24 为准。后续 persistent-only、软门禁、D23、D24 和图标交互取代当时的流程；以下记录只说明当时的检查对象和局限，不为这些后续变更背书。
#### Phase 6 最终验收记录（2026-08-06）

- Bootstrap 聚焦回归：5 个测试文件、19 个测试通过；覆盖 review registry/controller/mutation、Runtime admission 与 Trust CLI domain。
- CLI/Headless 聚焦回归：`hooks trust` 4 个测试通过；headless pending-trust 与 rollout-off diagnostics 2 个测试通过。
- Phase 0-5 相关回归保持通过：Contracts 1 个文件/6 个测试、Adapters 4 个文件/76 个测试、Core 4 个文件/26 个测试、Shared/Services/UI 9 个文件/66 个测试。
- 类型与构建检查通过：Shared、Contracts、Adapters、Core、Bootstrap、CLI、Services、UI；Bootstrap 在 telemetry helper 拆分后再次完成 build。
- 变更范围 lint 与 `git diff --check` 通过。验证环境为 Node `v22.22.2`，仓库声明的 Node `24.14.0` 仅产生 engine warning，不影响上述结果。
- 实际 CLI smoke 已完成：`status → pending_trust`、exact `grant → trusted_persistent`、exact `revoke → pending_trust`；grant 使用 status 返回的当前 declaration digest，未使用 wildcard 或隐式授权。
- 最终 Desktop 启动审计发现 CLI esbuild 的通用 `@zcode/shared` alias 会错误吞掉新增 Node-only subpath；已为 `@zcode/shared/workspace-hook-discovery` 增加精确 alias，`pnpm --dir apps/zcode-cli/packages/cli build:desktop-agent` 重新通过。
- 新增无害 UAT fixture generator 与逐步人工验收清单；真实 Desktop 中的逐条 Trust、toggle 与 digest-change 操作由产品方手工执行，不以 UI 自动化替代最终验收。
- 未将既有、与 Workspace Hook Trust 无关的 core 全量基线失败计入本 Phase 退出条件；本 Phase 的退出判断以列出的聚焦回归、类型/构建、lint 和 CLI smoke 为准。

Phase 6 安全结论：关闭 rollout gate 是可逆的 hard block，不会把 flag 解释为 Trust，也不会删除用户记录；开启 gate 后仍必须经过 managed policy、exact digest、snapshot/generation 与 owner route 校验。

## 26. Rollout 与回滚

### 26.1 Feature flag

使用 trusted runtime feature flag 控制“是否允许进入用户 Trust 流程”。通用 App 工厂默认 false；ZCode Protocol workspace Host 当前在 trusted bootstrap 边界显式开启：

```text
workspaceHookTrustEnabled = false
  -> 保持当前 hard block
workspaceHookTrustEnabled = true
  -> 使用本规格 admission
```

该 flag 不能代表“自动信任”，也不能由 repository 或环境变量设置。

### 26.2 回滚

出现安全问题时：

- 关闭 feature flag；
- Runtime 恢复 hard block project Hook；
- 保留 Trust store 但不读取；
- 不删除用户记录，避免修复后无故丢失选择；
- managed emergency deny 可立即覆盖所有记录，并在下一次 execution gate 生效。

### 26.3 数据迁移

Trust store schema 升级失败时：

- 备份原文件；
- fail closed；
- 提示用户重新审核；
- 不尝试宽松解析未知字段后继续执行；
- digest canonical 语义版本变化时，旧 record 可保留用于审计但默认不命中；不得仅以“minor version”为由自动复用，除非有可验证 migration proof。

---

## 27. 风险与缓解

| 风险                                | 影响                             | 缓解                                                                       |
| ----------------------------------- | -------------------------------- | -------------------------------------------------------------------------- |
| 用户误以为脚本内容已验证            | 过度安全感                       | 明确只 Trust 当前声明；脚本依赖不进 digest                                 |
| snapshot 与 execution 不一致        | 批准 A 执行 B                    | immutable snapshot + generation mapping                                    |
| toggle 后仍执行旧 enabled snapshot  | 违反显式 Disable                 | atomic mutation；旧 generation superseded；只能等待/执行新 snapshot        |
| 旧 generation 迟到 response         | 错误写 Trust                     | generation/interaction 校验；稳定 superseded error                         |
| declaration digest 漏字段           | 语义变化不重审                   | canonical exhaustive tests                                                 |
| resume/未来 source 绕过             | 未授权执行                       | shared SessionStart guard                                                  |
| async 在 gate 前启动                | 未授权后台执行                   | gate 位于 HookRunStarted/background dispatch 前                            |
| gate 每次读取磁盘                   | 热路径性能/竞态                  | security revision O(1) fast path + 内存 indexes                            |
| 通用 interaction 自动 accept        | 静默授权                         | 独立 kind；永久关闭 auto-resolution；timeout 只使 request 过期             |
| renderer/mobile 暂断被误判为拒绝    | 不一致任务行为                   | transient disconnect 保持 pending；snapshot/reannounce 恢复                |
| replayable 语义扩散到 desktop       | 桌面主链路复杂化                 | clientMode/deliveryProfile 边界；desktop 只走 continuous projection        |
| mobile 绕过 owner/stale-run         | 响应错误 Runtime                 | owner/lease + task/run/workspace/generation 校验                           |
| 为手机创建独立 Runtime              | identity/grant 分叉              | 强制 shared-host attachment                                                |
| relay/main 持有 review 状态         | 架构越层/恢复分叉                | 只透传与路由，业务状态留在 CLI Runtime                                     |
| Settings/Runtime enabled 默认不一致 | UI 误导                          | 单一 discovery resolver 权威                                               |
| Settings 配置非原子写               | watcher 读取部分 JSON            | temp + flush/close + atomic rename                                         |
| project source 被归为 internal      | blocked/executed 状态不可见      | 扩展 HookSourceKind/HookConfigSource/display metadata                      |
| 多端/多窗口冲突                     | 重复 decision                    | flow lock；当前 generation first-valid-wins                                |
| Trust store 增长                    | 磁盘/审计噪声                    | 有界 GC/compaction                                                         |
| remote identity 不稳定              | 错误复用                         | workspaceIdentity + remoteSessionId                                        |
| revoke 后已启动进程继续             | 预期差                           | 明确不强杀；security revision 阻止后续 dispatch                            |
| 旧 Host/Client 不支持               | 卡死或假成功                     | 双层 capability；其他 capable client 或安全 timeout                        |
| command 暴露 secret                 | UI/telemetry 泄漏                | sanitizer；不上传完整命令                                                  |
| Runtime 重启留下 zombie review      | 新 flow decision 永远 stale      | SessionResumed 清旧 review；projection 单一权威；generation 仅同 flow 比较 |
| Runtime 崩溃后静默 replay input     | 重复执行或跨 epoch 继承 decision | 旧 input 不自动 replay，用户显式重发                                       |

## 28. 未决边界与已确定参数

CLI 命名见 §17，身份与默认存储见 D8、D9、D23，审核时限见 §15.5。这些不再是待选方案。以下作为后续工作边界，不视为已有能力：

- 核对跨宿主 storage root 映射、记录 GC 阈值与审计保留期，不可删除正在使用的记录。
- 外部组织策略接线、命令参数脱敏覆盖与 revision 性能评估须单独提供证据；不因此放松执行 gate。
- 配置重建失败的恢复交互、无可用审核端时的额外提示和自动化严格失败模式不影响默认拒绝规则。

## 29. 验收标准

本功能只有同时满足以下条件才完成：

1. 未 Trust project Hook 在 Desktop、CLI、Remote、deep link、startup、resume 均不能执行；
2. activation guard 位于共享 `runSessionStartHooks(source)`，每次 dispatch 还有 security revision gate；
3. digest 与真实 schema 一致，timeout alias 归一，unknown passthrough 不被 Runtime 消费；
4. `workspaceHookReview` 永不进入 AskUserQuestion auto-accept；独立 timeout 不写 Trust 或负向决定；
5. review、digest、execution 使用同一 immutable generation，禁止批准 A 执行 B；
6. editable toggle 使用原子写，旧 generation superseded，新 generation 重建；disabled Hook 不得从旧 snapshot 执行；
7. superseded/expired/stale response 不写 Trust，并返回可见 reason；
8. Settings 与 Runtime 使用同一 configured resolver，顶层 enabled 默认语义一致；
9. 祖先/显式来源只读，compatibility Hooks 不进入 Trust snapshot；
10. `HookSourceKind`、`HookConfigSource`、display metadata 支持 client-visible project source；
11. Desktop `desktop-continuous` 不使用 replayable 恢复语义；renderer reload 保持 Runtime pending request；
12. Mobile `web-remote-replayable` 从 snapshot/resume 恢复 pending review，不创建独立 Runtime/Host；
13. mobile/remote response 经过 owner/lease/stale-run，并校验 workspaceIdentity、remoteSessionId、task/run/generation；
14. transient attachment disconnect 不解析 request，不重置 deadline；Runtime restart 使旧 interaction 失效；
15. Desktop 与手机 Web 都能在响应式 `设置 → 钩子 → 工作区` 完成逐条持久 Trust；旧客户端不能自动回答；
16. 多端并发只接受当前 generation 的首次有效 decision；
17. 持久记录只命中解析后的 Trust identity + declaration digest；每次 UI 操作只信任当前行；
18. `WorkspaceHookReviewDecision` 只接受非空、无重复的 `trust_selected.reviewItemIds`；
19. `deny/user_decides/allow_trusted_only` 三种 policy mode 行为符合 §19.1；
20. revision 快路径只查内存；已绑定入口仍须按实际 cwd 复核内容并再验 revision；
21. async 未过 gate 不创建后台 dispatch；revoke 不强杀已启动进程但阻止后续 dispatch；
22. `stale_digest`、`revoked` 均归一为 pending admission；关闭、超时、dismiss 不产生用户决定；
23. project Hook lifecycle 对客户端可见，blocked reason 映射稳定且 pretrust 协议不透传底层错误文本；
24. 无交互 Host fail closed，并提供精确 CLI diagnostics；无 task/session 的 Settings Trust 经 Agent 重验且不创建隐藏 task；
25. deep link UNC/网络路径与 workspace confirmation 防线不回退；
26. 回归覆盖多配置、worktree、symlink、draft/live、partial admission、resume、async、toggle race、desktop reconnect、mobile gap/resync、owner route、subagent 与 revoke；
27. turn 不等待 review；pending Hook 本轮 `HookRunBlocked`，聊天提示只引导带外审核；
28. Trust 只影响未来自然 Hook event；已跳过的 SessionStart 不补跑；
29. Runtime unavailable 后 Service 不再缓存/复用 disposed protocol client，下一命令可获得新 Runtime；
30. Runtime restart 清除旧 canonical review，新 flow generation 1 可接管；旧授权命令不自动 replay；
31. Renderer 重连后，旧 command client 的 cleanup/effect 不得删除或覆盖新 command/review binding，Settings decision 必须发送给当前 client。

## 30. 结论

持久授权绑定解析后的 Trust identity 与精确声明；Desktop continuous 和 Mobile replayable 消费同一 Runtime 事实。未获准的 Hook 跳过、不阻塞 turn；用户从 composer 图标浮层或 Settings 主动审核，授权只影响未来自然事件。

它在不撤销现有 deep-link 安全修复的前提下，让 Desktop 与手机 Web 用户在响应式 `设置 → 钩子 → 工作区` 中审核 workspace Hook。Runtime 冻结 snapshot、校验 generation/digests、持有 pending request 和 security revision；Host/relay 只负责 capability、projection、presentation 与 owner route。审核中的 toggle 通过原子写和 supersede/rebuild 保证用户 Disable 后不会继续执行旧 snapshot。

V1 有意不提供信任未来变化的 workspace wildcard、不验证脚本依赖闭包、不允许 headless 静默放行，也不引入与现有设置风格割裂的独立安全页面。
