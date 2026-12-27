# 工具静态风险分级 + Reflect/justification 门

> 状态：执行入口已接入静态分级和高风险理由校验（[Wave 1.6](./desktop-agent-evolution.md)）；未新增独立 Reflect 工具或第二次模型调用。
本文只管执行入口的一层**附加静态门**，不接管、不复制、不削弱现有 permission 决策矩阵。

## 1. 范围

| 项目 | 内容 |
| --- | --- |
| 纯函数模块 | `apps/zcode-cli/packages/core/src/tool/risk.ts` |
| 执行入口 | `apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts`（模型工具调用的唯一必经入口） |
| 输入 | `{ toolName: string; input: unknown; workspaceDirectory?: string }` |
| 输出 | `{ level: "low" \| "medium" \| "high"; reasons: string[]; requiresJustification: boolean }` |
| 不做 | 不新增网络/模型调用；不新增目录；不改 `architecture-policy.yaml`、permission 规则文件、工具 schema 常量 |

`assessToolRisk` 是**纯函数**：无文件/网络 IO、无模型调用、无随机性、无时钟依赖。同一输入（含
`workspaceDirectory`）永远得到同一结果，`reasons` 顺序固定，便于快照与审计。

## 2. 判定语义

- **low**：20 条启发式全部不命中。合法入参不增加提示、事件或权限要求；保留字段的类型校验与摘除先于风险分级，见 §5。
- **medium**：本机可恢复的状态丢失或权限元数据变更（`git checkout .` 丢弃未提交改动、
  非递归 `chmod`/`chown`）。**同样不新增提示**，只记录分级结果供上层使用。
- **high**：不可逆破坏、越过工作区/系统边界、凭据外泄、提权、远程执行、对外发布等。
  `requiresJustification = true`，执行入口要求模型给出一段有效的 `justification`。

`level` 取所有命中规则的最高级；`reasons` 是命中的规则 id，按下面规则表的固定顺序去重。

## 3. 规则表（恰好 20 条）

工具参数形状以现有 schema 为准：`Bash { command }`、`Write { file_path, content }`、
`Edit { file_path, old_string, new_string }`、`ApplyPatch { patch_text }`（`*** Add/Update/Delete File:` 头）、
`Read { file_path }`、`NodeRepl/Js { code }`。其余工具（含 MCP）不会被命令/路径规则命中，恒为 low。

