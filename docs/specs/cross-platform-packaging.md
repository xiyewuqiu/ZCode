# 跨平台桌面产物：macOS / Linux 最小打包切片

状态：部分实现（2026-12-26）。本文是 `docs/specs/desktop-agent-evolution.md` §7「跨平台产物」
的最小正确切片：只补 electron-builder 配置、构建脚本入口、平台前置校验、未签名产物与 CI 入口。
签名、公证、自动更新与双通道发布**未实现**，不假装完成。

## 1. 范围与不变量

| 平台 | 目标 | 产物 | 签名 / 公证 |
| --- | --- | --- | --- |
| Windows | 保持现状 | `win-unpacked` + Inno Setup `.exe`（`build:inno-installer`） | 仍由 `ZCODE_ENABLE_WINDOWS_SIGN=1` 控制 |
| macOS | `dir`（未签名 `.app`） | `dist/mac/ZCode.app`、`dist/mac-arm64/ZCode.app` | 显式关闭（`identity: null`、`notarize: false`） |
| Linux | `dir`（未签名解包目录 + `.desktop`） | `dist/linux-unpacked/`、`dist/linux-arm64-unpacked/` | 无签名（electron-builder 默认） |

不变量：

- **Windows 流程不变**：`electron-builder.config.js` 的 `win` 段、Inno Setup、Windows helper 签名/校验、
  Windows 专属 `extraResources` 保持原行为；平台前置校验只在非 Windows 目标执行。
- **单一打包流程**：macOS / Linux 只通过现有 `packages/desktop/scripts/bundle.mjs` 入口，
  复用 `prepare:runtime-assets` → 生产构建 → `electron-builder` → `afterPack` 校验 → 运行时依赖校验。
  不新增第二套打包脚本或第二套资产暂存逻辑。
- **复用现有所有者**：
  - `getTargetPlatform()`（`packages/desktop/scripts/target-platform.mjs`）是目标平台/架构的唯一解析入口；
  - `desktop-runtime-manifest.mjs` 负责运行时 node_modules 白名单闭包与 `asarUnpack` 覆盖校验；
  - `electron-builder.config.js` 的 `afterPack` 负责 app.asar 定稿、运行时闭包、native 边界与
    node-pty / sharp / koffi 校验；
  - `desktop-native-package-policy.mjs` 负责按目标平台 key 裁剪并 fail-closed 拒绝跨平台 native；
  - `node-pty-package-assets.mjs` 负责 Linux 从 `@lydell/node-pty-*` 恢复 prebuild；
  - `attachment-file-associations.mjs` 与顶层 `protocols` / `fileAssociations` 继续作为 macOS
    Info.plist 的 OAuth scheme 与文件关联的唯一来源。
- **无签名平台显式关闭签名**：macOS 配置 `identity: null`、`hardenedRuntime: false`、
  `gatekeeperAssess: false`、`notarize: false`；不读取、不落盘、不硬编码任何证书/凭据。
  签名凭据将来只允许来自环境变量（`CSC_LINK`、`CSC_KEY_PASSWORD` 等），本切片不接线。
- **fail fast**：缺少目标平台运行时资产或 helper 时，在调用 electron-builder 之前抛出聚合错误，
  列出缺失路径与修复入口；不静默生成坏包。

## 2. 目标与宿主约束

- 目标 key 沿用 `target-platform.mjs`：`darwin-x64`、`darwin-arm64`、`linux-x64`、`linux-arm64`；
  `ZCODE_TARGET_OS` 接受 `mac|macos|darwin|osx`、`linux`、`win|win32`。
- macOS 产物只能在 macOS 宿主构建（electron-builder 的 mac 打包/签名工具链依赖 macOS）；
  Linux 产物只能在 Linux 宿主构建。宿主不匹配时 preflight 直接失败并说明原因，
  不尝试伪跨平台构建。
- 本切片只产出 `dir` 目标。`dmg` / `zip` / `AppImage` / `deb` 需要额外 builder 辅助工具或
  Linux 打包容器，留待后续切片；不为了本切片新增在线下载依赖或凭据。

## 3. electron-builder 配置

`packages/desktop/electron-builder.config.js`：

- 顶层 `appId`、`productName`、`extraMetadata`、`electronLanguages`、`electronDownload`、
  `files`、`asarUnpack`、`beforeBuild` / `beforePack` / `afterExtract` / `afterPack` / `afterSign`、
  `extraResources`、`protocols`、`fileAssociations` 保持共享。
- 顶层 `protocols`（`zcode`）与 `fileAssociations`（附件类型）继续共享，electron-builder 在 macOS
  生成 Info.plist 的 `CFBundleURLTypes` 与 `CFBundleDocumentTypes`；本切片在 macOS `afterPack`
  断言这两类声明确实进入 `Info.plist`，避免配置被意外清空后仍产出坏包。
