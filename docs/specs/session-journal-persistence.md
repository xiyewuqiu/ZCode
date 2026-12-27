# Session Journal 持久化：事务投影与恢复水位

> 实现契约，非运行验证记录。范围：CLI adapters 的 `storage/session-store`。
> 依据：[桌面 Agent 演进 §4.1](./desktop-agent-evolution.md)、[独立数据库基线](../desktop/local-database-baseline.md)。

## 1. 所有者与时序

CLI 持有会话、输入、正文与运行事实；Host 仍持有组织态。`SessionStorePort` 不变，公开查询只读 SQLite 投影。文件日志记录**已物化的事实**，不是命令收件箱。恢复只重建投影，不调用 Runtime、工具、外部服务或 publisher，不推断没有回执的操作成功，也不自动重发。运行时 owner/lease、commandId、协议流序号及不同环境的身份隔离由上游保证；这里的 `seq` 仅是一个会话的持久化位置，不能冒充传输水位。

```text
已准入命令 → CLI / SqliteSessionStore → BEGIN IMMEDIATE
  → 在写锁内检查目标会话墓碑（deleting / deleted 均拒绝，早于 journal 存在性判断）
  → 读取或建立对应基线 → 仓库写入并捕获最终行 → 按会话合并本次变更
  → 校验前序水位 → 追加并同步 journal → 同事务写投影水位 → COMMIT
  → 必要时在写锁下压缩 → 返回调用方 → 上游发布、排空和释放租约
                                      ├─ desktop-continuous：实时流
                                      └─ web-remote-replayable：调用方快照与缺口修复

open → sqliteStorage.prepare → 写锁内核对日志和投影水位 → 仅前滚未投影的完整事务
     → 投影与水位一起 COMMIT → 按需压缩 → 开放查询
```

- `prepareSessionDatabase` 是唯一 schema 入口。沿用当前独立版完整基线，不改声明或快照 SQL，不接管其他库，不建表、补列、迁移、回填历史字段或删除数据库、WAL、正文。只为已通过基线核验、尚未有 journal 的会话，在首次写入前按当前投影捕获 `seq=0` 快照。
- 复用 `local_setting` 的独立内部键 `(scope='session', scope_id=sessionId, namespace='session-journal', key='projection')`；`schema_version=1`，`value={seq,checksum}`。这条小记录是**本库已投影的最后一条日志及其摘要**，不是用户设置、业务事件或消息副本。不进入设置计数、会话 entry 查询、快照或 journal，不触发活动时间变化。项目权限命名空间不变。
- `sessionHistoryVersion()` 暴露当前连接的 SQLite `data_version`，只在同连接内对比。其他连接提交后不得复用旧首帧；同连接的执行预留不使它失效。它不是可持久化的日志序号。
- 不再在每次提交后同步写 `.meta.json`，更不能依赖其 ack 跳过事务水位之后的记录。快照序号也不是数据库提交凭据。内存库默认不写磁盘。锁内同步完成，禁止跨 `await` 持有 SQLite 事务；不可序列化、归属不合法或 SQL 失败不提交半个事务。

## 2. 记录与写入范围

