# Wave 5 v2 终局交付报告

**基线：`wave5/wave4-baseline` / `c3c74240`（2026-12-29）。** 本报告是最后两路中的 L32，只创建本文件，不改源码、规格、其他报告或 `HANDOFF.md`，未做 Git 写入。

## 1. 基线

- 分支：`wave5/wave4-baseline`（未直接写 `main`）；远端分支当前指向 `c3c74240`。
- 分支起点：`45705089`；Wave 4 入库：`6f23d1fa`（8 组 16 个单域提交，72 文件，+2427/-334，含规格附页与 6 个测试）。
- v2 第一批：`66353643`–`7196b529`（L01–L16，16 提交，36 文件，+238/-353）。
- v2 第二批起点：`7196b529`；其后 L17–L30 共 14 提交，146 文件，+2329/-1954。
- 当前分支 HEAD：`c3c74240`（`c3c742401b413af4b7e44f543a28cf89f3361447`，L30）；`45705089..c3c74240` 共 46 提交，242 文件，+4936/-2583。
- L31（`docs/reports/doc-consistency.md`）与本报告 L32 尚未提交；当前可核实 HEAD 仍为 `c3c74240`。

## 2. 发布说明与能力范围

Wave 5 v2 是在 `wave5/wave4-baseline` 上进行的行为等价 R1–R7 质量整理：不新增功能，不改协议语义、默认行为、公共导出签名、断言或超时；L01–L24 为源码/脚本/文档/插件单域整理，L25 对齐仓库说明与规格引用，L26–L32 为复核与审计报告。Wave 4 已入库实现收口、规格附页与回归测试源码。

能力范围以现有 11 个专题规格的 90 项验收和 12 个能力面为边界：本地中央执行服务、多端挂接、命令准入、索引增强 v3、Source Authority 重连、跨窗口接管、外部 API 控制面、会话执行恢复、上下文经济、Agent Team、共享 wire 校验、桌面/CLI/插件/远程。规格复核为 **90/90 静态已实现**（`docs/reports/spec-implementation-review.md`），只代表当前 HEAD 源码入口与断言存在，不代表运行时验收已执行。

## 3. 32 路（L01–L32）交付清单