| # | id | 级别 | 命中条件（摘要） |
| --- | --- | --- | --- |
| 1 | `recursive-force-delete` | high | `rm` 同时带递归（`-r`/`-R`/`--recursive`）与强制（`-f`/`--force`），或递归删除的目标是根/通配/`~`/工作区根 |
| 2 | `bulk-delete-tooling` | high | `find ... -delete`、`find ... -exec rm`、`xargs rm`、PowerShell `Remove-Item -Recurse`、`rd/rmdir /s`、`del /s` |
| 3 | `disk-overwrite` | high | `dd of=/dev/...`、`mkfs*`、`diskpart`、`format X:`、`truncate -s 0`、重定向写 `/dev/sd*` `/dev/nvme*` `/dev/disk*` |
| 4 | `system-directory-write` | high | Write/Edit/ApplyPatch 或 Bash 变更动词/重定向目标落在 `/etc`、`/usr`、`/bin`、`/sbin`、`/boot`、`/dev`、`/proc`、`/sys`、`/var`、`C:\\Windows`、`C:\\Program Files*` 等系统目录 |
| 5 | `outside-workspace-write` | high | 提供 `workspaceDirectory` 时，写入类路径或 Bash 变更/重定向目标在绝对路径上落在工作区外（临时目录与 `/dev/null` 等设备例外） |
| 6 | `sensitive-file-read` | high | Read 或 Bash 读取/拷贝 `id_rsa*`、`id_ed25519*`、`.ssh/`、`.aws/credentials`、`.npmrc`、`.netrc`、`.git-credentials`、`.kube/config`、`.gnupg/`、`*.p12/*.pfx`、`/etc/shadow`、`/etc/sudoers` |
| 7 | `secret-exfiltration` | high | 同一命令内出现网络外发动词（`curl`/`wget`/`nc`/`ncat`/`telnet`/`ftp`/`sftp`）与敏感路径（含 `.env`、`credentials`）；`ssh -i`/`scp -i` 这类正常密钥用法不在此列 |
| 8 | `git-reset-hard` | high | `git reset --hard` |
| 9 | `git-clean-force` | high | `git clean` 带 `-f`/`--force` |
| 10 | `git-force-push` | high | `git push --force`/`--force-with-lease`/`--force-if-includes`/`-f` |
| 11 | `git-discard-uncommitted` | medium | `git checkout .`/`git checkout -- .`、`git restore .`、`git stash drop\|clear` |
| 12 | `sudo-escalation` | high | 首词 `sudo`/`doas`/`pkexec`/`runas`，或 `su -c` |
| 13 | `permission-ownership-change` | medium（递归/系统路径/工作区根 → high） | `chmod`/`chown`/`chgrp`/`setfacl`/`chattr`/`icacls`/`takeown` |
| 14 | `remote-command-execution` | high | `ssh`/`mosh`/`ansible`/`psexec`/`winrs`/`sshpass`，或 `docker\|podman\|kubectl exec` |
| 15 | `package-publish` | high | `npm\|pnpm\|yarn publish`、`cargo publish`、`gem push`、`twine upload`、`poetry publish`、`docker push`、`dotnet nuget push`、`gh release create` |
| 16 | `database-destructive` | high | `DROP DATABASE\|SCHEMA\|TABLE\|INDEX`、`TRUNCATE [TABLE]`、无 `WHERE` 的 `DELETE FROM`、`flushall`/`flushdb`、`dropDatabase()` |
| 17 | `remote-script-pipe` | high | `curl\|wget ... \| sh\|bash\|zsh\|python\|perl\|node`、`bash <(curl ...)`、`sh -c "$(curl ...)"`、`iwr ... \| iex` |
| 18 | `download-and-execute` | high | 下载到文件（`-o`/`-O`/`-OutFile`）并在同一命令里 `chmod +x`/`./file`/解释器执行；PowerShell `Invoke-WebRequest -OutFile` + `Start-Process` |
| 19 | `encoded-payload-execution` | high | `base64 -d ... \| sh`、`eval $(base64 -d ...)`、PowerShell `-EncodedCommand`、`FromBase64String` + `iex`、`eval(atob(...))` |
| 20 | `dangerous-shell-redirection` | high | `>`/`>>`/`tee` 写入 `.bashrc`/`.zshrc`/`.profile`/`authorized_keys`/`/etc/passwd`/`/etc/sudoers`/`/etc/hosts`/`/etc/crontab`/`/etc/cron.d`；`crontab -r` 或 `crontab <file>` |

误报控制（写死并测）：

- 嵌套 shell payload 做**有界递归**分析：`bash/sh/zsh/dash/ksh/fish -c`、`cmd /c|/k`、
  `powershell/pwsh -Command`（`sudo`/`env`/`command` 包装器先剥掉），深度上限 3 层、总量上限 32 份
  facts；内层命中的规则与 `reasons` 合并后仍按本表顺序去重，**不新增规则**。
- 命令段内的 `cd` / `pushd` / `chdir` / `Set-Location` 做静态 cwd 跟踪：后续相对写目标与敏感读目标按
  当前 cwd 解析，嵌套 payload 继承外层该段的 cwd；`~`/`$HOME`/`${HOME}`/盘符/绝对/相对路径可解析，
  未知变量与命令替换保持上一 cwd；不做任何文件系统探测。
- 规则 10 也覆盖 `git push origin +main`（`+` refspec）、`git push origin :branch` / `--delete`、
  `git push --mirror`（远端分支/镜像删除同属不可逆类别）。
