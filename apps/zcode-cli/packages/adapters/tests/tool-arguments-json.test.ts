import { describe, expect, it } from "vitest";
import {
  parseToolArgumentsJson,
  StreamingToolArgumentsSanitizer,
} from "../src/model/tool-arguments-json.js";

describe("tool arguments JSON parsing", () => {
  it("parses valid JSON without repairs", () => {
    const result = parseToolArgumentsJson('{"path":"/tmp/a.txt","limit":10}');
    expect(result).toMatchObject({
      ok: true,
      repairs: [],
      value: { limit: 10, path: "/tmp/a.txt" },
    });
  });

  it("parses a compact object payload", () => {
    const result = parseToolArgumentsJson(JSON.stringify({ path: "/tmp/a.txt" }));
    expect(result.ok && result.value).toEqual({ path: "/tmp/a.txt" });
  });

  it("repairs invalid backslash escapes from Windows paths", () => {
    // 模型常见的单反斜杠路径：\U 和 \m 都不是合法 JSON 转义。
    const result = parseToolArgumentsJson('{"path":"C:\\Users\\me"}');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ path: "C:\\Users\\me" });
    expect(result.repairs).toContain("invalid_escape");
  });

  it("repairs a lowercase users path but keeps truncated \\u escapes unparsed", () => {
    // C:\users：\u 后面不是四位十六进制，也没有紧跟 JSON 结构字符 -> 按路径修复。
    const path = parseToolArgumentsJson('{"path":"C:\\users\\me"}');
    expect(path.ok && path.value).toEqual({ path: "C:\\users\\me" });

    // \u 后紧跟引号/括号是截断的 unicode 转义，不能猜补，必须保持无法解析。
    expect(parseToolArgumentsJson('{"description":"bad\\u"}').ok).toBe(false);
  });

  it("repairs raw control characters inside strings", () => {
    const result = parseToolArgumentsJson('{"text":"line1\nline2"}');
    expect(result.ok && result.value).toEqual({ text: "line1\nline2" });
  });

  it("strips markdown fences", () => {
    const result = parseToolArgumentsJson('```json\n{"path":"/tmp/a"}\n```');
    expect(result.ok && result.value).toEqual({ path: "/tmp/a" });
  });

  it("drops trailing junk and extra closing brackets", () => {
    expect(parseToolArgumentsJson('{"a":1}garbage')).toMatchObject({ ok: true });
    expect(parseToolArgumentsJson('{"a":1}}')).toMatchObject({ ok: true });
    expect(parseToolArgumentsJson('{"a":1} {"b":2}')).toMatchObject({ ok: true });
  });

  it("drops a trailing comma", () => {
    const result = parseToolArgumentsJson('{"a":1,"b":[1,2,],}');
    expect(result.ok && result.value).toEqual({ a: 1, b: [1, 2] });
  });

  it("closes a truncated object only when the tail is unambiguous", () => {
    const repaired = parseToolArgumentsJson('{"path":"/tmp/a"');
    expect(repaired.ok && repaired.value).toEqual({ path: "/tmp/a" });
    expect(repaired.ok && repaired.repairs).toContain("missing_closing_bracket");
  });

  it("does not execute partially parsed arguments", () => {
    const midString = parseToolArgumentsJson('{"path":"/tmp');
    expect(midString.ok).toBe(false);
    expect(midString.ok ? undefined : midString.truncated).toBe(true);

    // 数字结尾无法判断是否被截断（{"limit":12 可能是 {"limit":123}），不补全。
    const ambiguousNumber = parseToolArgumentsJson('{"limit":12');
    expect(ambiguousNumber.ok).toBe(false);

    // 只有键名没有值，补全也解析不出来。
    const missingValue = parseToolArgumentsJson('{"path"');
    expect(missingValue.ok).toBe(false);
  });

  it("reports a precise parse error", () => {
    const result = parseToolArgumentsJson("not-json");
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error).toMatch(/JSON|Unexpected/i);
  });
});

describe("streaming tool arguments sanitizer", () => {
  it("sanitizes escapes split across chunks", () => {
    const sanitizer = new StreamingToolArgumentsSanitizer();
    let text = "";
    for (const chunk of ['{"path":"C:', "\\Us", "ers\\me", '"}']) {
      text += sanitizer.push(chunk);
    }
    text += sanitizer.finish();
    expect(JSON.parse(text)).toEqual({ path: "C:\\Users\\me" });
  });

  it("closes a truncated object at the end of the stream", () => {
    const sanitizer = new StreamingToolArgumentsSanitizer();
    const text = `${sanitizer.push('{"path":"/tmp/a"')}${sanitizer.finish()}`;
    expect(JSON.parse(text)).toEqual({ path: "/tmp/a" });
  });

  it("does not close a truncated string", () => {
    const sanitizer = new StreamingToolArgumentsSanitizer();
    sanitizer.push('{"path":"/tmp');
    expect(sanitizer.finish()).toBe("");
    expect(sanitizer.isUnterminated).toBe(true);
  });

  it("drops trailing junk after the root value closes", () => {
    const sanitizer = new StreamingToolArgumentsSanitizer();
    const text = `${sanitizer.push('{"a":1}}extra')}${sanitizer.finish()}`;
    expect(JSON.parse(text)).toEqual({ a: 1 });
  });
});
