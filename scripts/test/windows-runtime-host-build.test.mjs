import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveLocalWindowsRuntimeHostPlan,
  resolveRuntimeHostBuild,
  verifyRuntimeHostPe,
} from "../build-windows-runtime-host.mjs";

test("Windows builds both supported architectures with the matching MSVC target", () => {
  assert.deepEqual(resolveRuntimeHostBuild("x64", "win32").configureArgs, [
    "-G",
    "Visual Studio 17 2022",
    "-A",
    "x64",
  ]);
  assert.deepEqual(resolveRuntimeHostBuild("arm64", "win32").configureArgs, [
    "-G",
    "Visual Studio 17 2022",
    "-A",
    "ARM64",
  ]);
  assert.throws(() => resolveRuntimeHostBuild("ia32", "win32"), /architecture/);
});
test("cross builds explicitly select a Windows compiler", () => {
  assert.ok(
    resolveRuntimeHostBuild("x64", "linux").configureArgs.includes("-DCMAKE_SYSTEM_NAME=Windows"),
  );
  assert.ok(
    resolveRuntimeHostBuild("arm64", "linux", "example-clang++").configureArgs.includes(
      "-DCMAKE_CXX_COMPILER=example-clang++",
    ),
  );
});
test("packaging rejects wrong-architecture and corrupt PE binaries", () => {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 60);
  bytes.write("PE\0\0", 64);
  bytes.writeUInt16LE(0x8664, 68);
  verifyRuntimeHostPe(bytes, "x64");
  assert.throws(() => verifyRuntimeHostPe(bytes, "arm64"), /architecture/);
  assert.throws(() => verifyRuntimeHostPe(Buffer.from("bad"), "x64"), /PE/);
});

test("Windows local build falls back to Ninja + MinGW g++ when Visual Studio 2022 is absent", () => {
  const vsPlan = resolveLocalWindowsRuntimeHostPlan({
    arch: "x64",
    hasVs2022: true,
    hasNinja: true,
    hasMingwMake: true,
    hasGxx: true,
  });
  assert.equal(vsPlan.multiConfig, true);
  assert.deepEqual(vsPlan.configureArgs, ["-G", "Visual Studio 17 2022", "-A", "x64"]);

  const ninjaPlan = resolveLocalWindowsRuntimeHostPlan({
    arch: "x64",
    hasVs2022: false,
    hasNinja: true,
    hasMingwMake: false,
    hasGxx: true,
  });
  assert.equal(ninjaPlan.multiConfig, false);
  assert.deepEqual(ninjaPlan.configureArgs, ["-G", "Ninja", "-DCMAKE_CXX_COMPILER=g++"]);
});
