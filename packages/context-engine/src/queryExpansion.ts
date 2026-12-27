import {
  isQueryStopWord,
  normalizeIdentifier,
  tokenizeCjk,
  tokenizeIdentifier,
  tokenizePathSegments,
  tokenizeQuery,
} from "./tokenizer.js";

/**
 * 中英双语与工程概念查询扩展（V2）。
 *
 * 把中英混写草稿与常见工程同义词展开为带权重检索词，服务于 FTS5 BM25 与符号/路径排序。
 */

export interface WeightedQueryTerm {
  token: string;
  weight: number;
}

export interface ExpandedQuery {
  terms: WeightedQueryTerm[];
  normalized: string;
  exactTokens: ReadonlySet<string>;
  bilingual: boolean;
}

interface BilingualEntry {
  zh: readonly string[];
  en: readonly string[];
}

const BILINGUAL_TERMS: readonly BilingualEntry[] = [
  { zh: ["设置", "配置", "选项"], en: ["settings", "config", "preference"] },
  { zh: ["登录", "鉴权", "认证", "凭据"], en: ["auth", "session", "login", "credential", "token"] },
  { zh: ["保存", "提交", "持久化", "落盘"], en: ["save", "submit", "persist", "commit", "store"] },
  { zh: ["渲染", "页面", "视图", "界面"], en: ["render", "page", "view", "component"] },
  { zh: ["路由", "通道", "桥接", "通讯"], en: ["route", "channel", "ipc", "rpc", "bridge"] },
  { zh: ["报错", "异常", "诊断", "错误", "崩溃"], en: ["error", "diagnostic", "exception", "crash"] },
  { zh: ["搜索", "索引", "检索", "查找"], en: ["search", "index", "query", "retrieve", "context"] },
  { zh: ["缓存", "存储", "数据库"], en: ["cache", "store", "sqlite", "database", "repo"] },
  { zh: ["弹窗", "面板", "对话框", "侧栏"], en: ["modal", "dialog", "panel", "drawer", "sidebar"] },
  { zh: ["列表", "表格", "目录"], en: ["list", "table", "catalog"] },
  { zh: ["接口", "契约", "协议"], en: ["interface", "contract", "protocol", "schema", "api"] },
  { zh: ["状态", "投影", "快照"], en: ["state", "snapshot", "projection", "status"] },
  { zh: ["事件", "订阅", "监听", "广播"], en: ["event", "subscribe", "watch", "emitter", "broadcast"] },
  { zh: ["消息", "对话", "会话"], en: ["message", "conversation", "session", "chat", "transcript"] },
  { zh: ["删除", "移除", "清理", "回收"], en: ["delete", "remove", "clean", "dispose", "prune"] },
  { zh: ["创建", "新建", "初始化", "启动"], en: ["create", "init", "bootstrap", "startup", "spawn"] },
  { zh: ["更新", "刷新", "同步", "增量"], en: ["update", "refresh", "sync", "incremental"] },
  { zh: ["工作区", "项目", "仓库"], en: ["workspace", "project", "repository", "worktree"] },
  { zh: ["权限", "审批", "信任"], en: ["permission", "approve", "trust", "policy"] },
  { zh: ["日志", "遥测", "追踪"], en: ["log", "logger", "trace", "telemetry"] },
  { zh: ["提示词", "增强", "润色", "改写"], en: ["prompt", "enhance", "enhancer", "rewrite"] },
  { zh: ["选择器", "选择", "选中", "模型"], en: ["select", "selection", "model", "provider"] },
  { zh: ["输入框", "草稿", "发送"], en: ["composer", "input", "draft", "send", "lexical"] },
  { zh: ["插件", "扩展", "技能"], en: ["plugin", "extension", "skill", "mcp"] },
  { zh: ["子代理", "子进程", "后台"], en: ["subagent", "agent", "worker", "process", "background"] },
  { zh: ["向量", "嵌入", "语义"], en: ["vector", "embedding", "semantic", "quantize"] },
  { zh: ["差异", "对比", "分支", "提交历史"], en: ["diff", "git", "branch", "commit", "lineage"] },
  { zh: ["附件", "文件", "上传"], en: ["attachment", "file", "upload", "watcher"] },
  { zh: ["流式", "流", "取消", "超时"], en: ["stream", "delta", "cancel", "abort", "timeout"] },
  { zh: ["打包", "安装", "构建"], en: ["bundle", "build", "installer", "package", "electron"] },
];