- 同目录 `session-journal/` 或显式 `rootDir`，文件 key 是 sessionId 的可逆 UTF-8 base64url。`<key>.journal` 为换行定界的 v1 记录：`sessionId, seq, time, ops, checksum`，跨会话写入还带同一批的 `batch={id,index,size}`。每个会话每批最多一条，摘要覆盖除 checksum 外的稳定序列化字段。`<key>.snapshot.json` 为 v1 `sessionId, seq, time, state, checksum`；新压缩快照另含 `entryChecksum`，把截断点与原条目绑定。原 v1 快照按磁盘原文核验，缺失的可选集合不作为删除指令。
- 现有会话和消息入口（含 revert/rewind、共享上下文、fork、维护性 CAS）以 `session.put`、单调 `session.touch`、`message`/`part` 的 put/remove 记录。`commitMessageBundle` 等批量提交只捕获每个受影响主键一次，空批次、未命中删除、未改变的投影不制造新事实。只读查询不另存事件流。
- `session_entry`、`session_input`、`session_target`、`model_usage`、`tool_usage`、`turn_usage` 使用整行 put 或有会话条件的 remove。`todo.replace` 是唯一整列表替换，必须显式携带数组；快照缺席或缺字段不等价于清空。时间、sequence（含合法 NULL）、状态、JSON 原文以物化值为准，不按恢复时钟或 `max+1` 重算。
- `saveSessionInput` 只允许同一 `sessionID + id` 修正 admitted 的执行载荷，原 `requestIdentity`、`sourceCommandType` 不因运行时省略或队列编辑而丢失；显式冲突拒绝。其他会话撞全局 id 必须拒绝，禁止找到旧 owner 后替其写入。终态不可重新准入；重复 promotion 到同一 message 不再增序，跨会话、错配 message/part、非 admitted 或不同目标不得写 transcript。回放同样禁止改绑 session_input。
- 权限提交、队列编辑、promotion 和 todo 的仓库事务在提交前同步接入同一 journal/水位路径。fork 的父命令凭据和子完整状态、全局 id 归属变更（entry/model/tool usage 的新 owner put 与旧 owner remove）、批量 workspace 认领使用跨会话批次；重复 fork 使用已存回执。部分批次不得提前发布或单独应用。
- 不纳入会话重放：`session_purge` 删除屏障、`session_runtime_presence` 进程事实、项目设置、`input_history`、`session_task_link`、`workflow_*`、`dwf_*`、`zcode_schema`。永久删除只由既有显式删除入口执行；删除屏障优先于残留日志，不能靠旧日志复活会话。删除投影同时清理对应内部水位，不触碰其他设置。

### 2.1 重启连续性：与事实同一条日志

```text
原 runtime presence 持有者 → BEGIN IMMEDIATE → 业务行 → 去重后的 changed ops
  → 核实原连接的 session + token + PID → 按本轮事实派生一个 checkpoint
  → 同批 session_entry.put（不 touch）→ journal 同步 → SQL 水位 → COMMIT
重开 → 校验 / 前滚原批次 → 新 owner 读取 checkpoint + 原分支正文 + 输入账本
  → 只恢复事实和待核实提示；不重建执行器、租约、命令或审批等待者
```

- `runtime/recovery_checkpoint:<sessionId>` 是保留的全局 entry ID，类型 `runtime/recovery_checkpoint`。只在当前连接持有预留时由新写入、带轮次锚点的真实用户消息开启；同分支的 assistant、工具 part、工具用量与轮次终态推进同一行。普通 entry、fork 副本、打开、仅活动时间或进度字节变化不推进。普通 entry 写入不能伪造或改绑保留行。
- v1 保存会话、分支代号、原消息及轮次、步骤与工具身份和状态、审批及只读证据、本次 journal 序号。禁止复制正文、输入输出、附件、请求摘要和预留 token。它只是最新执行边界，不替代正文、账本或 usage，不是另一套执行状态。旧会话无此行不回填；不改数据库或 journal 基线。

#### 2.1.1 恢复分级与禁止动作

恢复结果必须把五类事实分开，任何一类都不能替另一类签发执行权：

