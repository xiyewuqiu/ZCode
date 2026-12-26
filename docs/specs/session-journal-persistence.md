# Session Journal 化持久化规格（Wave 2 最小正确切片）

> 状态：实现契约（Wave 2「journal 化持久化」首切片）
> 范围：`apps/zcode-cli/packages/adapters/src/storage/session-store/**`
> 目标条目：`docs/specs/desktop-agent-evolution.md` §7「journal 化持久化：追加 journal + 周期快照；消除事件流/DB 双写」

## 1. 目标与非目标

### 1.1 目标

1. 为**会话状态（session 行）与消息/part** 的持久化引入**按会话的追加 journal + 周期快照**。
   同一会话只有一条有序日志（`seq` 单调递增）；快照只加速恢复，不是第二事实源。
2. 明确唯一写入路径、事务与幂等边界、写入顺序和恢复顺序，不再靠超时或双写兜底。
3. 旧 SQLite 数据**零破坏兼容**：打开旧库不丢已有会话/消息/part；旧会话在首次需要 journal 时
   按当前 SQLite 状态生成基线快照，之后写入进入 journal。
4. journal 有界增长：达到字节或条数阈值时生成新快照并原子替换旧日志；任何崩溃点都不丢已提交记录。
5. 保持 `SessionStorePort` 公开入口与既有 SQLite 投影完全兼容；未迁移的查询/写入面明确列出。

### 1.2 非目标（本切片明确不做）

- 不把全部查询面改为直接读 journal：本切片所有读接口仍读 SQLite 投影；journal 负责写入权威与崩溃恢复。
  **查询一致性约束**：恢复在 `SqliteSessionStore.open` 返回实例前同步 replay 完毕；已提交写入在返回前
  SQLite 投影已完整落地，公开查询不会看到半状态（见 §4.3）。
- 不迁移 `session_entry` / `session_input` / `todo` / `session_target` / usage / settings /
  input_history / workflow (`dwf_*`, `workflow_*`) 等表本身；只把其中对 `session` 行的写入（如
  `session_entry`/`todo` 的 `touchSession`）按 §4.1 纳入 `session.touch`，其余表级数据仍以 SQLite 为准。
- 不改 SQLite 表结构（因此不改 `SESSION_DATABASE_SCHEMA`、不触碰 `zcode_schema` 校验和）。
- 不改变事件流（`eventStore`）的协议序号与内存生命周期；事件流与本 journal 统一属于后续切片，见 §8.3。
- 不支持多进程同时对同一会话写 journal（单写者假设；跨进程归属由 Wave 2 会话常驻/owner-lease 负责）。

## 2. 不变量

1. **一个会话一条有序日志**：`<key>.journal` 的每行是一条事务条目，`seq = 1, 2, ...` 连续递增；
   `<key>.snapshot.json` 持有某个 `seq = S` 的完整状态。逻辑状态 = `snapshot(S)` + 按序重放 `seq > S` 的条目。
2. **快照可丢弃重建**：快照仅由 journal 状态归约得到；删掉快照后重放完整日志可得到同一状态（受 §7.2 截断前旧日志约束）。
3. **journal 追加是提交点**：写入协议在 SQLite 事务提交前完成 journal 追加并 `fsync`；
   崩溃点只需考虑「journal 有、DB 未提交」的前滚补偿，不存在「DB 有、journal 无」的窗口。
4. **投影可幂等重放**：每条 op 都是确定性的整行替换/删除/单调 touch（携带写入时捕获的列值与 sequence），
   重复应用结果一致，不依赖当前时钟或 `max(sequence)+1` 重算。
5. **恢复游标只加速不授权**：`<key>.meta.json` 的 `ackedSeq` 记录「SQLite 已提交到哪个 seq」，
   只用于避免重复重放；它不产生新事实。缺失/损坏时按 0 处理，重放未确认条目（幂等）。
