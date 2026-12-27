import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout } from "node:timers/promises";

import {
  changedFilesFromGit,
  checkArchitecture,
  loadPolicy,
  updateBaseline,
} from "../architecture/index.mjs";
import {
  discoverFiles,
  importDeclarationsOf,
  layerForFile,
  manifestRequires,
  moduleForFile,
  publicEntrypointMatches,
  resolveImport,
} from "../architecture/policy.mjs";
import { loadWorkspace } from "../architecture/resolver.mjs";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  return execFileAsync("git", args, { cwd });
}

async function initializeGit(cwd) {
  await git(cwd, "init");
  await git(cwd, "config", "user.name", "Architecture Test");
  await git(cwd, "config", "user.email", "architecture-test@example.invalid");
  await git(cwd, "config", "commit.gpgsign", "false");
  await git(cwd, "-c", "core.hooksPath=", "commit", "--allow-empty", "-m", "fixture");
}

async function fixture(files, fn) {
  const cwd = await mkdtemp(join(tmpdir(), "zcode-architecture-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = join(cwd, relative);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content);
    }
    return await fn(cwd);
  } finally {
    // Windows 上 git 子进程与索引句柄会短暂滞留，直接 rm(recursive) 偶发
    // EBUSY（本机连续多轮复现）；指数退避重试，仍失败则放过目录——它在
    // 系统 temp 下，不影响测试结论。
    // 注意：清理是 best-effort，这里绝不能 return/throw——finally 中的
    // return 会丢弃 try 块挂起的断言异常，让治理测试空转通过（评审
    // CR-01 修复），非 EBUSY 与重试耗尽一律 break 放过目录。
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rm(cwd, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 5 || error.code !== "EBUSY") break;
        await setTimeout(20 * 2 ** attempt);
      }
    }
  }
}

const POLICY = `version: 1
modules:
  - id: alpha
    roots: [src/alpha]
    managed: true
    requires: [beta]
    publicEntrypoints: [src/alpha/contract.ts]
  - id: beta
    roots: [src/beta]
    managed: true
    requires: []
    publicEntrypoints: [src/beta/contract.ts]
global:
  maxFileLines: 20
  maxContractLines: 10
`;

const POLICY_UNDECLARED = POLICY.replace("requires: [beta]", "requires: []");

test("fixture 回调中的断言异常必须向上传播（finally 清理不得吞异常）", async () => {
  // 回归锚点：finally 清理循环曾用 return 收尾，JS 语义下会丢弃 try 块中
  // 挂起的断言异常，导致整个治理测试文件空转通过（评审 CR-01）。
  await assert.rejects(
    fixture({ "architecture-policy.yaml": POLICY }, async () => {
      throw new Error("intentional assertion failure");
    }),
    /intentional assertion failure/,
  );
});

test("managed module needs contracts and documentation but no unit test", async () => {
  const files = { "architecture-policy.yaml": POLICY };
  for (const module of ["alpha", "beta"]) {
    for (const name of ["module.ts", "contract.ts", "contract.example.ts"]) {
      files[`src/${module}/${name}`] = "export {};\n";
    }
    // 文档示例故意超过源码行数限制且含 import；它们不是可执行的跨模块依赖。
    files[`src/${module}/CONTRACT.md`] = 'import "../beta/internal.js";\n'.repeat(30);
  }
  await fixture(files, async (cwd) => {
    assert.deepEqual((await checkArchitecture({ cwd })).violations, []);
    await rm(join(cwd, "src/alpha/CONTRACT.md"));
    const missing = (await checkArchitecture({ cwd })).violations;
    assert.equal(missing.length, 1);
    assert.equal(missing[0].rule, "missing-module-artifact");
    assert.equal(missing[0].module, "alpha");
    assert.equal(missing[0].detail, "CONTRACT.md");
  });
});

