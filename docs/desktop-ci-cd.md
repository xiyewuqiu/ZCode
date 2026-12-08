# Desktop CI/CD（GitHub Actions 显式打包）

本仓库的个人构建只使用 GitHub Actions 做**显式正式打包**。打包不是 push 的副作用：`.github/workflows/desktop-release.yml` 是唯一的打包工作流，只有 `workflow_dispatch` 一个触发入口。本仓库没有 `.gitlab-ci.yml`，也不使用上游 GitLab 流水线。

## 触发契约

- `push` / `pull_request` / `pull_request_target` / `tag` / `schedule` / `repository_dispatch` 一律不触发打包。
- 唯一入口是手动 `workflow_dispatch`：GitHub Actions 页面 **Run workflow**，或命令行：

  ```bash
  # 只打包，产物留在 workflow artifact
  gh workflow run desktop-release.yml --ref main

  # 打包并发布到 GitHub Release v<version>
  gh workflow run desktop-release.yml --ref main -f publish_release=true
  ```

- 工作流只构建 **Windows x64 正式（production）** 安装包。macOS / Linux 不在本工作流内。
- 打包命令沿用仓库内命令：`pnpm bundle:desktop -- --os win --arch x64`（即 `prepare:runtime-assets` + 生产构建 + electron-builder）。
- 回归判断：Actions 账单里只应出现手动触发的 `Desktop Package (Windows production)` 运行；出现任何 push 触发的运行即视为触发契约被破坏。

### 为什么不在 push 时打包

1. 每次 Windows 打包包含全量依赖安装、Electron 下载和安装包构建，属于数十分钟级任务；私有仓库的 Windows 分钟按 2 倍计费。
2. push 打包会把 `latest.yml` 和安装包写进 Release，等于把“发布”变成每次提交的副作用，更新器会直接看到未经验证的版本。
3. 正式包需要人确认版本号、签名条件和发布时机，这些不能由推送事件代替。

## 手动输入

| 输入              | 类型    | 默认  | 语义                                                                                                                                                                       |
| ----------------- | ------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish_release` | boolean | false | true：打包成功且产物校验通过后，创建/更新 GitHub Release `v<version>`，上传 `latest.yml`、`ZCode-<version>-win-x64.exe`、`ZCode-<version>-win-x64.exe.blockmap`；false：只上传 workflow artifact，不碰任何 Release |

## 产物

`packages/desktop/dist/`：

- `ZCode-<version>-win-x64.exe`：NSIS 安装包
- `ZCode-<version>-win-x64.exe.blockmap`：增量更新 blockmap
- `latest.yml`：electron-builder 生成的 Windows 更新清单，`path` 指向同目录安装包

上传位置：

- workflow artifact：`desktop-windows-production-<version>`，保留 **3 天**，不做二次压缩。
- `publish_release=true` 时：Release `v<version>` 根目录下的同名三个文件。Release 已存在用 `gh release upload --clobber` 覆盖 Windows 资产；不存在用 `gh release create --latest` 创建（tag 不存在时在当前 commit 创建 tag）。

## 只产出正式版

工作流在安装依赖前和执行打包后都做 fail-closed 校验：

- 环境固定为 `ZCODE_ENV=production`、`ZCODE_PREVIEW_IDENTITY=0`、`ZCODE_TARGET_OS=win32`、`ZCODE_TARGET_ARCH=x64`，只允许 Windows runner。
- 根 `package.json` 版本必须是正式版本 `x.y.z`（允许 `+build` metadata），拒绝 `-alpha` / `-beta` / `-rc` / `-preview` 等预发布后缀。
- 打包后校验：`latest.yml` 版本与 `package.json` 一致；primary `path` 匹配 `ZCode-<version>-win-x64.exe` 且文件存在；同目录 blockmap 存在；`dist` 中不存在任何 `*_TEST*` 产物。
- 校验 `win-unpacked/resources/app-update.yml` 指向 `https://github.com/xiyewuqiu/ZCode/releases/latest/download`，并确认 `win-unpacked/ZCode.exe` 存在（Preview 身份的可执行文件名不同），确保安装包内置的更新源与产品身份都是正式版。

本工作流不提供 Preview / test 打包入口，也不产出 `_TEST` 产物；内部测试包在本地按 `docs/desktop/zcode-preview-packaging.md` 生成，不进入 Actions。

## 更新器契约

- 打包版 `autoUpdater` 固定使用 generic provider，feed 根地址为 `https://github.com/xiyewuqiu/ZCode/releases/latest/download`（`packages/shared/src/personalUpdate.ts`；`packages/desktop/electron-builder.config.js` 的 `publish.url` 使用同一地址）。
- Windows 客户端请求 `<feed>/latest.yml`；因此**最新的已发布 Release 必须包含 `latest.yml` 和它引用的安装包**，否则更新检查 404。
- macOS / Linux 客户端分别请求 `latest-mac.yml` / `latest-linux.yml`；本工作流不产出这两个文件。

