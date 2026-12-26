# Desktop CI/CD（GitHub Actions 显式打包）

本仓库的个人构建只使用 GitHub Actions 做**显式打包**。打包不是 push 的副作用：`.github/workflows/desktop-release.yml` 是唯一的 Windows 正式发布/Release 工作流，只有 `workflow_dispatch` 一个触发入口；`.github/workflows/desktop-package-unix.yml` 是独立的 macOS/Linux 未签名手动打包入口（只上传 workflow artifact，不发布 Release）。本仓库没有 `.gitlab-ci.yml`，也不使用上游 GitLab 流水线。

## 触发契约

- `push` / `pull_request` / `pull_request_target` / `tag` / `schedule` / `repository_dispatch` 一律不触发打包。
- 两个工作流的唯一触发入口都是手动 `workflow_dispatch`：GitHub Actions 页面 **Run workflow**，或命令行：

  ```bash
  # 只打包，产物留在 workflow artifact
  gh workflow run desktop-release.yml --ref main

  # 打包并发布到 GitHub Release v<version>
  gh workflow run desktop-release.yml --ref main -f publish_release=true
  ```

- 本工作流只构建 **Windows x64 正式（production）** 安装包。macOS / Linux 改由独立手动工作流 `desktop-package-unix.yml` 产出未签名 artifact 与本地更新元数据，不进入本工作流的 Release 流程。
- 打包命令沿用仓库内命令：`pnpm bundle:desktop -- --os win --arch x64`（即 `prepare:runtime-assets` + 生产构建 + electron-builder）。
- 回归判断：Actions 账单里只应出现手动触发的 `Desktop Package (Windows production)` / `Desktop Package (macOS/Linux unsigned)` 运行；出现任何 push 触发的运行即视为触发契约被破坏。

### 为什么不在 push 时打包

1. 每次 Windows 打包包含全量依赖安装、Electron 下载和安装包构建，属于数十分钟级任务；私有仓库的 Windows 分钟按 2 倍计费。
2. push 打包会把安装包直接写进 Release，等于把“发布”变成每次提交的副作用；用户会在未验证的版本上收到正式分发资产。
3. 正式包需要人确认版本号、签名条件和发布时机，这些不能由推送事件代替。

## 手动输入