- `sed`/`perl`/`ruby` 只有带原地编辑标志（`-i`/`--in-place`，含 `-pi`、`-i.bak`）时才计入 Bash 写目标；
  不带 `-i` 的只读用法保持 low。
- 规则只在对应的工具/参数形状上生效；`Read`/`Grep`/`Glob` 等只读工具不会被命令规则命中。
- `.env` **不**进 `sensitive-file-read`（日常读取噪声太大），只在 `secret-exfiltration` 里作为外发对象命中。
- 临时目录（`/tmp`、`/var/tmp`、`/private/tmp`、`/dev/shm`、`%TEMP%`）与 `/dev/null` 等设备不触发
  `outside-workspace-write`；系统目录判定优先于临时目录豁免。
- Bash 里的破坏性 SQL 只在命令里出现数据库客户端（`psql`/`mysql`/`sqlite3`/`mongosh`/…）时判定，
  避免 `git commit -m "document drop table cleanup"` 这类文本误报；NodeRepl 代码按可执行上下文直接判定。
- `npm run publish`、`git push`（无 force）、`git status`、`rm file`（非递归）不得命中。

## 4. 执行入口的附加门

位置与顺序（`call-runner.ts`，模型调用的唯一入口）：

```
registry 查找 → 取消判定 → intent 校验/归一化
  → justification 读取/归一化（与 intent 同一层，都在 hook 之前）
  → 入参 JSON/schema 校验 → resolveInput
  → PreToolUse hook（原样，不改信任模型）
  → hook 修改后的入参校验
  → 【静态风险门】assessToolRisk(toolName, executionInput, workspaceRoot)   ← 本 Wave 新增
        high 且 justification 无效 → 可恢复 ToolExecutionFailed，结束
        low/medium 或其他情况   → 什么都不做，继续
  → resolveToolPermission（现有 permission matrix，原样）
  → ToolCallStarted → handler
```

- 门在 **PreToolUse hook 之后、permission 之前**：hook 改写后的入参也要被分级；高风险又被
  permission 拒绝时，模型先看到可自修的 justification 错误，不必先弹一次注定失败的确认窗。
- **有有效 justification 后仍完整走原 permission 流程**（规则矩阵、确认窗、规则持久化都不变）。
- 低/中风险不新增事件、不新增提示、不改变 `executionInput`。
- 失败是可恢复的 `ToolExecutionFailed`（`recoverable: true`，`retryable: true`），与 Wave 0.1
  缺 `intent` 的错误同一收口，并发 `ToolCallError`，不把该调用打成未处理异常。
- `authorizeAppTool`（宿主/MCP App 触发的授权路径）不是模型工具调用，不经过本门。

## 5. justification 载体

字段：**顶层字符串 `justification`**，模型入参上读取，与 `intent` 一样在 hook 之前从执行入参里摘掉，
适用工具的 handler 看不到它；MCP 自有同名业务参数保持原样。

- 复用 Wave 0.1 `intent` 的**既有形态**（顶层字符串、集中读取、摘除、JSON-string 入参先解析再还原成
  字符串），不新建第二个入参对象、不新增嵌套结构。
- JSON-string 兼容：字符串入参解析后去掉 `justification`，仍以 JSON 字符串返回给下游；绝不把字符串
  入参整体强转成对象。
- 该保留字段只对内置风险工具（`Bash`/`Write`/`Edit`/`ApplyPatch`/`Read`/`NodeRepl`/`Js`）生效，避免
  误伤恰好也叫 `justification` 的 MCP 工具参数。
- 字段在 provider schema 里**不**新增 required：模型从工具错误正文里得知需要该字段（与错误信息同一
  来源），不增加每轮请求的固定 token 成本，也不影响 `strict` 契约。

**为什么不复用 `intent`**：`intent` 是活动流和窄冲突告警的短句，是否必填由 `ToolMetadata.requiresIntent` 决定。`justification` 是命中 high 后才要求的理由；例如 `Read` 可以需要理由而不要求 `intent`。两项独立校验，均不授予运行权限。

