/**
 * Agent 运行时不可用时的稳定错误码。
 *
 * Renderer 需要用它判断错误可重试性：若 UI 从 `@zcode/services` 取这个常量，会把
 * services 的 Node-only 依赖（凭据、task-index、AsyncLocalStorage）一起拖进浏览器包，
 * 渲染进程在模块初始化阶段就崩（白屏）。因此常量下沉到共享层。
 */
export const ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE = "ZCODE_AGENT_RUNTIME_UNAVAILABLE";
