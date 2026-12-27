# App provider registry 合同

`provider-registry/` 只定义 App 装配层读取进程级 Provider Registry 的窄端口和选择解析结果。Registry 的生命周期由进程 owner 管理，App 不创建第二份 registry、不缓存模型目录，也不把执行专用鉴权写入会话偏好。

- `ProviderRegistryModelSource.getView()` 供公开目录读取；连接发现必须使用 `getProviderConfig()`，不能用“有可执行模型”反推供应商存在。
- `validateSelection()` 是每次模型创建前的选择校验入口；`ResolvedRegistrySelection` 只表达本次解析结果，不拥有运行时。
- `index.ts` 是显式类型入口；`app/index.ts` 不转发本子域，避免把装配内部端口扩大为 Bootstrap 包 API。

```text
process registry owner → ProviderRegistryModelSource → app model factory
                                               └→ validate selection → execution-scoped model
```
