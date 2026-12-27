# 内置插件卸载后的 Catalog / Runtime 分离方案

> 状态：内置源保留、运行时过滤和按来源恢复已有实现（2026-12-27）。本文裁决卸载与恢复的所有权，§8 是验收场景，末尾仅保留历史验证。特定插件另有装配限制，见 [Visualize 技能加载](./visualize-cli-loading.md)。

## 1. Feature Summary / Impact Brief

| Field | Value |
| --- | --- |
| Developer intent | 内置 Document Skills 卸载后仍能打开详情并查看完整组件清单；行为与非内置 Marketplace 插件一致 |
| Capability | Plugin Marketplace detail、builtin uninstall/restore、official seed/cache |
| Change layer | `option-source`、`commit-effect`、`persistence`、`validation` |
| Primary seeds | `bundled-plugins.ts`、`plugins.ts`、`marketplace.ts`、`official-marketplace.ts`、`pluginStoreListing.ts`、Plugin Store detail UI |
| Out of scope | 新协议/schema、单项组件启停、Web/手机 remote、workspace-scope 安装、conversation E2E |

### 1.1 已修复的混淆与当前边界

旧流程把卸载标记同时用于过滤 bundled Catalog、删除只读源缓存和阻止 Runtime 发现。这样卸载虽然阻止了执行，却也让 `plugins/describe` 找不到组件。现行分工如下：

- Catalog/seed 保留随产品分发的 listing、组件源和只读描述能力。缺少可用源是资产问题，不是正常卸载态；不能靠自动恢复插件来修复详情。
- 卸载向用户 `plugins.suppressedBuiltins` **添加**对应 ID，清理该插件配置与数据；发现链及直接扫描者继续过滤，不能把 cache 命中当作安装或启用。
- 恢复才移除 suppression。`computer-use` 的可恢复性还受内部功能开关限制；真实 CDN 来源即使同名也保持 Marketplace 所有权。协议摘要与 UI 的 installed 展示须按同 ID 合并，不能用一个 available 行推断运行态。

以下矩阵以允许展示和恢复的插件为前提，不放宽来源、内部特性或启用条件，也不承诺跨进程配置写入已实现新的锁协议。

## 2. Product Contract

### 2.1 用户可见合同

卸载前后，内置插件与普通 Marketplace 插件保持同一产品语义：

| 状态 | `installed` | `runtimeLoaded` | Catalog/detail | 主操作 |
| --- | --- | --- | --- | --- |
| 已安装 | true | true（若 enabled） | 可查看完整组件和 metadata | 管理 / 卸载 |
| 已卸载内置 | false | false | Catalog、listing、组件详情仍可读 | Install（内部走 restore） |
| 普通未安装候选 | false | false | 从 Marketplace source describe | Install |
| 恢复后 | true | 按 enabled 生效 | 与安装前一致 | 管理 / 卸载 |

卸载后的详情读取必须是只读操作：不得清除 suppression、不得启用插件、不得创建 installed record、不得触发模型会话或 MCP runtime。

### 2.2 状态与归属

| 状态/事实 | 权威 owner | Mirror/cache | 读写边界 |
| --- | --- | --- | --- |
| 官方 Catalog entry/listing | bundled + CDN marketplace partitions 合并层 | `marketplace.json` | 只读详情/列表；刷新只更新 CDN 分片 |
| 内置源物化目录 | seed boundary（filesystem/SEA → official cache） | `cache/<official>/<name>/<version>` | 不代表 installed；可被 describe 读取 |
| 内置卸载态 | user config `plugins.suppressedBuiltins` | overview 的 `restorableBuiltins`、UI `restorable` | 唯一 Runtime 抑制真相源 |
| enabled/options | user plugin config | Agent/UI overview | 卸载时清理；不影响 Catalog |
| plugin data | `data/<plugin-id>` | 无 | 卸载时删除 |
| 普通 Marketplace 安装记录 | `installed_plugins.json` | UI installed summary | 只归属 cache/Marketplace 安装；内置 restore 不写入 |

## 3. Architecture Boundary

```text
                 ┌──────────────────────────────────────────────┐
                 │ Immutable bundled source                     │
                 │ packages/*-plugin (dev) / SEA assets (prod)  │
                 └──────────────────────┬───────────────────────┘
                                        │ seed boundary
                                        │ filesystem/SEA -> files+sha -> cache
                                        ▼
      ┌──────────────────────────── Catalog layer ────────────────────────────┐
      │ bundled-marketplace.json (all builtin entries)                         │
      │ cdn-marketplace.json       ── merge by official marketplace identity   │
      │ cache/<official>/<name>/<version> (immutable materialized source)      │
      └───────────────┬───────────────────────────────────┬───────────────────┘
                      │ read-only                         │ read + filter
                      ▼                                   ▼
              plugins/describe                       Runtime discovery
              overview/listing                 adapters / skills / commands / MCP
                      │                                   │
                      │                         suppressed id is excluded
                      │                                   │
                      ▼                                   ▼
              Detail UI                         Effective runtime capabilities

  uninstall builtin = add suppressedBuiltins + clear enabled/options + rm data
                      (never remove Catalog entry or immutable source cache)
  restore builtin   = remove suppressedBuiltins + reseed if cache is missing
  Install UI         = restorable ? restoreBuiltin : marketplace install
```