6. **写入顺序恒定**：校验/序列化 → 基线初始化 → `BEGIN IMMEDIATE` → SQLite 投影写入（校验约束）→
   捕获物化行 → journal 追加（含 `fsync`，提交点）→ `COMMIT` → 写 `ackedSeq` → 必要时压缩。
   全过程同步，不在 SQLite 事务内 `await`（共享连接事务被其他会话写入吸收/回滚是已修 bug）。
   **显式 `COMMIT` 失败**（非进程崩溃）时，先回滚 SQLite 事务，再把本次刚追加且未 ack 的 journal 尾部
   精确截回追加前字节并重算内存状态；不会留下「调用方收到错误、重启后却复活」的幽灵条目。
7. **恢复顺序恒定**：扫描 journal 文件 → 读取/校验快照（必要时截断损坏尾部）→ 计算
   `applied = max(snapshotSeq, ackedSeq)` → 插入缺失的快照行（不覆盖已有行）→
   在一个 `BEGIN IMMEDIATE` 事务内按 `seq` 升序重放 `seq > applied` 的条目 → `COMMIT` → 更新 `ackedSeq`。
   该同步恢复必须在 store 对外可用前完成；公开查询仍读 SQLite，因此恢复前没有任何查询能读到半状态。
8. **先快照后截断**：压缩必须先原子写新快照（临时文件 + fsync + rename），再原子替换 journal；
   崩溃在两者之间时，旧日志中的 `seq <= snapshotSeq` 行被读取端跳过，不会重复也不会丢失。

## 3. 文件布局与格式

默认 journal 根目录：`dirname(dbPath)/session-journal/`（与 SQLite 库同目录，随库目录整体备份/清理；
`dbPath === ":memory:"` 时使用进程内内存 backend，不落盘）。

文件名用会话 ID 的 base64url 编码作为安全 filename key：`<key> = base64url(utf8(sessionId))`，
避免 Windows 非法字符与路径穿越；读取时要求可逆解码回同一字符串。

每个会话三个文件：

| 文件 | 内容 | 写入方式 |
| --- | --- | --- |
| `<key>.snapshot.json` | `{ version: 1, sessionId, seq, time, state, checksum }` | 临时文件 + fsync + rename（原子替换） |
| `<key>.journal` | NDJSON，每行一条 `{ version: 1, sessionId, seq, time, ops, checksum }` | 追加写 + fsync |
| `<key>.meta.json` | `{ version: 1, sessionId, ackedSeq, snapshotSeq }` | 临时文件 + fsync + rename（原子替换） |

### 3.1 记录（journal line）

每行是一条**原子事务条目**，`ops` 内部按数组顺序应用，整条要么有效要么在读取时被视作损坏尾部丢弃：

```ts
type SessionJournalOp =
  | { kind: "session.put"; row: SessionRow }                 // 整行（全部列，含 null）
  | { kind: "session.touch"; timeUpdated: number }           // time_updated = max(time_updated, ?)
  | { kind: "message.put"; row: MessageRow }                 // 全部列，含 sequence / data 原文
  | { kind: "message.remove"; messageID: string }            // 删除 message 及该 message 的 part
  | { kind: "part.put"; row: PartRow }
  | { kind: "part.remove"; messageID: string; partID: string };
```

- `row` 是 SQLite 物化行（`select * from ...` 捕获），字段与 `rows.ts` 的 `SessionRow`/`MessageRow`/`PartRow` 一致。
  `message.data` / `part.data` 保存数据库中的 JSON 原文，恢复时不再经过 codec 重编码，避免时间戳、旧字段与
  模型选型包装二次转换。
- `message.remove` / `part.remove` 作用域由条目外层的 `sessionId` + 条目的 `messageID`/`partID` 决定。
- `checksum` 是对去除 `checksum` 的字段做稳定序列化（键排序）后的 SHA-256 hex；读取时校验。
- `seq` 必须连续递增；`version` 不匹配视为格式不兼容错误（显式失败，不静默忽略）。

### 3.2 快照

- `state` 为 journal 状态归约结果：`{ session: SessionRow | null, messages: MessageRow[], parts: PartRow[] }`。
- 数组顺序保留写入/归约顺序；行内 `sequence` 是权威排序字段，恢复时原样写回（包括历史 `NULL sequence`：
  插入后显式恢复为 `NULL`，抵消 `sequence_autofill` 触发器）。
