import {
  isQueryStopWord,
  normalizeIdentifier,
  tokenizeIdentifier,
  tokenizePathSegments,
  tokenizeQuery,
} from "./tokenizer.js";

/**
 * 查询扩展：把中英混写草稿展开为带权重的检索词。
 *
 * 目标不是“同义词大而全”，而是覆盖本地开发里高频的中文 UI/工程短语，
 * 让 `登录页面` 能命中 `auth/session`、`page` 等代码标识符。表必须保持小而可审计。
 */

export interface WeightedQueryTerm {
  token: string;
  /** 检索权重：显式标识符/路径 > 双语扩展 > 普通子词。 */
  weight: number;
}

export interface ExpandedQuery {
  terms: WeightedQueryTerm[];
  /** 整段查询的标识符归一化形式，用于符号名精确匹配。 */
  normalized: string;
  /** 可视为“精确代码词”的归一化形式（显式标识符与双语英文词）。 */
  exactTokens: ReadonlySet<string>;
  bilingual: boolean;
}

interface BilingualEntry {
  zh: readonly string[];
  en: readonly string[];
}

/** 中文短语 -> 英文代码标识符；每个英文词都是小写 token。 */
const BILINGUAL_TERMS: readonly BilingualEntry[] = [
  { zh: ["设置", "配置"], en: ["settings", "config"] },
  { zh: ["登录", "鉴权", "认证"], en: ["auth", "session", "login"] },
  { zh: ["保存", "提交"], en: ["save", "submit"] },
  { zh: ["渲染", "页面"], en: ["render", "page"] },
  { zh: ["路由", "通道"], en: ["route", "channel"] },
  { zh: ["报错", "异常", "诊断"], en: ["error", "diagnostic"] },
  { zh: ["搜索", "索引"], en: ["search", "index"] },
  { zh: ["缓存", "存储"], en: ["cache", "store"] },
  { zh: ["弹窗", "面板"], en: ["modal", "dialog", "panel"] },
  { zh: ["列表", "表格"], en: ["list", "table"] },
  { zh: ["接口"], en: ["interface", "api"] },
  { zh: ["状态"], en: ["state"] },
  { zh: ["事件"], en: ["event"] },
  { zh: ["消息"], en: ["message"] },
  { zh: ["删除", "移除"], en: ["delete", "remove"] },
  { zh: ["创建", "新建"], en: ["create"] },
  { zh: ["更新", "刷新"], en: ["update", "refresh"] },
  { zh: ["会话"], en: ["session"] },
  { zh: ["工作区"], en: ["workspace"] },
  { zh: ["权限"], en: ["permission"] },
  { zh: ["日志"], en: ["log"] },
  { zh: ["提示词", "提示"], en: ["prompt"] },
  { zh: ["增强"], en: ["enhance"] },
  { zh: ["选择", "选中"], en: ["select", "selection"] },
];

const IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/gu;
const PATH_LIKE_PATTERN = /[A-Za-z0-9_$@.\\/-]*[\\/][A-Za-z0-9_$@.\\/-]*/gu;

const MAX_EXPANDED_TERMS = 16;
const WEIGHT_COMPOUND_IDENTIFIER = 2;
const WEIGHT_FULL_IDENTIFIER = 1.8;
const WEIGHT_PATH_TOKEN = 1.6;
const WEIGHT_BILINGUAL = 1.4;
const WEIGHT_SUBWORD = 1;

export function expandQuery(query: string): ExpandedQuery {
  const weights = new Map<string, number>();
  const addTerm = (token: string, weight: number): void => {
    if (token.length < 2 || isQueryStopWord(token)) {
      return;
    }
    const current = weights.get(token);
    if (current === undefined || weight > current) {
      weights.set(token, weight);
    }
  };

  // 基础分词：camelCase / PascalCase / snake_case / kebab-case 的子词。
  for (const token of tokenizeQuery(query)) {
    addTerm(token, WEIGHT_SUBWORD);
  }

  const exactTokens = new Set<string>();
  for (const match of query.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (!raw) {
      continue;
    }
    const lower = raw.toLowerCase();
    const subwords = tokenizeIdentifier(raw);
    addTerm(lower, subwords.length > 1 ? WEIGHT_COMPOUND_IDENTIFIER : WEIGHT_FULL_IDENTIFIER);
    const normalized = normalizeIdentifier(raw);
    if (normalized.length >= 3 && !isQueryStopWord(lower)) {
      exactTokens.add(normalized);
    }
  }

  // 路径片段：`packages/services/src/fooBar.ts` 里的目录与文件名都参与匹配。
  for (const match of query.matchAll(PATH_LIKE_PATTERN)) {
    for (const token of tokenizePathSegments(match[0] ?? "")) {
      addTerm(token, WEIGHT_PATH_TOKEN);
    }
  }

  const lowerQuery = query.toLowerCase();
  let bilingual = false;
  for (const entry of BILINGUAL_TERMS) {
    if (!entry.zh.some((phrase) => lowerQuery.includes(phrase))) {
      continue;
    }
    bilingual = true;
    for (const token of entry.en) {
      addTerm(token, WEIGHT_BILINGUAL);
      exactTokens.add(normalizeIdentifier(token));
    }
  }

  const terms = [...weights.entries()]
    .map(([token, weight]) => ({ token, weight }))
    .sort((left, right) => {
      if (right.weight !== left.weight) {
        return right.weight - left.weight;
      }
      return left.token < right.token ? -1 : left.token > right.token ? 1 : 0;
    })
    .slice(0, MAX_EXPANDED_TERMS);

  return {
    terms,
    normalized: normalizeIdentifier(query),
    exactTokens,
    bilingual,
  };
}
