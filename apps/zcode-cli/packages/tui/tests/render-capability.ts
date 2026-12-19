// OpenTUI 测试渲染器的能力探测。
//
// 背景：@mbears/opentui-core 的 Node FFI 后端（koffi）不支持 `usize` 类型，
// 构造渲染库时直接抛 "Node FFI backend does not support usize until (yet)"。
// 依赖真实渲染的 TUI 测试因此在 Node 24 下必然失败——不是断言错，是后端能力缺失。
//
// 这些测试仍有价值（Bun 或后端补齐后要能跑），所以不删除，改为「能力不可用时跳过」。
// 跳过会在输出里打印原因，skipped 计数可见，不会静默变绿。
//
// 修复原因：探测点必须是 `createTestRenderer`——`resolveRenderLib()` 在本环境
// 能成功返回（有缓存实例），真正的失败发生在构造测试渲染器阶段，探测那里才有意义。
import test, { describe } from "node:test";
import { createTestRenderer } from "@mbears/opentui-core/testing";

/** 探测结果缓存：同一次测试运行只构造一次。 */
let unavailableReason;

/**
 * 探测当前运行时能否真正创建测试渲染器。
 * 返回 null 表示可用；否则返回不可用原因。
 *
 * 这是异步的，调用方用顶层 await 拿到结论后再注册用例；
 * 各测试文件顶层 await 一次即可（ESM 支持）。
 */
export async function probeRenderBackend() {
  if (unavailableReason !== undefined) return unavailableReason;
  try {
    const setup = await createTestRenderer({ width: 20, height: 4 });
    setup.renderer.destroy();
    unavailableReason = null;
  } catch (error) {
    unavailableReason = error instanceof Error ? error.message : String(error);
  }
  return unavailableReason;
}

/**
 * 声明一组依赖真实渲染的用例；后端不可用时整组跳过。
 *
 * 用法（必须有顶层 await）：
 * ```ts
 * const renderSkip = await renderBackendSkipReason();
 * describe("TUI 输入", { skip: renderSkip ?? false }, () => { test(...) });
 * ```
 */
export async function renderBackendSkipReason() {
  const reason = await probeRenderBackend();
  return reason ? `OpenTUI 渲染后端不可用：${reason}` : false;
}

/** 单个用例级别的 skip 选项，用于文件内混合纯逻辑与渲染用例的场景。 */
export async function renderTestSkipOption() {
  return { skip: await renderBackendSkipReason() };
}

/** 重新导出，保持测试文件原有的 node:test 用法不变。 */
export { describe, test };
