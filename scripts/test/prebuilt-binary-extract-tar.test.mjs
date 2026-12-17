import { describe, expect, test } from "vitest";
import { needsForceLocal, resolveTarArchiveArg } from "../prebuilt-binary-extract.mjs";

/**
 * Windows 跨盘符解包回归。
 *
 * 实际故障：仓库在 `D:`、临时目录在 `C:` 时，`relative()` 会抛错（跨盘符无相对路径），
 * 于是回退成正斜杠绝对路径 `D:/.../npm-12.2.0.tgz`。Git Bash 的 GNU tar 把这串
 * 里的盘符冒号当成 **远程主机名**，尝试 rsh 连接 `D`，报
 * `tar: Cannot connect to D: resolve failed` —— 构建在 prepare:agent-bundle 阶段直接失败。
 *
 * 原注释写「退回正斜杠绝对路径（bsdtar 可用）」，但 Windows 上实际拿到的是 GNU tar，
 * 所以必须显式 `--force-local` 才能让 tar 把 `D:` 当作本地路径的一部分。
 *
 * 这两条判定必须与平台解耦地可测：`needsForceLocal` 只有在 win32 且带盘符时才为真，
 * 否则 Linux/macOS 与 bsdtar 会因为不认该参数而失败。
 */

const isWindows = process.platform === "win32";

describe("needsForceLocal", () => {
  test("Windows 上带盘符的正斜杠绝对路径需要 --force-local", () => {
    expect(needsForceLocal("D:/repo/node_modules/.cache/npm.tgz")).toBe(isWindows);
  });

  test("相对路径不需要 --force-local", () => {
    // 相对路径没有盘符冒号，不会被误认成远程主机。
    expect(needsForceLocal("node_modules/.cache/npm.tgz")).toBe(false);
  });

  test("POSIX 绝对路径不需要 --force-local", () => {
    expect(needsForceLocal("/home/user/npm.tgz")).toBe(false);
  });

  test("小写盘符同样识别", () => {
    expect(needsForceLocal("c:/tmp/npm.tgz")).toBe(isWindows);
  });

  test("只有盘符没有斜杠的字符串不算（避免误判 http: 之类）", () => {
    expect(needsForceLocal("D:npm.tgz")).toBe(false);
  });
});

describe("resolveTarArchiveArg", () => {
  test("同盘符时改写成相对 cwd 的 posix 路径，避开盘符冒号", () => {
    if (!isWindows) return;
    const cwd = "D:\\repo\\pkg";
    const archive = "D:\\repo\\pkg\\cache\\npm.tgz";
    expect(resolveTarArchiveArg(archive, cwd)).toBe("cache/npm.tgz");
  });

  test("跨盘符时退回 posix 绝对路径，并由 needsForceLocal 补参数", () => {
    if (!isWindows) return;
    const cwd = "C:\\Users\\x\\AppData\\Local\\Temp\\work";
    const archive = "D:\\Project\\repo\\node_modules\\.cache\\npm-12.2.0.tgz";
    const arg = resolveTarArchiveArg(archive, cwd);
    expect(arg).toBe("D:/Project/repo/node_modules/.cache/npm-12.2.0.tgz");
    // 关键：这条路径必须被判定为「需要 --force-local」，否则 tar 又会去连 D 主机。
    expect(needsForceLocal(arg)).toBe(true);
  });

  test("反斜杠不会漏进 tar 参数", () => {
    if (!isWindows) return;
    const arg = resolveTarArchiveArg("D:\\a\\b\\c.tgz", "C:\\temp");
    expect(arg).not.toContain("\\");
  });
});
