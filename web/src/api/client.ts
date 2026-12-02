import type {
  AccessKey,
  AuditEntry,
  BatchTestItem,
  Channel,
  DailyUsage,
  Health,
  LogSummary,
  ModelRoute,
  PriceSuggestion,
  RequestLog,
  RouteEvent,
  RoutingPlans,
  Session,
  Settings,
  Stats,
  TimeseriesResponse,
} from '../types/relay';
import type { InstalledFont } from '../types/fonts';
import type { ExchangeRates } from '../types/currencyDisplay';
import type { DashboardResponse, DashboardTailResponse, WindowCredentialTraffic, WindowProviderTraffic, DashboardWindow } from '../types/dashboard';
import type { DashboardModelsResponse } from '../types/dashboardModels';
import type { DashboardTokenHeatmap } from '../types/tokenHeatmap';
import type { TrendsQuotaResponse, TrendsTelemetryResponse, TrendsUsageResponse } from '../types/trends';
import type { InsightsClientsResponse, InsightsCubeResponse, InsightsRhythmResponse } from '../types/insights';
import { getTimeZone } from '../utils/time';
import { rememberRequestKeys, requestKeyForId } from '../components/usage/requestIds';
import type { RequestFailureCode, UsageEventDetailSection, UsageEventRelatedError, UsageIngestRefresh } from '../types/usageEvents';
import type { IdentityDirectoryResponse } from '../types/identityDirectory';
import type { GatewayModelItem } from '../types/gatewayModels';
import type { ClientAPIKeyItem } from '../types/providers';
import { AUDIT_PAGE_SIZE, AUDIT_RANGES, categoryOf, type AuditBucket, type AuditEvent, type AuditFilters, type AuditPage } from '../types/audit';
import { auditEventOf } from '../types/relayAudit';
import type { UsageEventPage, UsageFacetsResponse, UsageEvent } from '../types/usageEvents';

/** The Lobe mark each upstream protocol is drawn with. */
const PROVIDER_ICON_IDS: Record<string, string> = { openai: 'OpenAI', deepseek: 'DeepSeek', opencode_go: 'OpenCode' };

/**
 * Each channel's upstream keys by runtime index, named the way the channels page names them:
 * the channel's own key first, then each added key. Refreshed with the identity directory.
 */
export const upstreamKeyNames = new Map<string, Map<string, string>>();

/** One stored request: the list's view of it and the gateway's own record. */
export interface RequestDetail {
  event: UsageEvent;
  record: RequestLog;
}

/** Every admin endpoint lives under this prefix on the gateway's own origin. */
export const ADMIN_PATH = '/admin/v1';

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | undefined;

/** The auth gate registers here so a session that expires mid-visit returns to the sign-in form. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | undefined): void {
  unauthorizedHandler = handler;
}

let csrfToken: string | undefined;

/** Mutations carry the session's CSRF token; the auth gate sets it whenever the session is read. */
export function setCsrfToken(token: string | undefined): void {
  csrfToken = token;
}

export function getCsrfToken(): string | undefined {
  return csrfToken;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

function errorText(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const error = record.error;
    const nested = error && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : error;
    const reason = nested ?? record.message;
    if (typeof reason === 'string' && reason) return reason;
  }
  return `网关请求失败（HTTP ${status}）`;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (method !== 'GET' && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(ADMIN_PATH + path, {
    method,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
  });
  const text = await response.text();
  let data: unknown;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (response.ok) throw new ApiError('网关返回了无效的响应', response.status);
    }
  }
  if (!response.ok) {
    if (response.status === 401 && path !== '/login' && path !== '/session') unauthorizedHandler?.();
    throw new ApiError(errorText(data, response.status), response.status, data);
  }
  return data as T;
}

