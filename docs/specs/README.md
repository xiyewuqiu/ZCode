# 产品与运行时规格索引

从[桌面 Agent 演进](./desktop-agent-evolution.md)查看目标和分项进度。涉及具体行为时，以下专题负责定义状态所有者、接口、事件顺序与验收场景。源码入口说明有对应实现，不代表整项完成；历史验证只对记录中的版本和环境有效。当前工程验证与运行验收的分工见[验证门禁](../ci/verify-gate.md)。同一行为只在一个专题规格中维护规则，其他文档只保留边界引用或验收入口；已退役能力不因历史记录重新成为目标。

> 状态约定：`已接入` 仅表示当前检出源码有入口或接线，`目标` 表示合同或验收仍待完成，`⛔ 已退役` 表示旧路径不再是当前实现。本文是索引，不复制专题规格的规则。
>
> Wave 4.0 取证口径：[规格与实现复核](../reports/spec-implementation-review.md)只统计报告列出的专题和场景。同一场景的补充条件并回原项，运行待验不另加到总数；静态已实现不等于运行通过。路线图和本索引不单独计项。
>
> 专题附页沿用原场景编号：[本地服务启退（C1）](./local-central-service-lifecycle.md)、[跨端状态提示（C3）](./multi-surface-status.md)、[重连交付与隔离（C9）](./source-authority-reconnect-delivery.md)、[成员退出与终态（AT19–22）](./agent-team-runtime-settlement.md)。
>
> Verify `52216797680` 仅是基线：CLI 有 11 个文件、23 个用例失败，另有 1 个 worker 异常。该记录不覆盖本轮工作树，不能据此判定本轮通过或把基线失败归因于本轮改动。

## 维护边界与重复规格收口

- `docs/specs/desktop-agent-evolution.md` 是唯一跨模块路线图；`apps/zcode-cli/docs/design/v2/desktop-agent-evolution.md` 当前不存在，因此不创建第二份副本。路线图只保留里程碑、状态和验收边界，具体协议以本目录专题为准。
- 专题规格是各行为的唯一规则来源。桌面常驻、Source 写权、Journal、外部 API、共享线协议和多端挂接分别由下表中的文件裁决，路线图不再重复它们的接口细节。
- Wave 1.4 旧的“只能等待共享传输”的判断为 `⛔ 已退役`；当前入口是[会话驻留与挂接](./session-resident-attach.md)，不能把旧判断当作待实现功能。
- [索引与提示词增强边界 v3](./indexing-enhancer-v3.md)只约束增强器的索引状态、授权代和降级证据，不替代[代码索引 v3](./code-index-v3.md)的索引生命周期与管理页规则；两者不合并为第二套索引状态源。

## 会话、执行环境与外部接入

| 要回答的问题 | 规格 |
| --- | --- |
| 本地执行根怎样装配、登记和退出？ | [本地服务组合与无窗进程](./local-runtime-composition.md) |
| 本地中央执行服务怎样发现、接入和关闭？ | [本地中央执行服务](./local-central-service.md) |
| 谁持有会话，第二个窗口如何只读挂接、交接和恢复？ | [会话驻留与挂接](./session-resident-attach.md) |
| 同一会话跨窗口如何显式接管写权？ | [跨窗口接管](./cross-window-takeover.md) |
| Desktop、Web 与其他客户端怎样观察同一执行，断线后怎样恢复？ | [多端挂接](./multi-surface-attach.md) |
| 同一 Source 上的不同连接如何竞争写权？ | [Source 会话写归属](./source-session-write-ownership.md) |
| 远端断开、换代与未知结果由谁裁决？ | [远端 Source 权威与重连](./remote-source-authority-reconnect.md) |
| Source transport seam 如何绑定身份并拒绝旧代 ingress？ | [Source Authority 与断线重连](./source-authority-reconnect.md) |
| 哪些事实进入日志、何时投影、恢复为何不能重做副作用？ | [Session Journal 持久化](./session-journal-persistence.md) |
| 活跃任务崩溃后如何分级恢复并保留未知副作用证据？ | [Session 执行恢复](./session-execution-recovery.md) |
| 共享消息在哪里校验，旧数据如何兼容？ | [共享线协议校验](./shared-wire-validation.md) |
| 外部 HTTP / stdio 入口如何协商能力，哪些操作不受支持？ | [稳定外部 API](./stable-external-api.md) |
| External API 适配层如何复用统一命令入口和事件事实？ | [External API Control Plane](./external-api-control-plane.md) |

