# TUI LaTeX 展示与 resume 预览

> 状态：执行中（2026-12-26）。Wave 1.7（`docs/specs/desktop-agent-evolution.md` §6）在 TUI 侧的
> 落地切片：LaTeX→Unicode 展示、`/resume` 只读预览、图片能力探测结论。
> 展示实现位于 `apps/zcode-cli/packages/tui`；`/resume` 预览数据源位于
> `apps/zcode-cli/packages/bootstrap/src/sessions.ts` 与
> `apps/zcode-cli/packages/cli/src/tui-command-data.ts` / `command-center/`。

## 行为

TUI 的转写文本由 `MarkdownText`（`src/app-markdown.tsx`）单一 owner 渲染。本项不新增
渲染 owner、不新增加载态、不新增状态存储：数学公式在进入 OpenTUI 原生 `markdown` /
`code` / `text` 节点**之前**做一次纯文本预处理，结果是普通字符串。

```text
模型输出 chunk ──► MarkdownText ──► renderMathInText（纯函数，无状态）
                                  ├─ 代码块 / 行内代码：原样（不做任何替换）
                                  ├─ 已闭合公式：子集转换成功 → Unicode 文本
                                  ├─ 已闭合公式：子集不支持   → 原样文本
                                  └─ 未闭合公式（流式中间态） → 原样文本
                                ──► h("markdown" | "code" | "text")
```

预处理是幂等的纯字符串映射，因此流式增量渲染每帧重算也不引入额外状态；同一段内容在
`markdown` / `code` / 纯文本降级模式下得到同样的可读文本。OpenTUI 后端不可用时
`MarkdownText` 降到 `h("text")`，公式已经是 Unicode，纯文本模式照常可读。

用户输入行与 `format: "plain"` 的文本 part 走既有纯文本节点、不经 `MarkdownText`，
本项不改它们的展示；也就是说用户自己敲的 `$...$` 保持原样回显。

### 支持与不支持的 LaTeX 子集

只做展示（display）语义，不做排版引擎，不追求公式的二维还原。转换不完整的公式一律整体
回退成原文——**绝不丢内容、绝不输出半截乱码**。

| 类别 | 支持写法 | 输出示例 |
| --- | --- | --- |
| 定界符 | `$…$`、`$$…$$`、`\(…\)`、`\[…\]` | `$x$` → `x` |
| 希腊字母 | `\alpha`…`\omega`、`\Gamma`…`\Omega`、`\varepsilon`/`\varphi`/`\vartheta` 等变体 | `\pi` → `π` |
| 运算符 | `\times \div \pm \mp \cdot \ast \circ \bullet \oplus \otimes \le \ge \ne \approx \equiv \sim \cong \propto \in \notin \subset \cup \cap \setminus \neg \forall \exists \infty \partial \nabla \therefore \because` | `a \times b` → `a × b` |
| 箭头 | `\to \rightarrow \leftarrow \Rightarrow \Leftarrow \leftrightarrow \Leftrightarrow \mapsto \uparrow \downarrow \longrightarrow \Longrightarrow` | `x \to 0` → `x → 0` |
| 求和/积分/函数名 | `\sum \prod \int \iint \oint`、`\lim \log \ln \exp \sin \cos \tan \max \min \det \gcd` | `\sum_{i=1}^{n}` → `∑ᵢ₌₁ⁿ` |
| 分数 | `\frac{a}{b}`、`\dfrac`、`\tfrac`；复合分子分母自动加括号 | `\frac{a+b}{2}` → `(a+b)/2` |
| 根号 | `\sqrt{x}`、`\sqrt[3]{x}`、`\sqrt[4]{x}`、`\sqrt[5]{x}` | `\sqrt{x}` → `√x`，`\sqrt[3]{x}` → `∛x` |
| 上下标 | `x^2`、`x^{n+1}`、`a_1`、`x_i^2`；Unicode 有对应字符时用真上下标，否则回退 `^(…)` / `_(…)` | `x^{n+1}` → `xⁿ⁺¹` |
| 集合与括号 | `\left( … \right)`、`\langle \rangle`、`\lfloor \rfloor`、`\lceil \rceil`、`\lvert`/`\Vert` | `\left(a\right)` → `(a)` |
| 文本 | `\text{…}`、`\mathrm{…}`、`\operatorname{…}`、`\mathbf{…}`、`\mathcal{…}`、`\mathbb{R}`→`ℝ` | `\text{if}` → `if` |
| 组合 | `\binom{n}{k}` | `C(n, k)` |
| 间距/修饰 | `\,` `\;` `\:` `\!` `\quad` `\qquad` `\displaystyle` `\limits` | 空格或空串 |

明确不支持（整体回退原文，不做部分转换）：

