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
- 设置页的 `ProviderModelsSection` 按供应商持有当前预览。关闭预览、离开该卡片或失去拉取入口即作废在途拉取；迟到的成功、失败和收尾都不能重开面板、显示错误或解除下一次请求的忙碌状态。取消只撤回展示意图，不承诺中断上游调用。刷新失败仍保留未关闭的预览和勾选。导入和拉取不得交错。
- 候选的「已配置」由当前 Host View 的模型成员决定，不冻结在点击拉取时。首次默认勾选按返回时尚可添加的模型数量计算；预览期间新增的成员立即禁选，不计入选中数量，也不进入提交。成员变化不触发额外发现请求。

```text
拉取 → 当前卡片登记本次请求 → 发现返回 → 仅原请求仍有效时更新预览
关闭 / 卸载 / 入口撤销 → 作废原请求 → 旧回执无操作
Host View 发布成员 → 当前候选重新判定可选性 → 用户确认 → 既有添加入口
```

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

### 设置页交互回归（2026-12-28，待验，未运行）

使用隔离的个人供应商，按请求分别放行发现应答，不用固定延时推断先后。以下每项均从「拉取模型」打开已有预览开始。

浏览器候选入口：`packages/ui/test/browser/manual-review/pending/remote-model-picker.test.mjs` 的 RMD01–03。使用真实 `InlineEditableProviderCard` → `ProviderModelsSection` → `RemoteModelPicker`，只在发现、保存与 Host View 发布边界提供脱敏样本。旧的独立 Picker 场景只证明展示，不证明卡片生命周期；此处不覆盖上游连接、持久化或 MCP 信任。

```text
已有预览 → 刷新 A → 关闭 / 卡片换代 / 入口撤回 → 重新拉取 B → 只处理当前卡片的 B
Host View 发布 → 按当前可选成员计算勾选 → 批量添加 → 失败才逐项补写 → 排除已发布成员后提示重试
```

- **RMD01 关闭与重拉**：再次拉取 A，保留应答，点击预览的取消。先单独放行 A，面板应保持关闭且无错误；再重复操作，取消后立即拉取 B，分别让 A 在 B 前后成功或失败。B 未返回时拉取按钮保持忙碌；B 返回后只展示 B 的候选、勾选或错误。对照组不取消，刷新失败应保留上次内容与手动勾选。
- **RMD02 成员变化**：让发现返回 31 个不同候选，返回前用手动添加保存其中一个，等 Host View 更新后再放行。该项标为已配置且禁选，其余 30 项默认勾选。面板不关闭，再保存一个已勾选的模型；选中数降至 29，搜索全选也不能选中已配置项。确认时只提交剩余 29 个 ID；保留提交回执期间不能发起新拉取。模拟批量失败后逐项添加，先失败的模型若在后续操作期间已出现在 Host View 中，最终不得重新选中，也不得列入待重试的失败提示。
- **RMD03 作用域**：在 A 刷新中切换到供应商 B 或撤销 A 的拉取入口，再放行 A 的成功或错误。B 不显示 A 的结果，入口撤销后旧面板不可提交；重新进入 A 需主动拉取。
