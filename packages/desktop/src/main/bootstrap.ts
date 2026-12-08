/**
 * Desktop Main 的极薄启动壳：只做两件事——启用 V8 编译缓存，再加载真正的 main 入口。
 *
 * 这里必须是独立入口（package.json main 指向它），并在 import("./index.js") 之前启用缓存：
 * main bundle 会内联 @zcode/services / shared / rpc 的完整依赖图，先启用才能让首窗前的
 * 模块编译命中/写入缓存。保持零重依赖，任何业务 import 都会让缓存对本次启动失效。
 */
import { enableMainCompileCache } from "./mainCompileCache.js";

enableMainCompileCache();

// 顶层 await 保证 index.js 的模块副作用（单实例锁、protocol 注册、before-quit 等）仍发生在
// app ready 之前；Electron 会等待入口模块求值完成再派发 ready。
await import("./index.js");
