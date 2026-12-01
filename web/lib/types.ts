export const sections = [
  { slug: "dashboard", label: "数据看板" },
  { slug: "channels", label: "渠道管理" },
  { slug: "models", label: "模型与路由" },
  { slug: "routing", label: "实时路由" },
  { slug: "sessions", label: "会话亲和" },
  { slug: "logs", label: "请求日志" },
  { slug: "keys", label: "API 密钥" },
  { slug: "settings", label: "网关设置" },
] as const;

export type Section = (typeof sections)[number]["slug"];
export type Provider = "openai" | "deepseek" | "opencode_go";
export type Api = "chat" | "responses";
export type Data = Record<string, unknown>;
export type Session = { authenticated: boolean; csrf?: string; must_change_password?: boolean | null };

export const providerLabels: Record<Provider, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  opencode_go: "OpenCode Go",
};

export const providerDefaultUrls: Record<Provider, string> = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  opencode_go: "https://opencode.ai/inference/go",
};

export const apiLabels: Record<Api, string> = {
  chat: "Chat Completions",
  responses: "Responses",
};

export interface CatalogEntry {
  id: string;
  name?: string;
  type?: string;
  api?: Record<string, unknown>;
  modalities?: { input?: string[]; output?: string[] };
  verified_conversions?: Record<string, boolean>;
  verified_features?: Record<string, Record<string, boolean>>;
  [key: string]: unknown;
}

export interface Channel {
  id: string;
  name: string;
  provider: Provider;
  base_url: string;
  has_key: boolean;
  enabled: boolean;
  priority: number;
  weight: number;
  max_concurrency: number;
  timeout_ms: number;
  connect_timeout_ms: number;
  generation: string;
  catalog: (CatalogEntry | string)[];
}

export interface ModelRoute {
  id: string;
  model: string;
  upstream_model: string;
  channel_id: string;
  apis: Api[];
  enabled: boolean;
  priority: number | null;
  weight: number | null;
}

export interface AccessKey {
  id: string;
  name: string;
  enabled: boolean;
  models: string[];
  channel_ids: string[];
  created_at: number;
  key?: string;
}

export interface ModelPrice {
  input_per_1m: number;
  output_per_1m: number;
  cached_per_1m: number;
  cache_write_per_1m: number;
}

export interface Settings {
  affinity: boolean;
  prefix: boolean;
  session_ttl_secs: number;
  prefix_ttl_secs: number;
  max_attempts: number;
  failover: boolean;
  failover_on_5xx: boolean;
  breaker_failures: number;
  breaker_cooldown_secs: number;
  quarantine_cooldown_secs: number;
  probe_interval_secs: number;
  model_prices: Record<string, ModelPrice>;
}

export interface RouteEvent {
  seq: number;
  request_id: string;
  at: number;
  stage: string;
  channel_id?: string | null;
  detail: unknown;
}

export interface RequestLog {
  id?: string;
  request_id: string;
  at: number;
  model?: string;
  upstream_model?: string;
  channel_id?: string;
  provider?: Provider;
  api: Api;
  key_id?: string;
  status: number;
  outcome: string;
  elapsed_ms?: number;
  ttft_ms?: number;
  first_text_ms?: number;
  request_body_ms?: number;
  upstream_headers_ms?: number;
  usage?: Data;
  attempts?: Data[];
  affinity?: boolean;
  prefix_depth?: number;
  session_digest?: string;
  upstream_request_id?: string;
  retries?: number;
  failover?: boolean;
  error?: unknown;
}

export interface ModelHealthStatus {
  model: string;
  api: Api;
  circuit: "closed" | "open" | "half_open";
  failures: number;
  probe_active: boolean;
  cooldown_ms: number;
  success_ewma: number;
  latency_ms: number;
}

export interface ChannelRuntimeStatus {
  generation: string;
  enabled: boolean;
  in_flight: number;
  max_concurrency: number;
  quarantined: boolean;
  quarantine_ms: number;
  throttle_ms: number;
  unreachable_ms: number;
  models: ModelHealthStatus[];
}

