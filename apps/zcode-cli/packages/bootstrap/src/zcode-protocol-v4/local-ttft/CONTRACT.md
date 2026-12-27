# local-ttft-cli

只观察 CommandInbox、执行和模型事件，复用既有事实协议。计时不会改变受理、队列和重试裁决。容量、去重与过期沿原合同；非本地输入不新建观测。

`index.ts` 是本子域的显式入口，导出 recorder、clock watch 和 compaction observer；`contract.ts` 保留旧的 recorder 导入路径。两者都不拥有 accepted input、session projection 或 runtime 生命周期。

完整时序、字段和验证口径见 `docs/monitoring/ttft-stage-telemetry.md`。