test("repository policy discovers both refactored provider modules", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const policy = await loadPolicy(root);
  for (const id of ["provider", "provider-node"]) {
    // 新门禁若沿用旧仓库目录，会漏掉重构后的模块，使 context 无法找到其源码。
    const module = policy.modules.find((item) => item.id === id);
    assert.ok(module, `missing module: ${id}`);
    assert.deepEqual(module.roots, [join(root, "packages", id, "src")]);
  }
});

test("terminal attachment stays in the existing CLI adapter scope", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const policy = await loadPolicy(root);
  const terminalFiles = [
    join(root, "apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts"),
    join(root, "apps/zcode-cli/packages/cli/src/terminal-attachment/controller.ts"),
  ];
  const cliArguments = policy.modules.find((item) => item.id === "cli-arguments");
  const sessionExecution = policy.modules.find((item) => item.id === "cli-session-execution");
  assert.ok(cliArguments);
  assert.ok(sessionExecution);
  assert.deepEqual(
    cliArguments.roots.filter((item) => terminalFiles.includes(item)),
    terminalFiles,
  );
  for (const file of terminalFiles) {
    assert.equal(moduleForFile(file, policy)?.id, "cli-arguments");
    assert.ok(publicEntrypointMatches(file, cliArguments, root), file);
    // zcode-cli 是存量大根，仅查 requires 不能发现 terminal 反向直连 Bootstrap。
    const imports = importDeclarationsOf(file, await readFile(file, "utf8"));
    for (const { specifier } of imports) {
      assert.doesNotMatch(specifier, /(?:^|\/)(?:bootstrap|session-execution)(?:\/|$)/, file);
    }
  }
  assert.equal(cliArguments.requires.includes(sessionExecution.id), false);
  assert.equal(
    sessionExecution.roots.some((item) => item.includes("terminal-attachment")),
    false,
  );
  assert.equal(
    policy.exceptions.some((item) => item.paths?.some((itemPath) => itemPath.includes("terminal-attachment"))),
    false,
  );
});

