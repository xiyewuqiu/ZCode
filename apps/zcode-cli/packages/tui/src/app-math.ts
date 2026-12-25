/**
 * LaTeX → Unicode 展示子集（纯函数，TUI 专用）。
 *
 * 为什么这么做：终端没有排版引擎，公式原样展示就是一堆反斜杠噪音；但渲染一个真正的
 * LaTeX 子集又需要二维布局。这里只做「够读」的一维 Unicode 投影：希腊字母、常用运算符、
 * 分数、根号、上下标、求和/积分、箭头、集合符号。不追求像素级还原。
 *
 * 三条硬规则（改动前先读 docs/specs/tui-math-resume.md）：
 * 1. 认不出来的公式**整体回退原文**。绝不部分转换，也绝不丢字符。
 * 2. 代码块、行内代码、转义美元号一律不碰，避免破坏 OpenTUI 原生 markdown 结构。
 * 3. 转换结果只含可见 Unicode 与常规空白：ANSI 转义和 C0/C1 控制字符在输出前剥掉，
 *    终端里不可能因为公式内容被注入控制序列。
 *
 * 转换是幂等的纯字符串映射，流式每帧全量重算也不引入状态；未闭合的定界符保持原文，
 * 下一帧闭合后才转换。
 */

type Reader = {
  index: number;
  text: string;
};

/** 希腊字母、运算符、箭头、大运算符与函数名。未登记的宏一律回退原文。 */
const SYMBOLS: Readonly<Record<string, string | undefined>> = {
  // 希腊字母（小写）
  alpha: "α", beta: "β", gamma: "γ", delta: "δ",
  epsilon: "ε", varepsilon: "ϵ", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ",
  omicron: "ο", pi: "π", varpi: "ϖ", rho: "ρ",
  varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ",
  upsilon: "υ", phi: "φ", varphi: "ϕ", chi: "χ",
  psi: "ψ", omega: "ω",
  // 希腊字母（大写）
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ",
  Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ",
  Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  // 运算符
  pm: "±", mp: "∓", times: "×", div: "÷",
  cdot: "·", ast: "∗", star: "⋆", circ: "∘",
  bullet: "∙", oplus: "⊕", ominus: "⊖", otimes: "⊗",
  odot: "⊙", le: "≤", leq: "≤", ge: "≥",
  geq: "≥", ne: "≠", neq: "≠", approx: "≈",
  equiv: "≡", sim: "∼", simeq: "≃", cong: "≅",
  propto: "∝", ll: "≪", gg: "≫", prec: "≺",
  succ: "≻", perp: "⊥", parallel: "∥", mid: "∣",
  infty: "∞", partial: "∂", nabla: "∇", forall: "∀",
  exists: "∃", nexists: "∄", neg: "¬", lnot: "¬",
  wedge: "∧", land: "∧", vee: "∨", lor: "∨",
  angle: "∠", triangle: "△", square: "□", therefore: "∴",
  because: "∵", prime: "′", ldots: "…", dots: "…",
  cdots: "⋯", vdots: "⋮", ddots: "⋱", hbar: "ℏ",
  ell: "ℓ", aleph: "ℵ", wp: "℘", Re: "ℜ",
  Im: "ℑ", top: "⊤", bot: "⊥", vdash: "⊢",
  models: "⊨", surd: "√",
  // 集合
  in: "∈", notin: "∉", ni: "∋", subset: "⊂",
  subseteq: "⊆", supset: "⊃", supseteq: "⊇", cup: "∪",
  cap: "∩", setminus: "∖", emptyset: "∅", varnothing: "∅",
  // 箭头
  to: "→", rightarrow: "→", leftarrow: "←", gets: "←",
  leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔",
  implies: "⟹", iff: "⟺", mapsto: "↦", longrightarrow: "⟶",
  Longrightarrow: "⟹", longleftarrow: "⟵", uparrow: "↑", downarrow: "↓",
  nearrow: "↗", searrow: "↘",
  // 大运算符与函数名
  sum: "∑", prod: "∏", coprod: "∐", int: "∫",
  iint: "∬", iiint: "∭", oint: "∮", bigcup: "⋃",
  bigcap: "⋂", bigoplus: "⨁", bigotimes: "⨂", lim: "lim",
  log: "log", ln: "ln", lg: "lg", exp: "exp",
  sin: "sin", cos: "cos", tan: "tan", cot: "cot",
  sec: "sec", csc: "csc", sinh: "sinh", cosh: "cosh",
  tanh: "tanh", arcsin: "arcsin", arccos: "arccos", arctan: "arctan",
  max: "max", min: "min", sup: "sup", inf: "inf",
  gcd: "gcd", det: "det", dim: "dim", ker: "ker",
  hom: "hom", arg: "arg", mod: "mod", bmod: "mod",
  // 括号
  langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋",
  lceil: "⌈", rceil: "⌉", lvert: "|", rvert: "|",
  lVert: "‖", rVert: "‖", vert: "|", Vert: "‖",
  lbrace: "{", rbrace: "}", lbrack: "[", rbrack: "]",
};