### 3.1 Seed boundary

- `resolveSeedSource` remains the only place that understands filesystem vs SEA.
- `prepareBundledOfficialPlugins` 负责保留官方源、物化缺失或过期的 cache，沿用已有 marker 和替换保护。`writeOfficialMarketplace` 不按 suppression 裁剪 bundled 分片。
- `resolveOfficialPluginRoots` 的兼容参数不改变 Catalog 归属。运行时与直接读取者仍要独立检查 suppression。

### 3.2 Runtime boundary

- `discoverNodePluginsSync` continues filtering official candidates by suppressed ID before producing `PluginLoadOutcome`.
- `skillsService` and `commandsService` direct cache scans continue applying the same suppression check.
- `plugin-facade`, browser runtime feature gates, and startup marks continue to use the filtered outcome.
- No new reader may treat cache presence as proof of installation or enablement.

### 3.3 Marketplace describe/install boundary

- `plugins/describe` for a suppressed builtin reads the preserved merged Catalog entry and materialized cache; it does not call restore or mutate config.
- `plugins/restoreBuiltin` remains the canonical builtin recovery operation.
- 官方条目已被 suppression 抑制且来源为 `filesystem` / `sea` 时，直接安装也走 `restoreBuiltinPluginCore`，不写普通 Marketplace 安装记录；实际 CDN 来源保持 Marketplace 安装语义。

## 4. UI Surface Matrix

| User scenario | UI entry | Shared implementation | Display/draft owner | Validation/gating | Commit action | Authority/persistence | Mode boundary | Must remain isolated from |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Browse public plugin | `PluginStorePage` list/card | `buildStoreItems`, `PluginStoreCard` | Plugin management store projection | Catalog entry exists; `restorable` controls primary action | `onOpenDetail` / `onInstall` | Agent `plugins/overview`, Catalog partitions | Desktop local and existing Web service abstraction; no new remote branch | Runtime enablement |
| View uninstalled builtin detail | `PluginStoreDetailView` | same detail + `plugins/describe` cache | `describeCache` keyed by stable plugin ID | Catalog/cache readable; no runtime `info` required | read-only `plugins/describe` | Agent Catalog + immutable cache | No session/clientMode change | `suppressedBuiltins`, enable/options, data |
| Uninstall builtin | detail/card/manage menu + confirm dialog | `usePluginUninstall`, management store | operation state in plugin management store | explicit confirmation; builtin is uninstallable | `plugins/uninstall` | user config + data cleanup; Catalog untouched | Desktop local lifecycle only | Marketplace source removal semantics |
| Restore builtin | Install button on restorable item | `handleInstall`, `restoreBuiltin` | operation state + refreshed overview | `item.restorable === true` | `plugins/restoreBuiltin` | suppression removed; seed self-heals missing cache | Desktop local lifecycle only | ordinary installed record |
| View installed detail | detail/manage | `ZCodePluginInfo` runtime projection | `item.info` | runtime info available | no mutation for read | discovery outcome | unchanged | catalog-only detail fallback |

## 5. Shared And Divergent Behavior

| Concern | Shared across surfaces | Deliberately different | Why it matters |
| --- | --- | --- | --- |
| Catalog/detail | All Marketplace entries use listing + `plugins/describe` | Builtin source is local immutable cache; Git/URL source may clone/download | User-visible detail contract stays identical without making adapter SEA-aware |
| Runtime | All effective capabilities come from filtered discovery | Builtin suppression uses config; ordinary plugin absence uses installed record/source state | Cache presence must never imply runtime presence |
| Install | UI always shows Install for `installed=false` | Builtin Install routes to restore; ordinary candidate routes to install | Prevents builtin being rewritten as marketplace-owned |
| Uninstall | UI confirmation and cleanup semantics | Builtin adds suppression, clears config/data and preserves source Catalog/cache; ordinary plugin removes its install cache/record | Aligns product behavior while respecting immutable App-bundled source |
| Failure | Describe failure is visible and retryable | Missing cache is a seed/storage fault, not a normal “uninstalled” state | Avoids deterministic Retry loops after valid uninstall |

## 6. 实现入口

| 职责 | 权威入口 | 需要同时核对 |
| --- | --- | --- |
| 源物化与目录合并 | [bundled-plugins](../../apps/zcode-cli/packages/bootstrap/src/app/bundled-plugins.ts)、[official-marketplace](../../apps/zcode-cli/packages/adapters/src/plugins/official-marketplace.ts) | filesystem / SEA、CDN 同名来源、缺件与重启 |
| 安装、卸载、恢复 | [plugins](../../apps/zcode-cli/packages/bootstrap/src/plugins.ts) | 用户配置、数据、suppression、installed record 归属以及直接读取者过滤 |
| 商店投影 | [pluginStoreListing](../../packages/ui/src/settings/pluginStoreListing.ts) | available/restorable 同 ID 合并、操作在途状态、详情只读 |
| 生命周期验收 | [案例目录](../plugin-management-lifecycle-case-catalog.md) | PLM-LC-006、014–016，覆盖范围按 §8 判断 |