test("execution adapters have real managed owners and directed public imports", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const policy = await loadPolicy(root);
  const [files, workspace] = await Promise.all([discoverFiles(policy), loadWorkspace(root)]);
  const known = new Set(files);
  const cli = "apps/zcode-cli/packages/cli/src";
  const core = "apps/zcode-cli/packages/core/src";
  const services = "packages/services/src";
  const desktop = "packages/desktop/src";
  const groups = {
    "cli-arguments": [
      `${cli}/terminal-attachment/client.ts`,
      `${cli}/terminal-attachment/controller.ts`,
      `${cli}/sea-keyring-runtime.ts`,
      ...["amendment", "command", "graph", "index", "store", "types", "validation", "workflow"].map(
        (name) => `${cli}/workflow-plan/${name}.ts`,
      ),
    ],
    "cli-session-execution": [
      "apps/zcode-cli/packages/bootstrap/src/session-execution/turn-lease.ts",
      `${core}/runtime/methods/resume-recovery.ts`,
    ],
    "cli-file-touch": ["contract", "exchange", "index", "runtime"].map(
      (name) => `${core}/runtime/file-touch/${name}.ts`,
    ),
    "tool-result-settlement": [`${core}/tool/concurrency-policy.ts`, `${core}/tool/executor/concurrency.ts`],
    "node-bootstrap": [
      `${services}/localRuntimeComposition.ts`,
      `${services}/prompt-enhancer/promptEnhancerChannel.ts`,
      `${services}/zcode-agent/sessionChildBinding.ts`,
      `${services}/zcode-agent/sessionCreationAdmission.ts`,
      `${services}/zcode-agent/sessionWriteAdmission.ts`,
      `${services}/zcode-agent/sourceSessionWrites.ts`,
    ],
    "project-workspace-navigation": [`${desktop}/main/desktopProjectWorkspaceNavigationIpc.ts`],
    "desktop-local-execution": [
      `${desktop}/main/localExecutionProcess.ts`,
      `${desktop}/host/localExecutionSurface.ts`,
    ],
    "web-platform": ["packages/web/src/platform/webAttachment.ts"],
    "context-engine-settings": ["packages/ui/src/context-engine-settings/indexWorkspaceRouting.ts"],
    "context-engine": ["packages/context-engine/src/promptEnhancerEvidence.ts", "packages/context-engine/src/promptEnhancerRun.ts"],
  };
  // 真实检查优先读取模块清单；只断言 policy 会漏掉生产依赖在清单中缺失的情况。
  for (const [id, manifest] of [
    ["cli-session-execution", "apps/zcode-cli/packages/bootstrap/src/session-execution/module.ts"],
    ["cli-file-touch", `${core}/runtime/file-touch/module.ts`],
    ["node-bootstrap", `${services}/node-bootstrap/module.ts`],
    ["project-workspace-navigation", `${services}/project-workspace-navigation/module.ts`],
    ["desktop-local-execution", `${desktop}/local-execution/module.ts`],
  ]) {
    const owner = policy.modules.find((item) => item.id === id);
    assert.ok(owner, id);
    const declared = manifestRequires(await readFile(join(root, manifest), "utf8"));
    assert.ok(declared, manifest);
    assert.deepEqual([...declared].sort(), [...owner.requires].sort(), manifest);
  }
  for (const [id, paths] of Object.entries(groups)) {
    for (const path of paths) {
      const file = join(root, path);
      // 只看 YAML roots 会漏掉不存在的文件、被更长路径抢走的归属和未配置层的新增实现。
      assert.ok(known.has(file), path);
      const owner = moduleForFile(file, policy);
      assert.equal(owner?.id, id, path);
      const layer = layerForFile(file, owner);
      assert.ok(owner.managed && layer, path);
      // 修复原因（2026-12-27）：导航 IPC 也能匹配服务的 app 兜底层，入口必须显式归入 adapters 并对外公开。
      if (["project-workspace-navigation", "node-bootstrap", "desktop-local-execution"].includes(id)) {
        assert.equal(layer, "adapters", path);
        assert.ok(publicEntrypointMatches(file, owner, root), path);
      }
      const imports = importDeclarationsOf(file, await readFile(file, "utf8"));
      if (path === `${core}/runtime/file-touch/contract.ts`) {
        // 修复原因（2026-12-27）：契约只能引用类型，重导出运行时实现同样会引入依赖边。
        for (const { specifier, typeOnly } of imports) assert.ok(typeOnly, `${path} -> ${specifier}`);
      }
      for (const { specifier } of imports) {
        const target = resolveImport(file, specifier, known, workspace);
        const dependency = target && moduleForFile(target, policy);
        if (!dependency || dependency.id === id) continue;
        const edge = `${path} -> ${specifier} (${dependency.id})`;
        assert.ok(owner.requires.includes(dependency.id), edge);
        if (dependency.publicEntrypoints.length) {
          assert.ok(publicEntrypointMatches(target, dependency, root), edge);
        }
      }
    }
  }
  // 修复原因（2026-12-27）：计划命令并入 workflow-plan 后，跨模块只能从 index 进入，不能直连实现。
  for (const path of [
    `${cli}/workflow-plan/index.ts`,
    `${core}/runtime/file-touch/contract.ts`,
    `${core}/runtime/file-touch/runtime.ts`,
  ]) {
    const file = join(root, path);
    assert.ok(publicEntrypointMatches(file, moduleForFile(file, policy), root), path);
  }
  for (const path of [
    `${cli}/workflow-plan/command.ts`,
    `${cli}/workflow-plan/store.ts`,
    `${core}/runtime/file-touch/exchange.ts`,
    `${core}/runtime/file-touch/index.ts`,
    "apps/zcode-cli/packages/bootstrap/src/session-execution/turn-lease.ts",
    "packages/web/src/platform/webAttachment.ts",
  ]) {
    const file = join(root, path);
    assert.equal(publicEntrypointMatches(file, moduleForFile(file, policy), root), false, path);
  }
});

