# Built-in Provider 配置双环境打包

模板与模型的日常维护见[维护入口](./builtin-provider-maintenance/README.md)；本文继续维护构建与环境转换合同。

## 所有权与边界

构建工具单独拥有配置选择职责，读取现有 `ZCODE_ENV=test|production`。
显式环境变量优先；未设置时读取仓库现有 .env 环境文件，再默认 test。
`NODE_ENV` 只影响读取哪组 .env 文件，不直接决定产品环境。非法非空 ZCODE_ENV 报错。

| 产品环境   | 仓库源文件                              |
| ---------- | --------------------------------------- |
| production | config/provider/zcode-builtin.json      |
| test       | config/provider/zcode-builtin.test.json |

两份都是完整 Release，分别维护、分别提交。

> **修正（2026-12-19）**：本文旧版本称「生产文件是唯一编辑源，测试文件由同步脚本生成
> 并提交，另有脚本检查新鲜度」。那两个同步／检查脚本在当前仓库**不存在**，也从未出现在
> 根 `package.json`。实测两份文件的 `providerSiteRules` 分别为 43 条与 48 条，域名集合
> 也不同——不可能互相派生。旧描述会导出「改生产再生成」的错误操作路径，已删除。

不更改 Release Schema、个人 Overlay、Registry 或账号／模型选择。

## 两份文件的关系

它们服务两类不同的账号与站点，**不保证同构**：

- 生产文件面向正式产品入口（含 `zcode.z.ai` 的 plan / off-peak / highspeed
  站点规则、DeepSeek 官方端点等）。
- 测试文件面向测试环境可用站点（`api.z.ai`、`open.bigmodel.cn` 等）。

因此模型清单与站点规则都可能不同。改一份时不要假设另一份会自动跟随：
需要同步就手工改两份，并分别验证。

## 选择与落地

```text
resolveBuiltinProviderBuildEnvironment()
  ├─ 显式 ZCODE_ENV=production|test → 直接使用
  ├─ 否则读 .env / .env.production（NODE_ENV=production）
  │        或 .env / .env.development / .env.development.local
  └─ 都没有 → 默认 test
        ↓
environment === "production" ? zcode-builtin.json : zcode-builtin.test.json
        ↓
decodeZCodeBuiltinRelease() 运行时校验；Schema 不合法直接构建失败
```

`stageBuiltinProviderConfig()` 把选中的文件原样写入构建产物目录，不改写内容。
生产产物一律落成 `zcode-builtin.json`，避免复用上一环境或上一版本的独立配置资源。
构建只读取选定文件，不在并行构建时隐式重写源文件。

## 校验

配置由现有工程测试覆盖，不需要专用脚本：

- `scripts/test/builtin-provider-*.test.mjs`：型号不变量（任何入口出现某型号就必须满足
  它的配置约束）。
- `packages/server/test/tsupConfig.test.ts` 等构建侧测试：加载入口与环境选择。
- 构建期 `decodeZCodeBuiltinRelease()`：Release Schema 校验。

改配置的验收要求见[供应商维护验证](./builtin-provider-maintenance/validation.md)。