- 快照 `checksum` 覆盖稳定序列化后的 `{ version, sessionId, seq, time, state }`；校验失败视为损坏并显式报错。
- 快照 `seq = 0` 是旧库基线快照（内容来自 SQLite 当前行），不代表任何 journal 条目。

### 3.3 尾部损坏与截断

- journal 只追加，因此损坏/半行只可能出现在文件尾部；`load` 逐行校验 `checksum`、`sessionId`、`seq` 连续性，
  遇到第一条无效行即停止，并把文件截断到最后一条有效行的字节偏移。
- 有效行之后不会继续重放（避免越过空洞）。截断动作在 load/recovery 时同步完成；后续追加从新的 `seq` 继续。

## 4. 写入协议（唯一写路径）

凡进入 journal 的会话写入，都通过 `SqliteSessionStore` 的同一个同步私有事务包装器完成：

```text
ensureBaseline(sessionId)          // 无任何 journal 文件时，从 SQLite 当前行生成 seq=0 基线快照
BEGIN IMMEDIATE
  执行现有 repository 写入           // 约束/触发器/外键在此失败 → 回滚，journal 不落任何条目
  捕获受影响行（select * ...）       // 得到完整列、真实 sequence、真实 time_updated
  journal.appendEntry(ops)          // 先序列化/校验（BigInt 等在此抛错）→ 追加一行 + fsync（提交点）
COMMIT
meta.ackedSeq = entry.seq           // 原子写 meta（失败被吞掉；下次打开按旧 ack 幂等重放）
maybeCompact(sessionId)             // 阈值达到时生成快照并替换 journal
```

- **校验在追加前**：`journal.appendEntry` 先完成 JSON 序列化、归属校验与 checksum 计算，再写文件；
  非 JSON 可序列化输入不会产生 journal 行。
- **事务内禁止 `await`**：journal 追加使用同步文件 API，保证它与 SQLite 事务处于同一执行段，
  不会被其他会话写入插入，也不存在超时兜底。
- **失败语义**：
  - SQLite 写/约束失败：回滚，journal 未追加，调用方收到原错误。
  - journal 追加失败：回滚 SQLite 事务，调用方收到原错误；写入中途失败时同进程尝试 `ftruncate` 回旧长度，
    残留半行仍由下次 load 截断，避免后续有效行落在损坏尾部之后。
  - `COMMIT` 失败：回滚 SQLite 事务成功后，按逆序 `rollbackAppend` 本次追加的全部 journal 条目
    （截回追加前字节 + fsync + 内存重算），调用方收到原错误，不留下幽灵条目。
  - SQLite 回滚本身也失败：保留 journal 条目并抛 `AggregateError`；下次打开按前滚补偿（op 幂等）。
  - ack/meta 写入失败：数据与 journal 均已提交，**不向调用方报失败**；内存 ack 仅在 meta 持久化成功后推进，
    保持旧 ack，下次写入推进或下次打开幂等重放已提交条目。
  - 压缩失败（阈值后快照/journal 替换阶段）：沿用故障注入语义把错误抛给调用方，但 commit + ack 已完成，
    下次打开按 §5 的压缩崩溃点解释，不丢已提交记录。

### 4.1 当前接入的公开入口

以下入口已在事务内接入 journal（公开签名与返回值保持不变）：

- 会话状态：`createSession`、`updateSession`、`softDeleteSession`、`setRevert`、`clearRevert`、
  `commitConversationRewind`
- 消息/part：`saveMessage`、`removeMessage`、`savePart`、`removePart`、`commitMessageBundle`
- 输入账本 promote：`promoteSessionInput`（在仓库内部事务提交前通过回调追加同事务 journal 条目）
- 共享上下文：`commitSharedContextImportBundle`、`transitionSharedContextImport`（无 context message 时也补
  `session.touch` 以覆盖 `session_entry` 副作用）