- `win` 段保持原样（`target: ["dir"]`、`artifactName`、`signExts`、可选 vsigntool）。
- 新增 `mac` 段：
  - `target: ["dir"]`；
  - `artifactName` 使用 `buildDesktopArtifactName("mac")`；
  - `identity: null`、`hardenedRuntime: false`、`gatekeeperAssess: false`、`notarize: false`；
  - `icon: "build/icon.png"`（1024×1024，由 electron-builder 转换为 icns）；
  - `category: "public.app-category.developer-tools"`。
- 新增 `linux` 段：
  - `target: ["dir"]`；
  - `artifactName` 使用 `buildDesktopArtifactName("linux")`；
  - `executableName` 复用 `desktopProductIdentity.linuxExecutableName`（`zcode` / `zcode-preview`）；
  - `icon: "build/icon.png"`；
  - `category`、`synopsis`、`description`、`desktop: { entry: { Name, Comment, Categories, StartupWMClass } }`
    由 `platform-package-assets.mjs` 的同一份元数据生成，避免配置与生成的 desktop entry 漂移；
  - `extraMetadata` 已包含 `homepage` / `author.email`，为将来 `deb`（fpm）保留可用元数据。
- `afterPack` 新增（仅目标平台分支生效，不影响 Windows）：
  - macOS：断言 `Info.plist` 包含 `CFBundleURLTypes` + `zcode` scheme，且附件关联扩展名存在；
    断言 node-pty `spawn-helper` 已解包且（macOS 宿主）可执行；
  - Linux：断言解包目录存在主可执行文件与 `resources/icon.png`；在 Linux 宿主断言主可执行文件
    带可执行位（只补 `0o111`，不覆盖 setuid/setgid）；在 `appOutDir` 写入 `<executableName>.desktop`
    （`Type=Application`、`Exec=<executableName> %U`、`Icon=<executableName>`、
    `StartupWMClass=<executableName>`、`Categories=Development;`）并复制
    `resources/icon.png` 为 `<executableName>.png`。
- 共享的 `asarUnpack` / native 校验扩展：
  - `desktop-native-package-policy.mjs` 支持全部 6 个平台 key（`win32|darwin|linux` × `x64|arm64`），
    `@img/sharp-*` 只保留目标平台的 `sharp-<os>-<arch>`（Linux 使用 glibc `sharp-linux-<arch>`）与
    对应的 `sharp-libvips-<os>-<arch>`；
  - native 文件判定补充 `.so` / `.so.<version>`（Linux 必需），与 `.node/.dll/.dylib/.exe/.wasm`
    一样必须走 `asarUnpack`。

## 4. 脚本入口

### 4.1 `bundle.mjs`

`packages/desktop/scripts/bundle.mjs` 扩展 `--os`：

```bash
pnpm bundle:desktop -- --os win --arch x64
pnpm bundle:desktop -- --os mac --arch arm64
pnpm bundle:desktop -- --os linux --arch x64
pnpm bundle:desktop -- --os linux --arch x64 --dry-run
```

- `osAliasMap` 接受 `mac|macos|darwin|osx`、`linux`、`win|windows|win32`；builder flag 映射为
  `--mac` / `--linux` / `--win`，架构映射保持 `--x64` / `--arm64`。
- 真实构建顺序不变：`prepare:runtime-assets`（含 `prepare:agent-bundle` 与 `prepare:native-search`）
  → `pnpm build`（生产构建）→ `runPlatformPackagePreflight()` → electron-builder →
  Windows 才执行 Inno Setup → `verifyPackagedRuntimeDependencies()` → 产物体积审计。
- `verifyPackagedRuntimeDependencies()` 按目标平台定位 app.asar：
  - Windows：`dist/win-unpacked/resources/app.asar` 或 `dist/win-arm64-unpacked/resources/app.asar`；
  - macOS：`dist/mac/ZCode.app/Contents/Resources/app.asar`（arm64：`dist/mac-arm64/...`，`.app`
    目录按后缀查找，避免硬编码产品名）；
  - Linux：`dist/linux-unpacked/resources/app.asar` / `dist/linux-arm64-unpacked/resources/app.asar`。
  运行时闭包与 native 违规校验使用目标平台 key（`darwin-*` / `linux-*` / `win32-*`），不再写死 `win32`。
- `dir` 目标的体积审计使用 `resources/app.asar`（文件）作为审计路径，避免对目录调用 `stat().size`
  得出误报；安装包格式（`.exe/.dmg/.AppImage/.deb`）仍按原逻辑审计。
- `--dry-run` 对 mac/linux 只打印 electron-builder 命令与预期解包目录，不执行构建、不触发下载。

### 4.2 `desktop/package.json`

新增 `preflight:platform` 脚本：`node scripts/platform-package-preflight.mjs`，可独立检查当前目标
平台（或 `--os/--arch` 指定目标）缺哪些打包资产，不启动 electron-builder。

## 5. 平台前置校验（fail fast）

`packages/desktop/scripts/platform-package-assets.mjs` 的 `runPlatformPackagePreflight` 由两处调用：

1. `bundle.mjs` 在 `prepare` + `build` 之后、electron-builder 之前；
2. `electron-builder.config.js` 的 `beforePack`（直接执行 `electron-builder` 时也能拦住）。

