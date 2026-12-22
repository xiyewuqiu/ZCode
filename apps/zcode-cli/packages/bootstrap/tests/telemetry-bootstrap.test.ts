import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetCapturedZCodeAgentTelemetryEnvForTest,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared";
import { afterEach, describe, expect, it } from "vitest";
import { prepareZCodeTelemetryEnv } from "../src/telemetry-bootstrap.js";

describe("prepareZCodeTelemetryEnv", () => {
  afterEach(() => {
    resetCapturedZCodeAgentTelemetryEnvForTest();
  });

  it("从进程捕获区异步准备 identity，但不把 OTLP 凭据写回业务 env", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-telemetry-"));
    try {
      const env: NodeJS.ProcessEnv = {
        OTEL_EXPORTER_OTLP_HEADERS: "x-arms-license-key=secret",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/v1/traces",
        ZCODE_HOME: root,
      };
      sanitizeZCodeRuntimeEnvInPlace(env);

      const prepared = await prepareZCodeTelemetryEnv(env);

      expect(prepared.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      expect(prepared.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
      // 修复原因（2026-12-22，run 51008651518）：42059ef9「refactor(telemetry): disable
      // collection and upstream reporting」把 prepareModelTelemetryEnv 改成原样返回 env、
      // 不做任何文件 I/O（telemetry/src/index.ts:243-248，注释「不再生成 device mid 以外的
      // 任何遥测状态；原样返回 env，且不做文件 I/O」）。本用例仍断言会生成 UUID 并落
      // v2/telemetry-state.json，属于停用前的事实。现按新契约断言：不生成 device mid、
      // 不创建状态文件；OTLP 凭据剥离仍由上面两条守住。
      expect(prepared.ZCODE_TELEMETRY_DEVICE_MID).toBeUndefined();
      await expect(readFile(join(root, "v2", "telemetry-state.json"), "utf8")).rejects.toMatchObject(
        { code: "ENOENT" },
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
