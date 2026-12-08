// ============================================================
// 工具参数 JSON 的本地有界修复
// ============================================================
// 修复原因：兼容网关（OpenAI/Anthropic 两家协议都有）经常把模型生成的 function arguments
// 原样转发，而模型侧常见缺陷有：字符串里未转义的反斜杠（Windows 路径）、字符串里的裸换行、
// 参数被 ```json 围栏包住、右花括号多一个/后面跟垃圾字符、尾部逗号、以及被 max_tokens 截断。
// 这些失败原先在 AI SDK 的 JSON.parse 处变成整条模型请求失败，或在 adapter 里变成无法解释的
// 空参数。这里只做确定性的本地修复（不重试模型、不猜业务字段），修不好就返回精确错误，
// 由 executor 报“无法解析 JSON”，绝不拿半截参数执行工具。

/** 参与修复的最大字符数。超过后只做一次原始 parse，避免对异常大的参数做多项式扫描。 */
const MAX_TOOL_ARGUMENTS_REPAIR_LENGTH = 1_048_576;

export type ToolArgumentsRepair =
  | "markdown_fence"
  | "trailing_junk"
  | "extra_closing_bracket"
  | "trailing_comma"
  | "control_character"
  | "invalid_escape"
  | "missing_closing_bracket";

export interface ToolArgumentsParseSuccess {
  ok: true;
  repairs: ToolArgumentsRepair[];
  value: unknown;
}

export interface ToolArgumentsParseFailure {
  /** 精确的 parse 失败原因（含 V8 的位置信息），不进入日志。 */
  error: string;
  ok: false;
  /** JSON.parse 报告的位置；只记录位置，避免把参数原文写进日志。 */
  position?: number;
  repairs: ToolArgumentsRepair[];
  /** 文本在字符串/转义中间结束：属于不可安全补全的截断。 */
  truncated: boolean;
}

export type ToolArgumentsParseResult = ToolArgumentsParseSuccess | ToolArgumentsParseFailure;

interface ScanResult {
  repairs: Set<ToolArgumentsRepair>;
  /** 扫描后可直接 parse 的文本。 */
  text: string;
  /** 结束位置不得补闭合括号（处于字符串或转义中间）。 */
  unterminated: boolean;
}

/** 扫描器已输出最后一个非空白字符（用于判断能否安全补闭合括号）。 */
const REPAIRABLE_TAIL_CHARS = new Set(['"', "}", "]", "e", "l"]);

/**
 * 解析工具参数字符串。先按原样 parse（快路径），失败后执行一次有界修复再 parse。
 * 不返回部分结果：要么得到完整 JSON 值，要么返回失败原因。
 */
export function parseToolArgumentsJson(raw: string): ToolArgumentsParseResult {
  const fence = stripMarkdownFence(raw);
  const direct = tryParse(fence.text);
  if (direct.ok) {
    return { ok: true, repairs: fence.stripped ? ["markdown_fence"] : [], value: direct.value };
  }
  if (fence.text.length > MAX_TOOL_ARGUMENTS_REPAIR_LENGTH) {
    return {
      error: direct.error,
      ok: false,
      ...(direct.position !== undefined ? { position: direct.position } : {}),
      repairs: fence.stripped ? ["markdown_fence"] : [],
      truncated: false,
    };
  }

  const scanned = scanJsonArguments(fence.text);
  const repairs = new Set<ToolArgumentsRepair>(scanned.repairs);
  const repaired = tryParse(scanned.text);
  if (repaired.ok) {
    return { ok: true, repairs: withFenceRepair(repairs, fence.stripped), value: repaired.value };
  }

  if (!scanned.unterminated) {
    // 只有“结尾是完整值、缺的只是闭合括号”才补全；数字结尾不补，
    // 否则 {"limit": 12 可能被误判成 {"limit": 1} 这类错误参数进入执行。
    const closers = scannedTailClosers(scanned.text);
    if (closers.length > 0) {
      const closed = tryParse(`${scanned.text.trimEnd()}${closers}`);
      if (closed.ok) {
        repairs.add("missing_closing_bracket");
        return { ok: true, repairs: Array.from(repairs), value: closed.value };
      }
    }
  }

  return {
    error: repaired.error,
    ok: false,
    ...(repaired.position !== undefined ? { position: repaired.position } : {}),
    repairs: Array.from(repairs),
    truncated: scanned.unterminated,
  };
}

