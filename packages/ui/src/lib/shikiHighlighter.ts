import {
  bundledLanguages,
  bundledLanguagesInfo,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type ThemedToken,
} from "shiki";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";
import { getLogErrorName, logger } from "@/logger.js";

export interface TokenizedCode {
  tokens: ThemedToken[][];
  fg: string;
  bg: string;
}

const bundledLanguageIds = new Set(Object.keys(bundledLanguages));
const bundledLanguageAliases = new Map(
  bundledLanguagesInfo.flatMap((info) =>
    (info.aliases ?? []).map((alias) => [alias, info.id] as const),
  ),
);
const FALLBACK_CODE_LANGUAGE: BundledLanguage = "log";
const PLAIN_TEXT_CODE_LANGUAGES = new Set([
  "",
  "text",
  "txt",
  "plain",
  "plaintext",
  "log",
  "output",
]);

export function shouldUseSyntaxHighlighting(language: string): boolean {
  const candidate = language.trim().toLowerCase();
  if (PLAIN_TEXT_CODE_LANGUAGES.has(candidate)) {
    return false;
  }

  return bundledLanguageIds.has(candidate) || bundledLanguageAliases.has(candidate);
}

function normalizeCodeLanguage(language: string): BundledLanguage {
  const candidate = language.trim().toLowerCase();
  if (!candidate) {
    return FALLBACK_CODE_LANGUAGE;
  }

  const alias = bundledLanguageAliases.get(candidate);
  if (alias && bundledLanguageIds.has(alias)) {
    return alias as BundledLanguage;
  }

  if (bundledLanguageIds.has(candidate)) {
    return candidate as BundledLanguage;
  }

  return FALLBACK_CODE_LANGUAGE;
}

const highlighterCache = new Map<
  string,
  Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>
>();
const tokensCache = new Map<string, TokenizedCode>();
const tokenCacheCodeChars = new Map<string, number>();
// 长会话里代码块内容几乎不重复；无上限缓存会把 TokenizedCode 永久留在 renderer。
// 这里同时限制条目数与源码字符量，按 LRU 淘汰最旧的高亮结果。
const MAX_TOKEN_CACHE_ENTRIES = 200;
const MAX_TOKEN_CACHE_CODE_CHARS = 4 * 1024 * 1024;
// 每个 highlighter 都持有独立的 Oniguruma/WASM 与主题；按语言×主题无上限创建会线性增长。
const MAX_HIGHLIGHTER_CACHE_ENTRIES = 12;
let tokenCacheTotalCodeChars = 0;
const subscribers = new Map<string, Set<(result: TokenizedCode) => void>>();
uiMemoryDiagnosticsRegistry.register("shiki", () => ({
  tokensCache: tokensCache.size,
  tokenCacheCodeChars: tokenCacheTotalCodeChars,
  highlighters: highlighterCache.size,
}));

const getResolvedCodeTheme = (theme?: BundledTheme): BundledTheme => {
  if (theme) {
    return theme;
  }

  if (typeof document !== "undefined" && document.documentElement.classList.contains("dark")) {
    return "github-dark";
  }

  return "github-light";
};

const hashCacheKeySegment = (value: string): string => {
  // FNV-1a：只用于缓存 key，避免把整段代码常驻在 Map key 里；碰撞概率足够低。
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

const getCodeTokensCacheKey = (
  code: string,
  language: BundledLanguage,
  theme: BundledTheme,
) => `${theme}:${language}:${code.length}:${hashCacheKeySegment(code)}`;

const readTokenCache = (key: string): TokenizedCode | undefined => {
  const cached = tokensCache.get(key);
  if (!cached) {
    return undefined;
  }
  // Map 插入顺序即 LRU：命中后移到末尾。
  tokensCache.delete(key);
  tokensCache.set(key, cached);
  return cached;
};

const writeTokenCache = (key: string, value: TokenizedCode, codeChars: number): void => {
  // 单个超大代码块不进入缓存，避免一条记录就超过总预算。
  if (codeChars > MAX_TOKEN_CACHE_CODE_CHARS / 4) {
    return;
  }
  const previousChars = tokenCacheCodeChars.get(key) ?? 0;
  if (tokensCache.has(key)) {
    tokensCache.delete(key);
    tokenCacheTotalCodeChars -= previousChars;
  }
  tokensCache.set(key, value);
  tokenCacheCodeChars.set(key, codeChars);
  tokenCacheTotalCodeChars += codeChars;

  while (
    tokensCache.size > MAX_TOKEN_CACHE_ENTRIES ||
    tokenCacheTotalCodeChars > MAX_TOKEN_CACHE_CODE_CHARS
  ) {
    const oldestKey = tokensCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) {
      break;
    }
    tokensCache.delete(oldestKey);
    tokenCacheTotalCodeChars -= tokenCacheCodeChars.get(oldestKey) ?? 0;
    tokenCacheCodeChars.delete(oldestKey);
  }
};