- 环境与对齐：`\begin{…}`/`\end{…}`、`\\` 换行、`&` 对齐、矩阵、`cases`。
- 二维排版：`\over`、`\atop`、多行公式、`\substack`、大型 `\left\{` 跨行括号。
- 花体/字号切换凡本文件未登记的宏（`\mathop`、`\stackrel`、`\underset`、`\overset` 等）。
- 任意未登记 `\command`、不配对的花括号、缺少操作数的 `^`/`_`。

### 代码位置不转换

预处理只作用于**非代码**内容：

- 三反引号 / 三波浪线围栏代码块（含围栏行）整段原样复制，未闭合的围栏按"到文末都是代码"处理。
- 行内代码 `` `…` ``（含多反引号定界）原样复制。
- `\$` 转义原样保留，不当作公式定界符。

这三条保证不会破坏 OpenTUI 原生 markdown 的块结构（列表、标题、代码块、表格分隔行）。

### 流式与降级

- 未闭合的 `$`、`$$`、`\(`、`\[` 一律原样输出；下一帧闭合后再转换，不会出现"半截公式被吞掉"。
- 探针失败（OpenTUI 渲染后端不可用）路径不变：`MarkdownText` 照旧降级为 `h("text")`，公式文本已是 Unicode。
- 转换异常绝不冒泡：`renderMathInText` 内部全部捕获，失败即原样输出；调用方没有 try/catch 负担。

### 注入防护

- 公式转换结果只允许 Unicode 可见字符与常规空白：转换后剥离 ANSI 序列
  （`ESC [ … m` 等 CSI）与 C0 控制字符，NUL/ESC 不可能从公式进入终端。
- 不生成 HTML、不生成 markdown 强调标记（`*`、`_`、`^`、`~` 都不会出现在转换结果里），
  因此不会让原生 markdown 解析器把公式内容误判成结构。
- 非公式文本（包括无法识别的公式）保持原样，不改写在数学之外的内容。

## `/resume` 只读预览

现状：`/resume` 面板由 CLI 侧 `buildSessionSelection`（`packages/cli/src/command-center/selections.ts`）
构造 `TuiSelection`，每行只显示标题 + 一行被压缩的元信息（时间/分叉来源、短 id/目录），
没有独立预览区。TUI 侧无会话库访问权，`/resume` 之外的历史消息不在 TUI 内存里。

本项在 `SelectionPanel`（`src/app-selection-panel.tsx`）增加只读预览区，投影规则在纯函数
`src/app-selection-preview.ts` 里：

```text
selection.items ──► filterSelectionItems（既有筛选，不变）
                ──► visibleSelectionItemWindow（既有分页，不变）
                ──► buildSelectionPreview ──► 选中项预览行
                        ├─ item.preview 存在：按调用方给的角色/时间/摘要排版
                        └─ 否则 item.secondary + item.meta：全宽展示，不再被行内 55% 详情列截断
```

- 预览只读：不参与 `filterSelectionItems` 匹配、不参与 `selectedIndex` 计算、不参与
  `submitSelectedItem` 的 command 选择。上下键/输入筛选/Enter/Esc 行为与今天完全一致。
- 不新增状态存储：只读取传入 `SelectionState` 的当前数据，无缓存、无异步、无新事件。
- 空历史（`items` 为空或被筛选清空）：只显示既有 `emptyMessage`，不渲染预览块。
- 长文本：单行按面板内容宽度 `truncateDisplay` 截断，最多 4 行，超出部分丢弃（不折行、不撑高）。

### CLI/bootstrap 预览数据源（实现契约）

- 数据源：`listZCodeSessions`（`packages/bootstrap/src/sessions.ts`）在 `listSessions` 之后复用同一个
  `SessionStorePort`，按会话调用 `messages({ sessionID, contentProfile: "index" })`，从尾部反推最多
  `SESSION_PREVIEW_MESSAGE_LIMIT = 4` 条可见消息，投影为
  `SessionPreviewEntry { role?, time?, text }`（role 为 `user` / `agent`）。不新增状态存储。
- 摘要规则：文本 part 用空格合并、空白折叠；整条摘要最多 `SESSION_PREVIEW_TEXT_MAX_CHARS = 120`
  字符，超出截断并补 `...`；时间取消息 `time.created` 的 UTC `HH:MM`（与既有 `formatTime` 的
  UTC ISO 口径一致）；输出保持时间正序。
- 可见性过滤：只取真实用户输入（`getConversationMessageProjectionPolicy === "realUserInput"`）和
  可见 assistant 输出（`"visibleAssistant"`）；compact summary、goal 续跑、后台通知等模型上下文
  不进入预览；没有文本正文的消息（仅工具/推理）跳过。用户消息附件按既有 transcript 口径显示为
  `[Attached file: …]` / `[Selected agent: …]`。
- 性能边界：`SessionStorePort.messages` 没有 limit 参数，因此只为最近更新的前
  `SESSION_PREVIEW_MAX_SESSIONS = 10` 个会话读取预览；其余会话保留 `secondary + meta` 回退，
  避免为 50 个会话读全量历史造成启动卡顿。读取使用既有的 `contentProfile: "index"` 轻量投影
  （SQL 侧裁掉 reasoning / tool 大正文），只读不写、不用于恢复模型上下文。