| 层级 | 唯一事实来源 | 恢复动作 | 明确禁止 |
| --- | --- | --- | --- |
| 历史 | session journal 的已提交投影、消息与 part | 只读水化既有 transcript，按 branch/revert 选择可见历史 | 不把历史消息、journal seq 或文件快照当作新命令重投 |
| 状态 | session 行、checkpoint 的 branchGeneration、executionConfig、todo/target 读取结果 | 恢复当前分支和可用的上下文状态；读取失败标记 `unavailable` | 不以状态恢复结果创建 runtime、刷新租约或修改队列 |
| 执行 | checkpoint 与同批 message/part、model/tool/turn usage 的已提交证据 | 标记 `open`、`completed`、`failed`、`cancelled` 或 `interrupted`，供恢复事件展示 | 不以单一 assistant 终态、usage 行或 tool part 猜测整轮成功 |
| 可重试 | 原始输入的 session_input admission/promotion 回执、真实用户消息锚点和只读工具声明 | 只产生带原 `inputId`/`admittedSequence` 的候选建议；候选仍须显式确认后由既有 admission 入口执行 | 不自动调用工具、模型、handler，不新建队列、lease 或命令 |
| 未知副作用 | 无唯一终态回执的工具、已受理但未能对账的命令、未决审批及 side-effect scope 证据 | 显式标记 `requiresExplicitConfirmation`，提示用户先核实外部状态 | 严禁盲目重放、补发、代用户批准，或把“只读”推断覆盖原执行证据 |

`SessionLifecycleController` 是运行实例和在途操作的唯一 owner；`registerSessionRuntime` 返回的本连接凭据是适配器写 checkpoint 的唯一预留证明。checkpoint 只在该凭据仍以同一 `sessionId + owner token + processId` 存在、且业务事实和 journal/watermark 位于同一 `BEGIN IMMEDIATE` 内时更新。生命周期只负责先封住旧代、取得独占预留、调用恢复和确认释放；journal 只负责事实投影，二者不新增第二套队列、租约、会话表或执行状态表。

恢复事件的顺序固定为：`lifecycle reserve → journal/SQLite 校验 → 历史水化 → 状态读取 → 执行证据分级 → 可重试候选与未知副作用确认标记 → 发布 session_resumed → 允许新准入 → release reservation`。在 `session_resumed` 发布失败、输入对账失败或任何事实读取失败时，保留原 checkpoint 和 `outcome unknown` 证据；不得为了宣布恢复成功而清除或重建它们。

- 验收：`session-store-recovery-checkpoint.test.ts` 验证同一条日志含原事实及检查点，失败一起回滚，重开与快照保留该位置，重复读取不写入；无预留、跨会话、旧分支及普通写入不能推进它。恢复回归还必须分别断言历史只读、状态 `unavailable`、执行 `interrupted`、可重试只生成候选、未知副作用要求显式确认，且任何候选都不直接执行。删除屏障及原数据保留策略同上。

## 3. 恢复与异常保护

1. 取得 SQLite 写锁后重新读取水位和日志。单调安全整数、版本、会话归属、摘要、连续序号及批次完整性均须校验；水位领先、同序不同摘要、跨缺口、错误版本、完整坏行或损坏快照一律显式失败并保留原件。只有最后一个无换行、未被水位覆盖的中断写片段才可剔除；不能把中段坏行后的内容吞掉。未确认的残留尾部不允许继续追加。
2. 有事务水位时只重放 `seq > watermark.seq`。已有投影绝不逐行补旧快照：某行不存在可能正是一次已提交的 remove。只有未投影、无永久删除屏障的会话可以用快照建立起点；压缩快照单独存在时也要处理。不得用快照或日志缺席清空 SQLite。已确认的日志缺失时显式报错，不能从 1 重新编号。
3. 未提交的完整日志先核验批次，再按会话顺序应用；更新投影和最终水位在同一 SQLite 事务，一处失败全部回滚，下次从原水位重试。已提交的批次不因 sidecar 缺失、损坏或过期再投影。没有待处理事实时不写恢复水位、不重新发布历史。
4. 活进程中追加或 `COMMIT` 失败时，先确认 SQL 未提交，再按逆序撤销本次可验证的尾部。未知提交结果、回滚失败或尾部已变化时保留证据并明确报告，不能把其他写者的数据截掉。写入必须处理短写，包含多字节文本。
5. 条数达到 256 或字节达到 1 MiB（均可配置）时，只有被 SQL 水位完整覆盖的状态才允许压缩。写锁下先用同目录临时文件完整写入、fsync、rename 新快照，再原子换空日志。崩溃夹在两步之间时旧前缀只跳过一次。异常时失效缓存，以实际文件为准；提交后的维护异常应可观测且不能把已成功的业务命令报成失败。下次写入或打开可重试压缩。该协议防进程崩溃，不宣称替代文件系统掉电保证或上游写租约。

