/**
 * 创建项目弹窗的只读仓库画像（Tier 2）。
 *
 * 锁住四条产品规则：
 * 1. 画像给出语言分布 / 可索引文件数 / Git 分支 / 包管理器，只读不建库；
 * 2. 黑名单目录（node_modules）、.gitignore 命中的文件不计入；
 * 3. 文件上限先到时 `truncated = true`，不会静默给出「就这么多」；
 * 4. 旧对端（RPC 不认识该方法）返回 `null`，不是抛错也不是伪造空画像。
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IProjectService } from "@zcode/services";
import { ZCODE_CONTEXT_INDEX_ROOT_ENV } from "@zcode/shared/node";
import { createProjectService } from "../src/project/index.js";
import { inspectProjectRoots } from "../src/project/inspectRoots.js";

const tempDirs: string[] = [];
const originalIndexRoot = process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFileAt(root: string, relativePath: string, content = ""): Promise<void> {
  const absolute = join(root, relativePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

/**
 * fixture：
 * - `src/a.ts` + `src/b.ts`（typescript）、`src/c.tsx`（tsx）
 * - `docs/guide.md`、`README.md`、`package.json`（纯文本，只进文件总数）
 * - `node_modules/dep/index.ts`（黑名单目录，不扫）
 * - `secret.ts` + `.gitignore`（忽略规则命中，不扫）
 * - `.git/HEAD`（分支 feature/x）、`pnpm-lock.yaml`（包管理器探测）、`App.csproj`（dotnet 后缀探测）
 */
