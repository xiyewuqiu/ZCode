# 创建项目 Tier 2：仓库画像 + 创建后启用索引

状态：已实现（2026-12-26）。本文只覆盖创建弹窗内的单页增强，不新增页面、导航或第二套状态面。
基线：`docs/specs/desktop-agent-evolution.md` §4「单一管理入口」与 `docs/specs/code-index-v3.md`「默认关闭」。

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
- **有界**：单次调用最多 5,000 个可索引文件或 1.5s 挂钟时间，先到者生效并置 `truncated = true`；
  多 root 共享同一预算，按 roots 顺序扫描。
- `languages` 只统计有 AST 语言的文件；纯文本（markdown 等）只进 `fileCount`。
- `git`：按 roots 顺序找第一个含 `.git` 的目录（目录或 worktree 的 `gitdir:` 文件）；分支从 `HEAD` 读取；
  `roots` 为空时返回 `null`，有 root 但不是仓库返回 `{ isRepo: false }`。
- `packageManagers`：根级清单/锁文件派生的闭集（npm/pnpm/yarn/bun/cargo/go/composer/bundler/pip/poetry/uv/gradle/maven/dotnet），去重。
- **旧对端**：远端 Host / Source 未实现该方法时 RPC 抛「Method not found」，服务层吞掉并返回 `null`；
  旧单 root 适配器直接返回 `null`。UI 见到 `null` 只是不显示画像，不报错、不降级成别的探测。

## 3. 创建弹窗展示

- 只在创建模式（`project = null`）展示；编辑项目不显示。
- roots 变化后 300ms 防抖调用一次画像；请求序号 + 表单 epoch 双重失效，迟到结果不能覆盖新目录或已切换设备。
- 紧凑一行（不新增分区）：
  - 语言：按文件数降序取前 3，显示语言名 + 文件数；
  - 文件总数；
  - Git 分支（有分支才显示）；
  - 包管理器（取第一个）；
  - `truncated` 时追加「已扫描到上限，实际可能更多」。
- 静态提示始终显示：「大型仓库（> 1 万文件）建议启用索引」；`truncated` 或 `fileCount >= 10000` 时用警示色强调。
  该提示不改变任何默认值，也不自动启用索引。

## 4. 创建后启用代码索引

- 复选框「创建后启用代码索引」：只在创建模式、且当前设备是本机（`hostId` 为 `local`/未指定）时显示；
  远程设备隐藏（索引归拥有工作区的 Host，不能由控制端代开关）。默认不勾选。
- 保存成功后（`saveProject` 已返回）调用既有 `contextService.enableIndex(root)`，`root` 取主目录，缺省取第一个 root。
  该调用 fire-and-forget：不阻塞关闭、不改变 `onSaved`/导航结果；失败只 `logger.warn` 并保留创建结果。
- 关闭与删除仍由全局索引管理页承担；这里不新增索引状态展示（唯一管理入口不复制）。

## 5. 验收

- 服务：fixture 返回语言/文件数/Git/包管理器；注入小上限时 `truncated = true`；不创建索引目录或 SQLite。
- UI：纯函数断言展示模型（top 3、截断文案、建议判定）；创建弹窗人工/E2E 验证见后续任务。
- 本地索引页：未启用行可直接「删除索引」（走同一确认词对话框），删除后行回到未启用。
