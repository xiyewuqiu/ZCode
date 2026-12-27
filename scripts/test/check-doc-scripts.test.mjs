import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  analyzeDocument,
  BARE_SCRIPT_PREFIXES,
  collectScriptNames,
  collectTombstonedScriptNames,
  CURRENT_DOCS,
  EXCLUDED_PREFIXES,
  EXTRA_FILES,
  extractCommandSegments,
  extractInlineCode,
  isBareScriptName,
  parsePnpmScriptName,
  RETIRED_SCRIPTS,
} from "../check-doc-scripts.mjs";

const root = resolve(import.meta.dirname, "../..");
const scripts = new Set(["typecheck", "lint", "verify:ci", "test:engineering:affected", "build", "dev"]);

test("代码块与行内代码里的命令都能提取出来", () => {
  const markdown = ["说明文字", "```sh", "pnpm typecheck", "```", "", "行内 `pnpm lint` 也算。"].join(
    "\n",
  );
  const segments = extractCommandSegments(markdown);
  assert.ok(segments.some((segment) => segment.includes("pnpm typecheck")));
  assert.ok(segments.some((segment) => segment.includes("pnpm lint")));
});

test("散文里的英文句子不算命令", () => {
  // 修复原因：首版扫全文，把 "pnpm scripts"、"in pnpm if you are using" 当成
  // 脚本引用，产生大量误报，真问题被噪声埋掉。
  const prose = [
    "不改变现有 pnpm scripts 的真实执行逻辑。",
    "Use Yarn or pnpm if you are using the hoisted linker.",
    "The repo has a pnpm dependency on nothing extra.",
  ].join("\n");
  assert.deepEqual(analyzeDocument(prose, scripts).missing, []);
});

test("pnpm 子命令与可直接执行的 bin 不算脚本", () => {
  const markdown = [
    "```sh",
    "pnpm install",
    "pnpm exec tsc -b",
    "pnpm vitest run packages/services/test/x.test.ts",
    "pnpm dlx something",
    "```",
  ].join("\n");
  assert.deepEqual(analyzeDocument(markdown, scripts).missing, []);
});

test("pnpm 选项不会吞掉后面的真实脚本名", () => {
  assert.equal(parsePnpmScriptName("--filter @zcode/cli... build"), "build");
  assert.equal(parsePnpmScriptName("--dir apps/zcode-cli exec tsx script.ts"), "exec");
  assert.equal(parsePnpmScriptName("--filter=@zcode/cli run dev --help"), "dev");

  const result = analyzeDocument(
    [
      "`pnpm --filter @zcode/cli... build`",
      "`pnpm --filter @zcode/cli totally-made-up`",
      "`pnpm lint && pnpm another-made-up`",
    ].join("\n"),
    scripts,
  );
  assert.deepEqual(result.missing.sort(), ["another-made-up", "totally-made-up"]);
});

test("根 README 纳入文档脚本扫描范围", () => {
  assert.ok(EXTRA_FILES.includes("README.md"));
  assert.ok(EXTRA_FILES.includes("README.en.md"));
});

test("权限规则模式与占位符不算脚本", () => {
  const markdown = [
    "| BPR01 | 规则为 `pnpm run lint:*`，UI 显示 `pnpm run lint …` |",
    "| BPR02 | `pnpm run <script>` scope 展示 |",
    "| BPR03 | 执行 `pnpm run lint` |",
  ].join("\n");
  // lint 是现有脚本，不报；lint:* 与 <script> 是模式，也不报。
  assert.deepEqual(analyzeDocument(markdown, scripts).missing, []);
});

test("退役脚本与未知脚本分开归类", () => {
  const markdown = "```sh\npnpm test:unit:affected\npnpm totally-made-up\n```";
  const result = analyzeDocument(markdown, scripts);
  // 修复原因：退役脚本出现在验证记录里是历史证据，不能强迫改；
  // 但完全没登记的名字一定是写错了，必须报出来。
  assert.deepEqual(result.retired, ["test:unit:affected"]);
  assert.deepEqual(result.missing, ["totally-made-up"]);
});

test("退役脚本的不同参数共用可解析的脚本名及替代说明", () => {
  const markdown = "`pnpm test:unit:affected --files-manifest changed.txt`";
  const { retired } = analyzeDocument(markdown, scripts);
  assert.deepEqual(retired, ["test:unit:affected"]);
  const replacement = RETIRED_SCRIPTS.get(retired[0]);
  assert.match(replacement, /test:engineering:affected --scope push/u);
  assert.match(replacement, /test:engineering:affected --files /u);
});

