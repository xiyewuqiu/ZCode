# Topic projection support 合同

`projection-support/` 只承载 topic publisher 共用的有界订阅与保留窗原语，不拥有 conversation、sessions-index 或 workspace-config 的业务快照。

- `RetainedTopicLog` 只保存连续、有界的增量窗口；缺口返回 `null`，不能把空增量误判为缺口，也不能自动重放业务命令。
- `TopicPublisherSubscriptions` 独占 subscription generation、反向 connection 索引和本地 reservation。`commit()` 只表示本地整批入队完成，不代表客户端 ACK。
- reservation 只能由仍拥有相同 subscription generation 的 publisher 提交或回滚；旧连接、旧 outbox 和迟到回调不得摘除后继订阅。
- 具体 publisher 仍负责 snapshot、delta、log epoch、delivery profile 和背压策略。本子域不访问 IO、timer、runtime 或 session store。

```text
publisher-owned snapshot → reserve(frame) → local enqueue → commit → sentSeq
                                      └→ rollback 仅限原 reservation / 原代际
```

`contract.ts` 是类型边界，`index.ts` 是唯一显式桶；禁止通过 `export *` 让 topic 实现细节泄漏到 V4 根入口。