- fork 批量写入：`createForkedSessionWithMetadata`、`commitForkBundle`、`commitForkFromSource`
  - 确认不是 command fact 幂等重放后才为 child 建空基线；child 追加一条含 `session.put` + 全部
    `message.put`/`part.put` 的原子条目（顺序与恢复查询一致），保证 fork 后 child 完整可恢复。
  - 若 parent 已在 journal 中，fork 的 command fact 对 parent 的 `touchSession` 追加 `session.touch`；
    条目顺序固定为「parent touch 先、child 全量最后」，child 条目是 fork 生效标记。commit 失败时逆序
    回滚两条；进程在两条之间崩溃时最多提前重放 parent touch（单调时间，无害），不会出现半个 child。
  - 重复 fork 请求直接返回既有 child（同一事务不追加任何 journal 条目、不建 child 基线）。
- 维护性 session 写入：
  - `repairLegacyRemoteSessionWorkspace`、`repairRemoteSessionPaths`：仅 CAS 成功时追加 `session.put`；
    未进入 journal 的旧会话跳过（继续 SQLite 懒基线）。
  - `claimLegacySessionWorkspace`：仅对受影响且已入 journal 的会话逐个追加 `session.put`；多会话条目
    在单事务内逆序回滚。崩溃在提交前最多部分重放这些会话的认领结果（UPDATE 条件幂等，下次认领可补齐），
    非 journal 会话仍只由 SQLite 完成认领并在后续首次写入建基线。
- `session_entry` 副作用：`saveSessionEntry`（`touchSession !== false` 且会话已入 journal 时追加
  `session.touch`；表本身不迁）、`commitPermissionFullAccess`、`updateTodos` 通过仓库事务内 hook 追加同事务
  `session.touch`。`touchSession === false` 不追加。
- 彻底删除：`purgeSessions`、`completeSessionDeletion` 在删除 DB 行前删除对应 journal 文件
  （先删日志再提交删除；若 DB 删除失败，后续写入会按 SQLite 当前行重建基线，不丢 DB 事实）

### 4.2 暂未接入 journal 的写入面（明确列出）

- 未迁移表本身（表级行不在 journal 状态中，仍只读 SQLite 投影）：`session_entry`、`session_input`、
  `todo`、`session_target`、usage、local settings、input history、`dwf_*`、`workflow_*`、`session_purge`、
  `session_runtime_presence`。
- 不触 `session` 行的表级写入：`saveSessionInput`、`updateSessionInputs`、`markSessionInputPromoted`、
  `settleSessionInput`、目标/待办/用量/设置等各自表的行更新。其中 `session_entry`/`todo`/
  `commitPermissionFullAccess` 的 `session.time_updated` 副作用已按 §4.1 补 journal；
  `session_target` 各写方法（`setTarget`/`updateTargetStatus`/run 记账等）及其对 `session.time_updated`
  的 touch 仍未纳入（`session-target.ts` 不在本切片所有权范围），下一次已接入 session.put 捕获整行时覆盖。
- `commitForkBundle`/`commitForkFromSource` 中 `initialInput` 的 `session_input` 行、`goal` 对应的
  `session_target` 行、`entries` 的 `session_entry` 行仍只写 SQLite；但 fork 子会话行与消息/part 已整体进入
  journal，且上述表行随 SQLite 事务一起提交/回滚。
- 直接绕过 `SqliteSessionStore` 的原始 SQL（测试/外部工具）。

> 上述写入面不会丢 DB 数据：恢复只对 `seq > max(snapshotSeq, ackedSeq)` 的条目做前滚，
> 不会把已提交但未入 journal 的 SQLite 变更回滚；快照恢复只补缺失行，不覆盖已有行。
> 未入 journal 的会话（旧库）首次进入已接入写入路径时才生成基线快照，因此其历史 SQLite 行不会被改写。

### 4.3 查询一致性与投机边界

- 所有公开查询（`getSession`、`listSessions`、`messages`、`messageWithParts`、`sessionEntries`、
  `listSessionInputs` 等）仍直接读 SQLite 投影；本切片不切换查询源。