/**
 * 流式参数清洗器：按增量 push，输出同一个 JSON 文本的“可 parse”形式。
 * 只做逐字符确定性修正，不做需要全局重写的猜测；结束时可给出缺的闭合括号。
 */
export class StreamingToolArgumentsSanitizer {
  private escaped = false;
  private lastSignificant = "";
  private rootClosed = false;
  private stack: string[] = [];
  private unicodeBuffer = "";
  private readonly repairs = new Set<ToolArgumentsRepair>();
  private heldComma = "";
  private unicodeEscape = false;
  private inString = false;
  private totalLength = 0;
  private unterminated = false;
  private rootStarted = false;

  get repairKinds(): ToolArgumentsRepair[] {
    return Array.from(this.repairs);
  }

  get isUnterminated(): boolean {
    return this.unterminated;
  }

  push(delta: string): string {
    this.totalLength += delta.length;
    if (this.totalLength > MAX_TOOL_ARGUMENTS_REPAIR_LENGTH) {
      // 超限后不再修正，直接透传，保持与旧行为一致（不静默改写超大参数）。
      return delta;
    }

    let output = "";
    for (let index = 0; index < delta.length; index += 1) {
      output += this.consume(delta.charAt(index));
    }
    return output;
  }

  finish(): string {
    if (this.totalLength > MAX_TOOL_ARGUMENTS_REPAIR_LENGTH) {
      return "";
    }

    let output = "";
    if (this.heldComma.length > 0) {
      output += this.heldComma;
      this.heldComma = "";
    }
    if (this.escaped) {
      // 最后一个字符是反斜杠：补成转义后的字面反斜杠，否则整个字符串都不合法。
      output += "\\\\";
      this.escaped = false;
      this.repairs.add("invalid_escape");
    }
    if (this.unicodeEscape) {
      // 停在半个 \u 序列上：猜补会改变字符串内容，保持原样并视为不可补全的截断。
      output += this.unicodeBuffer;
      this.unicodeEscape = false;
      this.unicodeBuffer = "";
      this.unterminated = true;
    }
    if (this.inString) {
      this.unterminated = true;
      return output;
    }
    if (this.rootClosed || this.stack.length === 0 || !isRepairableTail(this.lastSignificant)) {
      if (!this.rootClosed && this.stack.length === 0) this.unterminated = true;
      return output;
    }

    output += closeStack(this.stack);
    this.repairs.add("missing_closing_bracket");
    this.stack = [];
    this.rootClosed = true;
    return output;
  }

  private consume(char: string): string {
    if (this.rootClosed) {
      // 根值已闭合，后面的垃圾/多余括号一律丢弃（旧行为会让整段 JSON 解析失败）。
      if (!isJsonWhitespace(char)) this.repairs.add("trailing_junk");
      return "";
    }

    if (this.inString) {
      return this.consumeInString(char);
    }

    if (this.heldComma.length > 0) {
      if (isJsonWhitespace(char)) {
        this.heldComma += char;
        return "";
      }
      if (char === "}" || char === "]") {
        // 尾随逗号：丢弃逗号及其后空白，再处理真正的闭合括号。
        this.heldComma = "";
        this.repairs.add("trailing_comma");
      } else {
        const held = this.heldComma;
        this.heldComma = "";
        return held + this.consumeOutsideString(char);
      }
    }

    return this.consumeOutsideString(char);
  }

  private consumeOutsideString(char: string): string {
    if (char === ",") {
      this.heldComma = ",";
      return "";
    }
    if (char === "{") {
      this.stack.push(char);
      this.rootStarted = true;
      this.lastSignificant = char;
      return char;
    }
    if (char === "[") {
      this.stack.push(char);
      this.rootStarted = true;
      this.lastSignificant = char;
      return char;
    }
    if (char === "}" || char === "]") {
      if (this.stack.length === 0) {
        // 多余的闭合括号：丢弃，否则整段参数解析失败。
        this.repairs.add("extra_closing_bracket");
        return "";
      }
      this.stack.pop();
      this.lastSignificant = char;
      if (this.stack.length === 0) this.rootClosed = true;
      return char;
    }
    if (char === '"') {
      this.inString = true;
      this.lastSignificant = char;
      return char;
    }
    if (!isJsonWhitespace(char)) {
      if (!this.rootStarted) {
        // 根值不是对象/数组（例如直接给字符串或数字）：结束位置无法判断，标记为不可补全。
        this.unterminated = true;
      }
      this.lastSignificant = char;
    }
    return char;
  }