const getHighlighter = (
  language: BundledLanguage,
  theme: BundledTheme,
): Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> => {
  const cacheKey = `${theme}:${language}`;
  const cached = highlighterCache.get(cacheKey);
  if (cached) {
    highlighterCache.delete(cacheKey);
    highlighterCache.set(cacheKey, cached);
    return cached;
  }

  const highlighterPromise = createHighlighter({
    langs: [language],
    themes: [theme],
  });

  highlighterCache.set(cacheKey, highlighterPromise);
  while (highlighterCache.size > MAX_HIGHLIGHTER_CACHE_ENTRIES) {
    const oldestKey = highlighterCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === cacheKey) {
      break;
    }
    // 只丢引用，不 dispose：仍可能有调用方正持有该实例。
    highlighterCache.delete(oldestKey);
  }
  return highlighterPromise;
};

export const createRawCodeTokens = (code: string): TokenizedCode => ({
  bg: "transparent",
  fg: "inherit",
  tokens: code.split("\n").map((line) =>
    line === ""
      ? []
      : [
          {
            color: "inherit",
            content: line,
          } as ThemedToken,
        ],
  ),
});

// 带缓存的异步高亮入口；React 组件只应在 effect 中调用。
export const highlightCode = (
  code: string,
  language: string,
  theme?: BundledTheme,
  // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-callbacks)
  callback?: (result: TokenizedCode) => void,
): TokenizedCode | null => {
  if (!shouldUseSyntaxHighlighting(language)) {
    // 文本/日志代码块没有语法高亮收益，却会在聊天流式渲染和历史恢复时进入
    // Shiki 的异步状态机。之前修掉了 render 阶段 setState，但这条纯文本路径仍可能把
    // CodeViewer 拖进 React #185；这里直接返回 raw tokens，避免启动高亮副作用。
    return createRawCodeTokens(code);
  }

  const resolvedTheme = getResolvedCodeTheme(theme);
  const resolvedLanguage = normalizeCodeLanguage(language);
  const tokensCacheKey = getCodeTokensCacheKey(code, resolvedLanguage, resolvedTheme);

  const cached = readTokenCache(tokensCacheKey);
  if (cached) {
    // 缓存命中时也需要通知 effect，但不能同步触发 setState。
    // 历史消息恢复时大量代码块会在同一次提交后挂载；同步 callback 会把 cache-hit 变成嵌套更新，
    // 和 Streamdown 的重渲染叠在一起时容易触发 React #185。推迟到微任务后再交给幂等 setter。
    if (callback) {
      queueMicrotask(() => callback(cached));
    }
    return cached;
  }

  if (callback) {
    if (!subscribers.has(tokensCacheKey)) {
      subscribers.set(tokensCacheKey, new Set());
    }
    subscribers.get(tokensCacheKey)?.add(callback);
  }

  getHighlighter(resolvedLanguage, resolvedTheme)
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then)
    .then((highlighter) => {
      const availableLangs = highlighter.getLoadedLanguages();
      const langToUse = availableLangs.includes(resolvedLanguage)
        ? resolvedLanguage
        : FALLBACK_CODE_LANGUAGE;

      const result = highlighter.codeToTokens(code, {
        lang: langToUse,
        theme: resolvedTheme,
      });

      const tokenized: TokenizedCode = {
        bg: "transparent",
        fg: result.fg ?? "inherit",
        tokens: result.tokens,
      };

      writeTokenCache(tokensCacheKey, tokenized, code.length);

      const subs = subscribers.get(tokensCacheKey);
      if (subs) {
        for (const sub of subs) {
          sub(tokenized);
        }
      }
      subscribers.delete(tokensCacheKey);
    })
    // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then), eslint-plugin-promise(prefer-await-to-callbacks)
    .catch((error) => {
      // Shiki 加载或 tokenize 失败，组件会停留在无高亮的 rawTokens 状态。
      logger.warn("[ShikiHighlighter] 代码高亮失败，保留纯文本", {
        language: resolvedLanguage,
        theme: resolvedTheme,
        errorName: getLogErrorName(error),
      });
      subscribers.delete(tokensCacheKey);
    });

  return null;
};