- `SqliteSessionStore.open` 在 `prepareSessionDatabase` 之后、返回实例之前同步执行 `recoverSessionJournal`；
  任何调用方拿到 store 前，所有 pending journal 已在前滚事务内重放到 SQLite 并提交。恢复事务失败会整体回滚，
  不会留下「一半 replay」的投影。
- 写入路径在 `COMMIT` 成功后才向调用方返回（ack/压缩是后置维护）；因此在返回前 SQLite 投影已完整覆盖该次
  journal 条目。调用方后续查询只会读到完整旧状态或完整新状态。
- 显式 `COMMIT` 失败时 journal 尾部已回滚，SQLite 与 journal 同时保持在旧状态；进程崩溃（未返回错误）时
  journal 提交点保留，下次打开前滚补齐投影，幂等可重复。
- 快照只补缺失行，避免未迁移写入面领先快照时被旧快照回退；pending 条目按整行替换/删除/单调 touch 重放。
- 多会话事务（fork parent/child、`claimLegacySessionWorkspace`）因 journal 按会话分文件，无法跨会话写成单条；
  §4.1 固定了顺序与幂等边界，崩溃在中间最多产生单调/幂等的部分前滚，不产生半个 child 或损坏行。

## 5. 恢复协议与崩溃点矩阵

打开 `SqliteSessionStore` 时，在 `prepareSessionDatabase` 成功后、返回实例前执行恢复：

1. 扫描 journal 根目录，按会话枚举现有日志。
2. 仅当 `journal` 中存在 `seq > max(snapshotSeq, ackedSeq)` 的有效条目时才进入该会话恢复（快路径不解析快照）。
3. 完整加载：读快照（校验 checksum/version）→ 解析并校验 journal、截断损坏尾部 → 归约出最终状态与待前滚条目。
4. `BEGIN IMMEDIATE` → 插入缺失的快照行（session → messages → parts 顺序）→
   按 `seq` 升序应用高于 `applied` 的条目 → `COMMIT`。
5. 写回 `ackedSeq = lastSeq`（ack meta 写失败不阻断打开，下次按旧 ack 幂等重放）。恢复过程可重复执行；
   中途失败回滚事务，下次打开重来。

崩溃/失败点矩阵（写入事务中）：

| 崩溃/失败点 | SQLite 状态 | journal 状态 | ack | 重开/返回结果 |
| --- | --- | --- | --- | --- |
| 序列化/校验抛错 | 未开始写 | 无条目 | 旧 | 无变化 |
| DB 写入后、journal 追加前 | 事务未提交（回滚） | 无条目 | 旧 | 无变化 |
| journal 追加半行失败 | 事务回滚 | 尝试截回旧长度；失败留损坏尾部 | 旧 | 同进程后续追加安全；下次 load 截断损坏尾 |
| journal 追加后、`COMMIT` 前进程崩溃 | 事务回滚 | 有条目 `N` | `<N` | 恢复重放 `N`，补齐投影 |
| `COMMIT` 显式抛错（进程存活） | 事务回滚 | 条目 `N` 被 `rollbackAppend` 截除 | 旧 | 调用方收到错误；journal 与 DB 都停在旧状态 |
| `COMMIT` 抛错且 SQLite 回滚失败 | 未知/未提交 | 保留条目 `N` | `<N` | 返回错误；下次打开按前滚重放 `N` |
| `COMMIT` 后、ack 写入前崩溃 | 已提交 | 有条目 `N` | `<N` | 恢复幂等重放 `N`（UPSERT/DELETE 一致，时间戳/sequence 不变） |
| ack meta 写入失败（进程存活） | 已提交 | 有条目 `N` | 旧 | 写入仍返回成功；cache 不前进，下次写入/打开幂等重放 |
| ack 写入后、压缩前 | 已提交 | 有条目 `N` | `N` | 不重放 |
| 压缩写快照临时文件时 | 已提交 | 旧文件完整 | `N` | 不重放，旧文件继续可用 |
| 新快照 rename 后、journal 替换前 | 已提交 | 新快照 `seq=N` + 旧日志 `1..N` | `N` | 读取端跳过 `seq <= snapshotSeq`，无重复 |
| journal 原子替换后 | 已提交 | 新快照 `seq=N` + 空日志 | `N` | 正常 |

