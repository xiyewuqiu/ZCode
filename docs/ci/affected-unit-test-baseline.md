# 架构检查比较基线

App affected 单测入口已退役，原先与架构检查共用的默认分支选择函数保留在
`scripts/architecture/default-branch.mjs`。首次推送优先使用 `origin/staging`，随后是
`origin/HEAD`、`origin/main`、`origin/master`、`main`、`master`。

架构检查的实际基线选择和门禁见 [验证门禁规格](verify-gate.md) 与
[pre-push 说明](../testing/pre-push-hook.md)。不再提供 App 单测选择或全量回退。

## CI 基线注入

`Verify` 工作流的 `base` job 统一解析比较基线并作为 job output 传出：

- `pull_request`：`github.event.pull_request.base.sha`。
- `push`：`github.event.before`；force-push 后该 SHA 不可达时回落到默认分支 merge-base。
- `workflow_dispatch`：默认分支 merge-base。

解析结果分别通过 `ARCHITECTURE_BASE`（静态检查）与 `ZCODE_AFFECTED_TEST_BASE`
（受影响工程测试）注入，两个 job 都需要 `fetch-depth: 0`，否则基线 commit 不可达，
架构检查会退化成只查全局规则、工程选择会退化成零选择或全量。

基线只解析一次，避免架构检查与工程测试各算一套产生语义漂移。
