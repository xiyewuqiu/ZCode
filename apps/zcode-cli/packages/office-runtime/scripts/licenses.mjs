import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Collect licences from the modules that actually end up in the bundles, including transitive
 * dependencies. A package without a licence file falls back to its declared SPDX licence and
 * repository so the notice still names it; packages without either fail the build.
 */
export async function writeNotices(metafiles, destination) {
  const packages = new Map();
  for (const input of metafiles.flatMap((meta) => Object.keys(meta.inputs))) {
    if (!input.includes("node_modules/")) continue;
    let directory = dirname(resolve(input));
    while (directory.includes("node_modules")) {
      try {
        const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        if (pkg.name) {
          packages.set(directory, pkg);
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      directory = dirname(directory);
    }
  }
  const notices = [];
  const seen = new Set();
  for (const [directory, pkg] of [...packages].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
    // workspace 私有包不进第三方声明。
    //
    // 它们是本仓库自己的代码，既没有 license 字段也没有 LICENSE 文件。
    // 真实 pnpm 软链下 esbuild 多把它们解析到 dist，因此不出现在 metafile 输入里，
    // 这条分支长期没被触发。但用硬链接还原 node_modules 时（本机符号链接不可用），
    // esbuild 会看到 src/*.ts 并算作输入，于是打包因为
    // "Missing license for bundled dependency @zcode/shared@undefined" 失败——
    // 一个与许可证无关的环境差异把整个构建挡住。按 private 过滤既修掉它，
    // 也让声明内容更准确（不该声称打包了自家私有代码的第三方许可）。
    if (pkg.private === true) continue;
    const key = `${pkg.name}@${pkg.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const files = (await readdir(directory)).filter((name) =>
      /^(license|licence|copying|notice)([.-]|$)/i.test(name),
    );
    const texts = await Promise.all(files.map((file) => readFile(join(directory, file), "utf8")));
    const license =
      typeof pkg.license === "string" ? pkg.license : JSON.stringify(pkg.license ?? null);
    if (!texts.length) {
      if (!pkg.license) throw new Error(`Missing license for bundled dependency ${key}`);
      const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      texts.push(`Licensed under ${license}.${repository ? ` Source: ${repository}` : ""}`);
    }
    notices.push(`${key} — ${license}\n${texts.join("\n\n")}`);
  }
  await writeFile(destination, notices.join("\n\n----------------------------------------\n\n"));
}