## 6. 有界增长与截断

- 阈值（`SessionJournalOptions`）：`maxJournalBytes`（默认 1 MiB）、`maxJournalEntries`（默认 256）。
  每次 `COMMIT` + ack 后检查，任一达到即压缩当前会话。
- 压缩协议（同步、串行、无并发追加）：
  1. 用当前归约状态构造快照 `seq = lastSeq`；
  2. 写 `<snapshot>.tmp-*` + fsync + rename 覆盖快照；
  3. 用空临时文件 fsync + rename 覆盖 journal（截断为 0 字节）；
  4. 更新内存状态与 meta（`snapshotSeq = lastSeq`；`ackedSeq` 已在提交后写入，若调用方未写则保持原值）。
- 崩溃安全性见 §5 最后三行：快照先持久化，旧日志在新快照之后才被替换；中间状态读取端可安全跳过旧条目。
- 当前压缩是全量状态快照；长会话快照体积与状态成正比，后续可演进为分段/增量快照（不影响格式头与恢复顺序）。

## 7. 旧库兼容

- **不改 SQLite schema**：`SESSION_DATABASE_SCHEMA` 与 `zcode_schema` 基线校验保持原样，旧库直接打开通过，
  不会因为本切片产生 `schema_mismatch`。
- **懒迁移**：没有 journal 文件的旧会话仍由 SQLite 直接读写；首次进入已接入 journal 的写入路径时，
  在事务开始前用 `captureSessionJournalState(db, sessionId)` 读取当前 session/message/part 原始行，
  生成 `seq = 0` 基线快照（不改变任何 SQLite 行），随后新写入追加为 `seq = 1...`。
- **已有数据不丢**：旧库的 session、message、part 通过原有 SQLite 查询原样可见；即使从未写入新 journal，
  也不影响读取与删除语义。
- **未来 schema 变更约束**：本切片不引入新的 SQL schema/migration；若后续需要为 journal 增加 SQL 表或列，
  必须走仓库现有 `SESSION_DATABASE_SCHEMA` 基线更新与 `pnpm db:schema:update` / `db:schema:check` 流程，
  并在此之前补齐版本化迁移入口（当前 `sqlite-storage` 只接受精确基线，不支持在线迁移）。在迁移机制落地前，
  journal 的版本演进通过文件格式 `version` 字段与显式拒绝不兼容版本处理。

## 8. 事件流 / DB 双写治理

### 8.1 现状问题

- 运行时 `appendEvent` 先写进程内 `eventStore`（内存序号来源），再调用 `persistDurableSessionEvent`
  把部分事件映射为 `sessionStore` 写入（`updateSession`、`saveSessionEntry`、`saveSessionInput`、timeline
  消息/part 等）。两步不是同一事务：中途失败或崩溃会产生「事件已发、DB 未写」或反过来的分叉，
  排查时只能靠日志对账。
- 消息/part 过去直接以多条 autocommit/独立事务写 SQLite，无统一顺序日志与崩溃前滚记录。

### 8.2 本切片确立的唯一写入路径

- **已迁移切片（session 行 + message/part）**：所有持久化写入只能经 §4 的 journal 事务协议；
  SQLite 是 journal 的物化投影（用于兼容全部读接口）。journal 追加是先于事务提交的持久化提交点，
  恢复/压缩只以 journal + 快照为准；不再存在第二套 durable 写路径。
- **事务与幂等边界**：一次公开入口调用（包括 `commitMessageBundle`、`promoteSessionInput` 等批量入口）
  = 一条 journal 条目 = 一个 SQLite 事务；条目内所有 op 原子生效。重复恢复/重放依赖整行替换与删除的幂等性。
