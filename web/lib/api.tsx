"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";

export const adminPath = "/admin/v1";
type RequestOptions = { method?: string; body?: unknown; signal?: AbortSignal; csrf?: string };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function admin<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  if (options.csrf) headers.set("X-CSRF-Token", options.csrf);
  const response = await fetch(adminPath + path, {
    method: options.method ?? "GET",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    credentials: "same-origin",
    cache: "no-store",
    headers,
  });
  const text = await response.text();
  let result: unknown = undefined;
  if (text) {
    try { result = JSON.parse(text); }
    catch { if (response.ok) throw new ApiError("网关返回了无效的响应", response.status); }
  }
  if (!response.ok) {
    const record = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
    const error = record?.error;
    const message = typeof error === "object" && error !== null && "message" in error ? error.message : error;
    const reason = message ?? record?.message;
    throw new ApiError(typeof reason === "string" ? reason : `网关请求失败（HTTP ${response.status}）`, response.status);
  }
  return result as T;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "请求失败";
}

export const ApiContext = createContext(admin);
export function useApi() { return useContext(ApiContext); }

/** The admin session's CSRF token, for requests that cannot go through `admin()` (e.g. streams). */
export const CsrfContext = createContext<string | undefined>(undefined);
export function useCsrf() { return useContext(CsrfContext); }

export function useDebounced<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

export interface Resource<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  refresh: () => void;
}

export function useResource<T>(path: string | null, scope: string | number | null = path): Resource<T> {
  const api = useApi();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; scope: typeof scope; revision: number; data?: T; error?: string }>();
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setResult({ path, scope, revision, data }); },
      (error: unknown) => { if (!controller.signal.aborted) setResult((previous) => ({
        path, scope, revision, error: errorMessage(error), data: previous?.scope === scope ? previous.data : undefined,
      })); },
    );
    return () => controller.abort();
  }, [api, path, scope, revision]);
  return {
    data: path && result?.scope === scope ? result.data : undefined,
    error: result?.path === path ? result?.error : undefined,
    loading: Boolean(path) && (result?.path !== path || result.scope !== scope || result.revision !== revision),
    refresh,
  };
}
