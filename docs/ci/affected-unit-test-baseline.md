# 架构检查比较基线

App affected 单测入口已退役。`scripts/architecture/git-base.mjs` 在无显式基线、可用 CI SHA、
推送远端 SHA 和 upstream 时，才通过 `scripts/architecture/default-branch.mjs` 选择默认分支：
依次尝试 `origin/staging`、`origin/HEAD` 指向的分支、`origin/main`、`origin/master`、`main`、`master`。
无法取得共同祖先时仅比较工作树与 HEAD。

工程选测使用 `scripts/engineering-tests/scope.mjs`，不是上述架构回退链。`--scope push` 下，
`--base`、`ZCODE_AFFECTED_TEST_BASE`、`ZCODE_PRE_PUSH_BASE` 按此顺序优先；没有显式基线时，
新分支推送或无推送输入且无 upstream 才要求 `origin/staging`，缺失则报错。

架构检查的实际基线选择和门禁见 [验证门禁规格](verify-gate.md) 与
[pre-push 说明](../testing/pre-push-hook.md)。不再提供 App 单测选择或全量回退。

## CI 基线注入

`Verify` 工作流的 `base` job 统一解析比较基线并作为 job output 传出：

- `pull_request`：`github.event.pull_request.base.sha`。
- `push`：`github.event.before`；force-push 后该 SHA 不可达时回落到默认分支 merge-base。
- `workflow_dispatch`：默认分支 merge-base。

解析结果分别通过 `ARCHITECTURE_BASE`（静态检查）与 `ZCODE_AFFECTED_TEST_BASE`
（受影响工程测试）注入，两个 job 都需要 `fetch-depth: 0`。显式基线无法解析时两者都会报错，
不会静默改用 HEAD 或把未执行的选测算作通过。

工作流只解析一次输入 SHA。架构检查取显式 SHA 与 HEAD 的共同祖先，工程选测把解析出的
显式 commit 交给 Vitest；不能把两者的命令行回退规则混用。
