# 提示词增强服务

`promptEnhancer.ts` 公开浏览器可加载的 `IPromptEnhancerService` 描述符。`index.ts` 同时导出 Host 工厂与模型适配类型，`@zcode/services` 仅从它转出类型。跨包通过 `@zcode/services/node` 装配，不从浏览器加载模型或文件实现。

```text
草稿 + requestId + 工作区及连接代 → 原 Host 的增强请求
  → 冻结索引授权 → 选模型、按需取证并复核 → delta 预览 → done.text 或取消 / 错误
```

服务向共享 runner 注入模型、文件、Git 和 Context 能力，不另建索引或执行队列。工作区键为 `workspaceIdentity?.trim() || workspacePath`；文件取证用真实路径，远端按 `remoteSessionId` 关联。缺少索引不能自动启用；旧授权失效后不能借新授权交付原证据。

- **初始授权读取失败分类**：Host 若提供 `readIndexEnablementId`，服务在等待模型选择前同步固定本请求的授权代。普通读取异常只把本请求的索引状态固定为 `unavailable`，不重试、不开新代、不把旧证据交给模型；断连、会话缺失或服务已释放仍返回 `prompt_enhance_service_unavailable` 并终止请求。成功固定后，每次状态复核仍必须比较同一授权代；复核异常沿用 `unavailable` / 服务不可用分类。

验收：同路径不同 Host 的请求与取消互不串用；取消后旧事件不覆盖后继草稿；最终正文以 `done.text` 为准，不由增量拼接推断，不自动发送或写入会话。详见 [增强器规格](../../../../docs/prompt-enhancer.md)。
