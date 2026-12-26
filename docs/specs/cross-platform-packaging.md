# 跨平台桌面产物：macOS / Linux 打包、条件签名与平台更新元数据

状态：部分实现（2026-12-26 后续切片）。本文在 `docs/specs/desktop-agent-evolution.md` §7「跨平台产物」
下推进最小正确切片：electron-builder 扩展 macOS dmg/zip 与 Linux AppImage/deb、条件签名/公证、
平台更新元数据生成、工具前置校验与手动 CI 入口。真实 macOS/Linux 宿主打包与签名/公证验收
仍需在对应平台执行；自动更新客户端与发布服务**未接线**，不伪造完成。

## 1. 范围与不变量

| 平台 | 目标 | 产物 | 签名 / 公证 |
| --- | --- | --- | --- |
| Windows | 保持现状 | `win-unpacked` + Inno Setup `.exe`（`build:inno-installer`） | 仍由 `ZCODE_ENABLE_WINDOWS_SIGN=1` 控制 |
| macOS | `dmg` + `zip`（默认，可选 `dir`） | `ZCode-<version>-mac-<arch>.dmg` / `.zip`，解包目录 `dist/mac(-arm64)/ZCode.app` | 仅环境变量凭据显式齐全时签名/公证；缺省产未签名产物 |
| Linux | `AppImage` + `deb`（默认，可选 `dir`） | `ZCode-<version>-linux-<arch>.AppImage` / `.deb`，解包目录 `dist/linux(-arm64)-unpacked/` | 无签名（明确不做 GPG / 仓库签名） |

不变量：

- **Windows 流程不变**：`electron-builder.config.js` 的 `win` 段、Inno Setup、Windows helper 签名/校验、
  Windows 专属 `extraResources` 保持原行为；Windows 目标不解析格式，不写入平台更新元数据。
- **单一打包流程**：macOS / Linux 只通过现有 `packages/desktop/scripts/bundle.mjs` 入口，
  复用 `prepare:runtime-assets` → 生产构建 → 平台前置校验 → `electron-builder` → `afterPack` 校验 →
  运行时依赖校验。不新增第二套打包脚本或第二套资产暂存逻辑。
- **复用现有所有者**：
  - `getTargetPlatform()` / `resolveTargetPlatform()`（`packages/desktop/scripts/target-platform.mjs`）
    是目标平台/架构的唯一解析入口；
  - `platform-package-formats.mjs` 是平台产物格式、默认值与预期产物文件名的唯一来源；
  - `platform-signing.mjs` 是签名/公证开关与状态文案的唯一来源；
  - `platform-update-metadata.mjs` 是 `latest-mac.yml` / `latest-linux.yml` 的唯一生成入口；
  - `desktop-runtime-manifest.mjs` 负责运行时 node_modules 白名单闭包与 `asarUnpack` 覆盖校验；
  - `electron-builder.config.js` 的 `afterPack` 负责 app.asar 定稿、运行时闭包、native 边界与
    node-pty / sharp / koffi 校验；
  - `desktop-native-package-policy.mjs` 负责按目标平台 key 裁剪并 fail-closed 拒绝跨平台 native；
  - `node-pty-package-assets.mjs` 负责 Linux 从 `@lydell/node-pty-*` 恢复 prebuild；
  - `attachment-file-associations.mjs` 与顶层 `protocols` / `fileAssociations` 继续作为 macOS
    Info.plist 的 OAuth scheme 与文件关联的唯一来源。
- **签名凭据只来自环境变量**：不读取、不输出、不落盘、不硬编码任何凭据或证书值；状态日志只打印
  变量名与 enabled/disabled。缺凭据时显式产未签名产物并打印清晰状态；凭据半配置时 preflight fail fast。
- **fail fast**：缺少目标平台运行时资产、helper 或所选格式所需工具/资产时，在调用 electron-builder
  之前抛出聚合错误，列出缺失路径、格式与修复入口；不静默生成坏包。
