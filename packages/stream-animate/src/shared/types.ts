export type RunStatus = "running" | "completed" | "failed";
export type ReasoningEffort = "low" | "medium" | "high";

// 修复原因（2026-12-29）：服务端、CLI 与表单各自复制同一组默认配置，统一由共享模块维护。
export const DEFAULT_BASE_URL = "https://api.deepseek.com/chat/completions";
export const DEFAULT_MODEL = "deepseek-v4-pro";
export const DEFAULT_MAX_TOKENS = 2048;
export const DEFAULT_TEMPERATURE = 0.2;
export const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant.";
export const DEFAULT_USER_PROMPT = "写个 2000 字的小说关于英雄联盟";
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "high";

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return value === "low" || value === "medium" || value === "high" ? value : DEFAULT_REASONING_EFFORT;
}

export interface ChatMessageInput {
  content: string;
  role: "system" | "user" | "assistant";
}

export interface RunRequestInput {
  apiKey?: string;
  baseUrl: string;
  maxTokens: number;
  messages: ChatMessageInput[];
  model: string;
  reasoningEffort: ReasoningEffort;
  stream: true;
  temperature: number;
  thinkingEnabled: boolean;
}

export interface FrameBucket {
  chars: number;
  endMs: number;
  frameIndex: number;
  startMs: number;
}

export interface FrameTrendPoint {
  chars: number;
  frameIndex: number;
}

export interface FrameForecast {
  horizonFrames: number;
  observed: FrameTrendPoint[];
  predicted: FrameTrendPoint[];
  peakLimit: number;
  windowFrames: number;
}

export interface FrameScenario {
  avgChars: number;
  buckets: FrameBucket[];
  forecast?: FrameForecast;
  fps: 60 | 120;
  frameMs: number;
  maxChars: number;
  nonEmptyFrames: number;
  totalFrames: number;
}

export interface RunMetrics {
  charsPerSecond: number;
  durationMs: number;
  firstByteMs: number | null;
  firstTokenMs: number | null;
  frames: Record<"60" | "120", FrameScenario>;
  outputChars: number;
  rawSseChars: number;
  sseEvents: number;
}

export interface RunSummary {
  apiKeySource: "env" | "provided";
  baseUrl: string;
  completedAt: string | null;
  createdAt: string;
  error: string | null;
  files: {
    raw: string;
    responseText: string;
    summary: string;
  };
  id: string;
  metrics: RunMetrics | null;
  model: string;
  outputPreview: string;
  reasoningEffort: ReasoningEffort;
  status: RunStatus;
  thinkingEnabled: boolean;
}

export interface AppConfig {
  dataDir: string;
  hasEnvApiKey: boolean;
}

export interface CreateRunResponse {
  run: RunSummary;
}

export interface RunListResponse {
  runs: RunSummary[];
}

export interface RawRunResponse {
  lines: string[];
}