/** 数学模式里可直接映射的普通字符（其余单字符原样保留）。 */
const PLAIN_CHARS: Readonly<Record<string, string | undefined>> = {
  "*": "·", "'": "′",
  // LaTeX 里 `~` 是不换行空格；终端没有这个概念，退化成普通空格
  "~": " ",
};

type ScriptTable = Readonly<Record<string, string | undefined>>;

/** 真上标：只有在每个字符都有 Unicode 上标形态时才使用，否则回退 `^(…)`。 */
const SUPERSCRIPTS: ScriptTable = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³",
  "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷",
  "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻",
  "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ",
  e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ",
  i: "ⁱ", j: "ʲ", k: "ᵏ", l: "ˡ",
  m: "ᵐ", n: "ⁿ", o: "ᵒ", p: "ᵖ",
  r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ",
  v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ",
  z: "ᶻ", "′": "′",
};

/** 真下标：同上，任一字符缺失就整体回退 `_(…)`。 */
const SUBSCRIPTS: ScriptTable = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃",
  "4": "₄", "5": "₅", "6": "₆", "7": "₇",
  "8": "₈", "9": "₉", "+": "₊", "-": "₋",
  "−": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ",
  j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ",
  n: "ₙ", o: "ₒ", p: "ₚ", r: "ᵣ",
  s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ",
  x: "ₓ",
};

/** `\left` / `\right` 后跟的单字符定界符；`.` 是 LaTeX 的“隐形定界符”。 */
const DELIMITERS: Readonly<Record<string, string | undefined>> = {
  ".": "", "|": "|", "/": "/", "(": "(",
  ")": ")", "[": "[", "]": "]", "<": "⟨",
  ">": "⟩",
};

/** 花体字母（`\mathbb`）单字母映射；未登记字母原样保留。 */
const BLACKBOARD: Readonly<Record<string, string | undefined>> = {
  R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ",
  C: "ℂ", P: "ℙ", H: "ℍ",
};

/** 分子/分母需要加括号的信号：出现运算符、空白或分隔符时，`a+b/2` 会读错。 */
const NEEDS_PARENS = /[\s+\-·×÷*/=<>≤≥≠≈±∓≪≫,;:()[\]{}|]/u;

/** `$5 and $10`、`$3.50` 这类货币写法不当作公式；这里的 body 已经去掉首尾空白检查。 */
const PURE_NUMBER = /^[\d.,]+$/u;

// 公式转换结果要进终端：ANSI 序列与 C0/C1 控制字符必须先剥掉，控制字符正是这里要匹配的东西。
// oxlint-disable-next-line no-control-regex -- 控制字符正是要转义掉的东西。
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
// oxlint-disable-next-line no-control-regex -- 控制字符正是要转义掉的东西。
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;

/** 子集之外的写法用异常中断整条公式的转换，由 `latexToUnicode` 统一回退原文。 */
class UnsupportedMathError extends Error {}

/**
 * 把单个公式体（不含定界符）转成 Unicode。
 * 无法识别时返回传入的原字符串——这是唯一允许的失败方式，绝不吞内容。
 */
export function latexToUnicode(formula: string): string {
  return convertFormula(formula) ?? formula;
}

/**
 * 把文本里的公式定界符内容转成 Unicode，其余字符（含代码、无法识别的公式、
 * 未闭合的公式）原样返回。纯函数、幂等，可安全地每帧全量重算。
 */