test("changed files exclude CI caches but retain tracked and untracked source paths", async () => {
  const ignore = await readFile(new URL("../../.gitignore", import.meta.url), "utf8");
  await fixture({ ".gitignore": ignore, "tracked.ts": "before" }, async (cwd) => {
    await initializeGit(cwd);
    await git(cwd, "add", ".gitignore", "tracked.ts");
    await git(cwd, "-c", "core.hooksPath=", "commit", "-m", "tracked files");
    await writeFile(join(cwd, "tracked.ts"), "after");
    const paths = [" 新文件 name.ts", "staged.ts"];
    if (process.platform !== "win32") paths.push('line\nbreak".ts');
    for (const file of paths) await writeFile(join(cwd, file), "export {};\n");
    await git(cwd, "add", "staged.ts");
    for (const cache of [
      ".electron-builder-cache",
      ".electron-cache",
      ".pnpm-store",
      ".npm-cache",
    ]) {
      await mkdir(join(cwd, cache));
      await writeFile(join(cwd, cache, "cached.ts"), "export {};\n");
    }
    assert.deepEqual((await changedFilesFromGit(cwd)).sort(), ["tracked.ts", ...paths].sort());
  });
});

test("changed files support Git output larger than 1 MiB for untracked and tracked files", async () => {
  await fixture({}, async (cwd) => {
    await initializeGit(cwd);
    await mkdir(join(cwd, "src"));
    const paths = Array.from(
      { length: 8192 },
      (_, i) => `src/${String(i).padStart(5, "0")}-${"x".repeat(120)}.ts`,
    );
    assert.ok(Buffer.byteLength(paths.join("\0")) > 1024 * 1024);
    // 真 Git 输出跨过原缓冲区上限；不能用忽略缓存或截断列表假装修复。
    for (let offset = 0; offset < paths.length; offset += 100) {
      await Promise.all(
        paths.slice(offset, offset + 100).map((file) => writeFile(join(cwd, file), "")),
      );
    }
    assert.deepEqual((await changedFilesFromGit(cwd)).sort(), paths);
    await git(cwd, "add", "src");
    await git(cwd, "-c", "core.hooksPath=", "commit", "--quiet", "-m", "large tracked tree");
    await rm(join(cwd, "src"), { recursive: true });
    assert.deepEqual((await changedFilesFromGit(cwd)).sort(), paths);
  });
});

test("Git enumeration failures reject instead of reporting an empty changed set", async () => {
  await fixture({}, async (cwd) => {
    await assert.rejects(changedFilesFromGit(cwd), /git/i);
  });
});

test("policy loader validates modules and global thresholds", async () => {
  await fixture({ "architecture-policy.yaml": POLICY }, async (cwd) => {
    const policy = await loadPolicy(cwd);
    assert.equal(policy.version, 1);
    assert.equal(policy.modules.length, 2);
    assert.equal(policy.global.maxFileLines, 20);
  });
});

test("undeclared cross-module import is reported", async () => {
  await fixture(
    {
      "architecture-policy.yaml": POLICY_UNDECLARED,
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/alpha/index.ts": 'import { beta } from "../beta/index.js";\nexport { beta };\n',
      "src/beta/contract.ts": "export const beta = 1;\n",
      "src/beta/index.ts": "export const beta = 1;\n",
    },
    async (cwd) => {
      const result = await checkArchitecture({ cwd });
      assert.ok(result.violations.some((v) => v.rule === "module-dependency"));
    },
  );
});

