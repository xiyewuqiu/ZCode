// C9-2 定向回归：SSH/WSL/Docker 共用命令生命周期；退出、输出 EOF、断线和取消只结算一次。
import assert from "node:assert/strict";
import { PassThrough, Duplex } from "node:stream";
import { test } from "node:test";
import { bindCommandLifetime, collectCommand } from "../src/source-server/sourceServerTransportRuntime.js";
import type { StdioStream } from "../src/remote/backend.js";

function makeStream() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = new Set<(code: number) => void>();
  const raw: StdioStream = {
    stdin,
    stdout,
    stderr,
    onClose: (listener) => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
  };
  return {
    raw,
    stdin, stdout, stderr, listeners,
    exit: (code: number) => { for (const listener of [...listeners]) listener(code); },
  };
}

test("C9-2: 退出 0 早于两路输出 EOF 时必须等 EOF 才成功，迟到输出仍完整", async () => {
  const io = makeStream();
  const bound = bindCommandLifetime(io.raw, new AbortController().signal);
  const result = collectCommand(bound);
  io.exit(0);
  let settled = false;
  void result.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  io.stdout.end("home:/root\n");
  io.stderr.end("warn\n");
  assert.deepEqual(await result, { stdout: "home:/root\n", stderr: "warn\n", exitCode: 0 });
});

test("C9-2: 输出首块后断线只向新旧等待者各报一次失败，迟到退出不能改写", async () => {
  const io = makeStream();
  const controller = new AbortController();
  const bound = bindCommandLifetime(io.raw, controller.signal);
  const early = Promise.withResolvers<number>();
  const late = Promise.withResolvers<number>();
  bound.onClose((code) => early.resolve(code));
  controller.abort();
  bound.onClose((code) => late.resolve(code));
  io.exit(0);
  io.stderr.destroy();
  const failure = await early.promise;
  assert.equal(await late.promise, failure);
  assert.notEqual(failure, 0);
  assert.equal(io.stdin.destroyed, true);
  assert.equal(io.stdout.destroyed, true);
  assert.equal(io.stderr.destroyed, true);
});

test("C9-2: 输出错误与管道早关走同一失败结算，不等待退出", async () => {
  const io = makeStream();
  const bound = bindCommandLifetime(io.raw, new AbortController().signal);
  const codes: number[] = [];
  bound.onClose((code) => codes.push(code));
  io.stdout.destroy(new Error("channel closed"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(codes.length, 1);
  assert.notEqual(codes[0], 0);
  io.exit(0);
  assert.equal(codes.length, 1);
});

test("C9-2: 已撤销的代直接拒绝，不交付半开子进程", () => {
  const io = makeStream();
  const controller = new AbortController();
  controller.abort(new Error("generation gone"));
  assert.throws(() => bindCommandLifetime(io.raw, controller.signal), /generation gone/u);
  assert.equal(io.stdin.destroyed, true);
  assert.equal(io.stdout.destroyed, true);
});

test("C9-2: 同一 Duplex 作为 stdin/stdout 时不重复等待 EOF 或漏掉成功", async () => {
  const duplex = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
  const stderr = new PassThrough();
  const listeners = new Set<(code: number) => void>();
  const stream: StdioStream = {
    stdin: duplex,
    stdout: duplex,
    stderr,
    onClose: (listener) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; },
  };
  const bound = bindCommandLifetime(stream, new AbortController().signal);
  const closed = Promise.withResolvers<number>();
  bound.onClose((code) => closed.resolve(code));
  stderr.end("err\n");
  duplex.push(null);
  for (const listener of [...listeners]) listener(0);
  assert.equal(await closed.promise, 0);
});
