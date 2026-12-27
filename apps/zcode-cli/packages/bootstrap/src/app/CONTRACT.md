# Bootstrap App 装配合同

包根从 `app/index.ts` 转发既有 App 入口。`types.ts` 定义 `ZCodeApp`、启动选项和输入回执；子模块按需依赖类型或具体装配端口，不反向加载入口。Registry 的选择助手、发现接口和装配细节不扩展包 API。

```text
进程 → startProcessProviderRegistryRuntime → 注入当前 Registry
     → createOfficialPluginPreparation     → 按需借用插件准备能力
     → createZCodeApp → App 的模型工厂 → Registry 精确校验 → Adapter 创建 Model
     → createCliServices → 借用已有上下文引擎及注入的增强器
```

- `createZCodeApp` 使用宿主注入的资源。进程持有共享 Registry；App 只关闭自己的模型工厂，不替进程销毁借用资源。`sendInput` 的启动回执不等于执行完成，生命周期由原 runtime 与会话 owner 管理。
- `provider-registry/contract.ts` 约定模型来源和解析结果。公开目录只列可见、非执行专用且启用的候选；连接发现可单独读取配置，不以可执行成员判定连接是否存在。
- `provider-registry-selection.ts` 负责身份解析与校验，保留公开选型和内部执行不同的可见范围。`provider-registry-model-runtime.ts` 在每次建模前按完整身份及档位重新校验，失败沿用原协议错误；仅对应的账号模式透传本次执行的鉴权来源，不缓存为会话偏好。
- 验收：包根导入名称和类型不变；旧字符串型号含斜线、隐藏或停用成员、档位缺失、同名模型跨供应商、Registry 刷新和执行作用域鉴权沿用 `tests/provider-registry-selection.test.ts` 与 `tests/provider-registry-model-runtime.test.ts` 的语义。