- 透传：`listSessionsForTui` 对 bootstrap 返回的可选 `preview`（或注入的 `deps.listSessions` 结果）
  做运行时形状校验，挂到 `CommandCenterSession.preview`；`sessionToSelectionItem` 仅在预览非空时
  写入 `TuiSelectionItem.preview`。
- 兼容与回退：`preview` 是 additive optional 字段，不改变 `listZCodeSessions` 既有字段与顺序；
  旧 Host / 注入的 `listSessions` 不返回预览、字段形状不完整或单个会话 `messages()` 抛错时，
  不报错、不猜内容，该会话交给 TUI 走既有 `secondary + meta` 展示，空预览不渲染预览块。
  筛选、排序、`selectedIndex` 与 Enter 恢复语义均不受影响。

## 图片：探测结论（未实现）

结论：**OpenTUI 0.2.15 没有可用于终端图片的渲染入口，本项不做图片渲染。**

探测依据（`node_modules/@mbears/opentui-react@0.2.15`、`@mbears/opentui-core@0.2.15`）：

- `baseComponents` 只有 `box/text/code/diff/markdown/input/select/textarea/scrollbox/ascii-font/tab-select/line-number` 与文本 span，
  **没有 image 组件**；`renderables/` 目录同样没有 Image renderable。
- `TerminalCapabilities` 只提供能力**标志**（`sixel`、`kitty_graphics`、`sgr_pixels`、`in_tmux` 等），
  没有写图协议 API：没有 sixel 编码、没有 kitty graphics 传输/放置/删除命令的封装。
- `FrameBufferRenderable` 只能拿到一块 RGBA `OptimizedBuffer`，把像素块画成终端字符需要自己实现
  sixel/kitty-graphics 编码器、放置与滚动同步，属于自研协议栈，不是"安全可用的入口"。
- TUI 组件层拿不到 `CliRenderer` 实例（只在 `tui.tsx` 生命周期里），没有可注入的图片宿主。

因此：图片不渲染、不降级成假占位符、不把图片转成无意义文本。附件仍按今天的既有行为处理
（草稿里的图片附件走模型输入，不在转写里画图）。

后续需要的能力（达到任一条件才重开本项）：

1. `@mbears/opentui-react` 提供 image renderable（内部封装 sixel / kitty graphics / iTerm2 inline image）；
2. 或 core 暴露可用的图片协议写入 API（编码 + 放置 + 与 scrollbox 滚动联动），
   TUI 只需传 buffer 与尺寸；
3. 同时要能读 `renderer.capabilities` 做探针，失败时降级为"附件名 + 尺寸"的一行文本（不是假图）。

## 来源登记

- 本项**没有复制任何第三方代码**。`docs/specs/desktop-agent-evolution.md` §6 提到的
  `render-core/math.rs`（jcode，MIT）在本工作区不可得（无 `_research/jcode` 检出），
  未参考其实现；转换子集为按 Unicode 数学字符标准自行编写的安全子集。
- 因此 `THIRD-PARTY-NOTICES.md` 无需变更；若将来移植 jcode 的 `math.rs`，同批登记
  MIT 来源与文件级出处。

## 验证

- 纯函数（`tests/tui-math.test.ts`）：四种定界符；希腊字母/运算符/分数/根号/上下标/求和积分/箭头/集合；
  未闭合公式原样；围栏与行内代码内不转换；未识别命令、未配对花括号、`\begin` 环境原样保留；
  ANSI/控制字符不会进入转换结果；纯文本模式仍可读。
- 面板投影（`tests/tui-selection-preview.test.ts`）：预览行内容与顺序；空历史不渲染；长文本按宽度截断、
  行数上限；预览存在与否不改变筛选结果、`selectedIndex` 和 Enter 提交的 command。
- 门禁：`apps/zcode-cli/packages/tui` 的 `pnpm test`（Node test runner），
  以及 `node scripts/architecture/architecture-check.mjs check --changed`。

## 已知门禁缺口

`apps/zcode-cli` 在 `architecture-policy.yaml` 里是 `managed: false`，`unmanaged-new-file`
规则因此把本项两个新文件判为违规：

- `apps/zcode-cli/packages/tui/src/app-math.ts`
- `apps/zcode-cli/packages/tui/src/app-selection-preview.ts`

按 Wave 0 的既有做法（例外 `wave0-agent-platform-new-files`），这里要的不是登记新模块，而是
在 `architecture-policy.yaml` 的 `exceptions` 里补一条同形状的 `unmanaged-new-file` 例外
（`paths` 列上述两个文件、`expires` 到期日、`reason` 写明"不登记模块、不接管整包、tui 收编
managed 时删除"）。这个文件是共享收口，本项不改；需要模块所有者加例外后门禁才会转绿。
