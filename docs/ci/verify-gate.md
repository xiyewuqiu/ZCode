# 验证门禁：本地静态守卫 + Actions 权威验证

本文件定义 ZCode 仓库的验证职责划分。它是 `AGENTS.md` 验证条款的落地规格，也是
`.husky/pre-push`、`package.json` 脚本与 `.github/workflows/verify.yml` 的唯一依据。
改这三处之前先改本文件。

## 决定

2026-12-19：本地不再安装依赖、构建或运行类型检查/Lint/测试。所有需要 `node_modules`
的验证迁移到 GitHub Actions 的 `Verify` 工作流。本地只保留**零依赖静态一致性检查**。

理由不是"省事"，是两条工程事实：

1. **本地装依赖与"只做代码层面工作"冲突**。`tsc`、`oxlint`、`vitest`、`knip`、`ts-morph`
   全部依赖 `node_modules`；本地跑它们等于强制每次会话都安装完整依赖树。
2. **重门禁会被人绕过**。pre-push 一旦变成十分钟级，作者就会开始 `--no-verify`，
   门禁从此形同虚设。把重活交给远程，本地守卫才能保持"快到你愿意让它跑"。

同时修正一个真实缺口：改动前 CI 只跑一个 `bootstrap` 测试文件，其余验证全靠本地自觉。
远程权威、本地宽松，才能保证"推送即验证"。

## 职责划分

本表以 `.github/workflows/verify.yml` 的**实际 job 归属**为准（2026-12-21 逐条核对）。
"在哪个 job"一列不是装饰：同一命令放在不同 job 会改变失败暴露顺序和是否具备构建产物。

| 检查                                              | 本地 pre-push | Actions `Verify` | 所属 job            | 依赖 `node_modules` |
| ------------------------------------------------- | ------------- | ---------------- | ------------------- | ------------------- |
| 推送工作区干净、目标为当前 HEAD                   | ✅            | —                | —                   | 否                  |
| `package.json` exports 断链                       | ✅            | ✅               | `static`            | 否                  |
| 文档脚本引用（`check:doc-scripts`）               | ✅            | ✅               | `static`            | 否                  |
| 远程 E2E 目标清单漂移                             | ✅            | ✅               | `static`            | 否                  |
| 过时文档措辞                                      | ✅            | ✅               | `static`            | 否                  |
| 文档 Python 解释器调用                            | ✅            | —                | —                   | 否                  |
| 文档 LibreOffice launcher 一致性                  | ✅            | —                | —                   | 否                  |
| 零依赖守卫自身回归（`test:verify-local`）         | —             | ✅               | `static`            | 是（工作流已装依赖） |
| Lint（`oxlint` + Hooks + 文档检查）               | —             | ✅               | `static`            | 是                  |
| SQLite schema 契约（`db:schema:check`）           | —             | ✅               | `static`            | 是                  |
| 架构工具回归（`test:architecture`）               | —             | ✅               | `static`            | 是                  |
| 工程工具回归（`test:engineering-tools`）          | —             | ✅               | `static`            | 是                  |
| 架构检查（`architecture:check --changed`）        | —             | ✅               | `static`            | 是                  |
| 类型检查（`pnpm typecheck`）                      | —             | ✅               | `typecheck`         | 是                  |
| UI 夹具类型检查（`check-ui-test-types --force`）  | —             | ✅               | `typecheck`         | 是                  |
| 受影响工程测试                                    | —             | ✅               | `engineering-tests` | 是                  |
| 工作区包构建（CLI 测试前置）                      | —             | ✅               | `cli-tests`         | 是                  |
| `knip --include unresolved`（`knip:unresolved`）  | —             | ✅               | `cli-tests`         | 是 + 构建产物       |
| CLI 测试（`apps/zcode-cli`，`test:cli`）          | —             | ✅               | `cli-tests`         | 是                  |
| 格式（`oxfmt --check`）                           | —             | ⛔ 未接入         | —                   | 是                  |
| 桌面 E2E / 浏览器验收                             | —             | 独立入口         | 无                  | 是                  |