| 输入              | 类型    | 默认  | 语义                                                                                                                                                                       |
| ----------------- | ------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish_release` | boolean | false | true：打包成功且产物校验通过后，创建/更新 GitHub Release `v<version>` 并上传 `ZCode-<version>-win-x64.exe`；false：只上传 workflow artifact，不碰任何 Release |

## 产物

`packages/desktop/dist/`：

- `ZCode-<version>-win-x64.exe`：Inno Setup 6 安装包（`packages/desktop/build/installer.iss` 经 `ISCC.exe` 编译；54939391 起取代 NSIS）
- `win-unpacked/ZCode.exe`：electron-builder 先产出 `target: ["dir"]` 的未打包应用目录，Inno 以它为源

上传位置：

- workflow artifact：`desktop-windows-production-<version>`，只含 `*-win-x64.exe`，保留 **3 天**，不做二次压缩。
- `publish_release=true` 时：Release `v<version>` 根目录下的同名 `.exe`。Release 已存在用 `gh release upload --clobber` 覆盖 Windows 资产；不存在用 `gh release create --latest` 创建（tag 不存在时在当前 commit 创建 tag）。

> 2026-12-21 核实：本 Windows 工作流**不产出** `latest.yml`、`*.exe.blockmap`、`app-update.yml`，
> 也不上传它们。三样东西都随 54939391（改用 Inno Setup、删除 macOS 打包）与
> d7b01e79（删除上游专属依赖，`electron-updater` 一并移除）从构建链路消失：
> `packages/desktop/scripts/build-inno-installer.mjs` 只调 ISCC 产出一个 `.exe`。仓库内已无
> `electron-updater` 依赖（`pnpm-lock.yaml` 中零命中）。旧文档把这三样写成产物，属于工具链迁移后的残留。
> 2026-12-26 补充：`desktop-package-unix.yml` 只生成 macOS/Linux 的本地 `latest-mac.yml` /
> `latest-linux.yml`，不上传 Release，也不代表自动更新客户端已恢复。

## macOS / Linux 手动打包（未签名 artifact）

`.github/workflows/desktop-package-unix.yml` 同样是 `workflow_dispatch` 手动入口，支持：

- 输入 `os`（`macos` / `linux`）、`arch`（`x64` / `arm64`）、`formats`（留空 = mac `dmg,zip` /
  linux `AppImage,deb`；可逗号分隔；缺工具时可选 `dir` 降级）。
- 执行 `pnpm bundle:desktop -- --os <os> --arch <arch> --formats <formats>`，校验解包目录与所选安装包后
  上传 workflow artifact（保留 3 天）。
- 固定 `CSC_IDENTITY_AUTO_DISCOVERY=false`，不注入签名/公证凭据、不发布 Release；
  `latest-mac.yml` / `latest-linux.yml` 仅作为本地元数据随 artifact 保存。

## 只产出正式版

工作流在安装依赖前和执行打包后都做 fail-closed 校验：

- 环境固定为 `ZCODE_ENV=production`、`ZCODE_PREVIEW_IDENTITY=0`、`ZCODE_TARGET_OS=win32`、`ZCODE_TARGET_ARCH=x64`，只允许 Windows runner。
- 根 `package.json` 版本必须是正式版本 `x.y.z`（允许 `+build` metadata），拒绝 `-alpha` / `-beta` / `-rc` / `-preview` 等预发布后缀。
- 打包后校验：`dist` 中不存在任何 `*_TEST*` 产物；`ZCode-<version>-win-x64.exe` 存在；
  `win-unpacked/ZCode.exe` 存在（Preview 身份的可执行文件名不同）。
  工作流**不校验** `latest.yml` / blockmap / `app-update.yml`——它们不在产物集里。

本工作流不提供 Preview / test 打包入口，也不产出 `_TEST` 产物；内部测试包在本地按 `docs/desktop/zcode-preview-packaging.md` 生成，不进入 Actions。

## 更新器契约

> ⛔ **已失效（2026-12-21 核实）**：本节原写"打包版 `autoUpdater` 固定使用 generic provider，
> feed 根地址为 `https://github.com/xiyewuqiu/ZCode/releases/latest/download`"。
> 当前仓库既没有 `electron-updater` 依赖（d7b01e79 移除），也没有 autoUpdater 实现
> 与 `app-update.yml` 生成步骤；`packages/shared/src/personalUpdate.ts` 只剩一个
> GitHub Releases 页面地址常量，用于手动下载入口，不是更新器 feed。
> 因此下面三条是**历史契约**，恢复自动更新前不要据此判断现状。

- 打包版 `autoUpdater` 固定使用 generic provider，feed 根地址为 `https://github.com/xiyewuqiu/ZCode/releases/latest/download`（当时在 `packages/shared/src/personalUpdate.ts`；`packages/desktop/electron-builder.config.js` 的 `publish.url` 使用同一地址——该 `publish` 段今已不存在）。
- Windows 客户端请求 `<feed>/latest.yml`；因此**最新的已发布 Release 必须包含 `latest.yml` 和它引用的安装包**，否则更新检查 404。
- macOS / Linux 客户端分别请求 `latest-mac.yml` / `latest-linux.yml`；Windows 工作流不产出这两个文件，
  `desktop-package-unix.yml` 仅生成本地元数据并随 workflow artifact 保存，不发布到 feed。

## 仍需手工完成的部分

> 2026-12-26 核实：`packages/desktop/scripts/bundle.mjs` 的 `--os` 已支持 `win` / `mac` / `linux`，
> `--formats` 支持 mac `dmg,zip,dir` 与 linux `AppImage,deb,dir`；macOS/Linux 仍只由独立手动工作流
> 产出未签名 artifact，不进入 Windows 正式 Release 流程。