test("deep import and cycle are reported with stable fingerprints", async () => {
  await fixture(
    {
      "architecture-policy.yaml": POLICY,
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/alpha/a.ts": 'import "../beta/internal.js";\n',
      "src/alpha/b.ts": 'import "./a.js";\n',
      "src/beta/contract.ts": "export type Beta = string;\n",
      "src/beta/internal.ts": 'import "../alpha/b.js";\n',
    },
    async (cwd) => {
      const result = await checkArchitecture({ cwd });
      const rules = new Set(result.violations.map((v) => v.rule));
      assert.ok(rules.has("deep-import"));
      assert.ok(rules.has("cycle"));
      for (const violation of result.violations) {
        assert.match(violation.fingerprint, /^[a-f0-9]{16}$/);
      }
    },
  );
});

test("baseline suppresses existing violations but rejects new ones", async () => {
  await fixture(
    {
      "architecture-policy.yaml": POLICY,
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/alpha/index.ts": 'import "../beta/internal.js";\n',
      "src/beta/contract.ts": "export type Beta = string;\n",
      "src/beta/internal.ts": "export const value = 1;\n",
    },
    async (cwd) => {
      const initial = await checkArchitecture({ cwd });
      await updateBaseline({ cwd, violations: initial.violations });
      const baseline = JSON.parse(await readFile(join(cwd, ".architecture-baseline.json"), "utf8"));
      assert.equal(baseline.violations.length, initial.violations.length);

      await writeFile(join(cwd, "src/alpha/new.ts"), 'import "../beta/internal.js";\n');
      const changed = await checkArchitecture({ cwd, changedFiles: ["src/alpha/new.ts"] });
      assert.ok(changed.newViolations.length >= 1);
      assert.equal(changed.baselineViolations.length, 0);
    },
  );
});

test("managed modules require contract artifacts and enforce layer and domain boundaries", async () => {
  const policy = `version: 1
modules:
  - id: alpha
    roots: [src/alpha]
    managed: true
    layers:
      contract: contract
      domain: domain
      ui: ui
    layerOrder: [contract, domain, ui]
    publicEntrypoints: [contract.ts]
global:
  maxFileLines: 100
  maxContractLines: 20
`;
  await fixture(
    {
      "architecture-policy.yaml": policy,
      "src/alpha/module.ts": "export const alphaModule = { id: 'alpha' } as const;\n",
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/alpha/domain/value.ts":
        "import { readFile } from 'node:fs';\nimport '../ui/view.js';\nexport const value = readFile;\n",
      "src/alpha/ui/view.ts": "import '../domain/value.js';\n",
    },
    async (cwd) => {
      const result = await checkArchitecture({ cwd });
      const rules = new Set(result.violations.map((v) => v.rule));
      assert.ok(rules.has("missing-module-artifact"));
      assert.ok(rules.has("domain-io"));
      assert.ok(rules.has("layer-direction"));
    },
  );
});

test("relative public entrypoints resolve from a module root", async () => {
  await fixture(
    {
      "architecture-policy.yaml": POLICY,
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/alpha/index.ts": 'import { beta } from "../beta/contract.js";\nexport { beta };\n',
      "src/beta/contract.ts": "export const beta = 1;\n",
    },
    async (cwd) => {
      const result = await checkArchitecture({ cwd });
      assert.equal(result.violations.filter((v) => v.rule === "deep-import").length, 0);
    },
  );
});

test("expired exceptions are global blocking violations", async () => {
  const policy = `${POLICY}\nexceptions:\n  - id: old\n    rule: deep-import\n    paths: [src/**]\n    expires: 2020-01-01\n`;
  await fixture(
    {
      "architecture-policy.yaml": policy,
      "src/alpha/contract.ts": "export type Alpha = string;\n",
      "src/beta/contract.ts": "export type Beta = string;\n",
    },
    async (cwd) => {
      const result = await checkArchitecture({ cwd, changedFiles: [] });
      assert.ok(result.newViolations.some((v) => v.rule === "expired-exception"));
    },
  );
});