test("桌面埋点字段审计已退役，普通 E2E 不是归并工具的替代入口", async () => {
  const script = "e2e:telemetry:fields";
  const names = await collectScriptNames();
  assert.equal(names.has(script), false);
  // 以原桌面包为工作目录，验证带参数的历史命令，不依赖检查器解析 --filter。
  const result = analyzeDocument(`\`pnpm run ${script} --capture capture.json --no-sync\``, names);
  assert.deepEqual(result.retired, [script]);
  assert.deepEqual(result.missing, []);
  assert.match(RETIRED_SCRIPTS.get(script), /@zcode\/desktop.*无替代入口/u);
});

test("每个退役脚本都写清现行替代入口", () => {
  for (const [script, replacement] of RETIRED_SCRIPTS) {
    // 修复原因（2026-12-27）：命令提取器只查脚本名，含空格和参数的登记键永远不会命中。
    assert.deepEqual(analyzeDocument(`\`pnpm ${script}\``, new Set()).retired, [script]);
    assert.ok(
      replacement && replacement.length > 8,
      `${script} 缺少替代入口说明——agent 不知道该跑什么`,
    );
  }
});

test("排除清单每一项都写明理由", () => {
  // 用目录通配把检查掏空是最容易发生的退化，这里要求保持最小范围。
  assert.deepEqual(EXCLUDED_PREFIXES, [
    "docs/plans/",
    "docs/v4-refactor/",
    "docs/superpowers/",
    "docs/working-memory/",
    "docs/issues/",
    "docs/knip/",
    "docs/electron/",
    ".agents/skills/react-best-practices/",
    "apps/zcode-cli/.agents/skills/vercel-react-best-practices/",
    "apps/zcode-cli/packages/design-plugin/skills/design/design-resources/",
  ]);
  for (const prefix of EXCLUDED_PREFIXES) {
    assert.ok(prefix.endsWith("/"), `${prefix} 必须是目录前缀，不能误伤同名文件`);
  }
});

test("声明为当前有效的文档确实存在", async () => {
  for (const doc of CURRENT_DOCS) {
    await assert.doesNotReject(readFile(join(root, doc), "utf8"), `${doc} 不存在`);
  }
});

test("仓库现行脚本清单包含验证入口", async () => {
  const names = await collectScriptNames();
  // test:ci 只在 apps/zcode-cli 声明，确保 apps/* 通配确实包含 CLI 根包。
  for (const required of ["verify:pre-push", "verify:ci", "typecheck", "lint", "test:cli", "test:ci"])
    assert.ok(names.has(required), `缺少脚本 ${required}`);
});

test("真实仓库：声明为当前有效的文档不引用退役脚本", async () => {
  // 这是本检查器的核心断言：CURRENT_DOCS 是 agent 的行为依据，
  // 里面写着已删除的脚本就等于给出错误前提。
  const names = await collectScriptNames();
  const failures = [];
  for (const doc of CURRENT_DOCS) {
    const text = await readFile(join(root, doc), "utf8");
    const tombstoned = collectTombstonedScriptNames(text);
    const { retired, bareRetired } = analyzeDocument(text, names);
    for (const script of [...retired, ...bareRetired])
      if (!tombstoned.has(script)) failures.push(`${doc}: ${script} → ${RETIRED_SCRIPTS.get(script)}`);
  }
  assert.deepEqual(failures, []);
});

// ---- 2026-12-21：裸反引号盲区回归 ----
// 修复原因：原实现只识别 `pnpm <name>` 前缀。docs/testing/unit-test-quality.md 里
// 直接写 `test:auto-update-source-security`、`test:project-token-retry-after`
// 这类裸名字，检查器全部漏过，于是"全部可解析"是一句假话。

test("不带 pnpm 前缀的裸脚本名同样要被发现", () => {
  const markdown = "如 `test:trace-retention`、`build:legacy-helper`。";
  // 裸名走独立通道，不能混进 pnpm 命令的缺失清单。
  const result = analyzeDocument(markdown, scripts);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.bareMissing.sort(), ["build:legacy-helper", "test:trace-retention"]);
});