## 4. 恢复边界与异常原子性

```text
写锁 → 校验快照、完整日志、SQL 水位 → 核对现存投影和批次依赖
     → 快照建底（仅无投影） → 按事务顺序前滚 → 水位同事务提交
     → 重新持锁核对文件 → 清理已确认的中断片段 / 按阈值压缩
```

- 不把缺失水位当成 0。已有投影且缺水位时，先对照归约终态；一致则只登记位置，不重新执行历史。只有基线已含会话、首条追加尚未投影且基线与投影完全一致时，才从该快照前滚；无法证明的分歧显式失败，保留双方原件。已有水位时也不得用待回放的整行覆盖与其前后态均不符的新事实。非跨会话尾部已完全物化时只推进水位，不再执行中间变更。`session.touch` 仍只取较大值，不按时钟判断 replay 顺序。
- `seq=0` 的基线也可独立重建缺席的会话，不凭空制造第 1 条记录。原 v1 压缩快照没有 `entryChecksum` 时，优先取仍在旧前缀中的边界条目摘要，否则用已验证的快照摘要绑定该位置；新压缩仍绑定最后事件。换快照后留下的旧前缀必须自身连续并到达快照边界；重复压缩后它可以从大于 1 的序号开始，不得把这种合法旧前缀误判为损坏；但缺失边界前的尾部仍不得继续写入。压缩重新读盘核对，不能用等长旧缓存覆盖损坏或替换后的文件。
- 快照缺席与内容损坏分开处理。缺席时只有从第 1 条 `session.put` 开始的完整日志可从空态归约；若已有投影，还必须核对归约出的已提交状态与投影相符，防止把历史非空基线误认成空基线。缺首条、仅余截断后的日志或损坏快照均不得重建或清空。
- 同批次成员按 `index` 应用，各会话的相邻事务限定批次先后；缺员、冲突、循环依赖拒绝整次恢复。回放不得改绑消息、分片、输入；全局 entry / usage 改绑必须有同批原 owner 的对应 remove。不能按文件枚举顺序决定最终归属。
- 追加错误（含同步后、返回前）只能撤销长度和字节都吻合的本次尾部。可完整解析但缺换行的记录不能当残片丢弃。恢复校验、投影或提交失败不改原文件；成功后再持锁核对残片原文与水位，发生变化则不截断。压缩异常只推迟维护，不倒退已提交水位。

## 5. 验收场景（CLI 回归源码）

`apps/zcode-cli/packages/adapters/tests/session-journal-persistence.test.ts`：

- 正常提交、首条追加后崩溃、提交响应丢失、事务水位写失败、显式 commit 失败、重复重开；检查 SQL、序号、日志尾部和水位，不以单独的文件 ack 判断成功。
- 快照后删除消息再遇未提交追加，不得补回旧行；仅快照恢复；压缩前后注入异常、同进程继续追加、跨阈值重开。完整坏行、间隙、未知版本、水位超前、损坏快照不得导致后续记录丢失。
- fork、归属改绑、维护性 CAS、各会话自有表的建库/回放、空数组删除、删除屏障与多会话批次不全；跨会话输入冲突、身份保留及重复 promotion 不能重复写入。
- 上游 `eventStore`、publisher 排空、跨进程 owner/lease、远端断线重放和外部副作用确认不在本适配器内实现；此处的源码不能视为这些场景已运行通过。

## 6. B09 实现补充与回归边界