1. **macOS / Linux 签名、公证与 Release 更新清单**：`desktop-package-unix.yml` 不注入签名/公证凭据，
   只产出未签名产物和本地 `latest-mac.yml` / `latest-linux.yml`；正式签名/公证与 Release 发布链路仍需
   单独配置凭据并接线（`CSC_LINK` / `CSC_KEY_PASSWORD` 与 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` /
   `APPLE_TEAM_ID` 仅在环境变量显式齐全时由构建配置启用，工作流当前未注入）。
2. **Release 说明**：仓库当前不生成 `latest.yml`，因此没有可编辑的 `releaseNotesByLocale` 载体。
   Release 说明由 `gh release create --notes` 的固定文案给出；需要完整更新说明时恢复清单生成链路后再处理。
3. **Windows / macOS 代码签名**：两个工作流都不注入证书。仓库的 `writeWindowsUpdatePublisher` 只在
   `ZCODE_ENABLE_WINDOWS_SIGN=1` 的自建签名路径执行；macOS 签名/公证只读取显式环境变量并在 preflight
   打印状态（不输出凭据值）。正式分发前应配置对应签名证书/凭据，并补充 workflow 环境变量。
4. **版本与 tag**：`pnpm release`（release-it）只负责版本号、CHANGELOG、tag 与 push，不打包。打包在 tag 之后手动触发；`publish_release=true` 复用已存在的 `v<version>`，不存在时创建。

## Secrets 与权限

| Secret / 权限                | 必需 | 用途                                                                                   |
| ---------------------------- | ---- | -------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN`（`github.token`） | 自动 | 仅 `publish_release=true` 的 `gh release` 使用，对应 job 级 `contents: write`；无需手工配置 |
| `CSC_LINK` / `CSC_KEY_PASSWORD`  | 否   | 代码签名证书；两个工作流均未接线，需要签名时再补充（macOS 仅在二者同时存在时启用） |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | 否 | macOS 公证凭据；工作流未接线，三项齐全才启用公证 |

只打包不发布时不需要任何自定义 secret；`desktop-package-unix.yml` 也固定不注入任何签名凭据。

## 配额与缓存选择

- 单个 job，不使用 matrix；没有独立的 release / notify / test job。
- `concurrency: desktop-package-production` + `cancel-in-progress: true`：重复触发只保留最新运行，避免并行烧分钟。
- `timeout-minutes: 180`：异常卡死时自动终止，避免无限占用。
- 缓存：
  - `actions/setup-node` 的 pnpm store 缓存，key 来自 `pnpm-lock.yaml`；
  - `actions/cache` 缓存 `%LOCALAPPDATA%\electron\Cache` 与 `%LOCALAPPDATA%\electron-builder\Cache`，key 来自 `packages/desktop/package.json`。
- `actions/checkout` 浅克隆（`fetch-depth: 1`）；workflow artifact `retention-days: 3`、`compression-level: 0`。
- 默认 `permissions: contents: read`，只在 job 内为 Release 上传声明 `contents: write`。
- 不使用第三方 release action，`gh` CLI 由 runner 自带；macOS runner 只在 `desktop-package-unix.yml` 中按手动输入使用，Windows 正式工作流不占用 macOS runner。

`docs/ci-cache-strategy.md`、`docs/ci-build-platform-selection.md` 和 `docs/desktop-ci-artifact-layout.md` 描述的是上游 GitLab runner 的共享目录与缓存策略，不适用于本工作流；GitHub Actions 使用上面的独立缓存。

## Runner、网络与已知限制

- Runner 固定 `windows-2022`（不是 `windows-latest`）：`windows-latest` 已切到 VS18，而 runtime host 构建脚本固定用 VS17 2022 生成器；该标签自带 VS 2022、CMake、Python，满足 `prepare:windows-runtime-host` 的构建前提。见 `.github/workflows/desktop-release.yml:28-30`。
- 未配置 `ZCODE_DEPS_BASE_URL` / `INTRANET_MACHINE_HOST` 时：native-search 使用仓库内归档（`apps/zcode-cli/dependencies/native-search/`），electron-builder binaries 回退官方 GitHub 镜像；Electron 运行时使用 `bundle.mjs` 的默认 npmmirror 镜像，首次运行需要下载，之后命中缓存。
- 只用 GitHub 托管 runner 打 Windows x64；ARM64 Windows 安装包需要另加 `--arch arm64` 的显式入口，当前不提供。
- 取消正在进行 Release 上传的运行可能留下不完整资产；上传阶段不要重复触发。
- `publish_release=true` 会创建不存在的 tag，发布前确认 dispatch 的 ref 就是期望的发布 commit。
- Release 只含 Windows 资产（`latest-mac.yml` / `latest-linux.yml` 仅存在于 unix workflow artifact）；仓库当前没有 `electron-updater` 客户端/自动更新服务，因此不会发生 macOS / Linux 客户端更新检查，后续接入时需另行发布平台清单。

## 静态校验

修改工作流后至少执行：

```bash
actionlint .github/workflows/desktop-release.yml .github/workflows/desktop-package-unix.yml
```

该检查只验证 YAML / 表达式 / action 输入的静态一致性，不代替真实打包验证。
