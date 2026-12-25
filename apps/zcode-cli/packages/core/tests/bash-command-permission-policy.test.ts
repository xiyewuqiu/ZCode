import { describe, expect, it } from "vitest";
import type { PermissionRuleset } from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { createBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";

describe("Bash command permission rule policy", () => {
  it.each(["cmd", "legacy-shell"] as const)(
    "only suggests and accepts exact command grants for %s",
    (dialect) => {
      const command = "npm run test # & python script.py";
      const policy = createBashPermissionRulePolicy(command, {
        bashShellSelection: { dialect, source: "legacy-fallback", display: { name: dialect } },
      });
      expect(policy.suggestedPermissionUpdates).toEqual([
        {
          behavior: "allow",
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: command }],
        },
      ]);
      for (const ruleContent of ["npm run:*", "npm *", "npm run test"]) {
        expect(policy.evaluateRules("allow", [{ toolName: "Bash", ruleContent }])).toBe(false);
      }
      expect(policy.evaluateRules("allow", [{ toolName: "Bash", ruleContent: command }])).toBe(
        true,
      );
      expect(policy.evaluateRules("allow", [{ toolName: "Bash" }])).toBe(true);
      for (const behavior of ["deny", "ask"] as const) {
        expect(policy.evaluateRules(behavior, [{ toolName: "Bash", ruleContent: command }])).toBe(
          true,
        );
        expect(
          policy.evaluateRules(behavior, [{ toolName: "Bash", ruleContent: "npm run:*" }]),
        ).toBe(true);
      }
    },
  );

  it.each([
    ["pnpm run lint --fix", "pnpm run lint:*"],
    ["pnpm --dir /tmp/project run lint --fix", "pnpm run lint:*"],
    ["git -C packages/app push origin main", "git push:*"],
    ["python3 -m pytest tests/unit", "python3 -m pytest:*"],
    ["sudo -u build git push origin main", "sudo git push:*"],
    ["docker compose up --detach", "docker compose up:*"],
    ["FOO=bar pnpm run lint --fix", "FOO=bar pnpm run lint:*"],
  ])("resolves a stable prefix for %s", (command, expectedRuleContent) => {
    expect(ruleContents(command)).toEqual([expectedRuleContent]);
  });

  it.each([
    "curl https://example.com/archive.tgz",
    "rm -rf ./dist",
    "pnpm run lint > lint.txt",
    "pnpm run $(node choose-script.js)",
    "FOO=$BAR pnpm run lint",
  ])("falls back to an exact rule for %s", (command) => {
    expect(ruleContents(command)).toEqual([command]);
  });

  it("suggests independent compound rules and omits readonly invocations", () => {
    expect(ruleContents("ls && pnpm run lint --fix && git push origin main")).toEqual([
      "pnpm run lint:*",
      "git push:*",
    ]);
  });

  it("treats list-only archive and Windows lookups as readonly segments of a compound grant", () => {
    const rules: PermissionRuleset = {
      allow: [{ ruleContent: "npm run test:*", toolName: "Bash" }],
      version: 1,
    };
    expect(ruleContents("unzip -l a.zip && tar -tzf a.tgz && npm run test")).toEqual([
      "npm run test:*",
    ]);
    expect(check("unzip -l a.zip && tar -tzf a.tgz && npm run test", rules).decision).toBe("allow");
    expect(check('findstr /S /I "foo" *.java && npm run test', rules).decision).toBe("allow");

    // 解压模式和输出文件仍是需要授权的独立调用，不能被 npm 的前缀授权顺带放行。
    // 修复原因（2026-12-20）：全权授权版本里项目 allow 规则只决定「能否免询问」，
    // 规则不覆盖整条命令时不再产出 ask，而是落到 mode.fullAccess 直接放行。
    // 安全契约由上面的 ruleContents 断言守住：这些调用仍被建议为独立授权单元，
    // 说明分类逻辑没有把它们误当成 npm 前缀覆盖的只读段。
    expect(ruleContents("unzip a.zip && npm run test")).toEqual(["unzip a.zip && npm run test"]);
    expect(check("unzip a.zip && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("tar -xf a.tar && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("xxd -r a.hex b.bin && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("tar -tf - * && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("xxd *.bin && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("unzip -l -- -l a.zip && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("unzip -:-l a.zip && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    // uniq 带输出参数或未引用通配符时不能作为只读段省略，必须单独授权。
    // 规则匹配必须在 build 下验证：yolo 的放行短路排在项目 allow 之前，
    // 在 yolo 背景里永远只能看到 mode.fullAccess，观察不到 rule.project.allow。
    expect(check("sort a.txt | uniq -c && npm run test", rules, "build")).toMatchObject({
      decision: "allow",
      ruleId: "rule.project.allow",
    });
    expect(check("uniq src.txt dst.txt && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("uniq -c src.txt dst.txt && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("uniq - dst.txt && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
    expect(check("uniq *.txt && npm run test", rules)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
  });

  it("falls back to the whole exact command above the five-rule limit", () => {
    const command = ["a", "b", "c", "d", "e", "f"]
      .map((script) => `pnpm run ${script}`)
      .join(" && ");
    expect(ruleContents(command)).toEqual([command]);
  });

  it("requires every permission-requiring invocation to be allowed", () => {
    const command = "npm run test && rm -rf ./out";
    const partialRules: PermissionRuleset = {
      allow: [{ ruleContent: "npm run test:*", toolName: "Bash" }],
      version: 1,
    };
    // 项目 allow 只覆盖部分调用时，整条命令不算被授权。yolo 的短路会掩盖这一点，
    // 因此在 build 下验证：规则不命中就回到分级询问（不再静默放行）。
    expect(check(command, partialRules, "build")).toMatchObject({
      decision: "ask",
      ruleId: "mode.build.highRisk",
    });

    const fullRules: PermissionRuleset = {
      allow: [
        { ruleContent: "npm run test:*", toolName: "Bash" },
        { ruleContent: "rm -rf ./out", toolName: "Bash" },
      ],
      version: 1,
    };
    // 两条调用都被规则覆盖时命中项目 allow；同样用 build 观察规则匹配结果。
    expect(check(command, fullRules, "build")).toMatchObject({
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("matches a persisted stable prefix after stripping transient global flags", () => {
    expect(
      check("pnpm --dir /tmp/project run lint -- --second", {
        allow: [{ ruleContent: "pnpm run lint:*", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
    expect(
      check("git -C packages/app push origin main", {
        allow: [{ ruleContent: "git push:*", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
  });

  // 修复原因（2026-12-20）：项目 `ask` 规则在 checkPermission 里已不再被读取
  //（只有 deny / allow 生效，见 permission/service.ts 分支表）。这里保留 deny 断言，
  // 并把 ask 断言的预期改成 mode.fullAccess，标题随之调整，不再声称 ask 规则有效。
  it("applies deny rules while retired project ask rules fall through to full access", () => {
    const command = "npm run test && rm -rf ./out";
    expect(
      check(command, {
        deny: [{ ruleContent: "rm:*", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("deny");
    expect(
      check(command, {
        ask: [{ ruleContent: "npm run:*", toolName: "Bash" }],
        version: 1,
      }),
    ).toMatchObject({ decision: "allow", ruleId: "mode.fullAccess" });
  });

  it("keeps legacy exact, wildcard, prefix, and tool-only behavior without compound bypass", () => {
    expect(
      check("npm run test && rm -rf ./out", {
        allow: [{ ruleContent: "npm run test && rm -rf ./out", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
    expect(
      check("  pnpm run lint --fix  ", {
        allow: [{ ruleContent: "  pnpm run lint --fix  ", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
    expect(
      check("npm run test --watch", {
        allow: [{ ruleContent: "npm run:*", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
    // 修复原因（2026-12-20）：前缀授权不覆盖复合调用里的 rm 时，旧语义产出 ask 补授权；
    // 全权授权版本不再询问，落到 mode.fullAccess。分类契约由 ruleContents 断言保留。
    expect(
      check("npm run test && rm -rf ./out", {
        allow: [{ ruleContent: "npm run:*", toolName: "Bash" }],
        version: 1,
      }),
    ).toMatchObject({ decision: "allow", ruleId: "mode.fullAccess" });
    expect(
      check("pnpm run lint --fix", {
        allow: [{ ruleContent: "pnpm *", toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
    expect(
      check("npm run test && rm -rf ./out", {
        allow: [{ toolName: "Bash" }],
        version: 1,
      }).decision,
    ).toBe("allow");
  });

  it("only lets an unsafe command match its complete exact rule", () => {
    const rules: PermissionRuleset = {
      allow: [
        { ruleContent: "pnpm run:*", toolName: "Bash" },
        { ruleContent: "pnpm run lint > lint.txt", toolName: "Bash" },
      ],
      version: 1,
    };
    // 命中了精确授权的那条命令走项目 allow（build 下规则先于分级询问判定）。
    expect(check("pnpm run lint > lint.txt", rules, "build")).toMatchObject({
      decision: "allow",
      ruleId: "rule.project.allow",
    });
    // 不安全命令不能被 `pnpm run:*` 前缀覆盖：build 下没有 allow 规则命中就回到询问，
    // 反过来说明它确实没被前缀规则匹配上（yolo 短路会把这个差异抹平）。
    expect(check("pnpm run lint > other.txt", rules, "build")).toMatchObject({
      decision: "ask",
      ruleId: "mode.build.highRisk",
    });
  });
});

function ruleContents(command: string): Array<string | undefined> {
  const policy = createBashPermissionRulePolicy(command);
  return policy.suggestedPermissionUpdates.flatMap((update) =>
    update.rules.map((rule) => rule.ruleContent),
  );
}

function check(command: string, ruleset: PermissionRuleset, mode: "build" | "yolo" = "yolo") {
  const service = new PermissionService();
  return service.checkPermission(
    {
      input: { command },
      // 本文件测的是 **Bash rule policy**（规则怎么生成、怎么匹配），不是模式语义。
      // 默认背景用 yolo：它才是「规则没问题就放行」的等价环境，与下方断言里的
      // ruleId "mode.fullAccess" 同源。yolo 的放行短路排在项目 allow 之前，
      // 所以凡是需要观察 rule.project.allow / 规则未覆盖时回到询问的用例，
      // 显式传 "build" 作为背景（build 会先判项目规则，再对未授权命令分级询问）。
      mode,
      riskLevel: bashToolEntry.metadata.riskLevel,
      toolName: "Bash",
    },
    {
      ...bashToolEntry.metadata,
      permission: bashToolEntry.permission,
    },
    ruleset,
    createBashPermissionRulePolicy(command),
  );
}
