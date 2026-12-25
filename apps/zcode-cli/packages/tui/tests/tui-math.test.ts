import assert from "node:assert/strict";
import test from "node:test";
import { latexToUnicode, renderMathInText } from "../src/app-math.js";
import { MarkdownText } from "../src/app-markdown.js";

// 纯函数用例：不依赖 OpenTUI 渲染后端，Node 下必须全绿。
// 规则见 docs/specs/tui-math-resume.md：无法识别的公式整体原样保留，代码内不转换。

test("converts every supported delimiter pair", () => {
  assert.equal(renderMathInText("$x + 1$"), "x + 1");
  assert.equal(renderMathInText("$$x + 1$$"), "x + 1");
  assert.equal(renderMathInText(String.raw`\(x + 1\)`), "x + 1");
  assert.equal(renderMathInText(String.raw`\[x + 1\]`), "x + 1");
  assert.equal(renderMathInText("before $x$ after"), "before x after");
});

test("converts greek letters and common operators", () => {
  assert.equal(renderMathInText(String.raw`$\alpha + \beta \times \gamma$`), "α + β × γ");
  assert.equal(renderMathInText(String.raw`$\Delta \le \Omega \ne \infty$`), "Δ ≤ Ω ≠ ∞");
  assert.equal(renderMathInText(String.raw`$a \cdot b \pm c$`), "a · b ± c");
});

test("converts fractions and roots with readable parentheses", () => {
  assert.equal(renderMathInText(String.raw`$\frac{1}{2}$`), "1/2");
  assert.equal(renderMathInText(String.raw`$\frac{a+b}{2}$`), "(a+b)/2");
  assert.equal(renderMathInText(String.raw`$\dfrac{x}{y}$`), "x/y");
  assert.equal(renderMathInText(String.raw`$\sqrt{x}$`), "√x");
  assert.equal(renderMathInText(String.raw`$\sqrt{x+1}$`), "√(x+1)");
  assert.equal(renderMathInText(String.raw`$\sqrt[3]{x}$`), "∛x");
  assert.equal(renderMathInText(String.raw`$\sqrt[4]{x}$`), "∜x");
  assert.equal(renderMathInText(String.raw`$\sqrt[5]{x}$`), "⁵√x");
});

test("keeps text-like commands literal and formats binomials", () => {
  assert.equal(renderMathInText(String.raw`$\text{if } x > 0$`), "if  x > 0");
  assert.equal(renderMathInText(String.raw`$\operatorname{sgn}(x)$`), "sgn(x)");
  assert.equal(renderMathInText(String.raw`$\binom{n}{k}$`), "C(n, k)");
});

test("converts subscripts and superscripts, falling back to markers when unicode lacks them", () => {
  assert.equal(renderMathInText("$x^2$"), "x²");
  assert.equal(renderMathInText("$x^{n+1}$"), "xⁿ⁺¹");
  assert.equal(renderMathInText("$a_1$"), "a₁");
  assert.equal(renderMathInText(String.raw`$\sum_{i=1}^{n} i$`), "∑ᵢ₌₁ⁿ i");
  assert.equal(renderMathInText("$a_{i,j}$"), "a_(i,j)");
});

test("converts sums, integrals, arrows and set symbols", () => {
  assert.equal(renderMathInText(String.raw`$\int_0^1 f$`), "∫₀¹ f");
  assert.equal(renderMathInText(String.raw`$A \rightarrow B \Rightarrow C$`), "A → B ⇒ C");
  assert.equal(renderMathInText(String.raw`$x \in A \cup B$`), "x ∈ A ∪ B");
  assert.equal(renderMathInText(String.raw`$x \notin \emptyset$`), "x ∉ ∅");
  assert.equal(renderMathInText(String.raw`$x \in \mathbb{R}$`), "x ∈ ℝ");
});

test("keeps unclosed delimiters as raw text so streaming never eats content", () => {
  for (const raw of ["$x + y", "$$x + y", String.raw`\(x + y`, String.raw`\[x + y`]) {
    assert.equal(renderMathInText(raw), raw);
  }
  // 流式中间态：先原样，闭合后再转换
  assert.equal(renderMathInText("text $\\alph"), "text $\\alph");
  assert.equal(renderMathInText("text $\\alpha$"), "text α");
});

