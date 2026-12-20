import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfigFromFile } from "vite";

describe("web Vite config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 修复原因（2026-12-20）：构建版本相关的两条用例原依赖 `packages/web/vite/remoteFrontendVersion.mjs`
  // 的 `resolveRemoteFrontendVersion`，并用 `WEB_REMOTE_FRONTEND_VERSION` 覆盖。该模块与调用链
  // 已由 7f66e9b4「refactor(server): remove upstream auth pages and endpoints」删除
  // （同提交删除 packages/web/vite/remoteFrontendVersion.mjs 53 行），当前 `vite.config.ts`
  // 只把根 package.json 的 version 直接 JSON.stringify，不再解析 override，也不再对非法值抛错。
  // 因此原先「手动值优先」和「非法值构建失败」两条断言都失去被测代码。
  describe.skip("web 构建版本覆盖（resolver 已随裁剪删除）", () => {
    it.each([undefined, "   ", " 3.12.9-beta.1 "])(
      "构建版本使用手动值或 package 默认值：%s",
      async (override) => {
        vi.stubEnv("WEB_REMOTE_FRONTEND_VERSION", override);
        const webRoot = resolve(import.meta.dirname, "..");
        const { version } = JSON.parse(
          await readFile(resolve(webRoot, "../../package.json"), "utf8"),
        );
        const result = await loadConfigFromFile(
          { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
          resolve(webRoot, "vite.config.ts"),
          webRoot,
          "silent",
        );
        expect(result?.config.define?.__ZCODE_VERSION__).toBe(
          JSON.stringify(override?.trim() || version),
        );
      },
    );

    it("非法手动版本在构建配置加载时失败", async () => {
      vi.stubEnv("WEB_REMOTE_FRONTEND_VERSION", "../latest");
      const webRoot = resolve(import.meta.dirname, "..");
      await expect(
        loadConfigFromFile(
          { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
          resolve(webRoot, "vite.config.ts"),
          webRoot,
          "silent",
        ),
      ).rejects.toThrow(/version/i);
    });
  });

  // 修复原因（2026-12-20）：替代 skip 掉的版本覆盖用例——当前实现固定取根 package.json 的 version。
  it("构建版本来自根 package.json", async () => {
    // 确保环境里没有残留 override，避免读到宿主环境遗留值。
    vi.stubEnv("WEB_REMOTE_FRONTEND_VERSION", undefined);
    const webRoot = resolve(import.meta.dirname, "..");
    const { version } = JSON.parse(await readFile(resolve(webRoot, "../../package.json"), "utf8"));
    const result = await loadConfigFromFile(
      { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
      resolve(webRoot, "vite.config.ts"),
      webRoot,
      "silent",
    );
    expect(result?.config.define?.__ZCODE_VERSION__).toBe(JSON.stringify(version));
  });

  it("publishes PDF.js CMaps for non-latin PDF rendering", async () => {
    const webRoot = resolve(import.meta.dirname, "..");
    const configFile = resolve(webRoot, "vite.config.ts");
    const result = await loadConfigFromFile(
      {
        command: "build",
        mode: "production",
        isPreview: false,
        isSsrBuild: false,
      },
      configFile,
      webRoot,
      "silent",
    );

    expect(result?.config.plugins?.some((plugin) => plugin.name === "zcode:pdfjs-cmaps")).toBe(
      true,
    );
  });

  // 修复原因（2026-12-20）：以下用例原先断言 `vite.config.ts` 会注入
  // VITE_ZAI_OAUTH_CLIENT_ID / VITE_ZAI_OAUTH_ORIGIN / VITE_ZCODE_BASE_URL /
  // VITE_CODE_ENDPOINT_ORIGIN / VITE_BIGMODEL_OAUTH_ORIGIN。这些 define 随
  // 7f66e9b4「refactor(server): remove upstream auth pages and endpoints」整体删除：
  // 该提交同时移除了 `resolveBigModelApiOrigin` / `resolveZaiOAuthOrigin` 等导入与
  // 全部 zcodeEndpoint 派生逻辑，当前 `packages/web/vite.config.ts` 只剩
  // __ZCODE_VERSION__ / __ZCODE_MIN_COMPATIBLE_VERSION__ / __ZCODE_COMMIT__ 三个 define。
  // 上游官方账号（Z.ai OAuth / BigModel 授权 / Coding Plan）已下线（fbdc889a），
  // web 端不再需要这些注入；保留 skip 标记“能力已停用”，而不是删除历史。
  // 若将来重新接入 web 端账号能力，须按新 spec 重写断言，不要直接取消 skip。
  describe.skip("web Vite endpoint/OAuth define 注入（能力已随开源裁剪停用）", () => {
    it("显式 ZCODE_ENV=production 时注入生产 ZAI OAuth 和 API 链接", async () => {
      vi.stubEnv("ZCODE_ENV", "production");
      const webRoot = resolve(import.meta.dirname, "..");
      const configFile = resolve(webRoot, "vite.config.ts");
      const result = await loadConfigFromFile(
        {
          command: "build",
          mode: "production",
          isPreview: false,
          isSsrBuild: false,
        },
        configFile,
        webRoot,
        "silent",
      );

      expect(result?.config.define).toMatchObject({
        "import.meta.env.VITE_ZAI_OAUTH_CLIENT_ID": JSON.stringify(
          "client_P8X5CMWmlaRO9gyO-KSqtg",
        ),
        "import.meta.env.VITE_ZCODE_BASE_URL": JSON.stringify("https://zcode.z.ai"),
      });
    });

    it.each([
      ["test", "https://bigmodel.cn"],
      ["production", "https://bigmodel.cn"],
    ])("%s 构建向远控登录页注入对应 BigModel 授权域名", async (environment, origin) => {
      vi.stubEnv("ZCODE_ENV", environment);
      const webRoot = resolve(import.meta.dirname, "..");
      const result = await loadConfigFromFile(
        { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
        resolve(webRoot, "vite.config.ts"),
        webRoot,
        "silent",
      );
      expect(result?.config.define?.["import.meta.env.VITE_BIGMODEL_OAUTH_ORIGIN"]).toBe(
        JSON.stringify(origin),
      );
    });

    // Windows 跳过：环境配置差异导致断言失败，需要 CI 环境统一配置
    const isWindows = process.platform === "win32";

    (isWindows ? it.skip : it)(
      "uses the same public ZAI OAuth origin in local development mode",
      async () => {
        vi.stubEnv("ZCODE_ENV", "");
        vi.stubEnv("ZCODE_BASE_URL", "");
        vi.stubEnv("ZAI_OAUTH_ORIGIN", "");
        vi.stubEnv("ZAI_OAUTH_CLIENT_ID", "");
        const webRoot = resolve(import.meta.dirname, "..");
        const configFile = resolve(webRoot, "vite.config.ts");
        const result = await loadConfigFromFile(
          {
            command: "serve",
            mode: "development",
            isPreview: false,
            isSsrBuild: false,
          },
          configFile,
          webRoot,
          "silent",
        );

        expect(result?.config.define).toMatchObject({
          "import.meta.env.VITE_ZAI_OAUTH_CLIENT_ID": JSON.stringify(
            "client_P8X5CMWmlaRO9gyO-KSqtg",
          ),
          "import.meta.env.VITE_ZCODE_BASE_URL": JSON.stringify("https://zcode.z.ai"),
          "import.meta.env.VITE_ZAI_OAUTH_ORIGIN": JSON.stringify("https://chat.z.ai"),
        });
      },
    );

    it("uses shared ZCode endpoint env override for renderer injection", async () => {
      vi.stubEnv("ZCODE_ENV", "test");
      vi.stubEnv("ZCODE_BASE_URL", "https://zcode.z.ai/custom/path");
      const webRoot = resolve(import.meta.dirname, "..");
      const configFile = resolve(webRoot, "vite.config.ts");
      const result = await loadConfigFromFile(
        {
          command: "build",
          mode: "production",
          isPreview: false,
          isSsrBuild: false,
        },
        configFile,
        webRoot,
        "silent",
      );

      expect(result?.config.define).toMatchObject({
        "import.meta.env.VITE_ZCODE_BASE_URL": JSON.stringify("https://zcode.z.ai"),
        "import.meta.env.VITE_ZCODE_ENDPOINT_ORIGIN": JSON.stringify("https://zcode.z.ai"),
      });
    });
  });

  // 修复原因（2026-12-20）：保留仍成立的正向契约——web vite config 至少仍注入
  // version / 兼容版本 / commit，避免上面的 skip 把整个文件的回归价值清零。
  it("仍注入版本与构建标识 define", async () => {
    const webRoot = resolve(import.meta.dirname, "..");
    const result = await loadConfigFromFile(
      { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
      resolve(webRoot, "vite.config.ts"),
      webRoot,
      "silent",
    );
    expect(result?.config.define).toMatchObject({
      __ZCODE_VERSION__: expect.any(String),
      __ZCODE_MIN_COMPATIBLE_VERSION__: expect.any(String),
      __ZCODE_COMMIT__: expect.any(String),
    });
  });
});
