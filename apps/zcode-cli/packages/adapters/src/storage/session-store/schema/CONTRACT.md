# CLI session database baseline

CLI 直接声明完整的独立版 v1 schema，通过共用 SQLite storage 入口初始化或核对。

不导入上游 migration，不回填旧权限、provider 或 reasoning，不创建 schema_migration。
首次初始化原子提交，重复打开只核对基线。锁等待、取消和结构不匹配沿共用端口传播。
正文、会话事实和当前运行需要的约束仍由 CLI 持有。
