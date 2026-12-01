export const sections = [
  { slug: "dashboard", label: "概览" },
  { slug: "channels", label: "渠道" },
  { slug: "models", label: "模型" },
  { slug: "routing", label: "路由" },
  { slug: "sessions", label: "会话" },
  { slug: "logs", label: "日志" },
  { slug: "settings", label: "设置" },
  { slug: "keys", label: "API 密钥" },
] as const;

export type Section = (typeof sections)[number]["slug"];
export type Provider = "openai" | "deepseek" | "opencode_go";
export type Api = "chat" | "responses";
export type Data = Record<string, unknown>;
export type Session = { authenticated: boolean; csrf?: string; must_change_password?: boolean | null };

export const providerLabels: Record<Provider, string> = {
  openai: "OpenAI", deepseek: "DeepSeek", opencode_go: "OpenCode Go",
};
export const apiLabels: Record<Api, string> = { chat: "Chat Completions", responses: "Responses" };

export interface Channel {
  id: string; name: string; provider: Provider; base_url: string; has_key: boolean;
  enabled: boolean; priority: number; weight: number; max_concurrency: number;
  timeout_ms: number; connect_timeout_ms: number; generation: string; catalog: unknown[];
}

export interface ModelRoute {
  id: string; model: string; upstream_model: string; channel_id: string;
  apis: Api[]; enabled: boolean; priority: number | null; weight: number | null;
}

export interface AccessKey {
  id: string; name: string; enabled: boolean; models: string[]; created_at: number; key?: string;
}

export interface Settings {
  affinity: boolean; prefix: boolean; session_ttl_secs: number; prefix_ttl_secs: number;
  max_attempts: number; failover: boolean; breaker_failures: number;
  breaker_cooldown_secs: number; probe_interval_secs: number;
}

export interface RouteEvent {
  seq: number; request_id: string; at: number; stage: string; channel_id?: string | null; detail: unknown;
}

export function catalogModels(catalog: unknown[]): string[] {
  return [...new Set(catalog.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object" && "id" in item && typeof item.id === "string") return [item.id];
    if (item && typeof item === "object" && "name" in item && typeof item.name === "string") return [item.name];
    return [];
  }))].sort();
}

export function formatDate(value: unknown): string {
  if (typeof value !== "number" && typeof value !== "string") return "–";
  const date = new Date(typeof value === "number" && Math.abs(value) < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString("zh-CN");
}

export const number = new Intl.NumberFormat("zh-CN");
export function formatNumber(value: unknown): string {
  return typeof value === "number" ? number.format(value) : "–";
}

export function label(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

export function outcomeLabel(value: string): string {
  switch (value) {
    case "success": return "成功";
    case "failed": return "失败";
    case "incomplete": return "未完成";
    case "cancelled": return "已取消";
    default: return value || "未知";
  }
}

export function query(path: string, values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(name, String(value));
  }
  return params.size ? path + "?" + params : path;
}

export interface RequestLog {
  id?: string; request_id: string; at: number; model?: string; upstream_model?: string;
  channel_id?: string; provider?: Provider; api: Api; key_id?: string;
  status: number; outcome: string; elapsed_ms?: number; ttft_ms?: number;
  usage?: Data; attempts?: Data[]; affinity?: boolean; prefix_depth?: number;
  session_digest?: string; upstream_request_id?: string; retries?: number; failover?: boolean; error?: unknown;
}

export interface Health {
  status: string; version: number; channels: RouteEvent[]; routing: Data;
}

export interface Metrics {
  requests: number; success: number; failed: number; incomplete: number; cancelled: number;
  total_tokens: number | null; cached_tokens: number | null; avg_elapsed_ms: number | null;
  avg_ttft_ms: number | null; attempts: number; retries: number; failover: number;
  affinity: number; prefix_hits: number;
}

export interface Stats extends Metrics {
  by_model: (Metrics & { model: string | null })[];
  by_channel: (Metrics & { channel_id: string | null })[];
}

export function formatMs(value: unknown): string {
  return typeof value === "number" ? number.format(Math.round(value)) + " ms" : "–";
}