- **写入顺序**：约束校验与投影写入在前、journal 追加为提交点、ack 与压缩在后（§4）。
- **恢复顺序**：快照 → 截断损坏尾部 → 跳过已 ack 条目 → 按 `seq` 前滚未 ack 条目（§5）。
- **调用方顺序约定**：核心运行时 `persistDurableSessionEvent` 仍作为调用方，把事件映射为
  `SessionStorePort` 写入；这些写入已按上方协议落账。`eventStore` 保留为**内存 live 流/序号来源**，
  不再作为持久恢复事实源；事件流本身持久化并入统一日志属于后续切片。

### 8.3 后续切片（未完成项）

- 把 `eventStore` 的持久化/重放接入同一条会话日志，消除「事件先发、durable 后写」的瞬态分叉；
- 把所有读查询面切换为 journal/快照直接读，SQLite 退化为可重建缓存或移除（当前查询仍读 SQLite，
  依赖 §4.3「打开前同步恢复 + 写入返回前投影完整」保证一致）；
- 迁移剩余表级事实：`session_entry`、`session_input`、`todo`、`session_target`、`session_purge`、
  usage/settings/input_history、`dwf_*`/`workflow_*`，以及 `session_target` 对 `session.time_updated`
  的 touch 副作用；
- 多进程写者锁/lease（当前 journal 单写者假设）；
- 长会话分段快照与快照保留策略；
- 多会话批量事务若需严格跨会话原子可见性，需要跨会话日志/协调层（当前 fork/claim 用顺序 + 幂等语义）。

## 9. 验证与验收场景

定向测试（`apps/zcode-cli/packages/adapters/tests/session-journal-persistence.test.ts`）：

1. 写入 session/message/part/update/remove 后重建 store，数据、顺序、sequence 保持一致；journal 格式可解码且
   checksum 校验通过。
2. 模拟「journal 已追加、DB 未提交」（直接追加未 ack 条目后重开），恢复把缺失行补进 SQLite，重放结果幂等。
3. 达到阈值触发压缩：存在新快照、journal 被截断为空；重开后状态完整。模拟「新快照已写、旧日志未替换」
   崩溃点，重开不重复、不丢消息。
4. journal 尾部半行/损坏行在重开时被忽略并截断，后续追加从正确 `seq` 继续。
5. 旧库兼容：删除 journal 文件模拟旧库（或直接构造仅有 SQLite 行的库），重开读取正常；首次写入生成
   `seq=0` 基线快照并保留全部旧消息。
6. 事务回滚（BigInt 不可序列化、DB 触发器失败）不产生已应用 journal 条目，重开无残留。
7. fork 全量写入 journal：`commitForkBundle` 后 child 条目包含 session/messages/parts，parent touch 与 DB
   一致；构造「journal 有、SQLite 投影缺失/ack 回退」崩溃点后重开，`getSession`/`listSessions`/`messages`/
   `messageWithParts` 查询面与 journal 状态一致，重复打开幂等。
8. SQLite `COMMIT` 失败：`saveMessage`、`promoteSessionInput`、fork（parent+child 两条）都回滚 SQLite 投影
   与已追加 journal 尾部，调用方收到原错误；之后重试成功，重开无幽灵行。
9. ack meta 写入失败：已提交写入仍返回成功，磁盘 ack 保持旧值；重开按旧 ack 幂等重放，消息不重复。
10. 维护性写入：`repairRemoteSessionPaths` 仅 CAS 成功追加、`claimLegacySessionWorkspace` 只对已入 journal
    会话追加、`saveSessionEntry` 按 `touchSession` 追加 `session.touch`（false 不追加）；模拟 ack 回退 +
    SQLite 旧值后恢复，读取面得到 journal 的维修后投影。
11. 现有 `session-store`、`session-store-compact-bundle`、`session-store-transaction-*`、
    `session-store-fork-source`、`session-store-permanent-deletion`、`session-database-baseline`、
    `permission-full-access` 测试保持通过。

验收硬约束：

- 不允许在 SQLite 事务内 `await`；不允许用超时/重试掩盖同步。
- 崩溃点矩阵每一行都可用现有协议解释，不产生已确认条目丢失或重复投影。
- 未迁移面必须与 §4.2、§8.3 一致，不把部分完成声称为全量。