test("skips fenced code blocks and inline code spans", () => {
  const fenced = ["```ts", "const x = '$a$';", "```", "$b$"].join("\n");
  assert.equal(renderMathInText(fenced), ["```ts", "const x = '$a$';", "```", "b"].join("\n"));

  const tildes = ["~~~", "$a$", "~~~", "$b$"].join("\n");
  assert.equal(renderMathInText(tildes), ["~~~", "$a$", "~~~", "b"].join("\n"));

  // 未闭合围栏按“到文末都是代码”处理
  const unclosedFence = ["```", "$a$", "$b$"].join("\n");
  assert.equal(renderMathInText(unclosedFence), unclosedFence);

  assert.equal(renderMathInText("use `$x$` verbatim"), "use `$x$` verbatim");
  assert.equal(renderMathInText("use `$x$` then $y$"), "use `$x$` then y");
});

test("keeps unsupported formulas byte-for-byte instead of dropping content", () => {
  const unsupported = [
    String.raw`$\begin{matrix} a & b \end{matrix}$`,
    String.raw`$\unknowncommand{x}$`,
    String.raw`$\frac{1}{$`,
    String.raw`$x^{$`,
    String.raw`$a \\ b$`,
    String.raw`$\frac12$`,
  ];
  for (const raw of unsupported) {
    assert.equal(renderMathInText(raw), raw);
  }
});

test("does not treat currency as math", () => {
  assert.equal(renderMathInText("Costs $5 and $10 total"), "Costs $5 and $10 total");
  assert.equal(renderMathInText("price is $3.50"), "price is $3.50");
  assert.equal(renderMathInText("escaped \\$5"), "escaped \\$5");
});

test("converts display math that spans multiple lines", () => {
  // 公式体外层空白被裁掉，内部换行原样保留
  assert.equal(renderMathInText("$$\na = b\n$$"), "a = b");
  assert.equal(
    renderMathInText(String.raw`\[
a + b
\]`),
    "a + b",
  );
  assert.equal(renderMathInText("before\n$$a\nb$$\nafter"), "before\na\nb\nafter");
});

test("keeps markdown table cells and nested fractions readable", () => {
  assert.equal(renderMathInText("| $x$ | y |"), "| x | y |");
  assert.equal(
    renderMathInText(String.raw`$\frac{\frac{1}{2}}{3}$`),
    "(1/2)/3",
  );
  assert.equal(renderMathInText(String.raw`$\left\{ x \right\}$`), "{ x }");
});

test("strips ansi escapes and control characters from converted formulas", () => {
  const converted = renderMathInText("$a\u001b[2Jb$");
  assert.equal(converted, "ab");
  assert.equal(converted.includes("\u001b"), false);

  const withNul = latexToUnicode("x\u0000y");
  assert.equal(withNul, "xy");
});

test("is idempotent and only rewrites math segments", () => {
  const source = "## title\n\n$\\alpha$ and `$beta$` and\n\n```\n$\\gamma$\n```";
  const once = renderMathInText(source);

  assert.equal(renderMathInText(once), once);
  assert.equal(once, "## title\n\nα and `$beta$` and\n\n```\n$\\gamma$\n```");
});

test("latexToUnicode falls back to the original formula", () => {
  assert.equal(latexToUnicode(String.raw`\alpha`), "α");
  assert.equal(latexToUnicode(String.raw`\weirdmacro`), String.raw`\weirdmacro`);
  assert.equal(latexToUnicode(""), "");
  assert.equal(latexToUnicode("   "), "   ");
});

test("plain and degraded text modes stay readable", () => {
  const node = MarkdownText({
    content: String.raw`energy: $E = mc^2$`,
    mode: "plain",
  });

  assert.equal(node.type, "text");
  assert.deepEqual(collectTextLines(node), ["energy: E = mc²"]);
});

test("markdown rows pass converted math into the markdown renderer", () => {
  // 渲染后端不可用时 MarkdownText 降级为 text，这里只断言内容已经转换过，
  // 不断言节点类型，避免测试依赖 OpenTUI 原生 markdown 是否可用。
  const node = MarkdownText({
    content: String.raw`$\sum_{i=1}^{n} i^2$`,
    mode: "plain",
  });

  assert.deepEqual(collectTextLines(node), ["∑ᵢ₌₁ⁿ i²"]);
});

function collectTextLines(node: unknown): string[] {
  const lines: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      lines.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (typeof value === "object" && value !== null && "props" in value) {
      const element = value as { props?: { children?: unknown } };
      visit(element.props?.children);
    }
  };

  visit(node);
  return lines;
}
