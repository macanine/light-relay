/**
 * Light Relay streams a playground turn on the request that started it, so there is no server-side
 * run to rediscover after a reload or to cancel: stopping a turn aborts its request.
 */
export async function discoverRun<T>(_workspace: string, _signal: AbortSignal): Promise<(T & { id: string; started_at_ms: number; is_running: boolean; request: T }) | null> {
  return null;
}
