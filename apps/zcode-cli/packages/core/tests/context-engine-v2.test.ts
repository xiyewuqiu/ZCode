import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_SQLITE_FILE,
  createContextEngine,
  createHttpEmbeddingProvider,
  isContextIndexLifecycle,
  createHttpRerankProvider,
  testEmbeddingProviderConnection,
  testRerankProviderConnection,
  type ContextEmbeddingProvider,
} from "@zcode/context-engine";
import {
  ZCODE_CONTEXT_INDEX_ROOT_ENV,
  resolveSharedContextIndexRootDir,
} from "@zcode/shared/node";
import {
  configureContextEngineRetrieval,
  disposeContextEngines,
  getContextEngine,
  setContextIndexEnabledForWorkspace,
} from "../src/context-engine/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createDeterministicEmbedder(): ContextEmbeddingProvider {
  const encode = (text: string): Float32Array => {
    // 16 维可控语义向量：刻意让“会话超时检查”与 `session_timeout` 在无重叠词下对齐，
    // 让“支付清算”与 `settlement` 对齐，验证 1-bit + Int8 量化检索与 RRF 融合。
    const vec = new Float32Array(16).fill(0.05);
    const lower = text.toLowerCase();
    if (lower.includes("timeout") || lower.includes("expiration") || lower.includes("ttl")) {
      vec[0] += 0.9;
      vec[1] += 0.6;
    }
    if (lower.includes("settlement") || lower.includes("invoice")) {
      vec[4] += 0.9;
      vec[5] += 0.7;
    }
    if (lower.includes("jwt") || lower.includes("token")) {
      vec[8] += 0.85;
    }
    return vec;
  };
  return {
    modelKey: "test:deterministic-16d",
    dimensions: 16,
    async embed(texts) {
      return texts.map(encode);
    },
  };
}

