export const sections = [
  { slug: "dashboard", label: "数据看板" },
  { slug: "channels", label: "渠道管理" },
  { slug: "models", label: "模型与路由" },
  { slug: "routing", label: "调度与路由" },
  { slug: "sessions", label: "会话亲和" },
  { slug: "logs", label: "请求日志" },
  { slug: "keys", label: "API 密钥" },
  { slug: "playground", label: "Playground" },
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

export interface UpstreamKey {
  id: string;
  name: string;
}

export interface Channel {
  id: string;
  name: string;
  provider: Provider;
  base_url: string;
  has_key: boolean;
  upstream_keys?: UpstreamKey[];
  enabled: boolean;
  priority: number;
  weight: number;
  max_concurrency: number;
  timeout_ms: number;
  connect_timeout_ms: number;
  generation: string;
  catalog: (CatalogEntry | string)[];
}

export function upstreamKeyLabels(channels: Channel[]) {
  const labels = new Map<string, string>();
  for (const channel of channels) {
    labels.set(channel.id, "主密钥");
    for (const key of channel.upstream_keys ?? []) {
      labels.set(key.id, key.name || key.id.slice(-8));
    }
  }
  return labels;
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
  expires_at?: number | null;
  monthly_budget_usd?: number | null;
  rpm_limit?: number | null;
  ip_allowlist?: string[];
  /** USD spent this calendar month (UTC), refreshed by the gateway every ~15s. */
  spent_usd?: number;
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
  alert_webhook_url: string;
  alert_webhook_format: "generic" | "slack" | "feishu" | "dingtalk" | "wecom";
}

export interface AuditEntry {
  id: number;
  at: number;
  action: string;
  target: string;
  method: string;
  status: number;
  ip?: string | null;
}

export interface DailyUsage {
  since: number;
  days: number;
  data: { day: number; requests: number; tokens: number; cost_usd: number }[];
}

export interface PriceSuggestion {
  model: string;
  matched: string | null;
  name?: string;
  price?: ModelPrice;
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
  upstream_key_id?: string;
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
  /** Which ingress served the request: OpenAI-compatible, Anthropic Messages, or the console playground. */
  origin?: "openai" | "anthropic" | "playground";
  cost_usd?: number;
  cost_source?: "upstream" | "price_table";
  usage?: Data;
  attempts?: (Data & { upstream_key_id?: string })[];
  affinity?: boolean;
  prefix_depth?: number;
  session_digest?: string;
  upstream_request_id?: string;
  retries?: number;
  failover?: boolean;
  error?: unknown;
}

/** `/logs/summary`: totals for the logs page's filter, plus throughput over the filtered window. */
export interface LogSummary {
  requests: number;
  success: number;
  failed: number;
  incomplete: number;
  cancelled: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cached_tokens: number | null;
  cost_usd: number;
  unpriced: number;
  avg_ttft_ms: number | null;
  p95_elapsed_ms: number | null;
  rpm?: number;
  tpm?: number;
  window_secs?: number;
}

export type PlanKeyStatus =
  | "ready"
  | "half_open"
  | "probing"
  | "breaker_open"
  | "throttled"
  | "unreachable"
  | "quarantined"
  | "pending";

export interface PlanKey {
  id: string;
  name: string;
  status: PlanKeyStatus;
  remaining_ms: number;
  health_factor: number;
  success_ewma: number;
  latency_ms: number;
  failures: number;
  next?: boolean;
}

export interface PlanCandidate {
  route_id: string;
  channel_id: string;
  channel_name?: string;
  provider?: Provider;
  upstream_model: string;
  priority: number;
  priority_source: "route" | "channel";
  base_weight: number;
  weight_source: "route" | "channel";
  in_flight?: number;
  limit?: number;
  max_concurrency?: number;
  keys: PlanKey[];
  status: "ready" | "standby" | "excluded";
  reason?: string;
  health_factor?: number;
  load_factor?: number;
  effective_weight?: number;
  share?: number;
  next?: boolean;
}

export interface RoutingPlan {
  model: string;
  pattern: string;
  api: Api;
  active_priority: number | null;
  highest_priority: number | null;
  failover_blocked: boolean;
  tiers: { priority: number; active: boolean; candidates: PlanCandidate[] }[];
}

/** `/routing/plan`: how the scheduler would route each public model right now. */
export interface RoutingPlans {
  version: number;
  settings: Pick<
    Settings,
    | "affinity"
    | "prefix"
    | "failover"
    | "failover_on_5xx"
    | "max_attempts"
    | "breaker_failures"
    | "breaker_cooldown_secs"
    | "quarantine_cooldown_secs"
  >;
  plans: RoutingPlan[];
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
  available?: boolean;
  upstream_keys?: Record<string, {
    available: boolean;
    quarantined: boolean;
    quarantine_ms: number;
    throttle_ms: number;
    unreachable_ms: number;
    models: ModelHealthStatus[];
  }>;
}

export interface ModelProbeSample {
  channel_id: string;
  upstream_key_id: string;
  model: string;
  api: Api;
  at: number;
  source: "automatic" | "manual";
  ok: boolean;
  elapsed_ms: number;
  status?: number | null;
  error?: string | null;
}

export interface Health {
  status: string;
  version: number;
  channels: RouteEvent[];
  probes?: ModelProbeSample[];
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
  /** Cost recorded per request at request time. */
  cost_usd?: number;
  /** Requests that carry a recorded cost, and those with usage but no matching price. */
  priced?: number;
  unpriced?: number;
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
  by_model?: Record<string, BreakdownPoint>;
  by_channel?: Record<string, BreakdownPoint>;
}

export interface BreakdownPoint {
  requests: number;
  tokens: number;
  success: number;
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

const errorLabels: Record<string, string> = {
  invalid_json: "请求体不是有效 JSON",
  key_expired: "密钥已过期",
  ip_not_allowed: "来源 IP 不在密钥白名单内",
  insufficient_quota: "密钥已达到月度预算",
  rate_limit_exceeded: "超过密钥每分钟请求上限",
  model_required: "缺少 model 参数",
  model_forbidden: "密钥无权访问该模型",
  model_not_found: "没有匹配该模型的路由",
  unsupported_parameter: "上游不支持请求参数",
  conflicting_parameters: "请求参数冲突",
  invalid_parameter: "请求参数无效",
  unsupported_content_encoding: "不支持的请求压缩格式",
  body_limit: "请求体超出大小限制",
  request_body_timeout: "读取请求体超时",
  too_many_resources: "引用的上游资源过多",
  resource_not_bound: "资源未绑定上游账号",
  binding_unavailable: "资源绑定存储不可用",
  bound_channel_unavailable: "资源所属账号不可用",
  bound_channel_forbidden: "资源所属渠道超出密钥范围",
  resource_scope_conflict: "引用的资源属于不同账号",
  no_channel: "没有可用渠道（冷却、熔断或并发已满）",
  endpoint_unavailable: "上游地址不可用",
  client_unavailable: "上游客户端初始化失败",
  attempts_exhausted: "所有重试均失败",
  connect_failure: "无法连接上游",
  delivery_unknown: "上游投递结果未知",
  upstream_connect_failed: "无法连接上游",
  upstream_delivery_unknown: "上游返回错误或超时",
  upstream_rate_limited: "上游限流",
  upstream_overloaded: "上游过载",
  upstream_credential_rejected: "上游拒绝了渠道凭据",
  upstream_rejected: "上游拒绝请求",
  unexpected_content_type: "上游未返回 SSE 流",
  upstream_body_failed: "上游响应不完整或过大",
  invalid_upstream_response: "上游响应不是有效 JSON",
  upstream_generation_failed: "上游生成失败",
  upstream_stream_interrupted: "上游流中断（空闲超时）",
  upstream_stream_truncated: "上游流未正常结束",
  upstream_stream_error: "上游流返回错误",
  upstream_frame_limit: "上游流帧超出限制",
};

/** Human-readable text for a gateway error / failure-reason code. */
export function errorLabel(value: string): string {
  return errorLabels[value] ?? label(value);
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