注意 `knip:unresolved` 在 `cli-tests` 而**不在** `static`。这不是笔误：knip 会加载
`packages/desktop/wdio.conf.ts`，它 import `@zcode/e2e-report`，而该包的 `exports` 指向构建产物。
`static` 不构建，在那里跑必然报 `No exports main defined in @zcode/e2e-report`。
本地能提前跑通只是因为曾经构建过（还会顺带触发 Electron 下载）。

"✅ 本地"的每一项都必须只依赖 `node:` 内置模块和仓库内相对路径。
`scripts/test/verify-local.test.mjs` 会递归校验本地守卫脚本的 import 闭包，
引入第三方依赖会直接让 CI 失败。

**格式检查未接入**：2026-12-19 实测仓库基线有 8704 个文件未按 `oxfmt` 格式化，
直接接入会让 `Verify` 永久失败。恢复它的前提是先做一次全量格式化提交，
再把 `pnpm run fmt:check` 加回 `verify:ci` 与 `verify.yml` 的 `static` job（两处必须同时改）。
在此之前它既不在本地守卫、也不在 CI，`verify:ci` 里也没有它——三处一致缺失，不是遗漏。

## 本地入口

```sh
pnpm verify:pre-push     # = node scripts/verify-local.mjs
node scripts/verify-local.mjs   # 同一入口，不需要 pnpm
```

- `scripts/verify-local.mjs` 是唯一实现；`.husky/pre-push` 只做 Git 环境清理后转调它。
- 清单 `LOCAL_CHECKS` 是本地守卫的唯一事实来源。新增本地检查改这里，不复制到 hook。
- 任一检查非零退出（含被信号杀死）都阻止推送；`spawn` 失败按失败处理，不静默通过。
- 本地通过**不代表**代码可用，只代表静态一致性没问题。远程结论才是结论。

## Actions 入口

`Verify` 工作流分五个 job。下图与 `.github/workflows/verify.yml` 的 `needs` 关系一致
（2026-12-21 核对）：

```text
base（Resolve diff base，解析比较基线）
├── static（Static checks：零依赖复检 + Lint + schema + 架构，无 knip、无格式）
├── engineering-tests（Engineering tests (affected)）
typecheck（Typecheck，不需要基线，与 base 并行）
cli-tests（CLI tests：装依赖 → 构建工作区包 → knip:unresolved → CLI 全量测试）
```

每个 job 实际执行的命令（按 `verify.yml` 顺序）：

| job                 | `needs` | 命令序列                                                                                                              |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `base`              | —       | 解析 PR base / push before / 默认分支 merge-base，输出 `sha`                                                          |
| `static`            | `base`  | `test:verify-local` → `check:package-exports` → `check:doc-scripts` → `check:e2e-remote-targets` → `docs:stale-phrases:check` → `lint` → `db:schema:check` → `test:architecture` → `test:engineering-tools` → `architecture:check -- --changed` |
| `typecheck`         | —       | `pnpm typecheck` → `node scripts/check-ui-test-types.mjs --force`                                                      |
| `engineering-tests` | `base`  | `test:engineering:affected --scope push`                                                                              |
| `cli-tests`         | —       | `build:sea:prepare` → `pnpm -r --filter "!@zcode/desktop" build` → `knip:unresolved` → `test:cli`                      |

- `base` 统一解析比较基线：PR 用 `pull_request.base.sha`，push 用 `before` SHA
  （force-push 后不可达则回落 merge-base），手动触发用默认分支 merge-base。
  基线只算一次，`static` 与 `engineering-tests` 共用，避免两套语义漂移。