## 7. Must-Preserve Invariants

| Invariant | Surfaces/modes | Proof needed |
| --- | --- | --- |
| Suppressed builtin never contributes Skill/Command/MCP/Hook | Agent discovery, Desktop direct scanners, session facade | cache exists + suppressed; runtime lists omit plugin |
| Catalog remains readable after uninstall | Public list, card, detail | describe returns components/metadata; no config diff |
| Describe is read-only | detail/retry | suppression/config/data/cache unchanged before/after |
| Builtin restore does not create ordinary installed record | Install button and direct protocol install | `installed_plugins.json` unchanged; suppression removed; runtime still respects enablement and feature gates |
| CDN same-name ownership remains source-based | official merged Catalog | CDN source uses Marketplace install; bundled source uses restore |
| Seed and uninstall do not oscillate cache | startup/list/overview + uninstall | no delete/recreate loop; cache marker remains valid |
| Desktop continuous and web-remote-replayable boundaries unchanged | all plugin settings surfaces | no session/task stream or remote delivery changes |
| Workspace identity contract unchanged | local/remote service calls | existing `workspaceIdentity?.trim() \|\| workspacePath` fallback remains |

## 8. Accepted Cases And Pruning

### 8.1 Accepted cases

| Case ID | Setup | Action | Assertions | Evidence layers | Status |
| --- | --- | --- | --- | --- | --- |
| `PLM-LC-014 builtin-uninstall-detail-parity` | Isolated HOME; builtin seeded and enabled with config/data | Open detail; uninstall; remain on detail; retry; restart; restore | After uninstall: `installed=false`, suppression present, runtime absent, Catalog/cache and full components still visible, no error banner; retry is read-only; restart preserves detail; Install restores runtime and leaves no ordinary installed record | UI + protocol + config/data/cache + fresh discovery | accepted / focused unit coverage |
| `PLM-LC-015 bundled-install-ownership` | Suppressed builtin and merged official entry; optional CDN same-name fixture | Invoke Install through UI and direct protocol paths | bundled source routes restore; CDN source routes Marketplace install; no stale suppression/duplicate ownership | protocol + installed record + runtime | accepted / focused unit coverage |
| `PLM-LC-016 seed-cache-runtime-separation` | Suppressed builtin with cache present/missing; dev filesystem and SEA fixture | Resolve/list/describe/skills/commands; remove cache and resolve again | Suppression always filters runtime; missing cache self-heals from seed; describe works before/after; no Catalog filtering | bootstrap + adapter + services tests | accepted / focused unit coverage |

### 8.2 Reuse / update existing case

`PLM-LC-006 builtin-suppress-restore` remains the lifecycle case, but its assertions change:

- remove “cache清理”和“重启不 reseed” assertions;
- require Catalog/cache preservation and detail readability;
- continue requiring config/data cleanup, suppression persistence, runtime absence, and clean restore.

### 8.3 Pruned combinations

| Dimension | Pruned values | Reason |
| --- | --- | --- |
| Client | Web standalone, mobile `/remote` | no new remote protocol or delivery behavior |
| Scope | workspace-scope plugin install | current UI contract is user-scope only |
| Component runtime | MCP + Skill closure; Command/Agent/Hook enumeration | existing lifecycle catalog covers representative runtime paths |
| Source | public network SEA and real CDN in formal CI | use deterministic local filesystem/SEA/HTTP fixtures; real CDN remains manual smoke |
| Locale/theme/viewport | existing pairwise UI contract | not a new presentation change |

## 9. Rollback / Failure Boundaries

- If Catalog/cache retention causes a runtime leak, rollback must first prove every reader still filters suppression; do not “fix” by hiding the detail UI.
- If a seed fails, retain the previous valid cache marker and expose a diagnostic; do not write a partial cache.
- If restore fails, suppression remains and the plugin stays absent from Runtime; Catalog detail remains readable when cache is valid.
- If ownership cannot be established, do not guess from the display name or create a duplicate installation record. Resolve the actual source before any mutation.

## 10. 历史验证（2026-08-21）

原施工步骤与交接清单已归入 §3、§6 和 §8。下面是当时的定向检查，不能替代当前 Verify、真实 CDN / SEA 或端到端验收；其中 App 业务单测已退役。
- Focused verification: Bootstrap `tests/plugins.test.ts` 33/33, Adapters `tests/plugins.test.ts` 74/74, UI listing/card tests 20/20; package typechecks pass; root `pnpm typecheck` and `pnpm lint` pass (lint reports existing warnings only).