## 仍需手工完成的部分

1. **macOS / Linux 打包与更新清单**：在对应平台的机器上执行 `pnpm bundle:desktop -- --os mac --arch arm64`（或 `--os linux`），再把该平台安装包与 `latest-mac.yml` / `latest-linux.yml` 上传到同一个 Release。GitHub 托管 macOS runner 按 10 倍计费，所以不放进本工作流。
2. **Release 说明**：electron-builder 生成的 `latest.yml` 不含 `releaseNotesByLocale`。如果更新卡片需要多语言日志，先手工编辑 `latest.yml`，再用 `gh release upload v<version> latest.yml --clobber` 覆盖。
3. **Windows 代码签名**：工作流不注入证书。仓库的 `writeWindowsUpdatePublisher` 只在 `ZCODE_ENABLE_WINDOWS_SIGN=1` 的自建签名路径执行；未签名时 `app-update.yml` 没有 `publisherName`，更新校验和系统信任都不可靠。正式分发前应配置签名证书（electron-builder 读取 `CSC_LINK` / `CSC_KEY_PASSWORD`），并补充对应的 workflow 环境变量。
4. **版本与 tag**：`pnpm release`（release-it）只负责版本号、CHANGELOG、tag 与 push，不打包。打包在 tag 之后手动触发；`publish_release=true` 复用已存在的 `v<version>`，不存在时创建。

## Secrets 与权限

| Secret / 权限                | 必需 | 用途                                                                                   |
| ---------------------------- | ---- | -------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN`（`github.token`） | 自动 | 仅 `publish_release=true` 的 `gh release` 使用，对应 job 级 `contents: write`；无需手工配置 |
| `CSC_LINK` / `CSC_KEY_PASSWORD`  | 否   | Windows 代码签名证书；当前工作流未接线，需要签名时再补充                               |

只打包不发布时不需要任何自定义 secret。

## 配额与缓存选择

- 单个 job，不使用 matrix；没有独立的 release / notify / test job。
- `concurrency: desktop-package-production` + `cancel-in-progress: true`：重复触发只保留最新运行，避免并行烧分钟。
- `timeout-minutes: 180`：异常卡死时自动终止，避免无限占用。
- 缓存：
  - `actions/setup-node` 的 pnpm store 缓存，key 来自 `pnpm-lock.yaml`；
  - `actions/cache` 缓存 `%LOCALAPPDATA%\electron\Cache` 与 `%LOCALAPPDATA%\electron-builder\Cache`，key 来自 `packages/desktop/package.json`。
- `actions/checkout` 浅克隆（`fetch-depth: 1`）；workflow artifact `retention-days: 3`、`compression-level: 0`。
- 默认 `permissions: contents: read`，只在 job 内为 Release 上传声明 `contents: write`。
- 不使用 macOS runner（分钟乘以 10）；不使用第三方 release action，`gh` CLI 由 runner 自带。

`docs/ci-cache-strategy.md`、`docs/ci-build-platform-selection.md` 和 `docs/desktop-ci-artifact-layout.md` 描述的是上游 GitLab runner 的共享目录与缓存策略，不适用于本工作流；GitHub Actions 使用上面的独立缓存。

## Runner、网络与已知限制

- Runner 固定 `windows-latest`：自带 VS 2022、CMake、Python，满足 `prepare:windows-runtime-host` 的构建前提。
- 未配置 `ZCODE_DEPS_BASE_URL` / `INTRANET_MACHINE_HOST` 时：native-search 使用仓库内归档（`apps/zcode-cli/dependencies/native-search/`），electron-builder binaries 回退官方 GitHub 镜像；Electron 运行时使用 `bundle.mjs` 的默认 npmmirror 镜像，首次运行需要下载，之后命中缓存。
- 只用 GitHub 托管 runner 打 Windows x64；ARM64 Windows 安装包需要另加 `--arch arm64` 的显式入口，当前不提供。
- 取消正在进行 Release 上传的运行可能留下不完整资产；上传阶段不要重复触发。
- `publish_release=true` 会创建不存在的 tag，发布前确认 dispatch 的 ref 就是期望的发布 commit。
- Release 只含 Windows 资产时，macOS / Linux 客户端的更新检查会失败（`latest-mac.yml` / `latest-linux.yml` 404），不影响已安装应用启动。

## 静态校验

修改工作流后至少执行：

```bash
actionlint .github/workflows/desktop-release.yml
```

该检查只验证 YAML / 表达式 / action 输入的静态一致性，不代替真实打包验证。