- **不新增在线下载的大体积依赖**：不新增 npm/工具依赖；AppImage/deb/zip 的 builder 辅助工具沿用
  electron-builder 自身下载/缓存机制（见 §5）。本地无法执行的平台构建如实列为空缺，不冒充验证。

## 2. 目标、格式与宿主约束

- 目标 key 沿用 `target-platform.mjs`：`darwin-x64`、`darwin-arm64`、`linux-x64`、`linux-arm64`；
  `ZCODE_TARGET_OS` 接受 `mac|macos|darwin|osx`、`linux`、`win|win32`。
- 产物格式由 `--formats` / `ZCODE_PACKAGE_FORMATS` 指定，未指定时：
  - macOS 默认 `dmg,zip`；允许 `dmg|zip|dir`（`unpacked` 视为 `dir`）；
  - Linux 默认 `AppImage,deb`；允许 `AppImage|deb|dir`；
  - 格式名大小写不敏感；未知格式或平台不支持的格式在参数解析阶段直接失败。
- macOS 产物只能在 macOS 宿主构建（electron-builder 的 mac 打包/签名工具链依赖 macOS）；
  Linux 产物只能在 Linux 宿主构建。宿主不匹配时 preflight 直接失败并说明原因，
  不尝试伪跨平台构建。
- 缺少 AppImage/deb 所需工具或环境不合适时，可显式改用 `--formats dir` 降级为未签名解包目录；
  默认格式不会自动静默降级。

## 3. electron-builder 配置

`packages/desktop/electron-builder.config.js`：

- 顶层 `appId`、`productName`、`extraMetadata`、`electronLanguages`、`electronDownload`、
  `files`、`asarUnpack`、`beforeBuild` / `beforePack` / `afterExtract` / `afterPack` / `afterSign`、
  `extraResources`、`protocols`、`fileAssociations` 保持共享。