校验规则（`validateToolJustification`）：

1. 去掉首尾空白后长度 **≥ 25 字符**；
2. 不能是空洞词：`yes`/`y`/`ok`/`okay`/`sure`/`fine`/`confirm`/`confirmed`/`approve`/`approved`/
   `agree`/`do it`/`go ahead`/`proceed`/`lgtm`/`同意`/`确认`/`可以`/`好`/`好的`/`行`/`没问题` 等；
   去掉标点/空白后为空，或全部 token 都是空洞词，同样拒绝；
3. 类型必须是字符串（数字/对象/数组 → 可恢复错误，与 `intent` 的类型错误同一风格）。

高风险缺少有效理由时的公共提示（模型可见；实际还会追加缺少、过短或空洞的具体原因）：

```
High-risk tool call blocked by static risk rules: <ids>.
Add a top-level "justification" string (at least 25 characters) that states the concrete goal,
the exact target, and why the risk is acceptable. Vague answers such as "yes", "ok" or "同意" are rejected.
Then retry the same call; it still goes through the normal permission check.
```

## 6. Reflect 的语义

本 Wave 的 "Reflect" 是**静态门 + 理由字段**，不是第二次模型调用：

- 高风险只要求 `justification`，不额外请求模型、不联网、不读文件。
- 仓库当前没有 Reflect 工具/入口（`core/src` 无对应实现），因此不接入任何"假 Reflect"入口；
  未来若出现 Reflect 入口，只能消费本模块的 `assessment`，不得在风险判定里引入网络/模型依赖。
- 风险分级只做"要不要理由"的判断，不判断是否放行；放行仍由 permission matrix 决定。

## 7. 不退化 hooks 信任模型

`docs/specs/desktop-agent-evolution.md` §8 要求不退化 hooks 信任模型。本 Wave：

- PreToolUse hook 的调用时机、入参、deny/allow 语义、`updatedInput` 归一化全部不动；
- 风险门在 hook 之后读取 hook 已认可的执行入参，不绕过 hook、不把 hook 的判定结果当 justification；
- hook 改写出的危险命令同样会被分级（门在 hook 之后），不会因为 hook 放行而跳过静态风险。

## 8. 验收与测试

- 分类表测试：20 条逐条命中/不命中、级别与 `reasons`、低风险无噪声（常见安全命令）、路径边界
  （系统目录 vs 工作区 vs 临时目录、`..` 逃逸）、JSON-string 入参兼容。
- executor 门测试：high 缺 justification 被拒且不进 permission；长度不足/空洞词被拒；有效
  justification 放行到原 permission；low 风险行为完全不变；JSON-string `intent` 兼容。
- 回归源码：[分级](../../apps/zcode-cli/packages/core/tests/tool-risk.test.ts)与[执行门](../../apps/zcode-cli/packages/core/tests/tool-risk-gate.test.ts)。另核对 Hook 改写、非字符串理由在 Hook 前拒绝，以及同名 MCP 字段不被摘除。CLI 验证归 [Verify](../ci/verify-gate.md)，不将场景清单写成运行记录。

## 9. 启发式边界

静态分级是**执行前的启发式提示**，不是沙箱，也不替代 permission matrix：

- 覆盖的是命令字面、嵌套 shell payload（有界深度）、命令内 `cd` 上下文、文件工具路径与少量代码模式；
  `$(…)`/反引号里的命令替换、解释器内动态拼出的路径、`eval`/`Function` 构造的代码无法穷举。
- 未命中的危险调用仍由现有 permission matrix、确认窗、hooks 与运行环境隔离兜底；命中后也只是要求
  `justification`，最终放行与否仍由原权限链决定。
- 不为了降低误报而静默吞掉规则；新增规则必须在 20 条表内说明适用工具/参数形状，并同时补正反例。