async function makeFixture(): Promise<string> {
  const root = await makeTempDir("zcode-inspect-");
  await writeFileAt(root, "src/a.ts", "export const a = 1;\n");
  await writeFileAt(root, "src/b.ts", "export const b = 2;\n");
  await writeFileAt(root, "src/c.tsx", "export const C = () => null;\n");
  await writeFileAt(root, "docs/guide.md", "# guide\n");
  await writeFileAt(root, "README.md", "# readme\n");
  await writeFileAt(root, "package.json", "{}\n");
  await writeFileAt(root, "App.csproj", "<Project />\n");
  await writeFileAt(root, "node_modules/dep/index.ts", "export const dep = 1;\n");
  await writeFileAt(root, "secret.ts", "export const secret = 1;\n");
  await writeFileAt(root, ".gitignore", "secret.ts\n");
  await writeFileAt(root, ".git/HEAD", "ref: refs/heads/feature/x\n");
  await writeFileAt(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  return root;
}

function createService(options: {
  workspaceDirectory: string;
  maxFiles?: number;
  repositoryTouched?: () => void;
  resolveHost?: (hostId: string) => Promise<IProjectService>;
}): IProjectService {
  return createProjectService({
    workspaceDirectory: options.workspaceDirectory,
    ownerHostId: "local",
    // 画像必须完全不碰项目库：任何写入路径走到这里都算违约。
    repository: async () => {
      options.repositoryTouched?.();
      throw new Error("repository must not be used by inspectProjectRoots");
    },
    ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
    ...(options.maxFiles ? { inspectLimits: { maxFiles: options.maxFiles } } : {}),
  });
}

afterEach(async () => {
  if (originalIndexRoot === undefined) delete process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV];
  else process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV] = originalIndexRoot;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("projectService.inspectProjectRoots", () => {
  it("返回语言/文件数/Git/包管理器，且不创建索引目录、不碰项目库", async () => {
    const root = await makeFixture();
    const indexRoot = await makeTempDir("zcode-inspect-index-");
    process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV] = indexRoot;
    const workspaceDirectory = await makeTempDir("zcode-inspect-ws-");
    let repositoryTouched = false;

    const result = await createService({
      workspaceDirectory,
      repositoryTouched: () => {
        repositoryTouched = true;
      },
    }).inspectProjectRoots({ roots: [root] });

    expect(result).not.toBeNull();
    // 3 个 AST 文件 + 3 个纯文本（两个 md + package.json）；node_modules 与 secret.ts 不计。
    expect(result?.fileCount).toBe(6);
    expect(result?.languages).toEqual([
      { id: "typescript", files: 2 },
      { id: "tsx", files: 1 },
    ]);
    expect(result?.truncated).toBe(false);
    expect(result?.git).toEqual({ isRepo: true, branch: "feature/x" });
    expect(result?.packageManagers[0]).toBe("pnpm");
    expect(result?.packageManagers).toContain("npm");
    // `.csproj` 走后缀探测，不该因为探测表只列精确文件名就漏掉 C# 项目。
    expect(result?.packageManagers).toContain("dotnet");

    expect(repositoryTouched).toBe(false);
    // 零副作用：索引根目录仍然空着（没有 index-settings.json，也没有 sqlite）。
    expect(await readdir(indexRoot)).toEqual([]);
    expect(existsSync(join(root, ".zcode"))).toBe(false);
  });

  it("文件上限先到时标记 truncated，只统计上限内的文件", async () => {
    const root = await makeFixture();
    const workspaceDirectory = await makeTempDir("zcode-inspect-ws-");

    const result = await createService({ workspaceDirectory, maxFiles: 2 }).inspectProjectRoots({
      roots: [root],
    });

    expect(result?.fileCount).toBe(2);
    expect(result?.truncated).toBe(true);
  });

  it("时间预算先到时停止后续 root，不把「只扫了一半」当成完整画像", async () => {
    const first = await makeTempDir("zcode-inspect-first-");
    await writeFileAt(first, "a.ts", "export const a = 1;\n");
    await writeFileAt(first, "b.py", "print('b')\n");
    const second = await makeTempDir("zcode-inspect-second-");
    await writeFileAt(second, "c.go", "package main\n");
    await writeFileAt(second, "d.go", "package main\n");

    // 注入时钟：第一次取起点，第二次仍在预算内（扫完第一个 root），第三次直接超时（跳过第二个 root）。
    let calls = 0;
    const now = () => {
      calls += 1;
      if (calls === 1) return 0;
      if (calls === 2) return 10;
      return 10_000;
    };

    const result = await inspectProjectRoots([first, second], { maxMs: 1_000, now });
    expect(result.fileCount).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.languages.map((language) => language.id).sort()).toEqual(["python", "typescript"]);
  });

  it("不是仓库的有 root 项目返回 isRepo=false；零 root 返回 null 画像", async () => {
    const plain = await makeTempDir("zcode-inspect-plain-");
    await writeFileAt(plain, "main.py", "print('hi')\n");
    const workspaceDirectory = await makeTempDir("zcode-inspect-ws-");
    const service = createService({ workspaceDirectory });

    expect((await service.inspectProjectRoots({ roots: [plain] }))?.git).toEqual({
      isRepo: false,
    });
    const empty = await service.inspectProjectRoots({ roots: [] });
    expect(empty?.git).toBeNull();
    expect(empty?.fileCount).toBe(0);
  });

  it("旧远端不认识该方法时返回 null；新远端结果原样透传", async () => {
    const workspaceDirectory = await makeTempDir("zcode-inspect-ws-");
    const legacy = createService({
      workspaceDirectory,
      resolveHost: async () =>
        ({
          inspectProjectRoots: async () => {
            // ProxyChannel 对未知方法的固定消息：服务层据此判定「不支持」。
            throw new Error("Method not found: inspectProjectRoots");
          },
        }) as unknown as IProjectService,
    });
    await expect(
      legacy.inspectProjectRoots({ hostId: "remote-1", roots: ["/remote/repo"] }),
    ).resolves.toBeNull();

    const remoteResult = {
      languages: [{ id: "go", files: 3 }],
      fileCount: 3,
      truncated: false,
      git: { isRepo: true, branch: "main" },
      packageManagers: ["go"],
    };
    const supporting = createService({
      workspaceDirectory,
      resolveHost: async () =>
        ({ inspectProjectRoots: async () => remoteResult }) as unknown as IProjectService,
    });
    await expect(
      supporting.inspectProjectRoots({ hostId: "remote-2", roots: ["/remote/repo"] }),
    ).resolves.toEqual(remoteResult);
  });
});