export function renderMathInText(text: string): string {
  if (!text) return text;
  // 快速路径：绝大多数 chunk 没有任何数学定界符，别为它们跑扫描器
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return text;

  let output = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    // 围栏代码块只可能在行首开始，按行扫描拦截
    if ((index === 0 || text[index - 1] === "\n") && (char === "`" || char === "~")) {
      const fenceEnd = consumeFence(text, index);
      if (fenceEnd !== undefined) {
        output += text.slice(index, fenceEnd);
        index = fenceEnd;
        continue;
      }
    }
    if (char === "`") {
      const codeEnd = consumeInlineCode(text, index);
      if (codeEnd !== undefined) {
        output += text.slice(index, codeEnd);
        index = codeEnd;
        continue;
      }
    }
    if (char === "\\") {
      const next = text[index + 1];
      if (next === "(") {
        const span = matchDelimited(text, index, index + 2, "\\)");
        if (span) {
          output += convertSpan(text, span);
          index = span.end;
          continue;
        }
      } else if (next === "[") {
        const span = matchDelimited(text, index, index + 2, "\\]");
        if (span) {
          output += convertSpan(text, span);
          index = span.end;
          continue;
        }
      } else if (next === "$") {
        // 转义美元号是字面美元号，原样保留（不当作公式定界符）
        output += "\\$";
        index += 2;
        continue;
      }
    }
    if (char === "$") {
      const span = text[index + 1] === "$" ? matchDisplayDollar(text, index) : matchInlineDollar(text, index);
      if (span) {
        output += convertSpan(text, span);
        index = span.end;
        continue;
      }
    }
    output += char;
    index += 1;
  }

  return output;
}

/** 转换失败时把整段（含定界符）原样吐回去：`$`/`$$` 本身也是内容，不能被吃掉。 */
function convertSpan(text: string, span: MathSpan): string {
  const converted = convertFormula(span.body);
  return converted ?? text.slice(span.start, span.end);
}

/**
 * 内部转换入口：成功返回 Unicode 文本，子集不支持返回 undefined。
 * 调用方必须区分“转换失败”和“转换成功”，否则无法做到整体回退原文。
 */
function convertFormula(formula: string): string | undefined {
  const source = formula.trim();
  if (!source) return undefined;

  let converted: string;
  try {
    converted = readSequence({ index: 0, text: source }, null);
  } catch {
    return undefined;
  }

  const safe = stripControlSequences(converted);
  return safe ? safe : undefined;
}

function readSequence(reader: Reader, stop: string | null): string {
  let output = "";
  for (;;) {
    const char = charAt(reader.text, reader.index);
    if (char === undefined) {
      if (stop !== null) throw new UnsupportedMathError(`unterminated group ${stop}`);
      return output;
    }
    if (stop !== null && char === stop) return output;
    output += readScriptedAtom(reader);
  }
}

/** 解析一个原子并吃掉紧跟的上下标：`\sum_{i=1}^{n}` → `∑ᵢ₌₁ⁿ`。 */
function readScriptedAtom(reader: Reader): string {
  const base = readAtom(reader);
  let subscript: string | undefined;
  let superscript: string | undefined;
  for (;;) {
    const char = charAt(reader.text, reader.index);
    if (char === "_") {
      if (subscript !== undefined) throw new UnsupportedMathError("repeated subscript");
      reader.index += 1;
      subscript = readScriptOperand(reader);
      continue;
    }
    if (char === "^") {
      if (superscript !== undefined) throw new UnsupportedMathError("repeated superscript");
      reader.index += 1;
      superscript = readScriptOperand(reader);
      continue;
    }
    break;
  }
  if (subscript === undefined && superscript === undefined) return base;

  const sub = subscript === undefined ? "" : toScript(subscript, SUBSCRIPTS, "_");
  const sup = superscript === undefined ? "" : toScript(superscript, SUPERSCRIPTS, "^");
  return `${base}${sub}${sup}`;
}

function readScriptOperand(reader: Reader): string {
  const char = charAt(reader.text, reader.index);
  if (char === undefined) throw new UnsupportedMathError("missing script operand");
  if (char === "{") {
    reader.index += 1;
    const inner = readSequence(reader, "}");
    reader.index += 1; // 消费 `}`
    return inner;
  }
  return readAtom(reader);
}

function readAtom(reader: Reader): string {
  const char = charAt(reader.text, reader.index);
  if (char === undefined) throw new UnsupportedMathError("missing operand");
  if (char === "\\") return readCommand(reader);
  if (char === "{") {
    reader.index += 1;
    const inner = readSequence(reader, "}");
    reader.index += 1; // 消费 `}`
    return inner;
  }
  if (char === "}" || char === "&") throw new UnsupportedMathError(`unexpected ${char}`);
  reader.index += 1;
  return PLAIN_CHARS[char] ?? char;
}