## CLI、协作与交互

- [Agent Team Runtime](./agent-team-runtime.md)：区分成员登记与只读投影、版本化计划、等待通知和实际文件冲突的各自所有者。
- [命令准入](./command-admission.md)：V4 命令统一进入 CommandInbox，服务写门、owner/lease 和 stale-run 边界。
- [工具并发与流式准入](./cli-tool-concurrency.md)：静态分组、在飞预算、取消和按序配对。
- [多成员等待](./subagent-await-members.md)：等待对象、部分结果与退出条件；不在这里定义工具预算。
- [版本化共享计划](./dynamic-workflow-plan.md)：依赖、认领、调度与完成证据。
- [工具风险与理由](./tool-risk-reflect.md)：静态评级、理由校验与权限审批的先后关系。
- [TUI 数学与恢复预览](./tui-math-resume.md)：公式降级、会话只读预览和终端图片边界。

## 项目与索引

- [项目表单布局](./project-editor-dialog-ui.md)定义控件与设备选择；[目录确认](./project-creation-folder-confirmation.md)定义创建与恢复前的单次确认，不能替代 Hook 授权。
- [仓库画像与创建后启用](./project-creation-repo-insights.md)区分只读检查与新建后的可选动作；索引的默认值、生命周期和统一管理入口由[代码索引 v3](./code-index-v3.md)定义。

## 上下文与模型经济学

- [Context Economics](./context-economics.md)：provider measured usage、本地估算、cache observation、compact 安全、工具结果预算与 prompt 前缀稳定性的唯一跨模块规则入口。
- [索引与提示词增强边界 v3](./indexing-enhancer-v3.md)：增强器只读索引状态、冻结授权代、文件切片事实与降级可见性。

## 工作区 Hook 信任

- [安全主规格](./workspace-hook-trust.md)：身份、声明摘要、受管 worktree、直接入口绑定（D24，见 [Runtime Admission 架构](./workspace-hook-trust.md#14-runtime-admission-架构)）、执行复核与 V4 命令。
- [持久授权](./workspace-hook-trust-persistent-only.md)：Settings 按钮、逐条提交、无会话授权与受限回退。
- [软门禁](./workspace-hook-trust-soft-gate.md)：未授权声明跳过、图标与浮层、已读与忽略。早期停轮审核及常驻横幅均已退役。

## 插件、Visualize 与 Gen UI

- [内置插件 Catalog / Runtime 分离](./builtin-plugin-catalog-runtime-separation.md)裁决源、卸载与恢复；[Visualize 加载](./visualize-cli-loading.md)裁决受哪些配置与启动入口限制。
- [固定输出目录](./gen-ui-output-directory.md)负责执行端 HTML 路径与读取；[模型上下文](./gen-ui-model-context.md)负责查看端状态、输入快照和模型提醒；[源文件摘要](./gen-ui-file-summary.md)只改变会话展示。
- [外部链接](./gen-ui-external-links.md)、[内联测高](./gen-ui-inline-sizing.md)、[统一样式](./gen-ui-styles.md)分别裁决宿主授权、尺寸与主题资源。

## 构建与发布

[跨平台桌面打包](./cross-platform-packaging.md)定义宿主、格式、签名条件、产物和本地更新元数据；[发布平台 v1](./release-platform/README.md)是独立契约，不以生成本地清单或上传手动工作流产物代替发布验收。