- **水位先于 trim**：业务事务只有在 SQLite 投影与 `local_setting` 水位同一 `COMMIT` 成功后，才允许进入快照/日志 trim。trim 失败只能延后维护，不能回滚或伪装成业务事务失败；trim 期间再次读取日志必须以磁盘原文和已提交水位重新核对，禁止使用旧缓存覆盖同长度替换或损坏文件。
- **提交结果不确定时保守保留事实**：`COMMIT` 在调用方收到响应前抛错时，不得依据 `isTransaction` 或文件 ack 推断回滚。只有确认 SQLite 未提交、日志尾部长度与原文均匹配，才可逆序删除本次追加；结果未知、尾部被其他写者改变或回滚证据不足时，必须保留 journal 与数据库证据并阻止继续复用该连接。
- **恢复只前滚完整事实**：打开时先在写锁内核对快照、连续日志、批次完整性和 SQL 水位，再将快照（仅空投影）与未投影条目在同一 SQL 事务应用；任一校验或投影失败不得截断、清空或重编号。只有最后一个可识别的无换行中断片段可在 SQL 结果确认后截除；完整坏行、未知版本、缺口和水位超前必须原样保留并显式失败。
- **回归必须覆盖以下可观测结果**：普通提交与重复重开、首条追加后的崩溃、`COMMIT` 响应丢失、事务水位写失败、显式提交失败、快照边界与 trim 前后追加、快照写入/日志替换异常、删除后的未提交追加、跨会话批次和 ownership rebind。每个场景都检查 SQLite 行、序号/水位、日志尾部和后续可写性；不得以独立文件 ack 作为成功凭据。
- 本补充不新增 SQLite 表、列或 migration，不删除数据库/WAL/正文；水位继续复用既有 `local_setting` 基线，事务归属仍在 CLI adapters。

### B09 故障窗口与验收细则

```text
恢复写锁 → 校验全部待处理批次（含已物化成员）→ 跳过已物化事实 → 核对实际行与预期终态 → 同事务水位 → COMMIT
维护写锁 → 重新读盘、对照 SQL 行和水位 → 原子发布快照 → COMMIT
再取写锁 → 复核墓碑、水位、快照与旧日志原文 → 仅替换仍被完整覆盖的旧日志
```

- 水位滞后但跨会话批次已物化时只推进水位，不能再写历史中间态；缺成员仍拒绝。部分行已达终态时不得把终态输入退回 admitted。恢复 SQL 被触发器忽略或改写、与预期终态不符时整次回滚，保留原文件与水位。
- 仅能截除下一条 v1 记录的合法未完成前缀；头部正确但后文出现非法 JSON、非法 UTF-8、错误摘要或多余字节时保留原件。允许实际写入在多字节字符中间中断。完整 JSON 缺换行仍拒绝自动截除。
- 无换行尾按写入器的字段类型和序列化结果逐字节判定，不能等批次闭合才校验已出现的字段。`batch.id` 和 remove 标识必须是非空字符串，`batch.index`、`batch.size` 必须能补成满足 `0 ≤ index < size`、`size ≥ 2` 的十进制安全整数。`"id":null,`、空串、负索引、无法补足的大小等即使紧接 EOF 也须拒绝打开，日志、快照和 SQL 水位保持原样。相反，`index=10` 时 `"size":1` 仍可续写为 `12`；真实写入的字符串转义、UTF-8 码点及批次数字中途断写，仍在提交后复核截尾，下一条记录的序号仍为最后完整序号加一。二次压缩留下的连续旧前缀仍按快照边界核验。
- 快照发布后维护提交失败保留旧日志；换空前若另有追加、等长替换、投影不一致或删除屏障，则不得清空日志。维护失败后已提交的业务仍成功，下次写入或打开可重试。
- 在线写入与重放实行相同归属规则：消息不能换会话，分片不能换父消息或跨会话，删除不得级联到其他会话。批量捕获按真实主键去重，含 `:` 的不同 ID 不得相互遮蔽。队列编辑提交回执丢失时不得用二次回滚异常覆盖原始原因。
