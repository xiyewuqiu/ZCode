import { describe, expect, onTestFinished, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkPackageManifest,
  collectExportTargets,
  discoverPackages,
} from "../check-package-exports.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pkg-exports-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeManifest(root, relPath, manifest) {
  const absolute = join(root, relPath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, JSON.stringify(manifest, null, 2));
}

async function touch(root, relPath) {
  const absolute = join(root, relPath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, "");
}

describe("collectExportTargets", () => {
  test("覆盖字符串、数组与条件对象", () => {
    expect(collectExportTargets("./src/index.ts")).toEqual(["./src/index.ts"]);
    expect(collectExportTargets({ import: "./a.js", types: "./a.d.ts" })).toEqual([
      "./a.js",
      "./a.d.ts",
    ]);
    expect(collectExportTargets(["./x.js", { require: "./y.cjs" }])).toEqual(["./x.js", "./y.cjs"]);
  });
});

describe("checkPackageManifest", () => {
  test("exports 指向真实文件时通过", async () => {
    const root = await fixture();
    await touch(root, "packages/a/src/index.ts");
    await writeManifest(root, "packages/a/package.json", {
      name: "a",
      exports: { ".": "./src/index.ts" },
    });

    expect(await checkPackageManifest("packages/a/package.json", root)).toEqual([]);
  });

  test("exports 指向已删除文件时报告断链", async () => {
    const root = await fixture();
    await writeManifest(root, "packages/a/package.json", {
      name: "a",
      exports: { "./gone": "./src/deleted.ts" },
    });

    const failures = await checkPackageManifest("packages/a/package.json", root);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/src\/deleted\.ts/);
  });

  test("未构建的包缺少 dist 时不报错", async () => {
    const root = await fixture();
    await writeManifest(root, "packages/a/package.json", {
      name: "a",
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    });

    expect(await checkPackageManifest("packages/a/package.json", root)).toEqual([]);
  });

  test("dist 已存在但产物缺失时报告断链", async () => {
    const root = await fixture();
    await mkdir(join(root, "packages/a/dist"), { recursive: true });
    await writeManifest(root, "packages/a/package.json", {
      name: "a",
      exports: { ".": "./dist/index.js" },
    });

    const failures = await checkPackageManifest("packages/a/package.json", root);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/dist\/index\.js/);
  });

  test("通配符 exports 只校验前缀目录", async () => {
    const root = await fixture();
    await mkdir(join(root, "packages/a/lib"), { recursive: true });
    await writeManifest(root, "packages/a/package.json", {
      name: "a",
      exports: { "./lib/*": "./lib/*.js" },
    });

    expect(await checkPackageManifest("packages/a/package.json", root)).toEqual([]);
  });

  test("非法 JSON 作为失败上报而不是崩溃", async () => {
    const root = await fixture();
    await mkdir(join(root, "packages/a"), { recursive: true });
    await writeFile(join(root, "packages/a/package.json"), "{ not json");

    const failures = await checkPackageManifest("packages/a/package.json", root);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/不是合法 JSON/);
  });
});

describe("discoverPackages", () => {
  test("跳过 node_modules", async () => {
    const root = await fixture();
    await writeManifest(root, "packages/a/package.json", { name: "a" });
    await writeManifest(root, "packages/a/node_modules/dep/package.json", { name: "dep" });

    expect(await discoverPackages(root)).toEqual(["packages/a/package.json"]);
  });
});