function readCommand(reader: Reader): string {
  reader.index += 1; // 跳过反斜杠
  const start = reader.index;
  while (isAsciiLetter(charAt(reader.text, reader.index))) reader.index += 1;
  if (reader.index === start) {
    const symbol = charAt(reader.text, reader.index);
    if (symbol === undefined) throw new UnsupportedMathError("dangling backslash");
    reader.index += 1;
    return readSingleCharCommand(symbol);
  }
  return readNamedCommand(reader.text.slice(start, reader.index), reader);
}

function readSingleCharCommand(name: string): string {
  switch (name) {
    case " ":
    case ",":
    case ";":
    case ":":
      return " ";
    case "!":
      return "";
    case "%":
      return "%";
    case "$":
      return "$";
    case "#":
      return "#";
    case "&":
      return "&";
    case "_":
      return "_";
    case "{":
      return "{";
    case "}":
      return "}";
    case "|":
      return "‖";
    default:
      // `\\`（矩阵换行）等：不支持就整体回退原文
      throw new UnsupportedMathError(`unsupported escape \\${name}`);
  }
}

function readNamedCommand(name: string, reader: Reader): string {
  const symbol = SYMBOLS[name];
  if (symbol !== undefined) return symbol;

  switch (name) {
    case "frac":
    case "dfrac":
    case "tfrac":
      return formatFraction(readArgument(reader), readArgument(reader));
    case "binom":
      return `C(${readArgument(reader)}, ${readArgument(reader)})`;
    case "sqrt":
      return formatRoot(reader);
    case "text":
    case "mathrm":
    case "operatorname":
    case "mathit":
    case "mathbf":
    case "mathcal":
      // 文本类命令里禁止再解析公式，原样取内容
      return readRawArgument(reader);
    case "mathbb":
      return readBlackboardArgument(reader);
    case "left":
    case "right":
      return readDelimiter(reader);
    case "quad":
      return "  ";
    case "qquad":
      return "    ";
    case "displaystyle":
    case "textstyle":
    case "scriptstyle":
    case "limits":
    case "nolimits":
      // 只影响排版模式，不影响展示内容
      return "";
    default:
      throw new UnsupportedMathError(`unsupported command \\${name}`);
  }
}

function readArgument(reader: Reader): string {
  if (charAt(reader.text, reader.index) !== "{") {
    // 只接受显式花括号参数；`\frac12` 这类简写一律回退原文
    throw new UnsupportedMathError("expected brace argument");
  }
  reader.index += 1;
  const inner = readSequence(reader, "}");
  reader.index += 1; // 消费 `}`
  return inner;
}

/** 取花括号内的原文（不解析公式），嵌套花括号仅做深度计数。 */
function readRawArgument(reader: Reader): string {
  const text = reader.text;
  if (charAt(text, reader.index) !== "{") throw new UnsupportedMathError("expected brace argument");

  let depth = 0;
  let output = "";
  for (let index = reader.index; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") {
      depth += 1;
      if (depth === 1) continue;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        reader.index = index + 1;
        return output;
      }
    }
    output += char;
  }
  throw new UnsupportedMathError("unterminated argument");
}

function readBlackboardArgument(reader: Reader): string {
  const raw = readRawArgument(reader);
  let output = "";
  for (const char of raw) output += BLACKBOARD[char] ?? char;
  return output;
}

function readDelimiter(reader: Reader): string {
  let char = charAt(reader.text, reader.index);
  while (char === " ") {
    reader.index += 1;
    char = charAt(reader.text, reader.index);
  }
  if (char === undefined) throw new UnsupportedMathError("missing delimiter");
  if (char === "\\") return readCommand(reader);

  reader.index += 1;
  return DELIMITERS[char] ?? char;
}

function formatFraction(numerator: string, denominator: string): string {
  return `${parenthesize(numerator)}/${parenthesize(denominator)}`;
}