/** The machine-readable code on a failed call, when the gateway sent one. */
export function apiErrorCode(err: unknown): string {
  if (err instanceof ApiError && err.data && typeof err.data === 'object') {
    const error = (err.data as { error?: unknown }).error;
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : (err.data as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return err === undefined || err === null ? '' : String(err);
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/** A query string from the values that are set; empty values are left out. */
export function withQuery(path: string, values: Record<string, string | number | boolean | undefined | null>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== '') params.set(name, String(value));
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

const PREFERENCES_STORAGE_KEY = 'light-relay-preferences';

function readStoredPreferences(): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(PREFERENCES_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Filters shared by the request log, its summary and the statistics endpoints. */
export interface LogFilters {
  model?: string;
  channel_id?: string;
  key_id?: string;
  provider?: string;
  api?: string;
  outcome?: string;
  status?: string | number;
  origin?: string;
  q?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

export interface TimeseriesFilters extends LogFilters {
  bucket?: number;
}

type Filters = Record<string, string | number | boolean | undefined | null>;

/** An analytics query string with the console's time zone, which places calendar windows. */
function analyticsPath(path: string, query: string): string {
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  if (!params.has('tz')) params.set('tz', getTimeZone());
  return `${path}?${params.toString()}`;
}

export interface DashboardChannelsResponse {
  window: DashboardWindow;
  bucket_ms: number;
  bucket_starts: number[];
  providers: WindowProviderTraffic[];
  credentials?: WindowCredentialTraffic[];
  partial_errors: string[];
}

export const api = {
  // ── Session ────────────────────────────────────────────────────────────────
  getSession: () => request<Session>('/session'),
  login: (password: string) => request<unknown>('/login', { method: 'POST', body: { password } }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<Session>('/password', {
      method: 'PUT',
      body: { current_password: currentPassword, new_password: newPassword },
    }),
  logout: () => request<unknown>('/logout', { method: 'POST' }),

  // ── Console preferences (kept in this browser) ─────────────────────────────
  async getPreferences(): Promise<Record<string, unknown>> {
    return { ...readStoredPreferences(), omc_server_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' };
  },
  async putPreference(key: string, value: unknown): Promise<void> {
    const stored = readStoredPreferences();
    if (value === undefined) delete stored[key];
    else stored[key] = value;
    try {
      window.localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // A browser that refuses storage keeps the value for this visit only.
    }
  },
  /** Light Relay ships no server-side font library; the console uses platform and device fonts. */
  async getFonts(): Promise<InstalledFont[]> {
    return [];
  },
  /** Light Relay records spend in USD only, so no other display currency has a rate. */
  async getExchangeRates(): Promise<ExchangeRates> {
    return { base_currency: 'USD', source: 'frankfurter_v2', refresh_interval_hours: 0, rates: [], updated_at_ms: 0, attempted_at_ms: 0, next_refresh_at_ms: 0, last_error: '' };
  },

  // ── Channels ───────────────────────────────────────────────────────────────
  getChannels: () => request<Channel[]>('/channels'),
  createChannel: (body: unknown) => request<Channel>('/channels', { method: 'POST', body }),
  updateChannel: (id: string, body: unknown) => request<Channel>(`/channels/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  deleteChannel: (id: string) => request<unknown>(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  syncChannelRoutes: (id: string, body: unknown) =>
    request<unknown>(`/channels/${encodeURIComponent(id)}/routes`, { method: 'PUT', body }),
  resetChannel: (id: string) => request<unknown>(`/channels/${encodeURIComponent(id)}/reset`, { method: 'POST' }),
  verifyCatalog: (id: string, body: unknown) =>
    request<unknown>(`/channels/${encodeURIComponent(id)}/catalog/verify`, { method: 'POST', body }),
  refreshChannelModels: (id: string) =>
    request<Channel>(`/channels/${encodeURIComponent(id)}/models/refresh`, { method: 'POST' }),
  channelUsageLimit: (id: string) => request<unknown>(`/channels/${encodeURIComponent(id)}/usage-limit`),
  batchTestChannels: (body: unknown) => request<BatchTestItem[]>('/channels/test-batch', { method: 'POST', body }),
  fetchChannelModels: (body: unknown) => request<unknown>('/channel-models', { method: 'POST', body }),
  testChannel: (body: unknown) => request<unknown>('/channel-tests', { method: 'POST', body }),

  // ── Model routes ───────────────────────────────────────────────────────────
  getModels: () => request<ModelRoute[]>('/models'),
  createModel: (body: unknown) => request<ModelRoute>('/models', { method: 'POST', body }),
  updateModel: (id: string, body: unknown) => request<ModelRoute>(`/models/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  deleteModel: (id: string) => request<unknown>(`/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ── Settings ───────────────────────────────────────────────────────────────
  getSettings: () => request<Settings>('/settings'),
  updateSettings: (body: Partial<Settings>) => request<Settings>('/settings', { method: 'PUT', body }),
  testAlert: (body: unknown) => request<unknown>('/settings/alert-test', { method: 'POST', body }),
  getOpenRouterPrices: () => request<{ catalog_size: number; suggestions: PriceSuggestion[] }>('/pricing/openrouter'),

  // ── Access keys ────────────────────────────────────────────────────────────
  getKeys: () => request<AccessKey[]>('/keys'),
  createKey: (body: unknown) => request<AccessKey>('/keys', { method: 'POST', body }),
  updateKey: (id: string, body: unknown) => request<AccessKey>(`/keys/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  deleteKey: (id: string) => request<unknown>(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getKeyUsage: (id: string, filters: Filters = {}) =>
    request<RequestLog[]>(withQuery(`/keys/${encodeURIComponent(id)}/usage`, filters)),

  // ── Sessions & routing ─────────────────────────────────────────────────────
  getSessions: (filters: Filters = {}) => request<Record<string, unknown>[]>(withQuery('/sessions', filters)),
  getSessionMigrations: (id: string) => request<Record<string, unknown>[]>(`/sessions/${encodeURIComponent(id)}/migrations`),
  bindResource: (body: unknown) => request<unknown>('/resource-bindings', { method: 'POST', body }),
  getRoutingHistory: (filters: Filters = {}) => request<RouteEvent[]>(withQuery('/routing/history', filters)),
  getRoutingPlan: (filters: Filters = {}) => request<RoutingPlans>(withQuery('/routing/plan', filters)),
  getHealth: () => request<Health>('/health'),
  probeModel: (body: unknown) => request<unknown>('/health/probes', { method: 'POST', body }),

  // ── Requests & statistics ──────────────────────────────────────────────────
  getLogs: (filters: LogFilters = {}, signal?: AbortSignal) =>
    request<RequestLog[]>(withQuery('/logs', filters as Filters), { signal }),
  getLogSummary: (filters: LogFilters = {}, signal?: AbortSignal) =>
    request<LogSummary>(withQuery('/logs/summary', filters as Filters), { signal }),
  getLog: (requestId: string) => request<RequestLog>(`/logs/${encodeURIComponent(requestId)}`),
  getStats: (filters: LogFilters = {}, signal?: AbortSignal) =>
    request<Stats>(withQuery('/stats', filters as Filters), { signal }),
  getTimeseries: (filters: TimeseriesFilters = {}, signal?: AbortSignal) =>
    request<TimeseriesResponse>(withQuery('/stats/timeseries', filters as Filters), { signal }),
  getDaily: (filters: { days?: number; tz_offset?: number; key_id?: string } = {}) =>
    request<DailyUsage>(withQuery('/stats/daily', filters)),
  getAudit: (filters: Filters = {}) => request<AuditEntry[]>(withQuery('/audit', filters)),

  // ── Analytics ──────────────────────────────────────────────────────────────
  getDashboard: (query: string) => request<DashboardResponse>(analyticsPath('/analytics/dashboard', query)),
  /**
   * The live poll. The gateway answers the whole window cheaply, so the tail is the full series
   * marked as replacing everything from its first bucket on.
   */
  async getDashboardTail(query: string): Promise<DashboardTailResponse> {
    const full = await request<DashboardResponse>(analyticsPath('/analytics/dashboard', query));
    const first = full.requests.series[0]?.t ?? full.window.from;
    const { coverage: _coverage, ...rest } = full;
    return {
      ...rest,
      live: { as_of_ms: full.window.to, bucket_ms: full.window.bucket_ms, series_start_ms: first, tail_from_ms: first },
    };
  },
  getDashboardModels: (query: string) => request<DashboardModelsResponse>(analyticsPath('/analytics/dashboard/models', query)),
  getDashboardChannels: (query: string) => request<DashboardChannelsResponse>(analyticsPath('/analytics/dashboard/channels', query)),
  getTokenHeatmap: (timezone: string, keyId?: string) =>
    request<DashboardTokenHeatmap>(analyticsPath('/analytics/heatmap', withQuery('', { tz: timezone, key_id: keyId }).slice(1))),
  getInsightsCube: (query: string, signal?: AbortSignal) =>
    request<InsightsCubeResponse>(analyticsPath('/analytics/cube', query), { signal }),
  /** Light Relay records no client program per request; the access key is its caller identity. */
  async getInsightsClients(query: string): Promise<InsightsClientsResponse> {
    const cube = await request<InsightsCubeResponse>(analyticsPath('/analytics/cube', query));
    return { window: cube.window, coverage: { total_requests: 0, retained_requests: 0 }, clients: [] };
  },
  getTrendsUsage: (query: string, signal?: AbortSignal) =>
    request<TrendsUsageResponse>(analyticsPath('/analytics/trends/usage', query), { signal }),
  getTrendsTelemetry: (query: string, signal?: AbortSignal) =>
    request<TrendsTelemetryResponse>(analyticsPath('/analytics/trends/telemetry', query), { signal }),
  /** Upstream API keys report no quota windows, so the quota read is always empty. */
  async getTrendsQuota(_query: string, _signal?: AbortSignal): Promise<TrendsQuotaResponse> {
    return {
      as_of_ms: Date.now(),
      summary: { active_credentials: 0, observable_windows: 0, healthy_windows: 0, limit_reached_windows: 0, projected_exhaust_windows: 0, underutilized_windows: 0 },
      items: [],
    };
  },
  getInsightsRhythm: (query: string, signal?: AbortSignal) =>
    request<InsightsRhythmResponse>(analyticsPath('/analytics/rhythm', query), { signal }),

  async getUsageEvents(query: string, signal?: AbortSignal): Promise<UsageEventPage> {
    const page = await request<UsageEventPage>(analyticsPath('/analytics/requests', query), { signal });
    rememberRequestKeys(page.items);
    return page;
  },
  /** One loaded record in the list's shape, with the upstream failure text as its body. */
  async getUsageEvent(id: number, _replay?: 'calendar') {
    const key = requestKeyForId(id);
    if (!key) throw new ApiError('这条记录已不在当前列表中', 404);
    const detail = await request<RequestDetail>(`/analytics/requests/${encodeURIComponent(key)}`);
    const error = detail.record.error;
    const body = error === null || error === undefined ? '' : typeof error === 'string' ? error : JSON.stringify(error, null, 2);
    return {
      event: { ...detail.event, fail_body: body, fail_code: undefined as RequestFailureCode | undefined },
      related_errors: [] as UsageEventRelatedError[],
      partial_errors: [] as UsageEventDetailSection[],
    };
  },
  getUsageFacets: (query: string, signal?: AbortSignal) =>
    request<UsageFacetsResponse>(analyticsPath('/analytics/requests/facets', query), { signal }),
  getRequestDetail: (requestId: string) => request<RequestDetail>(`/analytics/requests/${encodeURIComponent(requestId)}`),
  /** The gateway writes request records as it serves them; there is no collector to drain. */
  /** The gateway records each request as it serves it, so its record pipeline is always current. */
  async getUsageIngestStatus() {
    return { enabled: true, healthy: true, collector: { mode: 'inline', running: true }, stats: { pending: 0 } };
  },
  async refreshUsageIngest(): Promise<UsageIngestRefresh> {
    return { enabled: true, synced: true, pending: 0 };
  },

  /**
   * The identity directory the shared provider marks read: every channel as a provider, and each
   * of its upstream keys as one of that provider's credentials.
   */
  async getIdentityDirectory(options: { signal?: AbortSignal } = {}): Promise<IdentityDirectoryResponse> {
    const channels = await request<Channel[]>('/channels', { signal: options.signal });
    upstreamKeyNames.clear();
    for (const channel of channels) {
      upstreamKeyNames.set(channel.id, new Map([
        [channel.id, `${channel.name}（主密钥）`],
        ...(channel.upstream_keys ?? []).map((key): [string, string] => [key.id, `${channel.name}（${key.name || key.id.slice(-6)}）`]),
      ]));
    }
    return {
      providers: channels.map((channel) => {
        const indexes = [channel.id, ...(channel.upstream_keys ?? []).map((key) => key.id)];
        return {
          id: channel.id,
          family: 'openai-compatibility',
          name: channel.name,
          protocol: channel.provider,
          base_url: channel.base_url,
          priority: channel.priority,
          auth_index: channel.id,
          auth_indexes: indexes,
          disabled: !channel.enabled,
          key_configured: channel.has_key,
        };
      }),
      credentials: [],
      plugins: [],
      provider_icons: Object.fromEntries(channels.map((channel) => [channel.id, PROVIDER_ICON_IDS[channel.provider] ?? 'OpenAI'])),
      archived_credentials: [],
      archived_providers: [],
      catalog_status: { providers_known: true, credentials_known: true, plugins_known: true },
    };
  },
  customIconURL: (_id: string, _revision?: number) => '',
  async getCustomIcons(): Promise<never[]> {
    return [];
  },

  // ── Playground ─────────────────────────────────────────────────────────────
  /**
   * The playground speaks as the signed-in admin rather than as a client key, so its one "key" is
   * the console session, which may call every public model.
   */
  async getClientAPIKeys(): Promise<{ keys: ClientAPIKeyItem[] }> {
    return { keys: [{ index: 0, key: 'console', fingerprint: 'console', length: 0, alias: '管理员会话', alias_version: 0, usage_fingerprint: 'console' }] };
  },
  async getGatewayModels(_fingerprint: string, signal?: AbortSignal): Promise<{ models: GatewayModelItem[] }> {
    const routes = await request<ModelRoute[]>('/models', { signal });
    const names = [...new Set(routes.filter((route) => route.enabled && route.model !== '*').map((route) => route.model))].sort();
    return { models: names.map((id) => ({ id, vision: 'unknown' })) };
  },

  // ── Audit trail ────────────────────────────────────────────────────────────
  /**
   * The gateway keeps the trail newest first without server-side filters, so the console reads
   * the recent trail and narrows it here; a page cursor is an offset into the filtered trail.
   */
  async getAuditEvents(filters: AuditFilters, before?: string): Promise<AuditPage> {
    const all = await readAuditTrail();
    const matched = all.filter((event) => matchesAudit(event, filters));
    const offset = before ? Number(before) || 0 : 0;
    const events = matched.slice(offset, offset + AUDIT_PAGE_SIZE);
    return { events, nextCursor: offset + AUDIT_PAGE_SIZE < matched.length ? String(offset + AUDIT_PAGE_SIZE) : undefined };
  },
  async getAuditSummary(filters: AuditFilters): Promise<AuditBucket[]> {
    const all = await readAuditTrail();
    const counts = new Map<string, AuditBucket>();
    for (const event of all) {
      if (!matchesAudit(event, { ...filters, categories: [], outcome: 'all' })) continue;
      const prefix = event.action.split('.')[0];
      const outcome: AuditBucket['outcome'] = event.result === 'success' ? 'succeeded' : 'failed';
      const key = `${prefix}|${outcome}`;
      const bucket: AuditBucket = counts.get(key) ?? { prefix, outcome, count: 0 };
      bucket.count += 1;
      counts.set(key, bucket);
    }
    return [...counts.values()];
  },
  async exportAuditEvents(filters: AuditFilters): Promise<Blob> {
    const all = await readAuditTrail();
    const rows = all.filter((event) => matchesAudit(event, filters));
    return new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
  },

  // ── Export ─────────────────────────────────────────────────────────────────
  exportConfigUrl: () => `${ADMIN_PATH}/config/export`,
  exportLogsUrl: (filters: LogFilters = {}) => withQuery(`${ADMIN_PATH}/logs/export`, filters as Filters),
};

export type Api = typeof api;

const AUDIT_READ_LIMIT = 1000;

async function readAuditTrail(): Promise<AuditEvent[]> {
  const entries = await request<AuditEntry[]>(withQuery('/audit', { limit: AUDIT_READ_LIMIT }));
  return entries.map(auditEventOf);
}

function matchesAudit(event: AuditEvent, filters: AuditFilters, now = Date.now()): boolean {
  const span = AUDIT_RANGES[filters.range];
  if (span !== undefined && event.occurred_at_ms < now - span) return false;
  if (filters.categories.length > 0 && !filters.categories.includes(event.action.split('.')[0])) return false;
  if (filters.outcome === 'succeeded' && event.result !== 'success') return false;
  if (filters.outcome === 'failed' && event.result === 'success') return false;
  if (filters.outcome === 'unfinished') return false;
  const needle = filters.search.trim().toLowerCase();
  if (needle) {
    const haystack = [event.action, event.target_id, event.source_summary, JSON.stringify(event.details ?? {})].join(' ').toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return categoryOf(event.action) !== undefined || filters.categories.length === 0;
}