const CONCEPT_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  auth: ["authentication", "authorize", "credential", "token", "session"],
  db: ["database", "sqlite", "repo", "repository", "storage"],
  sqlite: ["database", "sql", "fts", "wal", "repo"],
  ipc: ["rpc", "channel", "bridge", "preload", "messageport"],
  rpc: ["channel", "ipc", "proxy", "service"],
  ui: ["component", "react", "composer", "view", "panel"],
  enhance: ["enhancer", "prompt", "rewrite"],
  git: ["diff", "commit", "branch", "lineage", "status"],
  embed: ["embedding", "vector", "quantize"],
  embedding: ["embed", "vector", "semantic"],
  watch: ["watcher", "chokidar", "filewatcher"],
  stream: ["streamtext", "delta", "chunk"],
};

const IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/gu;
// 先线性取出连续片段再判断路径。用两个贪婪量词夹分隔符时，长标识符没有斜杠会从每个位置重新扫描。
const PATH_SEGMENT_RUN = /[A-Za-z0-9_$@.\\/-]+/gu;

const MAX_EXPANDED_TERMS = 24;
const WEIGHT_COMPOUND_IDENTIFIER = 2.0;
const WEIGHT_FULL_IDENTIFIER = 1.8;
const WEIGHT_PATH_TOKEN = 1.6;
const WEIGHT_BILINGUAL = 1.45;
const WEIGHT_SYNONYM = 1.15;
const WEIGHT_CJK = 1.25;
const WEIGHT_SUBWORD = 1.0;

export function expandQuery(query: string): ExpandedQuery {
  const weights = new Map<string, number>();
  const addTerm = (token: string, weight: number): void => {
    if (token.length < 2 || isQueryStopWord(token)) return;
    const current = weights.get(token);
    if (current === undefined || weight > current) {
      weights.set(token, weight);
    }
  };

  for (const token of tokenizeQuery(query)) {
    addTerm(token, WEIGHT_SUBWORD);
  }
  for (const cjk of tokenizeCjk(query)) {
    addTerm(cjk, WEIGHT_CJK);
  }

  const exactTokens = new Set<string>();
  for (const match of query.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    const subwords = tokenizeIdentifier(raw);
    addTerm(lower, subwords.length > 1 ? WEIGHT_COMPOUND_IDENTIFIER : WEIGHT_FULL_IDENTIFIER);
    const normalized = normalizeIdentifier(raw);
    if (normalized.length >= 3 && !isQueryStopWord(lower)) {
      exactTokens.add(normalized);
    }
    // constructor 等是合法查询词，不能把原型上的同名属性当作同义词数组。
    const synonyms = Object.hasOwn(CONCEPT_SYNONYMS, lower) ? CONCEPT_SYNONYMS[lower] : undefined;
    if (synonyms) {
      for (const syn of synonyms) addTerm(syn, WEIGHT_SYNONYM);
    }
  }

  for (const match of query.matchAll(PATH_SEGMENT_RUN)) {
    const path = match[0];
    if (!path || (!path.includes("/") && !path.includes("\\"))) continue;
    for (const token of tokenizePathSegments(path)) {
      addTerm(token, WEIGHT_PATH_TOKEN);
    }
  }

  const lowerQuery = query.toLowerCase();
  let bilingual = false;
  for (const entry of BILINGUAL_TERMS) {
    if (!entry.zh.some((phrase) => lowerQuery.includes(phrase))) continue;
    bilingual = true;
    for (const token of entry.en) {
      addTerm(token, WEIGHT_BILINGUAL);
      exactTokens.add(normalizeIdentifier(token));
    }
  }

  const terms = [...weights.entries()]
    .map(([token, weight]) => ({ token, weight }))
    .sort((left, right) => {
      if (right.weight !== left.weight) return right.weight - left.weight;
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
