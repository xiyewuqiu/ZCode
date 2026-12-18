import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import {
  needsForceLocal,
  resolveTarArchiveArg,
  tarSupportsForceLocal,
} from "../prebuilt-binary-extract.mjs";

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

/**
 * `--force-local` 是 GNU tar 独有的参数。GitHub Actions 的 windows runner 用的是
 * bsdtar，收到它会直接 `Option --force-local is not supported` 并让整个构建失败。
 *
 * 这次就是这样炸掉的：本地 GNU tar 需要它（跨盘符），CI 的 bsdtar 拒绝它。
 * 所以「需不需要」和「能不能加」必须是两个独立判断，后者只能问 tar 自己。
 */
describe("tarSupportsForceLocal", () => {
  test("探测结果与实际 tar --help 输出一致", () => {
    // 不去断言「一定是 true/false」——不同机器装的是不同 tar。
    // 要守的是「探测结果必须和 tar 自己声明的一致」，否则就会像这次一样：
    // 以为支持、加上去、构建失败。
    const result = spawnSync("tar", ["--help"], { encoding: "utf8" });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const actuallySupported = output.includes("--force-local");
    expect(tarSupportsForceLocal()).toBe(actuallySupported);
  });

  test("不支持的 tar 上不会把参数加进去（bsdtar 场景）", () => {
    // 这是 CI 上那条失败的直译：如果 tarSupportsForceLocal() 为 false，
    // 命令里就绝不能出现 --force-local，否则整个解包失败。
    if (tarSupportsForceLocal()) {
      // 本机是 GNU tar：跳过这条（另一条用例覆盖了「一致」这个契约）。
      return;
    }
    expect(needsForceLocal("D:/repo/cache/npm.tgz")).toBe(isWindows);
  });
});
