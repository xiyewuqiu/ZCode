# 远程模型发现（拉取模型）与供应商连接事实

> 状态：当前有效设计
>
> 最近更新：2026-12-18

设置页的「拉取模型」按供应商的 Base URL 与凭据请求上游发现端点，把返回的模型 id 列表交给用户**自己勾选**。
哪些模型进入配置由用户决定，发现过程本身不写任何配置。

## 范围与所有权

```text
Provider Settings（Renderer）
      |
      | provider/listRemoteModels
      v
Workspace App（Agent 侧：持有明文凭据、Base URL、供应商级出口策略）
      |
      | GET {apiRoot}/models
      v
上游发现端点
```

- 写入路径不新增：勾选结果走既有 `addPersonalModels` 批量事务。
- 凭据只有 Agent 侧持有，Host 侧 Provider 视图是脱敏的，因此请求必须发生在 Agent 侧。
- 发现端点遵守供应商级 `proxyMode`，不能悄悄改走全局代理。
- 发现请求必须等待同一 Provider Settings Facade 已接纳的 provider mutation tail 完成，再读取连接配置并发起探测；因此保存、启停、删除或重排与「拉取模型」并发时，发现只使用该 provider 的最新已发布事实，不另建发现队列或缓存。等待结束后仍按解析层连接事实判定可发现性，不能用 Registry 可执行成员名单替代。
- 发现与连通性测试共用 provider mutation tail 屏障；屏障只保证写入顺序，不把发现结果写入配置。

## 关键裁决：可发现性不等于可执行性

「这个供应商能不能拉模型」只取决于**连接事实**：`api.baseUrl`、`access`（API Key 型）、`proxyMode`。
它与「该供应商当前有没有可执行模型」无关。

Registry（`ProviderRegistryView`）只发布**可执行**供应商：没有任何可执行模型的供应商
（如刚创建、成员为空的 Personal Provider）不会进入 Registry。因此发现入口**不能**用
`registry.getProvider()` 判断供应商是否存在，否则会出现下面的死锁：

```text
新建供应商（成员为空）
      |
      v
无成员 -> 不可执行 -> 不进入 Registry
      |
      v
「拉取模型」查 Registry 失败 -> 报「供应商不存在」
      |
      v
用户无法拉取 -> 无法获得成员 -> 永远不可执行
```

裁决：发现入口读取**解析层**的 Effective Provider Config（`resolution.resolvedProviders`），
通过 `ProviderRegistryModelSource.getProviderConnectionConfig(providerId)` 暴露。
该访问器只回答「连接事实」，不参与模型选择、执行门禁或成员判断。

## 错误语义

发现失败必须让用户能直接定位下一步动作，不允许用「供应商不存在」概括以下不同事实：

| code | 含义 | 用户下一步 |
| --- | --- | --- |
| `registry-not-ready` | Registry 尚未启动 | 重试 |
| `provider-not-found` | 该 providerId 在配置中不存在 | 检查供应商是否已删除 |
| `provider-not-configured` | 存在但 Base URL 缺失或不合法 | 填写 Base URL |
| `no-credentials` | 账号授权型，或未填 API Key | 填 Key 或改用 API Key 型 |
| `unsupported-format` | Anthropic Messages 协议无发现端点 | 手动添加模型 |
| `http-error` | 请求失败或上游非 2xx | 检查地址、网络与凭据 |
| `invalid-response` | 响应不是合法 JSON 或结构不符 | 检查是否为 OpenAI 兼容网关 |

## 供应商级出口策略（proxyMode）

`proxyMode` 是 Provider Config 的一个叶子字段，三态 `inherit | proxy | direct`，缺省等价于 `inherit`。
它必须作为**领域字段**存在于 `ProviderConfig`：

- `overlay` 参与字段合并（稀疏覆盖）；
- `toJSON` 参与序列化，否则设置页保存后回读会退回 `inherit`；
- `withoutGroup` / `withModelMembershipFrom` 必须保留，否则普通保存会静默丢失该字段。

发现端点与模型请求使用**同一份** `proxyMode`，不存在「模型请求直连、拉模型走代理」的分裂。

## 验收

1. 成员为空的 Personal Provider：点「拉取模型」能拿到上游列表，不出现「供应商不存在」。
2. 已删除的 providerId：报 `provider-not-found`，不误报为网络错误。
3. `proxyMode: direct` 的供应商：保存后设置页仍显示「强制直连」，且发现端点与模型请求都不经代理。
4. 拉取结果为空与搜索无命中使用不同文案；已配置模型在候选列表中不可重复勾选。