| 路 | 提交 | 文件 | R 分类与结果 |
| --- | --- | ---: | --- |
| L01 | `66353643` | 1 | R3 共享 topic 校验 issue 构造；保留原解析与判空 |
| L02 | `4a7334d3` | 1 | R3 缓存样本累计 helper；保留缺报与字段计算 |
| L03 | `32ff9755` | 3 | R3/R6 生命周期、完成载荷、终态常量与重复错误文案 |
| L04 | `ed5780cc` | 3 | R3 前台控制键、队列项键与模型选择复制 |
| L05 | `ccd70f0c` | 8 | R3/R6 候选窗口、模型可用性与侧栏上限 |
| L06 | `4442133f` | 3 | R3/R6 支持清单判定及五处中文术语 |
| L07 | `981d1363` | 1 | R6 仅复用已有重连文案；非等价端口关闭改动已撤回 |
| L08 | `abdd2b3c` | 3 | R3/R7 请求摘取、退订、注册表类型与 Host 合同引用 |
| L09 | `449cff85` | 1 | R7 本地执行契约就绪状态与引用 |
| L10 | `b78132e3` | 1 | R6 装配工厂调用方注释 |
| L11 | `6f457601` | 2 | R3 去掉两处恒等模式转换与无用类型导入，无新 helper |
| L12 | `bc1ae291` | 1 | R3 HTTP 两种超限路径共用错误构造 |
| L13 | `d94ffd64` | 3 | R3 复用原 POSIX 参数转义，保留传输导出 |
| L14 | `c1c0336b` | 1 | R4 局部提取旧连接判断（实际 4 处），谓词 `current !== attempt` |
| L15 | `5739f444` | 3 | R6 Android 保活渠道中英文说明与职责注释 |
| L16 | `7196b529` | 1 | R5/R6 更正已退役 provider 分桶说明，状态仍按 workspace |
| L17 | `6f38939c` | 2 | R3/R6 复用远端接管判定，提取 readonly/failed 状态谓词 |
| L18 | `ee60b103` | 19 | R3–R7 合并 provider/model-option-map 重复 helper，收敛导出与注释 |
| L19 | `336277d0` | 22 | R3–R7 拆分 context-engine 超长文件，收敛 session-control 与 stream-animate 辅助 |
| L20 | `0ed74e9d` | 19 | R3–R7 去重 plugin-creator/zcode-site helper，修正文档文案，补 mergePage 用例 |
| L21 | `5ae684c7` | 22 | R3/R6/R7 office-runtime 共用 viewer helper，清理历史注释与死链 |
| L22 | `9841694c` | 26 | R3–R7 adapters 共用 frontmatter 解析，node-repl-host 与报告/打包辅助收敛 |
| L23 | `ac127bb0` | 16 | R3/R5/R6/R7 清理移动插件无用导入、过时术语、死链与失效 main |
| L24 | `22b206d8` | 10 | R3/R4/R7 共享 native-search helper，工程测试 alias 对齐 e2e-report 源码入口 |
| L25 | `5192d679` | 5 | R5/R7 对齐 README/CONTEXT/DESIGN 与 code-index-v3 当前事实 |
| L26 | `62c23e83` | 1 | R7 重核 90 项规格证据与缺口，区分静态判定与历史运行记录 |
| L27 | `f8e77f05` | 1 | R7 新增架构边界、例外与缺口审计报告 |
| L28 | `a3b97873` | 1 | R7 新增静态质量审计报告（长文件/函数、重复、文档引用） |
| L29 | `62fc87f6` | 1 | R7 新增卫生扫描报告（密钥、待办、死链、日志） |
| L30 | `c3c74240` | 1 | R7 新增能力回归评估报告（12 能力面证据与缺口） |
| L31 | 未提交 | 写域 `docs/reports/doc-consistency.md` | R7 文档一致性报告；撰写本报告时尚未落盘，为最后两路之一 |
| L32 | 未提交（本文件） | 写域 `docs/reports/final-delivery.md` | R7 终局交付报告；为最后两路之一 |

## 4. R1–R7 统计

口径：按 `HANDOFF.md` 的路线 R 标签统计 L01–L30 的路线覆盖数（同一路可含多个 R），非改动行数；未确认归因不编造，L31/L32 为未提交报告（R7）。

| 分类 | 路线数 | 说明 |
| --- | ---: | --- |
| R1 第二业务权威 | 0 | 无路线以 R1 改动；架构审计仅上报 2 项观察，未确认 P0 |
| R2 依赖越层 | 0 | 无路线以 R2 改动；架构审计上报门禁与覆盖缺口 |
| R3 重复/死码 | 18 | L01–L06、L08、L11–L13、L17–L24 |
| R4 错层/超长 | 6 | L14、L18–L20、L22、L24 |
| R5 旧称 | 7 | L16、L18–L20、L22、L23、L25 |
| R6 文案/日志/注释 | 14 | L03、L05–L07、L10、L15–L23 |
| R7 状态与引用 | 15 | L08、L09、L18–L30（含 L26–L30 报告） |

## 5. 验证与 CI

白名单静态检查在本报告落盘后直接以 `node` 执行（未用 pnpm 包装，未跑 freshness；未运行测试、构建、类型检查、lint、knip 或全量架构检查）：

| 命令 | 真实结果 | 退出码 |
| --- | --- | ---: |
| `node scripts/architecture/architecture-check.mjs check --changed` | `architecture: OK`，`violations: 0`，`baseline: 0`，`new: 0` | 0 |
| `node scripts/check-package-exports.mjs` | `✓ package exports 全部可解析（检查 53 个包）` | 0 |
| `node scripts/check-doc-scripts.mjs` | `✓ 已检查 1745 份文档的脚本引用，未发现阻断项。`（另有 71 处非阻断裸脚本名提示） | 0 |
| `node scripts/check-stale-doc-phrases.mjs` | `No stale doc phrases in 2391 files.` | 0 |
| `git diff --check` | 无输出 | 0 |

