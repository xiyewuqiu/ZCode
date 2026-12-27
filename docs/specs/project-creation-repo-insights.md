# 创建项目 Tier 2：仓库画像 + 创建后启用索引

> 状态：创建表单的只读画像与创建后按需启用已有接线（2026-12-27），§5 为验收要求。画像不是目录授权，勾选不是管理入口。
> 关联：[演进目标](./desktop-agent-evolution.md)、[索引默认关闭与管理](./code-index-v3.md)、[目录确认](./project-creation-folder-confirmation.md)、[弹窗布局](./project-editor-dialog-ui.md)。

## 1. 范围

| 项目     | 内容                                                                                       |
| -------- | ------------------------------------------------------------------------------------------ |
| 入口     | 侧栏项目加号、聊天「在此设备创建项目」等复用 `ProjectEditor` 的创建流程（`project = null`） |
| 变更层   | 只读仓库画像（Host 侧新增只读方法）+ 创建弹窗展示 + 创建成功后的索引开关 |
| 不做     | 不新增设置分区、页面、导航项；不自动探测仓库大小后建库；不改保存/信任/导航链路 |

## 2. 仓库画像（Host 只读能力）

`IProjectService.inspectProjectRoots({ hostId?, roots: string[] })`：

```ts
{
  languages: Array<{ id: string; files: number }>;
  fileCount: number;
  truncated: boolean;
  git: { isRepo: boolean; branch?: string } | null;
  packageManagers: string[];
}
```

规则：

- **零副作用**：只读目录 + 少量根级清单文件；不建索引、不打开 SQLite、不发起模型调用、不写设置/开关。
- **复用索引扫描约定**：文件枚举直接复用 `@zcode/context-engine` 的 `scanWorkspace`（黑名单目录/文件、
  `.gitignore`/`.zcodeignore`、符号链接不跟随、深度上限），不另写一套忽略规则。
- **扫描预算**：[Host 实现](../../packages/services/src/project/inspectRoots.ts)按 roots 顺序共享 5,000 个文件和 1,500ms。每轮传剩余时间与 `remainingFiles + 1`，最多统计剩余额度，避免末根刚好达到文件数上限就误报截断；超量、扫描中断或还有根未扫描时标 `truncated`。单根读取失败跳过，不能把局部结果当作完整清单。
- Git 和包管理器元数据另读；上述预算不承诺整个 RPC 在 1,500ms 内结束。
- `languages` 只统计有 AST 语言的文件；纯文本（markdown 等）只进 `fileCount`。
- `git`：按 roots 顺序找第一个含 `.git` 的目录（目录或 worktree 的 `gitdir:` 文件）；分支从 `HEAD` 读取；
  `roots` 为空时返回 `null`，有 root 但不是仓库返回 `{ isRepo: false }`。
- `packageManagers`：根级清单/锁文件派生的闭集（npm/pnpm/yarn/bun/cargo/go/composer/bundler/pip/poetry/uv/gradle/maven/dotnet），去重。
- **旧对端**：远端 Host / Source 未实现该方法时 RPC 抛「Method not found」，服务层吞掉并返回 `null`；
  旧单 root 适配器直接返回 `null`。UI 见到 `null` 只是不显示画像，不报错、不降级成别的探测。

## 3. 创建弹窗展示

- 选择目录即可触发只读检查，可早于当次创建的目录确认。仅在创建模式、有 roots、表单未挂起、非已有项目列表且未进入 `created` 登记重试时展示，不在客户端补扫。
- [画像请求](../../packages/ui/src/project-sidebar/useProjectRootsInspection.ts)按 service 实例、hostId 和有序 roots 生成请求对象。300ms 防抖；切换时取消旧定时器并使旧结果失效，仅展示属于当前请求对象的结果。A → B → A 也不能复用第一次 A 的响应。
- 紧凑一行（不新增分区）：
  - 语言：按文件数降序取前 3，显示语言名 + 文件数；
  - 文件总数；
  - Git 分支（有分支才显示）；
  - 包管理器（取第一个）；
  - `truncated` 时追加「已扫描到上限，实际可能更多」。
- 有画像时显示大型仓库建议；`truncated` 或 `fileCount >= 10000` 时强调。当前扫描上限下主要由截断触发，截断不证明仓库已超过 1 万文件，更不构成自动启用依据。

## 4. 创建后启用代码索引

[创建表单](../../packages/ui/src/project-sidebar/ProjectEditor.tsx)只在本机创建时提供主目录（缺省为首根）。[启用逻辑](../../packages/ui/src/project-sidebar/useProjectCreationInsights.ts)还要求当前服务是 `baseServices` 的本机 project service、未使用 `windowProjectDirectory` 代理且 `contextService.enableIndex` 可用。没有目标、编辑、远端或无法证明服务归属时不提供开关。默认不勾选，切设备、服务或主目录使旧勾选失效。

```text
用户选择目录 → Host 只读画像 → 当前请求对应的展示（不决定是否保存）
用户显式勾选 → 绑定当前服务与主目录
创建 → 确认本次目录 → saveProject 成功
  ├─ 新建且仍勾选 → 核对已保存主目录与当前服务实例 → 仅向原匹配目标请求 enableIndex
  └─ 恢复、编辑、已创建后的登记重试或目标失效 → 不发启用命令
```

启用不阻塞 `onSaved`、关闭或导航；失败只记 `warn`，不撤销已保存项目，不改投新服务。关闭、删除与重建仍归全局索引管理页。

## 5. 验收

- 扫描：多根共享预算；末根恰好达上限、存在额外文件、超时、坏根、旧对端分别核对数量、截断和降级。只读检查不得新建索引或数据库。
- 展示：核对前 3 种语言、分支、包管理器及截断提示；切设备、重排 roots、A → B → A、挂起或服务换代后旧响应不得闪回，画像失败不阻止创建。
- 提交：取消目录确认、保存失败、未勾选、恢复、编辑和登记重试均不启用。有效新建只请求一次；提交中替换服务或保存结果主目录不匹配时不调用旧代理或替换代理。启用失败仍可打开已保存项目。