- `static` 通过 `ARCHITECTURE_BASE` 注入，`engineering-tests` 通过
  `ZCODE_AFFECTED_TEST_BASE` 注入，两者都要求 `fetch-depth: 0`。
- `cli-tests` 必须先构建。三步顺序固定：
  1. `pnpm run build:sea:prepare` —— 先 `tsc -b packages/shared --force`。`packages/shared`
     没有 `build` 脚本（`exports` 直接指 `src/`），但 SEA 相关断言（如
     `process-errors.test.ts`）要求它的 `dist` 存在。该命令同时构建 CLI 各包。
  2. `pnpm -r --filter "!@zcode/desktop" build` —— 补根 `packages/*`（`@zcode/rpc`、
     `@zcode/provider*` 等，`exports` 指向 `dist/`）。desktop 需要 Electron 运行时资源，排除。
  3. `pnpm run knip:unresolved` —— knip 会加载 `packages/desktop/wdio.conf.ts`，
     它 import `@zcode/e2e-report`（`exports` 指向构建产物）。放在构建前必然报
     `No exports main defined`；本地能提前跑通只是因为曾经构建过。
- 复现整套命令：`pnpm verify:ci`。它按上面的 job 顺序串起同样步骤（含
  `build:sea:prepare`、工作区构建与构建后的 `knip:unresolved`）；`pnpm -r --filter` 工作区构建被
  drift 检测视为 setup 前置，不在比对范围。它需要已安装依赖，用途是排查 CI 失败，
  不是本地常规入口。**格式检查不在 `verify:ci` 里**，与工作流保持一致。

### TUI 渲染用例的能力跳过

`@mbears/opentui-core` 的 Node FFI 后端（koffi）不支持 `usize` 类型，构造渲染库直接
抛 `Node FFI backend does not support usize until (yet)`。依赖真实渲染的 TUI 用例
因此在 Node 下必然失败。它们不删除，改为能力探测后跳过：

- `apps/zcode-cli/packages/tui/tests/render-capability.ts` 的
  `renderBackendSkipReason()` 用 `createTestRenderer` 探测（不能用 `resolveRenderLib`，
  它在有缓存实例时会假成功），返回 skip 说明或 `false`。
- 各测试文件顶层 `await` 一次，把结果传给 `test(name, { skip }, ...)`。
- 跳过在输出里打印原因，`skipped` 计数可见，不静默变绿。后端补齐后自动重新执行。

## 不变量

1. 本地守卫脚本**不得** import 任何非 `node:` 模块或仓库外路径。
2. `.husky/pre-push` 不得直接写检查逻辑，只能清理 Git 环境后转调 `verify-local.mjs`。
3. 任何检查从本地迁到 CI 或反之，必须同时更新本文件的职责表与 `LOCAL_CHECKS`。
4. 根 `prepare` 只安装 Git hooks，不构建任何包；依赖安装不产生构建副作用。
5. CI 失败时不刷新架构 baseline，也不跳过测试；失败要么修复，要么明确记录未通过。
6. `verify:ci` 与工作流步骤集合必须一致；改一处必须改另一处。

## 验收

```sh
node --test scripts/test/verify-local.test.mjs          # 本地守卫结构与零依赖约束
node --test scripts/test/e2e-remote-targets-check.test.mjs
node --test scripts/test/affected-engineering-test-cli.test.mjs
pnpm test:engineering-tools                             # 上述三项 + worktree/退役证据回归
```

`verify:ci` 与 `Verify` 工作流的一致性由评审保证：两者命令逐条对应。
`scripts/test/verify-local.test.mjs` 覆盖 `LOCAL_CHECKS` 的完整性、零依赖约束与失败传播，
`scripts/test/e2e-remote-targets-check.test.mjs` 与
`scripts/test/affected-engineering-test-cli.test.mjs` 覆盖 `verify:pre-push` / `verify:ci`
的脚本绑定关系。三条都进入 `test:engineering-tools`，由 CI 强制执行。