- `architecture-check --changed` 只覆盖当前干净工作树的变更闭包与全局规则，不代表全量 131 个 managed 与 16 个 unmanaged 模块通过；`session-lifecycle` 公开方法超限为静态推导的潜在全量违规。
- CI：非 `main` 推送不自动触发 `Verify`。当前分支最新 `Verify` 为 `52330190160`（`workflow_dispatch`，`headSha=6f23d1fa`，结论 failure，仅覆盖 Wave 4 入库点；`HANDOFF.md` 记录其静态/类型通过、工程选中 10 项中 3 个 e2eReporting 套件收集失败、7 文件通过，CLI 终态未查）。撰写本报告时尚未对当前 HEAD 手动触发 `gh workflow run verify.yml --ref wave5/wave4-baseline`，不得将旧结果或本报告静态检查写成 CI 通过。
- 未验证项：Electron 真实进程/窗口/E2E（含 `manual-review/pending` 候选）、浏览器交互手势零写、Android 真机与 instrumentation、真实 SSH/WSL/Docker 物理断线与上传断点、真实 provider/索引/恢复/Team/上下文经济运行时场景、真实打包与签名、TUI 交互、插件 CDN/SEA、旧报告历史运行数字（仅存档，未在当前基线复跑）。

## 6. 卫生

- 零密钥零隐私：`docs/reports/hygiene-scan.md` 静态扫描未发现真实密钥、令牌、私钥、第一方真实用户邮箱或个人主目录；仅公开 OAuth 标识与合成测试值（已脱敏）。本报告不含凭据、个人路径、真实邮箱或内部地址。
- 本轮整理未新增生产待办标记、修复标记或未完成模板；存量 3 处生产待办注释与历史模板文本已在卫生报告登记。
- 未发现意外入库的临时/构建垃圾；唯一被 `*.log` 命中且已跟踪文件是有意的 E2E 夹具日志；合并冲突残留 0（第三方许可正文的标题下划线除外）。
- 卫生报告统计：跟踪文件 18,978，Markdown 3,276，真实密钥 0，手工相对链接扫描 151 个缺失目标/47 个文件（已分级登记）。
- 撰写前 `git status --porcelain` 为空；撰写后仅新增本未跟踪报告文件，未暂存、未提交，未触碰 `HANDOFF.md`。

## 7. 已知限制与风险

1. **运行时未验证**：全部测试、构建、类型检查、lint、knip 与 CI 未在当前 HEAD 执行；90 项规格与 12 个能力面结论只到静态可追溯，不足以替代 Electron/E2E、真机或真实远程链路验收。
2. **架构门禁缺口（P1）**：`session-lifecycle/contract.ts` 有 13 个公开方法超过上限 12 且被 `--changed` 隐藏；6 个 managed 模块 `module.ts` 未成清单；6 条例外已失效；`managedOnly` 跳过 16 个 unmanaged 模块（296 个 >800 行文件、255 条 lint disable），需补一次全量 `architecture:report`。
3. **结构性技术债**：生产代码 161 个 >800 行文件、1,150 个 >120 行函数（顶层 959 个）、17 组重复函数体（含服务端适配器与 UI 投影 8 组跨端重复），本轮只登记不拆分，存在漂移风险。
4. **文档与链接漂移**：活跃文档存在死链、指向已删脚本/目录的引用及缺失 `zcode-mr` 技能；当前无死链门禁，测试导航与复现指令可能失真；另有 1 处服务层直接 `console.warn` 与 4 处沙箱直接 `console.warn` 待确认。
5. **需 CI 确认的静态观察**：L19 在 context-engine 搬移约 600 行并删除未公开接口的未使用形参；L24 为工程测试解析增加 `@zcode/e2e-report` 源码 alias（测试基础设施而非产品行为）；两者均需 CI 实测选集与执行结果，`manual-review/pending` 用例不能当作当前自动门禁。

## 8. 回滚点

- 回到分支起点：`45705089`（撤销 Wave 4 与 v2 全部变更）。
- 回到 Wave 4 入库点（撤销 v2 L01–L30）：`6f23d1fa`。
- 回到 v2 第二批起点（撤销 L17–L30）：`7196b529`。
- 单路回滚：按上表 SHA 执行 `git revert <sha>`；L31/L32 为未提交报告，可删除对应文件。优先使用 revert，不改写历史、不强推、不打 tag。