function formatRoot(reader: Reader): string {
  const text = reader.text;
  let index: string | undefined;
  if (charAt(text, reader.index) === "[") {
    const end = text.indexOf("]", reader.index);
    if (end < 0) throw new UnsupportedMathError("unterminated root index");
    index = text.slice(reader.index + 1, end).trim();
    reader.index = end + 1;
  }

  const body = parenthesize(readArgument(reader));
  if (index === undefined || index === "" || index === "2") return `√${body}`;
  if (index === "3") return `∛${body}`;
  if (index === "4") return `∜${body}`;

  const superscriptIndex = toScript(index, SUPERSCRIPTS, "^");
  return superscriptIndex.startsWith("^") ? `√[${index}]${body}` : `${superscriptIndex}√${body}`;
}

function parenthesize(part: string): string {
  const trimmed = part.trim();
  if (!trimmed) return part;
  return NEEDS_PARENS.test(trimmed) ? `(${trimmed})` : trimmed;
}

function toScript(value: string, table: ScriptTable, marker: string): string {
  if (!value) return "";
  let output = "";
  for (const char of value) {
    const mapped = table[char];
    if (mapped === undefined) return `${marker}(${value})`;
    output += mapped;
  }
  return output;
}

function stripControlSequences(value: string): string {
  return value.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARACTER, "");
}

function charAt(text: string, index: number): string | undefined {
  return index >= 0 && index < text.length ? text[index] : undefined;
}

function isAsciiLetter(char: string | undefined): boolean {
  if (char === undefined) return false;
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
}

type MathSpan = {
  body: string;
  end: number;
  start: number;
};

/** `\( … \)` / `\[ … \]`：找不到闭合就当作普通文本，原文继续往后扫。 */
function matchDelimited(
  text: string,
  start: number,
  bodyStart: number,
  closing: string,
): MathSpan | undefined {
  const closeIndex = text.indexOf(closing, bodyStart);
  if (closeIndex < 0) return undefined;
  const body = text.slice(bodyStart, closeIndex);
  if (!body.trim()) return undefined;
  return { body, end: closeIndex + closing.length, start };
}

function matchDisplayDollar(text: string, start: number): MathSpan | undefined {
  const closeIndex = text.indexOf("$$", start + 2);
  if (closeIndex < 0) return undefined;
  const body = text.slice(start + 2, closeIndex);
  if (!body.trim()) return undefined;
  return { body, end: closeIndex + 2, start };
}

function matchInlineDollar(text: string, start: number): MathSpan | undefined {
  const first = charAt(text, start + 1);
  // 开定界符后面不能是空白：`$ 5` 更像货币或普通文本
  if (first === undefined || /\s/u.test(first)) return undefined;

  for (let index = start + 2; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\n") return undefined; // 行内公式不跨行，跨行的一律当普通文本
    if (char === "\\") {
      index += 1; // 跳过转义字符，`\$` 不是闭合定界符
      continue;
    }
    if (char !== "$") continue;

    const body = text.slice(start + 1, index);
    // 闭定界符前是空白 → 多半是 `$5 and $10`，不是公式
    if (!body.trim() || /\s$/u.test(body) || PURE_NUMBER.test(body)) return undefined;
    return { body, end: index + 1, start };
  }
  return undefined;
}

/** 围栏代码块：命中行首围栏就整段（含围栏行）原样消费；未闭合则到文末都算代码。 */
function consumeFence(text: string, start: number): number | undefined {
  const open = FENCE_OPEN.exec(text.slice(start));
  if (!open) return undefined;

  const marker = open[1];
  let index = start + open[0].length;
  while (index < text.length) {
    const lineBreak = text.indexOf("\n", index);
    const lineEnd = lineBreak < 0 ? text.length : lineBreak;
    const close = FENCE_CLOSE.exec(text.slice(index, lineEnd));
    if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
      return lineBreak < 0 ? text.length : lineBreak + 1;
    }
    index = lineBreak < 0 ? text.length : lineBreak + 1;
  }
  return text.length;
}

/** 行内代码：反引号数量必须精确相等才算闭合；没闭合就返回 undefined（按普通文本继续）。 */
function consumeInlineCode(text: string, start: number): number | undefined {
  let runLength = 0;
  while (text[start + runLength] === "`") runLength += 1;

  let index = start + runLength;
  while (index < text.length) {
    const found = text.indexOf("`", index);
    if (found < 0) return undefined;
    let closingLength = 0;
    while (text[found + closingLength] === "`") closingLength += 1;
    if (closingLength === runLength) return found + closingLength;
    index = found + closingLength;
  }
  return undefined;
}