test("裸引已登记退役脚本单独归类，不混进 missing", () => {
  const markdown = "如 `test:auto-update-source-security`、`test:project-token-retry-after`。";
  const result = analyzeDocument(markdown, scripts);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.retired, []);
  assert.deepEqual(result.bareMissing, []);
  assert.deepEqual(result.bareRetired.sort(), [
    "test:auto-update-source-security",
    "test:project-token-retry-after",
  ]);
});

test("存在但没写 pnpm 前缀的脚本不报", () => {
  const markdown = "验证入口是 `test:engineering:affected`，也常写 `typecheck`。";
  const result = analyzeDocument(markdown, scripts);
  assert.deepEqual(result.bareMissing, []);
});

test("裸名排除规则：file:line、URL、账号、任意 foo:bar 都不触发", () => {
  // 这些是误报的主要来源；白名单前缀 + 至少两段 + 段内只允许 [a-z0-9-] 才挡得住。
  const markdown = [
    "见 `docs/a.md:25` 与 `scripts/x.mjs:205`。",
    "地址是 `https://example.com` 或 `http://host:8080/path`。",
    "凭据形如 `user:pass`，环境变量 `PATH:value`。",
    "普通标识 `foo:bar`、`Note:thing`、`中文:词条`。",
    "时间 `2026-12-21 10:30`、范围 `1:2`。",
  ].join("\n");
  assert.deepEqual(analyzeDocument(markdown, scripts).bareMissing, []);
});

test("裸名必须落在命名空间白名单前缀内", () => {
  assert.ok(isBareScriptName("test:e2e"));
  assert.ok(isBareScriptName("build:desktop:app"));
  assert.ok(isBareScriptName("release:approve"));
  // 单段没有命名空间，不算脚本引用。
  assert.ok(!isBareScriptName("typecheck"));
  // 前缀不在白名单的普通文本。
  assert.ok(!isBareScriptName("docs/readme:42"));
  assert.ok(!isBareScriptName("TODO:fix"));
  // 大写段不是脚本名。
  assert.ok(!isBareScriptName("test:Foo"));
  for (const prefix of BARE_SCRIPT_PREFIXES) assert.ok(isBareScriptName(`${prefix}:x`));
});

test("围栏代码块里的 YAML/JSON 键名不算裸脚本引用", () => {
  // 裸名只扫行内代码。YAML 里 `test:`、`build:` 是键，不是命令。
  const markdown = ["```yaml", "test:", "  script: node x.mjs", "build:", "  stage: build", "```"].join("\n");
  assert.deepEqual(analyzeDocument(markdown, scripts).bareMissing, []);
  assert.deepEqual(extractInlineCode(markdown), []);
});

test("墓碑段落里的脚本名是历史说明，不算违规", () => {
  // 一份当前文档必须能老实写"某脚本已删除"，否则作者只能把真相反着写。
  const markdown = [
    "## 已删除入口",
    "",
    "- ⛔ 已删除：`test:auto-update-source-security` 随 54939391 移除。",
    "- ⛔ 已删除：`test:project-token-retry-after` 随 e34422e4 移除。",
    "",
    "下面这条不在墓碑里，必须照常报：`test:still-missing`。",
  ].join("\n");
  const tombstoned = collectTombstonedScriptNames(markdown);
  assert.ok(tombstoned.has("test:auto-update-source-security"));
  assert.ok(tombstoned.has("test:project-token-retry-after"));
  assert.ok(!tombstoned.has("test:still-missing"));
});

test("墓碑标记不外溢到下一个列表项", () => {
  // 标记只覆盖同一条列表项；否则一条 "已删除" 就能把后面整节豁免掉。
  const markdown = [
    "- ⛔ 已删除：`test:old`",
    "- 现行入口：`test:new-missing`",
  ].join("\n");
  const tombstoned = collectTombstonedScriptNames(markdown);
  assert.ok(tombstoned.has("test:old"));
  assert.ok(!tombstoned.has("test:new-missing"));
});

test("真实仓库：当前文档不裸引不存在的脚本", async () => {
  const names = await collectScriptNames();
  const failures = [];
  for (const doc of CURRENT_DOCS) {
    const text = await readFile(join(root, doc), "utf8");
    const tombstoned = collectTombstonedScriptNames(text);
    for (const script of analyzeDocument(text, names).bareMissing)
      if (!tombstoned.has(script)) failures.push(`${doc}: ${script}`);
  }
  assert.deepEqual(failures, []);
});