export interface Health {
  status: string;
  version: number;
  channels: RouteEvent[];
  routing: {
    channels: Record<string, ChannelRuntimeStatus>;
    prefixes: number;
  };
}

export interface Metrics {
  requests: number;
  success: number;
  failed: number;
  incomplete: number;
  cancelled: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cached_tokens: number | null;
  cache_write_tokens: number | null;
  cache_miss_tokens: number | null;
  eligible_input_tokens: number | null;
  billed_uncached_input_tokens: number | null;
  reasoning_tokens: number | null;
  cost: number | null;
  estimated_cost?: number;
  avg_elapsed_ms: number | null;
  p95_elapsed_ms?: number | null;
  avg_ttft_ms: number | null;
  p95_ttft_ms?: number | null;
  attempts: number;
  retries: number;
  failover: number;
  affinity: number;
  prefix_hits: number;
  last_used_at?: number | null;
}

export interface Stats extends Metrics {
  by_model: (Metrics & { model: string | null })[];
  by_channel: (Metrics & { channel_id: string | null })[];
  by_key?: (Metrics & { key_id: string | null })[];
}

export interface TimeseriesPoint {
  ts: number;
  requests: number;
  success: number;
  failed: number;
  incomplete: number;
  cancelled: number;
  failover: number;
  retries: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost: number;
  estimated_cost: number;
  avg_elapsed_ms: number | null;
  avg_ttft_ms: number | null;
}

export interface TimeseriesResponse {
  bucket_secs: number;
  series: TimeseriesPoint[];
}

export interface BatchTestItem {
  channel_id: string;
  ok: boolean;
  elapsed_ms: number;
  count?: number;
  model?: string;
  error?: string;
  mode?: "catalog" | "probe";
  probe?: Data;
}

export function catalogModels(catalog: unknown[]): string[] {
  return [
    ...new Set(
      catalog.flatMap((item) => {
        if (typeof item === "string") return [item];
        if (item && typeof item === "object" && "id" in item && typeof item.id === "string") return [item.id];
        if (item && typeof item === "object" && "name" in item && typeof item.name === "string") return [item.name];
        return [];
      }),
    ),
  ].sort();
}

export function catalogEntries(catalog: unknown[]): CatalogEntry[] {
  const seen = new Map<string, CatalogEntry>();
  for (const item of catalog) {
    if (typeof item === "string") {
      if (!seen.has(item)) seen.set(item, { id: item });
    } else if (item && typeof item === "object" && "id" in item && typeof item.id === "string") {
      seen.set(item.id, item as CatalogEntry);
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function formatDate(value: unknown): string {
  if (typeof value !== "number" && typeof value !== "string") return "–";
  const date = new Date(typeof value === "number" && Math.abs(value) < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString("zh-CN");
}

export function formatShortTime(ts: number, bucketSecs: number): string {
  const d = new Date(ts * 1000);
  if (bucketSecs >= 86400) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  if (bucketSecs >= 3600) {
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:00`;
  }
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return bucketSecs < 60 ? `${time}:${String(d.getSeconds()).padStart(2, "0")}` : time;
}

export const number = new Intl.NumberFormat("zh-CN");
export const compactNumber = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
export const percentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

export function formatNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? number.format(value) : "–";
}

export function formatCompact(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? compactNumber.format(value) : "–";
}

export function formatMs(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${number.format(Math.round(value))} ms` : "–";
}

export function formatCost(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–";
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatCooldown(ms: number): string {
  if (ms <= 0) return "";
  const secs = Math.ceil(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m${rem}s` : `${mins}m`;
}

export function label(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

export function outcomeLabel(value: string): string {
  switch (value) {
    case "success":
      return "成功";
    case "failed":
      return "失败";
    case "incomplete":
      return "未完成";
    case "cancelled":
      return "已取消";
    default:
      return value || "未知";
  }
}

export function query(path: string, values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(name, String(value));
  }
  return params.size ? path + "?" + params : path;
}
