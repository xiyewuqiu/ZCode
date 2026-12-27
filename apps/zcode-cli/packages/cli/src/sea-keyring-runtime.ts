import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const assetPrefix = "zcode-keyring-runtime/";
const wrapper = "index.cjs";

/** SEA 的外置原生包不在可执行文件旁。只重定向该包，保持其它模块和普通 Node/桌面解析不变。 */
export async function prepareSeaKeyring(): Promise<void> {
  const sea = process.getBuiltinModule("node:sea");
  if (!sea?.isSea()) return;

  const natives = sea.getAssetKeys().filter(
    (key) => key.startsWith(assetPrefix) && key.endsWith(".node"),
  );
  const native = natives[0]?.slice(assetPrefix.length) ?? "";
  if (natives.length !== 1 || !/^keyring\.[a-z0-9-]+\.node$/u.test(native)) {
    throw new Error("Invalid SEA keyring native asset");
  }
  const binding = Buffer.from(sea.getRawAsset(`${assetPrefix}${native}`));
  const loader = Buffer.from(sea.getRawAsset(`${assetPrefix}${wrapper}`));
  const hash = createHash("sha256").update(native).update(binding).update(loader).digest("hex");
  const root = process.env.ZCODE_STORAGE_DIR?.trim() || join(homedir(), ".zcode");
  const parent = join(root, "cache", "keyring");
  const directory = join(parent, hash);
  const entry = join(directory, wrapper);

  // 这里会加载原生代码，不能只信任 marker；并发首启也只接受与本机内嵌资产逐字节相同的赢家。
  async function matches(): Promise<boolean> {
    try {
      return (
        (await readFile(entry)).equals(loader) &&
        (await readFile(join(directory, native))).equals(binding)
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  if (!(await matches())) {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const temp = await mkdtemp(join(parent, ".stage-"));
    try {
      await writeFile(join(temp, native), binding, { mode: 0o700 });
      await writeFile(join(temp, wrapper), loader, { mode: 0o600 });
      try {
        await rename(temp, directory);
      } catch (cause) {
        if (!(await matches())) throw new Error("Unable to stage SEA keyring runtime", { cause });
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const url = pathToFileURL(entry).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@napi-rs/keyring") return { url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}