  private consumeInString(char: string): string {
    if (this.unicodeEscape) {
      this.unicodeBuffer += char;
      if (this.unicodeBuffer.length < 6) return "";
      const buffer = this.unicodeBuffer;
      this.unicodeEscape = false;
      this.unicodeBuffer = "";
      if (/^\\u[0-9a-fA-F]{4}$/.test(buffer)) return buffer;
      const followUp = buffer.slice(2);
      if (/["{},\[\]]/.test(followUp)) {
        // \u 后跟 JSON 结构字符（例如 strings 截断在 \u"）不是路径里被误转义的 \u：
        // 保持原样（不修复），并重放这 4 个字符让引号/括号状态保持正确。
        let replay = "\\u";
        for (let index = 0; index < followUp.length; index += 1) {
          replay += this.consume(followUp.charAt(index));
        }
        return replay;
      }
      // 典型是 C:\users 这类 Windows 路径：转义反斜杠，得到模型字面意图。
      this.repairs.add("invalid_escape");
      return "\\\\" + buffer.slice(1);
    }

    if (this.escaped) {
      this.escaped = false;
      if (char === '"' || char === "\\" || char === "/" || "bfnrt".includes(char)) {
        return `\\${char}`;
      }
      if (char === "u") {
        this.unicodeEscape = true;
        this.unicodeBuffer = "\\u";
        return "";
      }
      // \x、\U、\p 等非法转义：转义反斜杠，保留字符本义（典型是 Windows 路径）。
      this.repairs.add("invalid_escape");
      return `\\\\${char}`;
    }

    if (char === "\\") {
      this.escaped = true;
      return "";
    }
    if (char === '"') {
      this.inString = false;
      this.lastSignificant = char;
      if (!this.rootStarted && this.stack.length === 0) this.rootClosed = true;
      return char;
    }
    if (char < " ") {
      // 字符串里的裸控制字符（换行/制表）不是合法 JSON，改写成等值转义。
      this.repairs.add("control_character");
      if (char === "\n") return "\\n";
      if (char === "\r") return "\\r";
      if (char === "\t") return "\\t";
      return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
    return char;
  }
}

/** 整体扫描一次（非流式修复路径），复用与流式相同的规则。 */
function scanJsonArguments(text: string): ScanResult {
  const sanitizer = new StreamingToolArgumentsSanitizer();
  const output = sanitizer.push(text) + sanitizer.finish();
  return {
    repairs: new Set(sanitizer.repairKinds),
    text: output,
    unterminated: sanitizer.isUnterminated,
  };
}

/** 结尾是完整值时，返回补齐所需的闭合括号；否则返回空串。 */
function scannedTailClosers(text: string): string {
  const trimmed = text.trimEnd();
  const last = trimmed.at(-1) ?? "";
  if (!REPAIRABLE_TAIL_CHARS.has(last)) return "";

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") stack.pop();
  }
  return closeStack(stack);
}

function closeStack(stack: readonly string[]): string {
  let closers = "";
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    closers += stack[index] === "{" ? "}" : "]";
  }
  return closers;
}

function isRepairableTail(char: string): boolean {
  return REPAIRABLE_TAIL_CHARS.has(char);
}

function isJsonWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function withFenceRepair(
  repairs: Set<ToolArgumentsRepair>,
  fenceStripped: boolean,
): ToolArgumentsRepair[] {
  if (fenceStripped) repairs.add("markdown_fence");
  return Array.from(repairs);
}

function stripMarkdownFence(raw: string): { stripped: boolean; text: string } {
  let text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  text = text.trim();
  const open = /^```[A-Za-z0-9_-]*[ \t]*\r?\n?/.exec(text);
  if (!open) return { stripped: false, text };

  const body = text.slice(open[0].length);
  const closeIndex = body.lastIndexOf("```");
  if (closeIndex < 0) {
    return { stripped: true, text: body.trimEnd() };
  }
  return { stripped: true, text: body.slice(0, closeIndex).trimEnd() };
}

function tryParse(
  text: string,
): { ok: true; value: unknown } | { error: string; ok: false; position?: number } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return {
      error: parseErrorMessage(error),
      ok: false,
      position: parseErrorPosition(error),
    };
  }
}

/** 只取 V8 报的位置数字：错误文本本身带参数原文，不能进日志。 */
function parseErrorPosition(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /\b(?:position|column)\s+(\d+)/i.exec(error.message);
  if (!match?.[1]) return undefined;
  const value = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
