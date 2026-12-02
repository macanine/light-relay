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

export interface ExchangeRates {
  base: string;
  rates: Record<string, number>;
  updated_at?: string | null;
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
  async getExchangeRates(): Promise<ExchangeRates> {
    return { base: 'USD', rates: { USD: 1 }, updated_at: null };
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

  // ── Export ─────────────────────────────────────────────────────────────────
  exportConfigUrl: () => `${ADMIN_PATH}/config/export`,
  exportLogsUrl: (filters: LogFilters = {}) => withQuery(`${ADMIN_PATH}/logs/export`, filters as Filters),
};

export type Api = typeof api;
