import { baseComponents } from "@mbears/opentui-react";
import React from "react";
import { renderMathInText } from "./app-math.js";
import { createMarkdownSyntaxStyle } from "./app-markdown-theme.js";
import { activeTuiTheme } from "./theme/index.js";

type MarkdownRenderMode = "markdown" | "code" | "plain";

type MarkdownTextProps = {
  backgroundColor?: string;
  content: string;
  foregroundColor?: string;
  mode?: MarkdownRenderMode;
  streaming?: boolean;
};

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

export function detectMarkdownRenderMode(
  components: Record<string, unknown> = baseComponents,
): MarkdownRenderMode {
  if (typeof components.markdown === "function") return "markdown";
  if (typeof components.code === "function") return "code";
  return "plain";
}

export function MarkdownText({
  content,
  foregroundColor,
  mode = detectMarkdownRenderMode(),
  streaming = false,
}: MarkdownTextProps): React.ReactElement {
  const theme = activeTuiTheme();
  const textColor = foregroundColor ?? theme.markdownText;
  if (!content) {
    return h("text", { style: { fg: textColor } }, "");
  }

  const syntaxStyle = createMarkdownSyntaxStyle(theme);
  // LaTeX → Unicode 只做一次纯文本预处理：代码块/行内代码不碰，无法识别与未闭合的公式
  // 保持原文，所以原生 markdown 的块结构（围栏、列表、表格分隔）不会被打断。
  // 预处理不新增渲染 owner、不引入加载态；流式每帧重算也是幂等的。
  const displayContent = renderMathInText(content);
  if (mode === "markdown") {
    if (syntaxStyle) {
      return h("markdown", {
        conceal: true,
        content: displayContent,
        streaming,
        syntaxStyle,
      });
    }
    return h("text", { style: { fg: textColor } }, displayContent);
  }

  if (mode === "code" && syntaxStyle) {
    return h("code", {
      conceal: true,
      content: displayContent,
      drawUnstyledText: false,
      fg: textColor,
      filetype: "markdown",
      streaming,
      syntaxStyle,
    });
  }

  return h("text", { style: { fg: textColor } }, displayContent);
}
