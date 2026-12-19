import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  analyzeDocument,
  collectScriptNames,
  CURRENT_DOCS,
  EXCLUDED_PREFIXES,
  extractCommandSegments,
  findMissingScripts,
  RETIRED_SCRIPTS,
} from "../check-doc-scripts.mjs";

const root = resolve(import.meta.dirname, "../..");
const scripts = new Set(["typecheck", "lint", "verify:ci", "test:engineering:affected"]);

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
  assert.deepEqual(findMissingScripts(prose, scripts), []);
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
  assert.deepEqual(findMissingScripts(markdown, scripts), []);
});

test("权限规则模式与占位符不算脚本", () => {
  const markdown = [
    "| BPR01 | 规则为 `pnpm run lint:*`，UI 显示 `pnpm run lint …` |",
    "| BPR02 | `pnpm run <script>` scope 展示 |",
    "| BPR03 | 执行 `pnpm run lint` |",
  ].join("\n");
  // lint 是现有脚本，不报；lint:* 与 <script> 是模式，也不报。
  assert.deepEqual(findMissingScripts(markdown, scripts), []);
});

test("退役脚本与未知脚本分开归类", () => {
  const markdown = "```sh\npnpm test:unit:affected\npnpm totally-made-up\n```";
  const result = analyzeDocument(markdown, scripts);
  // 修复原因：退役脚本出现在验证记录里是历史证据，不能强迫改；
  // 但完全没登记的名字一定是写错了，必须报出来。
  assert.deepEqual(result.retired, ["test:unit:affected"]);
  assert.deepEqual(result.missing, ["totally-made-up"]);
});

test("每个退役脚本都写清现行替代入口", () => {
  for (const [script, replacement] of RETIRED_SCRIPTS) {
    assert.ok(script.length > 0, "退役脚本名为空");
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
  for (const required of ["verify:pre-push", "verify:ci", "typecheck", "lint", "test:cli"])
    assert.ok(names.has(required), `缺少脚本 ${required}`);
});

test("真实仓库：声明为当前有效的文档不引用退役脚本", async () => {
  // 这是本检查器的核心断言：CURRENT_DOCS 是 agent 的行为依据，
  // 里面写着已删除的脚本就等于给出错误前提。
  const names = await collectScriptNames();
  const failures = [];
  for (const doc of CURRENT_DOCS) {
    const text = await readFile(join(root, doc), "utf8");
    const { retired } = analyzeDocument(text, names);
    for (const script of retired)
      failures.push(`${doc}: ${script} → ${RETIRED_SCRIPTS.get(script)}`);
  }
  assert.deepEqual(failures, []);
});