校验内容（仅非 Windows 目标）：

| 检查 | 目标 | 失败提示 |
| --- | --- | --- |
| 宿主匹配 | macOS 需 `darwin`，Linux 需 `linux` | 明确当前 `process.platform` 与目标平台 |
| 生产构建产物 | `out/main/bootstrap.js`、`out/renderer/index.html` | 提示先 `pnpm build` |
| Agent 运行时 | `bundled-agents/<key>/glm/zcode.cjs` + `.node-bundle-meta.json` | 提示 `pnpm prepare:runtime-assets` |
| 内置搜索工具 | `resolveNativeSearchReleasePlan` 目标平台启用；`bundled-tools/<key>/{ripgrep,bfs,ugrep}/<binary>` 存在 | 提示 `pnpm prepare:native-search` |
| node-pty prebuild | macOS 读 `node-pty/prebuilds/<key>/pty.node`；Linux 解析 `@lydell/node-pty-<key>` 的 prebuild | 指出缺失包/路径 |
| keyring 平台包 | `@napi-rs/keyring-<os>-<arch>[-gnu|-msvc]` 可解析 | 指出缺失平台包 |
| 图标 | `build/icon.png` 存在且非空 | 指出缺失资源 |
| koffi（若 CUA 插件已暂存） | `bundled-agents/<key>/glm/packages/zcode-cua-plugin/node_modules/koffi/build/koffi/<os>_<arch>/koffi.node` | 指出插件与路径 |
| sharp（若真实 Computer Use producer 要求） | 复用 `verifyStagedSharp` 校验两个插件目录下的 staged sharp 运行时 | 指出缺失包与插件目录 |

所有缺失项一次性聚合抛出：

```
[platform-preflight] 目标平台 <key> 缺少打包前置资产:
- ...
修复：运行 pnpm prepare:runtime-assets 与 pnpm build 后重试，或确认目标平台依赖已安装。
```

## 6. 平台差异与验收

- **macOS**：`Info.plist` 的 `zcode` scheme 与附件文件关联复用顶层配置；`afterPack` 校验；
  未签名 `.app` 直接位于 `dist/mac(-arm64)/`；不生成签名/公证产物。
- **Linux**：图标复用 `build/icon.png`；可执行文件名复用产品身份；`afterPack` 生成
  `<executableName>.desktop` 与 `<executableName>.png`，校验主可执行文件可执行位；node-pty prebuild
  在 `beforePack` 由既有逻辑从 `@lydell/node-pty-<key>` 恢复。
- **native 模块**：node-pty、keyring、sharp、koffi 按目标平台准备；asar 闭包、asarUnpack 覆盖、
  native 资源边界校验继续在 `beforePack` / `afterPack` / bundle 后执行，跨平台变体 fail-closed。
- **未签名产物**：macOS 配置显式关闭签名/公证；不出现任何证书环境变量硬编码或落盘要求。

## 7. CI / 工作流入口

- 新增手动工作流 `.github/workflows/desktop-package-unix.yml`（仅 `workflow_dispatch`）：
  - 输入 `os`（`macos` / `linux`）与 `arch`（`x64` / `arm64`）；
  - runner 映射：macOS arm64 → `macos-15`、macOS x64 → `macos-15-intel`、Linux x64 → `ubuntu-22.04`、
    Linux arm64 → `ubuntu-24.04-arm`（runner 标签需在真实 CI 验证）；
  - 执行 `pnpm bundle:desktop -- --os <os> --arch <arch>`，校验预期解包目录存在后上传 workflow artifact
    （保留 3 天，不发布 Release、不注入签名凭据、不产出更新清单）；
  - 与 Windows 正式发布工作流 `desktop-release.yml` 分离；`docs/desktop-ci-cd.md` 中「唯一打包工作流」
    的描述需在后续同步更新。
- 本地无法执行 macOS/Linux 构建时的空缺项：
  - electron-builder 下载 macOS/Linux 版 Electron 运行时与（未来 dmg/AppImage/deb 时的）builder 辅助工具；
  - 真实平台上的 `Info.plist` / `.desktop` / 可执行位 / 启动验证；
  - 签名、公证、自动更新与双通道发布（本切片明确不做）。
  这些空缺由 `--dry-run`、静态 preflight 与上述手动工作流覆盖，不把本地静态检查写成真实打包验证。

## 8. 验收与回归

- 静态：`node scripts/verify-local.mjs`、`node scripts/check-doc-scripts.mjs`
  （本文件引用的 `pnpm bundle:desktop` 必须存在）。
- 定向工程测试（CI 执行）：`desktop-native-package-policy.test.ts` 的平台策略与 native 校验、
  `electronBuilderLanguages.test.ts`、`node-pty-package-assets.test.ts` 需与扩展后的平台 key 对齐。
- 真实打包验证仅在对应 macOS/Linux 宿主的显式工作流或本地机器执行；Windows 打包行为保持不变
  （`desktop-release.yml` 不变）。