async function seedFixtureWorkspace(root: string): Promise<void> {
  await mkdir(join(root, "src", "auth"), { recursive: true });
  await mkdir(join(root, "src", "api"), { recursive: true });
  await mkdir(join(root, "src", "ui"), { recursive: true });

  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/*": ["src/*"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 生成前 60 个填充常量，确保后续函数落在 >48 个词的位置，验证 V2 解除 48 词截断上限
  const paddingConsts = Array.from(
    { length: 60 },
    (_, i) => `export const FILLER_CONFIG_KEY_${i} = "filler_value_${i}";`,
  ).join("\n");

  await writeFile(
    join(root, "src", "auth", "verify.ts"),
    `${paddingConsts}

/**
 * 校验访问令牌与会话过期状态；非法时抛出 ERR_TOKEN_EXPIRED_401。
 */
export function verifyJwtToken(token: string, nowMs: number): boolean {
  if (!token || nowMs <= 0) {
    throw new Error("ERR_TOKEN_EXPIRED_401");
  }
  return token.startsWith("zcode_");
}

export function enforceIdleTimeoutWindow(lastActiveAt: number, ttlMs: number): boolean {
  return Date.now() - lastActiveAt < ttlMs;
}
`,
    "utf8",
  );

  await writeFile(
    join(root, "src", "api", "handler.ts"),
    `import { verifyJwtToken } from "@/auth/verify";

export async function handleProtectedRequest(bearer: string): Promise<number> {
  const ok = verifyJwtToken(bearer, Date.now());
  return ok ? 200 : 401;
}
`,
    "utf8",
  );

  await writeFile(
    join(root, "src", "ui", "SessionBadge.tsx"),
    `import React from "react";
import { handleProtectedRequest } from "@/api/handler";

export function SessionBadgeView(): string {
  void handleProtectedRequest("demo");
  return "ok";
}

export function AppShell({ token }: { token: string }): unknown {
  return <SessionBadgeView />;
}
`,
    "utf8",
  );
}

describe("Context Engine V2 core capabilities", () => {
  it("indexes with cAST, unicode61/trigram FTS5, tsconfig alias reference graph, quantized vectors, dirty overlays and WAL persistence", async () => {
    const workspace = await makeTempDir("zcode-ce-v2-ws-");
    const cacheDir = await makeTempDir("zcode-ce-v2-cache-");
    await seedFixtureWorkspace(workspace);

    const engine = createContextEngine({ cacheDir });
    try {
      await engine.refresh(workspace);

      const status = engine.getStatus(workspace);
      expect(status.ready).toBe(true);
      expect(status.backend).toBe("sqlite-v2");
      expect(status.fileCount).toBe(4);
      expect(status.symbolCount).toBeGreaterThanOrEqual(4);
      expect(status.chunkCount ?? 0).toBeGreaterThanOrEqual(4);
      expect(status.edgeCount ?? 0).toBeGreaterThanOrEqual(3);

      // 1. Trigram 精确报错码字面检索 + cAST JSDoc 保留
      const trigramRes = await engine.queryContext({
        workspacePath: workspace,
        query: "ERR_TOKEN_EXPIRED_401",
      });
      expect(trigramRes.items.length).toBeGreaterThan(0);
      expect(trigramRes.items[0]!.filePath).toBe("src/auth/verify.ts");
      expect(trigramRes.items[0]!.snippet).toContain("校验访问令牌与会话过期状态");
      expect(trigramRes.items[0]!.matchReasons).toContain("trigram");

      // 2. 中文关键词 + >48 词之后的定义检索（验证 unicode61 CJK + 解除 48 词截断）
      const cjkRes = await engine.queryContext({
        workspacePath: workspace,
        query: "访问令牌 过期状态",
      });
      expect(cjkRes.items.some((item) => item.filePath === "src/auth/verify.ts")).toBe(true);

      // 3. tsconfig `@/*` 跨文件解析 + AST 引用图（call & jsx）
      const refs = await engine.traceReferences({
        workspacePath: workspace,
        symbol: "verifyJwtToken",
      });
      expect(refs.definitions.some((d) => d.filePath === "src/auth/verify.ts")).toBe(true);
      expect(
        refs.callSites.some(
          (site) => site.filePath === "src/api/handler.ts" && site.kind === "call",
        ),
      ).toBe(true);

      const jsxRefs = await engine.traceReferences({
        workspacePath: workspace,
        symbol: "SessionBadgeView",
      });
      expect(
        jsxRefs.callSites.some(
          (site) => site.filePath === "src/ui/SessionBadge.tsx" && site.kind === "jsx",
        ),
      ).toBe(true);

      // 4. PageRank RepoMap（以 handler.ts 为焦点时应包含导入链核心符号）
      const repoMap = await engine.getRepoSymbolMap({
        workspacePath: workspace,
        focusFiles: ["src/api/handler.ts"],
        budgetTokens: 800,
      });
      expect(repoMap.fileCount).toBeGreaterThanOrEqual(2);
      expect(repoMap.text).toContain("verifyJwtToken");
      expect(repoMap.text).toContain("handleProtectedRequest");

      // 5. 量化语义向量（1-bit Hamming + Int8 精排）热注入与无重叠词语义召回
      engine.updateRetrievalConfig({ embeddingProvider: createDeterministicEmbedder() });
      // indexing 只回答代码构建进度；向量先写文件、后写切片，等待实际切片提交再查。
      await expect.poll(() => engine.getStatus(workspace).vectorCount, { timeout: 5_000 }).toBeGreaterThan(0);

      const semRes = await engine.queryContext({
        workspacePath: workspace,
        query: "session expiration clock check",
        mode: "semantic",
      });
      expect(semRes.usedVectors).toBe(true);
      expect(
        semRes.items.some((item) => item.matchReasons?.includes("semantic_vector")),
      ).toBe(true);

      // 6. 实时未保存 dirtyOverlays（无需落盘即命中）
      const dirtyRes = await engine.queryContext({
        workspacePath: workspace,
        query: "unsavedEmergencyRotation",
        dirtyOverlays: [
          {
            filePath: "src/api/handler.ts",
            content: `export function unsavedEmergencyRotation(): void {\n  // live unsaved edit\n}\n`,
          },
        ],
      });
      expect(dirtyRes.items[0]?.isDirtyOverlay).toBe(true);
      expect(dirtyRes.items[0]?.matchReasons).toContain("dirty_overlay");
      expect(dirtyRes.items[0]?.snippet).toContain("unsavedEmergencyRotation");

      // 7. 增量文件变更 sync（不触发全仓扫描即可立即可检）
      await writeFile(
        join(workspace, "src", "auth", "revocation.ts"),
        `export function revokeTenantCredentials(tenantId: string): boolean {\n  return tenantId.length > 0;\n}\n`,
        "utf8",
      );
      await engine.applyFileChanges(workspace, ["src/auth/revocation.ts"]);
      const afterIncremental = await engine.queryContext({
        workspacePath: workspace,
        query: "revokeTenantCredentials",
      });
      expect(afterIncremental.items[0]?.filePath).toBe("src/auth/revocation.ts");
    } finally {
      await engine.dispose();
    }

    // 8. 跨实例共享 SQLite WAL (`context-v2.sqlite`) 秒开复原
    const secondEngine = createContextEngine({ cacheDir });
    try {
      // 冷快照没有句柄，不据此判断磁盘库为空；首次检索必须直接命中旧库而非后台重建。
      expect(secondEngine.getStatus(workspace)).toMatchObject({
        ready: false, indexing: false, indexState: "idle", fileCount: 0,
      });
      const restored = await secondEngine.queryContext({
        workspacePath: workspace,
        query: "revokeTenantCredentials",
        mode: "lexical",
      });
      expect(restored.items[0]?.filePath).toBe("src/auth/revocation.ts");
      const persistedStatus = secondEngine.getStatus(workspace);
      expect(persistedStatus.indexing).toBe(false);
      expect(persistedStatus.ready).toBe(true);
      expect(persistedStatus.backend).toBe("sqlite-v2");
      expect(persistedStatus.fileCount).toBe(5);
      expect(CONTEXT_SQLITE_FILE).toBe("context-v2.sqlite");
    } finally {
      await secondEngine.dispose();
    }
  }, 30_000);

  it("supports HTTP Ollama (/api/embed + legacy fallback) and OpenAI-compatible embedding endpoints & shared index root", async () => {
    const customRoot = join(tmpdir(), "zcode-shared-root-check");
    expect(resolveSharedContextIndexRootDir({ env: { [ZCODE_CONTEXT_INDEX_ROOT_ENV]: customRoot } })).toBe(customRoot);

    let legacyFallbackHit = false;
    let bearerTokenSeen = "";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
        if (req.url === "/ollama-modern/api/embed") {
          const inputs = Array.isArray(body.input) ? body.input : [];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ embeddings: inputs.map(() => [0.5, 0.25, 0.75, 0.1]) }));
          return;
        }
        if (req.url === "/ollama-legacy/api/embed") {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        if (req.url === "/ollama-legacy/api/embeddings") {
          legacyFallbackHit = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }));
          return;
        }
        if (req.url === "/openai/v1/embeddings") {
          bearerTokenSeen = String(req.headers.authorization ?? "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [
                { index: 1, embedding: [0.9, 0.1] },
                { index: 0, embedding: [0.2, 0.8] },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const modernTest = await testEmbeddingProviderConnection({
        enabled: true,
        provider: "ollama",
        baseUrl: `${base}/ollama-modern`,
        model: "nomic-embed-text",
      });
      expect(modernTest.ok).toBe(true);
      expect(modernTest.dimensions).toBe(4);

      const legacyProvider = createHttpEmbeddingProvider({
        enabled: true,
        provider: "ollama",
        baseUrl: `${base}/ollama-legacy`,
        model: "all-minilm",
      });
      expect(legacyProvider).not.toBeNull();
      const legacyVecs = await legacyProvider!.embed(["hello"], "query");
      expect(legacyFallbackHit).toBe(true);
      expect(legacyVecs[0]?.length).toBe(3);

      const openaiProvider = createHttpEmbeddingProvider(
        {
          enabled: true,
          provider: "openai-compatible",
          baseUrl: `${base}/openai/v1`,
          model: "text-embedding-3-small",
        },
        "secret-embed-key",
      );
      expect(openaiProvider).not.toBeNull();
      const sortedVecs = await openaiProvider!.embed(["first", "second"], "document");
      expect(bearerTokenSeen).toBe("Bearer secret-embed-key");
      expect(Array.from(sortedVecs[0] ?? []).map((n) => Math.round(n * 10) / 10)).toEqual([0.2, 0.8]);
      expect(Array.from(sortedVecs[1] ?? []).map((n) => Math.round(n * 10) / 10)).toEqual([0.9, 0.1]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports V2.1 /v1/rerank cross-encoder, dual-granularity file vectors, and Git co-change fusion", async () => {
    const workspace = await makeTempDir("zcode-ctx-v21-ws-");
    const cacheDir = await makeTempDir("zcode-ctx-v21-cache-");
    await mkdir(join(workspace, "src", "web"), { recursive: true });
    await mkdir(join(workspace, "src", "api"), { recursive: true });
    await mkdir(join(workspace, "src", "noise"), { recursive: true });

    const runGit = (args: string[]) =>
      execFileAsync("git", args, { cwd: workspace, windowsHide: true });

    await runGit(["init"]);
    await runGit(["config", "user.name", "ZCode Test"]);
    await runGit(["config", "user.email", "test@example.com"]);

    const richPayButtonV1 = [
      "export interface CheckoutPayload {",
      "  orderId: string;",
      "  currency: string;",
      "  amountCents: number;",
      "  locale: string;",
      "}",
      "",
      "export function buildCheckoutPayload(rawId: string, amountCents: number): CheckoutPayload {",
      "  return { orderId: rawId, currency: 'USD', amountCents, locale: 'en-US' };",
      "}",
      "",
      "export function renderPayButton(orderId: string, amountCents = 100): string {",
      "  const payload = buildCheckoutPayload(orderId, amountCents);",
      "  return `${payload.orderId}:${payload.currency}:${payload.amountCents}`;",
      "}",
    ].join("\n");

    const richInvoiceHookV1 = [
      "package api",
      "",
      "type WebhookReceipt struct {",
      "\tOrderID string",
      "\tAccepted bool",
      "\tReason string",
      "}",
      "",
      "func ValidateWebhookHeader(signature string, payloadLen int) bool {",
      "\treturn signature != \"\" && payloadLen > 0",
      "}",
      "",
      "func DispatchSettlementWebhook(id string, signature string) WebhookReceipt {",
      "\tif !ValidateWebhookHeader(signature, len(id)) {",
      "\t\treturn WebhookReceipt{OrderID: id, Accepted: false, Reason: \"unauthorized\"}",
      "\t}",
      "\treturn WebhookReceipt{OrderID: id, Accepted: true, Reason: \"settled\"}",
      "}",
    ].join("\n");

    await writeFile(join(workspace, "src", "web", "payButton.ts"), richPayButtonV1, "utf8");
    await writeFile(join(workspace, "src", "api", "invoiceHook.go"), richInvoiceHookV1, "utf8");
    await runGit(["add", "src/web/payButton.ts", "src/api/invoiceHook.go"]);
    await runGit(["commit", "-m", "feat: add initial pay button and invoice webhook"]);

    // 同一双文件二次共改，强化 cochange 边权；并附加一个 >24 文件的大格式化提交验证噪声过滤
    await writeFile(
      join(workspace, "src", "web", "payButton.ts"),
      richPayButtonV1.replace("return { orderId: rawId,", "return { orderId: rawId.trim(),"),
      "utf8",
    );
    await writeFile(
      join(workspace, "src", "api", "invoiceHook.go"),
      richInvoiceHookV1.replace("len(id) > 0", "len(id) > 2").replace("payloadLen > 0", "payloadLen > 2"),
      "utf8",
    );
    await runGit(["add", "src/web/payButton.ts", "src/api/invoiceHook.go"]);
    await runGit(["commit", "-m", "fix: trim order id across pay button and invoice webhook"]);

    for (let i = 0; i < 26; i += 1) {
      await writeFile(
        join(workspace, "src", "noise", `item-${String(i).padStart(2, "0")}.ts`),
        `export const noise_${i} = ${i};\n`,
        "utf8",
      );
    }
    await runGit(["add", "src/noise"]);
    await runGit(["commit", "-m", "chore: bulk generated noise fixtures"]);

    let seenRerankAuth = "";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body =
          chunks.length > 0
            ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                documents?: string[];
              })
            : {};
        if (req.url === "/gateway/v1/rerank") {
          seenRerankAuth = String(req.headers.authorization ?? "");
          const docs = Array.isArray(body.documents) ? body.documents : [];
          // 刻意倒序返回相关性，让含 invoiceHook / verifySessionCookie 的候选排到最前
          const results = docs
            .map((doc, index) => ({
              index,
              relevance_score:
                doc.includes("DispatchSettlementWebhook") || doc.includes("verifySessionCookie")
                  ? 0.94
                  : 0.12,
            }))
            .sort((a, b) => b.relevance_score - a.relevance_score);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ results }));
          return;
        }
        if (req.url === "/failing/v1/rerank") {
          res.writeHead(500);
          res.end("rerank upstream unavailable");
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    let sawEnrichedSummaryEmbed = false;
    let enrichedSummaryCommitted = false;
    const summaryEmbedder: ContextEmbeddingProvider = {
      modelKey: "test:summary-16d",
      dimensions: 16,
      async embed(texts, inputType) {
        return texts.map((text) => {
          const vec = new Float32Array(16).fill(0.05);
          if (text.includes("bilingual-invoice-orchestrator")) {
            if (inputType === "document") sawEnrichedSummaryEmbed = true;
            vec[12] += 0.95;
          }
          if (text.includes("renderPayButton")) {
            vec[13] += 0.9;
          }
          return vec;
        });
      },
    };

    try {
      const probeResult = await testRerankProviderConnection(
        {
          enabled: true,
          baseUrl: `${base}/gateway/v1`,
          model: "bge-rr-v2-m3",
        },
        "secret-rerank-key",
      );
      expect(probeResult.ok).toBe(true);
      expect(probeResult.topScore).toBe(0.94);
      expect(seenRerankAuth).toBe("Bearer secret-rerank-key");

      const rerankProvider = createHttpRerankProvider(
        {
          enabled: true,
          baseUrl: `${base}/gateway/v1`,
          model: "bge-rr-v2-m3",
          topN: 8,
        },
        "secret-rerank-key",
      );

      let enrichCalls = 0;
      const engine = createContextEngine({
        cacheDir,
        embeddingProvider: summaryEmbedder,
        rerankProvider,
        contextualSummariesEnabled: true,
        onDidUpdateStatus: () => {
          if (sawEnrichedSummaryEmbed) enrichedSummaryCommitted = true;
        },
        fileSummaryEnricher: async ({ filePath }) => {
          enrichCalls += 1;
          if (filePath === "src/api/invoiceHook.go") {
            return "Handles bilingual-invoice-orchestrator settlement webhook dispatch";
          }
          if (filePath === "src/web/payButton.ts") {
            return "Renders checkout pay button component";
          }
          return null;
        },
      });

      try {
        await engine.refresh(workspace);
        await vi.waitFor(() => {
          const status = engine.getStatus(workspace);
          expect(status).toMatchObject({
            ready: true, indexing: false, vectorIndexing: false, lineageIndexing: false, rerankEnabled: true,
          });
          expect(enrichCalls).toBeGreaterThanOrEqual(2);
          expect(enrichedSummaryCommitted).toBe(true);
          expect(status.cochangeEdgeCount ?? 0).toBeGreaterThanOrEqual(1);
          expect(status.fileSummaryCount ?? 0).toBeGreaterThanOrEqual(2);
          expect(status.fileVectorCount ?? 0).toBeGreaterThanOrEqual(2);
        }, { timeout: 15_000 });

        // 1. 双粒度文件摘要向量 + /v1/rerank 交叉重排命中（源码中无 bilingual-invoice-orchestrator 字样）
        const summaryRes = await engine.queryContext({
          workspacePath: workspace,
          query: "bilingual-invoice-orchestrator",
          mode: "semantic",
        });
        expect(summaryRes.usedVectors).toBe(true);
        expect(summaryRes.usedFileSummaries).toBe(true);
        expect(summaryRes.usedRerank).toBe(true);
        const invoiceHit = summaryRes.items.find(
          (item) => item.filePath === "src/api/invoiceHook.go",
        );
        expect(invoiceHit).toBeDefined();
        expect(invoiceHit?.matchReasons).toContain("file_summary");
        expect(invoiceHit?.matchReasons).toContain("rerank");

        // 2. Rerank 服务故障时安全降级回 RRF，不阻断检索
        engine.updateRetrievalConfig({
          rerankProvider: createHttpRerankProvider({
            enabled: true,
            baseUrl: `${base}/failing/v1`,
            model: "bge-rr-v2-m3",
          }),
        });
        const degradedRes = await engine.queryContext({
          workspacePath: workspace,
          query: "bilingual-invoice-orchestrator",
          mode: "semantic",
        });
        expect(degradedRes.usedRerank ?? false).toBe(false);
        expect(
          degradedRes.items.every((item) => !item.matchReasons?.includes("rerank")),
        ).toBe(true);
        expect(
          degradedRes.items.some((item) => item.filePath === "src/api/invoiceHook.go"),
        ).toBe(true);

        // 3. Git Co-change 跨语言联动召回（payButton.ts -> invoiceHook.go），同时过滤 26 文件噪声提交
        const cochangeRes = await engine.queryContext({
          workspacePath: workspace,
          query: "renderPayButton",
          disableRerank: true,
          limit: 12,
        });
        const cochangedGo = cochangeRes.items.find(
          (item) => item.filePath === "src/api/invoiceHook.go",
        );
        expect(cochangedGo).toBeDefined();
        expect(cochangedGo?.matchReasons).toContain("cochange");
        const noiseHit = cochangeRes.items.find(
          (item) =>
            item.filePath.startsWith("src/noise/") && item.matchReasons?.includes("cochange"),
        );
        expect(noiseHit).toBeUndefined();
      } finally {
        await engine.dispose();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("cleans FTS5 & trigram rowid entries accurately on incremental update and deletion, and propagates retrieval config via configureContextEngineRetrieval", async () => {
    const workspace = await makeTempDir("ce-v2-fts-cli-");
    const cacheDir = await makeTempDir("ce-v2-fts-cli-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(
      join(workspace, "src", "alpha.ts"),
      'export function legacyEphemeralCheck(): string { return "zxq_legacy_991"; }\n',
      "utf8",
    );
    await writeFile(
      join(workspace, "src", "beta.ts"),
      'export function permanentSessionGuard(): string { return "stable_guard_beta"; }\n',
      "utf8",
    );

    const engine = createContextEngine({ cacheDir });
    try {
      await engine.refresh(workspace);
      // 标识符可以与 Object 原型同名，不能被当作可迭代的同义词列表。
      const prototypeName = await engine.queryContext({ workspacePath: workspace, query: "constructor" });
      expect(prototypeName.items).toEqual([]);
      const before = await engine.queryContext({
        workspacePath: workspace,
        query: "zxq_legacy_991",
        mode: "lexical",
      });
      expect(before.items.some((i) => i.filePath === "src/alpha.ts")).toBe(true);

      // Update alpha & verify old trigram/FTS tokens are removed while beta stays intact
      await writeFile(
        join(workspace, "src", "alpha.ts"),
        'export function renamedNewCheck(): string { return "mnp_fresh_882"; }\n',
        "utf8",
      );
      await engine.applyFileChanges(workspace, ["src/alpha.ts"]);
      const afterUpdateOld = await engine.queryContext({
        workspacePath: workspace,
        query: "zxq_legacy_991",
        mode: "lexical",
      });
      expect(afterUpdateOld.items.some((i) => i.filePath === "src/alpha.ts")).toBe(false);
      const afterUpdateNew = await engine.queryContext({
        workspacePath: workspace,
        query: "mnp_fresh_882",
        mode: "lexical",
      });
      expect(afterUpdateNew.items.some((i) => i.filePath === "src/alpha.ts")).toBe(true);
      const intactBeta = await engine.queryContext({
        workspacePath: workspace,
        query: "stable_guard_beta",
        mode: "lexical",
      });
      expect(intactBeta.items.some((i) => i.filePath === "src/beta.ts")).toBe(true);

      // Delete beta and confirm cleanup leaves alpha clean
      await rm(join(workspace, "src", "beta.ts"));
      await engine.applyFileChanges(workspace, ["src/beta.ts"]);
      const afterDeleteBeta = await engine.queryContext({
        workspacePath: workspace,
        query: "stable_guard_beta",
        mode: "lexical",
      });
      expect(afterDeleteBeta.items.length).toBe(0);
    } finally {
      await engine.dispose();
    }

    // Verify configureContextEngineRetrieval updates both already-created and newly-created CLI engines
    // 索引默认关闭（v3 M4）：CLI 引擎必须先显式启用，否则 getContextEngine 按设计拒绝创建。
    const cliContext = { workspaceRoot: workspace, contextIndexRoot: join(cacheDir, "cli-index") };
    await setContextIndexEnabledForWorkspace(cliContext, true);
    const existingCli = getContextEngine(cliContext);
    expect(existingCli.getStatus(workspace).vectorEnabled).toBe(false);

    configureContextEngineRetrieval({
      embeddingProvider: createDeterministicEmbedder(),
      rerankProvider: {
        modelKey: "test:rerank",
        async rerank(_q, docs) {
          return docs.map((_, idx) => ({ index: idx, score: 1 / (idx + 1) }));
        },
      },
      contextualSummariesEnabled: true,
    });
    expect(existingCli.getStatus(workspace).vectorEnabled).toBe(true);
    expect(existingCli.getStatus(workspace).rerankEnabled).toBe(true);

    const workspace2 = await makeTempDir("ce-v2-fts-cli-2-");
    const cliContext2 = { ...cliContext, workspaceRoot: workspace2 };
    await setContextIndexEnabledForWorkspace(cliContext2, true);
    const newCli = getContextEngine(cliContext2);
    expect(newCli.getStatus(workspace2).vectorEnabled).toBe(true);
    expect(newCli.getStatus(workspace2).rerankEnabled).toBe(true);

    configureContextEngineRetrieval({ embeddingProvider: null, rerankProvider: null });
    await disposeContextEngines();
  }, 30_000);

  it("resumes pending vectors and AI file summaries across restart, isolates failing chunks, and prioritizes source files", async () => {
    const workspace = await makeTempDir("ce-v2-resume-");
    const cacheDir = await makeTempDir("ce-v2-resume-cache-");
    await mkdir(join(workspace, "docs"), { recursive: true });
    await mkdir(join(workspace, "packages", "core", "src"), { recursive: true });

    await writeFile(
      join(workspace, "docs", "notes.md"),
      "# Documentation\nThis markdown guide explains general setup concepts.\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "packages", "core", "src", "service.ts"),
      `${Array.from({ length: 12 }, (_, i) => `export const VAL_${i} = ${i};`).join("\n")}\nexport function validateTokenSignature(token: string): boolean {\n  return token.length > 8 && token.startsWith("zcode_");\n}\n`,
      "utf8",
    );
    await writeFile(
      join(workspace, "packages", "core", "src", "poison.ts"),
      `export function poisonChunkMarker(): string {\n  return "POISON_PAYLOAD_TRIGGER";\n}\n`,
      "utf8",
    );

    // 首次建库不注入向量模型，留下待补算的切片和文件摘要。
    const firstBoot = createContextEngine({ cacheDir });
    try {
      await firstBoot.refresh(workspace);
      expect(firstBoot.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 3, vectorCount: 0 });
    } finally {
      await firstBoot.dispose();
    }

    const embedOrder: string[] = [];
    let firstEmbeddingStarted = false;
    const releaseFirstEmbedding = Promise.withResolvers<void>();
    const flakyEmbedder: ContextEmbeddingProvider = {
      modelKey: "test:resilient-16d",
      dimensions: 16,
      async embed(texts, inputType) {
        if (inputType === "document") {
          for (const t of texts) embedOrder.push(t);
          if (!firstEmbeddingStarted) {
            firstEmbeddingStarted = true;
            // 让冷读后的后台补算停在模型边界，验证 vectorIndexing 是真实运行态而非磁盘计数推断。
            await releaseFirstEmbedding.promise;
          }
          if (texts.some((t) => t.includes("POISON_PAYLOAD_TRIGGER"))) {
            throw new Error("HTTP 400: simulated oversized poison chunk");
          }
        }
        return texts.map(() => new Float32Array(16).fill(0.25));
      },
    };
    const enrichedPaths: string[] = [];
    const secondBoot = createContextEngine({
      cacheDir,
      embeddingProvider: flakyEmbedder,
      contextualSummariesEnabled: true,
      fileSummaryEnricher: async ({ filePath }) => {
        enrichedPaths.push(filePath);
        return `负责核心业务逻辑与校验 (${filePath})`;
      },
    });
    try {
      // 冷读状态不是补建授权；真正的检索请求才恢复上轮未完成的后台任务。
      expect(secondBoot.getLineageStatus(workspace)).toEqual({ indexedCommits: 0, indexing: false });
      expect(secondBoot.getStatus(workspace)).toMatchObject({
        ready: false,
        indexing: false,
        fileCount: 0,
        lastIndexedAt: null,
        lineageIndexing: false,
        vectorIndexing: false,
        readyChannels: { fts: false, symbols: false, graph: false, vectors: false },
        vectorCount: 0,
        fileVectorCount: 0,
      });
      expect(embedOrder).toEqual([]);
      expect(enrichedPaths).toEqual([]);
      await secondBoot.queryContext({
        workspacePath: workspace,
        query: "validateTokenSignature",
        mode: "lexical",
      });
      expect(secondBoot.getStatus(workspace).ready).toBe(true);
      await vi.waitFor(() => expect(firstEmbeddingStarted).toBe(true), { timeout: 5_000 });
      expect(secondBoot.getStatus(workspace)).toMatchObject({
        ready: true,
        indexing: false,
        vectorIndexing: true,
        vectorCount: 0,
      });
      releaseFirstEmbedding.resolve();
      await vi.waitFor(() => {
        const status = secondBoot.getStatus(workspace);
        expect(status).toMatchObject({ ready: true, indexing: false, vectorIndexing: false });
        expect(status.fileVectorCount).toBeGreaterThanOrEqual(3);
        // Poison chunk was isolated while remaining source & doc chunks succeeded
        expect(status.vectorCount).toBeGreaterThanOrEqual(2);
        expect(status.fileSummaryCount).toBeGreaterThanOrEqual(1);
      }, { timeout: 8_000 });
      // 核对实际增强的是源码，而非按设计只走文本的 Markdown。
      expect(enrichedPaths).toContain("packages/core/src/service.ts");
      expect(enrichedPaths).not.toContain("docs/notes.md");
      expect(embedOrder.some((text) => text.includes("POISON_PAYLOAD_TRIGGER"))).toBe(true);
      // Priority ordering puts packages/*.ts ahead of docs/*.md in chunk queue
      const docFirstCallIdx = embedOrder.findIndex((t) => t.includes("# Documentation"));
      const pkgFirstCallIdx = embedOrder.findIndex((t) => t.includes("export const VAL_0"));
      expect(pkgFirstCallIdx).toBeGreaterThanOrEqual(0);
      expect(docFirstCallIdx).toBeGreaterThan(pkgFirstCallIdx);
    } finally {
      releaseFirstEmbedding.resolve();
      await secondBoot.dispose();
    }
  }, 20_000);

  it("cancels a vector queue even when the embedding provider ignores AbortSignal", async () => {
    const workspace = await makeTempDir("ce-v2-vector-cancel-");
    const cacheDir = await makeTempDir("ce-v2-vector-cancel-cache-");
    await writeFile(join(workspace, "src.ts"), "export function cancellationProbe(): number { return 1; }\n", "utf8");

    const started = Promise.withResolvers<AbortSignal | undefined>();
    const finished = Promise.withResolvers<void>();
    const releaseEmbedding = Promise.withResolvers<void>();
    const ignoringEmbedder: ContextEmbeddingProvider = {
      modelKey: "test:ignores-abort-4d",
      dimensions: 4,
      async embed(texts, inputType, signal) {
        if (inputType === "document") {
          // 记录本代信号但故意不响应；写库侧必须自行拦住迟到结果。
          started.resolve(signal);
          await releaseEmbedding.promise;
          finished.resolve();
        }
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };
    const engine = createContextEngine({ cacheDir, embeddingProvider: ignoringEmbedder });
    try {
      await engine.refresh(workspace);
      const signal = await started.promise;
      expect(signal?.aborted).toBe(false);
      const { lastIndexedAt } = engine.getStatus(workspace);
      expect(lastIndexedAt).toBeGreaterThan(0);
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: true, indexing: false, vectorIndexing: true, vectorCount: 0, fileVectorCount: 0,
      });
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");

      engine.cancel(workspace);
      // 首批先写文件向量，只检查切片数会漏掉迟到的文件向量；取消也不能撤掉代码完成代。
      const cancelled = {
        ready: true, indexing: false, vectorIndexing: false, vectorCount: 0, fileVectorCount: 0,
        lastIndexedAt, readyChannels: { vectors: false },
      };
      expect(signal?.aborted).toBe(true);
      expect(engine.getStatus(workspace)).toMatchObject(cancelled);
      releaseEmbedding.resolve();
      await finished.promise;
      // provider 内部 resolve 早于调用方的 await 续体；到下一轮再看同步 SQLite 提交结果。
      await nextTurn();
      expect(engine.getStatus(workspace)).toMatchObject(cancelled);
    } finally {
      releaseEmbedding.resolve();
      await engine.dispose();
    }
  }, 15_000);
  it("guards HTTP /v1/embeddings and /v1/rerank against empty inputs, dangling UTF-16 surrogates, and out-of-range top_n", async () => {
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        input?: string[];
        query?: string;
        documents?: string[];
        top_n?: number;
      };
      if (req.url === "/v1/embeddings") {
        if (!Array.isArray(body.input) || body.input.some((t) => !t.trim())) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { code: "invalid_input", message: "empty entry" } }));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: body.input.map((t, index) => ({
              index,
              embedding: [t.length, index + 1, 0.5, 0.25],
            })),
          }),
        );
        return;
      }
      if (req.url === "/v1/rerank") {
        if (
          !body.query?.trim() ||
          !Array.isArray(body.documents) ||
          body.documents.some((d) => !d.trim()) ||
          typeof body.top_n !== "number" ||
          body.top_n < 1 ||
          body.top_n > body.documents.length
        ) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { code: "invalid_top_n_or_docs" } }));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            results: body.documents.map((_d, index) => ({
              index,
              relevance_score: 0.9 - index * 0.1,
            })),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolveReady) => srv.listen(0, "127.0.0.1", () => resolveReady()));
    const addr = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    try {
      const embedder = createHttpEmbeddingProvider({
        enabled: true,
        provider: "openai-compatible",
        baseUrl,
        model: "emb-qwen3",
      });
      const vecs = await embedder!.embed(["", "valid\u0000code", "   \n  "], "document");
      expect(vecs).toHaveLength(3);
      expect(vecs[0]!.length).toBe(0);
      expect(vecs[1]!.length).toBe(4);
      expect(vecs[2]!.length).toBe(0);

      const reranker = createHttpRerankProvider({
        enabled: true,
        baseUrl,
        model: "bge-rr-v2-m3",
      });
      const ranked = await reranker!.rerank(
        "find handler",
        ["", "doc_one\u0000x", "  ", "doc_two"],
        99,
      );
      expect(ranked.map((h) => h.index)).toEqual([1, 3]);
    } finally {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
  });

  it("trips 429 circuit breaker after a single rate-limit error without blocking chunk vectorization", async () => {
    const tmp = await makeTempDir("zcode-ce-ratelimit-");
    const workspace = join(tmp, "repo");
    const cacheDir = join(tmp, "cache");
    await mkdir(join(workspace, "src"), { recursive: true });
    for (const name of ["alpha", "beta", "gamma", "delta"]) {
      await writeFile(
        join(workspace, "src", `${name}.ts`),
        [
          `export interface ${name}Payload { id: string; timestamp: number; retryCount: number; }`,
          `export function ${name}Handler(input: ${name}Payload, mode: "fast" | "strict"): string {`,
          `  const normalized = input.id.trim().toLowerCase();`,
          `  if (!normalized || input.retryCount > 3) return "${name}-fallback";`,
          `  return \`\${normalized}:\${mode}:\${input.timestamp}:${name}\`;`,
          `}`,
          `export const ${name}DefaultTimeoutMs = 30_000;`,
        ].join("\n"),
        "utf8",
      );
    }
    const embedder: ContextEmbeddingProvider = {
      modelKey: "test:fast-chunks-16d",
      dimensions: 16,
      async embed(texts) {
        return texts.map(() => new Float32Array(16).fill(0.5));
      },
    };
    let enrichCalls = 0;
    const releaseSummary = Promise.withResolvers<void>();
    const afterLimit = Promise.withResolvers<void>();
    let rateLimited = false;
    const engine = createContextEngine({
      cacheDir,
      embeddingProvider: embedder,
      contextualSummariesEnabled: true,
      fileSummaryEnricher: async () => {
        enrichCalls += 1;
        await releaseSummary.promise;
        rateLimited = true;
        throw new Error("HTTP 429: Organization has reached its maximum number of concurrent requests.");
      },
      onDidUpdateStatus: () => {
        if (rateLimited) afterLimit.resolve();
      },
    });
    try {
      await engine.refresh(workspace);
      const { lastIndexedAt } = engine.getStatus(workspace);
      // 摘要挂起时切片必须能全部提交。此后再释放 429，下一次状态通知才是队列收尾而非切片进度。
      await vi.waitFor(() => {
        const status = engine.getStatus(workspace);
        expect(enrichCalls).toBe(1);
        expect(status.vectorCount).toBeGreaterThanOrEqual(4);
        expect(status.vectorCount).toBe(status.chunkCount);
        expect(status).toMatchObject({ ready: true, indexing: false, vectorIndexing: true, lastIndexedAt });
      }, { timeout: 8_000 });
      releaseSummary.resolve();
      await afterLimit.promise;
      const status = engine.getStatus(workspace);
      expect(status).toMatchObject({
        ready: true, indexing: false, vectorIndexing: false, lastIndexedAt, fileVectorCount: 4, fileSummaryCount: 0,
      });
      expect(status.vectorCount).toBeGreaterThanOrEqual(4);
      expect(enrichCalls).toBe(1);
    } finally {
      releaseSummary.resolve();
      await engine.dispose();
    }
  }, 15_000);
});
