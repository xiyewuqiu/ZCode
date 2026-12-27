# V4 composer contract

本目录是 V4 输入草稿、附件引用、提示增强和工具栏展示的 UI 组合层；不拥有 session、write lease、命令准入、会话投影或 wire protocol 事实。产品与恢复边界继续由 `packages/ui/src/v4/CONTRACT.md`、V4 transport 和 Host/CLI 契约负责。

## 唯一 owner 与公开入口

- `composerDraftStore.ts` 是草稿、待提交草稿和 workspace scope 的唯一 owner。组件、hook 和页面只能通过它的公开函数读写，不能另建 Zustand/localStorage 草稿缓存或在 toolbar 里保存第二份 accepted state。
- `composerSubmissionConfig.ts`、`composerSubmissionSettlement.ts` 和 `composerDraftWorkspaceTransfer.ts` 只负责现有提交边界的适配、结算和迁移；它们不生成第二套命令协议、不替代 `sendConversationCommandV4`，也不持有 session 事实。
- 跨目录使用的 composer 命令与类型由 `packages/ui/src/v4/index.ts` 统一转出。`composer` 内部的相对文件直引属于 UI 包内部实现，不构成新的跨包入口；新增公开能力先复用既有 owner，再补 v4 barrel。

## JSX 与平台边界

- 带 JSX 的组件使用 `.tsx`；纯 hook、store、状态归一化和提交辅助保持 `.ts`。文件后缀不能用来复制一份实现或绕过现有公开入口。
- Composer 只消费注入的 UI/service contract，不直接调用 Desktop Main、`window.zcode` 或平台具体实现。浏览器/桌面差异经既有 `IPlatformService` 和 Host service 入口处理。
- 附件、代码批注、网页元素和 PPTX 引用只是当前 draft scope 的派生展示；换 attachment/session/workspace 代时，旧回调不能提交到后继代。

```text
composer draft owner → prompt/attachment projection → existing V4 command admission
                    └─ settlement / workspace handoff are derived, never a second queue
```

验收以 V4 总合同中的草稿换 scope、首发 promotion、附件上传、断线换代和 pending command recovery 场景为准；本文件不把静态合同描述当作运行时验证结果。