- `win` 段保持原样（`target: ["dir"]`、`artifactName`、`signExts`、可选 vsigntool）。
- `mac` 段：
  - `target` 来自所选格式（默认 `["dmg", "zip"]`；`--formats dir` 时为 `["dir"]`）；
  - `artifactName` 使用 `buildDesktopArtifactName("mac")`；
  - 签名仅在 `CSC_LINK` 与 `CSC_KEY_PASSWORD` 同时存在时启用（不设置 `identity: null`）；
    否则 `identity: null`；
  - `hardenedRuntime` 跟随签名开关（未签名时 `false`，签名时 `true`）；
  - `notarize` 仅在签名开启且 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`
    齐全时为 `true`，否则 `false`；
  - `gatekeeperAssess: false`；`icon: "build/icon.png"`（1024×1024）；
  - `category: "public.app-category.developer-tools"`。
- `linux` 段：
  - `target` 来自所选格式（默认 `["AppImage", "deb"]`；`--formats dir` 时为 `["dir"]`）；
  - `artifactName` 使用 `buildDesktopArtifactName("linux")`；
  - `executableName` 复用 `desktopProductIdentity.linuxExecutableName`（`zcode` / `zcode-preview`）；
  - `icon: "build/icon.png"`；
  - `category`、`synopsis`、`description`、`desktop: { entry: { Name, Comment, Categories, StartupWMClass } }`
    由 `platform-package-assets.mjs` 的同一份元数据生成，避免配置与生成的 desktop entry 漂移；
  - `extraMetadata` 已包含 `homepage` / `author.email`，满足 `deb`（fpm）元数据要求。
- `afterPack`（仅目标平台分支生效，不影响 Windows）：
  - macOS：断言 `Info.plist` 包含 `CFBundleURLTypes` + `zcode` scheme，且附件关联扩展名存在；
    断言 node-pty `spawn-helper` 已解包且（macOS 宿主）可执行；
  - Linux：断言解包目录存在主可执行文件与 `resources/icon.png`；在 Linux 宿主断言主可执行文件
    带可执行位（只补 `0o111`，不覆盖 setuid/setgid）；在 `appOutDir` 写入 `<executableName>.desktop`
    并复制 `resources/icon.png` 为 `<executableName>.png`。
- 共享的 `asarUnpack` / native 校验扩展：`desktop-native-package-policy.mjs` 支持全部 6 个平台 key，
  `@img/sharp-*` 只保留目标平台变体；native 文件判定包含 `.so` / `.so.<version>`。

## 4. 脚本入口与平台更新元数据

### 4.1 `bundle.mjs`

`packages/desktop/scripts/bundle.mjs` 扩展 `--os` 与 `--formats`：

```bash
pnpm bundle:desktop -- --os win --arch x64
pnpm bundle:desktop -- --os mac --arch arm64
pnpm bundle:desktop -- --os mac --arch arm64 --formats dmg,zip
pnpm bundle:desktop -- --os mac --arch arm64 --formats dir
pnpm bundle:desktop -- --os linux --arch x64
pnpm bundle:desktop -- --os linux --arch x64 --formats AppImage,deb
pnpm bundle:desktop -- --os linux --arch x64 --formats dir
pnpm bundle:desktop -- --os linux --arch x64 --formats AppImage,deb --dry-run
```

- `osAliasMap` 接受 `mac|macos|darwin|osx`、`linux`、`win|windows|win32`；builder flag 映射为
  `--mac` / `--linux` / `--win`，架构映射保持 `--x64` / `--arm64`。
- 所选格式通过 `ZCODE_PACKAGE_FORMATS` 传给 electron-builder 配置与 preflight，保证
  config、beforePack preflight 与最终产物校验使用同一份格式列表。
- 真实构建顺序不变：`prepare:runtime-assets`（含 `prepare:agent-bundle` 与 `prepare:native-search`）
  → `pnpm build`（生产构建）→ `runPlatformPackagePreflight()` → electron-builder →
  Windows 才执行 Inno Setup → 校验所选安装包文件存在 → 生成平台更新元数据 →
  `verifyPackagedRuntimeDependencies()` → 产物体积审计。
- `verifyPackagedRuntimeDependencies()` 按目标平台定位 app.asar：
  - Windows：`dist/win-unpacked/resources/app.asar` 或 `dist/win-arm64-unpacked/resources/app.asar`；
  - macOS：`dist/mac/ZCode.app/Contents/Resources/app.asar`（arm64：`dist/mac-arm64/...`，`.app`
    目录按后缀查找，避免硬编码产品名）；
  - Linux：`dist/linux-unpacked/resources/app.asar` / `dist/linux-arm64-unpacked/resources/app.asar`。
  运行时闭包与 native 违规校验使用目标平台 key（`darwin-*` / `linux-*` / `win32-*`）。
- 体积审计：有安装包格式（`dmg`/`zip`/`AppImage`/`deb`）时审计首个匹配安装包；
  仅 `dir` 格式时回退审计 `resources/app.asar`，避免对目录调用 `stat().size` 得出误报。
- `--dry-run` 对 mac/linux 只打印目标格式、签名状态、electron-builder 命令与预期解包目录，
  不执行构建、不触发下载。

### 4.2 平台更新元数据（不伪造自动更新服务）

`platform-update-metadata.mjs` 在 mac/linux 产物校验通过后生成：

- macOS：`dist/latest-mac.yml`；Linux：`dist/latest-linux.yml`。
- 内容沿用仓库既有 `latest*.yml` 形状：`version`、`files[].url/sha512/size`、主 `path`/`sha512`、
  `releaseDate`；`sha512` 为产物文件的 base64 摘要，`size` 为字节数。
- 主产物优先级：macOS `zip` 优先于 `dmg`；Linux `AppImage` 优先于 `deb`；`files` 列出全部所选安装包。
- 仅 `dir` 格式时不生成元数据文件，打印 skip 原因，不输出空清单。
- **通道接线说明**：本仓库当前没有 `electron-updater` 依赖与自动更新客户端实现；本切片只生成
  可供后续 Release Candidate / 服务端 manifest 上传流程消费的本地基础元数据，
  不联网、不上传 Release、不修改 `app-update.yml`、不恢复旧 generic feed 自动更新。
  正式发布仍需平台侧基于不可变产物与审批日志生成最终清单并接入客户端（不在本切片范围）。
- Windows 更新/发布路径不变：不生成 `latest.yml` / blockmap / `app-update.yml`。

### 4.3 `desktop/package.json`

保留 `preflight:platform` 脚本：`node scripts/platform-package-preflight.mjs`，可独立检查当前目标
平台（或 `--os/--arch/--formats` 指定目标）缺哪些打包资产/工具，不启动 electron-builder。

## 5. 平台前置校验（fail fast）

`packages/desktop/scripts/platform-package-assets.mjs` 的 `runPlatformPackagePreflight` 由两处调用：

1. `bundle.mjs` 在 `prepare` + `build` 之后、electron-builder 之前；
2. `electron-builder.config.js` 的 `beforePack`（直接执行 `electron-builder` 时也能拦住）。

校验内容（仅非 Windows 目标）：

| 检查 | 目标 | 失败提示 |
| --- | --- | --- |
| 格式合法性 | 所选格式属于目标平台允许集合 | 指出不支持的格式与允许列表 |
| 签名/公证凭据 | 半配置凭据、无签名却配置公证 | 列出缺失环境变量名（不输出值） |
| 宿主匹配 | macOS 需 `darwin`，Linux 需 `linux` | 明确当前 `process.platform` 与目标平台 |
| 生产构建产物 | `out/main/bootstrap.js`、`out/renderer/index.html` | 提示先 `pnpm build` |
| Agent 运行时 | `bundled-agents/<key>/glm/zcode.cjs` + `.node-bundle-meta.json` | 提示 `pnpm prepare:runtime-assets` |
| 内置搜索工具 | `resolveNativeSearchReleasePlan` 目标平台启用；`bundled-tools/<key>/{ripgrep,bfs,ugrep}/<binary>` 存在 | 提示 `pnpm prepare:native-search` |
| node-pty prebuild | macOS 读 `node-pty/prebuilds/<key>/pty.node`；Linux 解析 `@lydell/node-pty-<key>` 的 prebuild | 指出缺失包/路径 |
| keyring 平台包 | `@napi-rs/keyring-<os>-<arch>[-gnu|-msvc]` 可解析 | 指出缺失平台包 |
| 图标 | `build/icon.png` 存在且非空 | 指出缺失资源 |
| koffi（若 CUA 插件已暂存） | `bundled-agents/<key>/glm/packages/zcode-cua-plugin/node_modules/koffi/build/koffi/<os>_<arch>/koffi.node` | 指出插件与路径 |
| sharp（若真实 Computer Use producer 要求） | 复用 `verifyStagedSharp` 校验两个插件目录下的 staged sharp 运行时 | 指出缺失包与插件目录 |
| macOS dmg 工具 | `dmg` 格式需 PATH 中存在 `hdiutil` | 指出缺失系统工具与宿主要求 |
| macOS zip 工具 | `zip` 格式需 PATH 中存在 `ditto` | 同上 |
| Linux AppImage 工具 | 默认由 electron-builder 下载 appimage 工具集；显式 `APPIMAGE_TOOLS_PATH` 时校验目录与 `mksquashfs` | 指出缺失路径/文件 |
| Linux deb 工具 | 默认由 electron-builder 下载 fpm；显式 `CUSTOM_FPM_PATH` 时校验文件存在；`USE_SYSTEM_FPM=true` 时校验 PATH 中 `fpm` | 指出缺失路径/命令 |

前置校验同时打印签名状态（只含状态与变量名，不含任何凭据值）：

- macOS 无签名凭据：`macOS 签名=disabled ... 公证=disabled，将产出未签名产物`；
- macOS 签名齐全：`签名=enabled`，公证齐全时才 `公证=enabled`；
- Linux：`Linux 产物签名=disabled（本切片未实现 GPG/仓库签名）`。

所有缺失项一次性聚合抛出：

```
[platform-preflight] 目标平台 <key> 缺少打包前置资产/工具 (formats=<...>):
- ...
修复：运行 pnpm prepare:runtime-assets 与 pnpm build 后重试，或确认目标平台依赖/工具已安装；可改用 --formats dir 产出解包目录。
```

## 6. 平台差异与验收

- **macOS（未签名）**：`Info.plist` 的 `zcode` scheme 与附件文件关联复用顶层配置；`afterPack` 校验；
  未签名 `.app` 位于 `dist/mac(-arm64)/`，并产出 `dmg` + `zip` 与 `latest-mac.yml`。
- **macOS（显式凭据）**：`CSC_LINK` + `CSC_KEY_PASSWORD` 启用签名；三项 Apple 公证凭据齐全时启用
  公证（`hardenedRuntime: true`、`notarize: true`）。凭据值不进入日志。
- **Linux**：图标复用 `build/icon.png`；可执行文件名复用产品身份；`afterPack` 生成
  `<executableName>.desktop` 与 `<executableName>.png`，校验主可执行文件可执行位；node-pty prebuild
  在 `beforePack` 由既有逻辑从 `@lydell/node-pty-<key>` 恢复；产出 AppImage/deb 与 `latest-linux.yml`，
  不进行任何签名。
- **native 模块**：node-pty、keyring、sharp、koffi 按目标平台准备；asar 闭包、asarUnpack 覆盖、
  native 资源边界校验继续在 `beforePack` / `afterPack` / bundle 后执行，跨平台变体 fail-closed。

## 7. CI / 工作流入口

- 手动工作流 `.github/workflows/desktop-package-unix.yml`（仅 `workflow_dispatch`）：
  - 输入 `os`（`macos` / `linux`）、`arch`（`x64` / `arm64`）、`formats`（留空 = 平台默认；
    支持逗号分隔或 `dir` 降级）；
  - runner 映射：macOS arm64 → `macos-15`、macOS x64 → `macos-15-intel`、Linux x64 → `ubuntu-22.04`、
    Linux arm64 → `ubuntu-24.04-arm`（runner 标签需在真实 CI 验证）；
  - 执行 `pnpm bundle:desktop -- --os <os> --arch <arch> [--formats <formats>]`，校验解包目录、
    所选格式安装包与对应 `latest-*.yml` 存在后上传 workflow artifact；
  - 固定 `CSC_IDENTITY_AUTO_DISCOVERY=false`，**不注入签名/公证凭据、不发布 Release**；
    保留 3 天，`contents: read`；
  - 与 Windows 正式发布工作流 `desktop-release.yml` 分离；`docs/desktop-ci-cd.md` 已同步说明两个
    手动工作流的边界。
- 本地无法执行 macOS/Linux 构建时的空缺项：
  - electron-builder 下载 macOS/Linux 版 Electron 运行时与 dmg/AppImage/deb 所需 builder 辅助工具
    （沿用现有缓存/镜像机制，不新增依赖）；
  - 真实平台上的 `Info.plist` / `.desktop` / 可执行位 / 启动验证，以及 dmg/zip/AppImage/deb 真实打包；
  - 真实 macOS 签名/公证（本切片只做条件接线与状态检查，本地 Windows 无法执行 `codesign` /
    `notarytool`）；
  - 自动更新客户端与服务端发布链路（本切片只生成本地 `latest-mac.yml` / `latest-linux.yml`）。
  这些空缺由 `--dry-run`、静态 preflight 与上述手动工作流覆盖，不把本地静态检查写成真实打包验证。

## 8. 验收与回归

- 静态：`node scripts/verify-local.mjs`、`node scripts/check-doc-scripts.mjs`
  （本文件引用的 `pnpm bundle:desktop` 必须存在）。
- `--dry-run`：mac/linux 默认格式与 `--formats dir` 输出目标格式、签名状态、builder 命令与预期解包目录。
- 定向工程测试（CI 执行）：`desktop-native-package-policy.test.ts` 的平台策略与 native 校验、
  `electronBuilderLanguages.test.ts`、`node-pty-package-assets.test.ts` 需与扩展后的平台 key 对齐。
- 真实打包验证仅在对应 macOS/Linux 宿主的显式工作流或本地机器执行；Windows 打包行为保持不变
  （`desktop-release.yml` 不变）。
