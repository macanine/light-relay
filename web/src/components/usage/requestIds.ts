/**
 * The list keys records by a numeric id the gateway derives from each request id. The detail and
 * failure reads need the request id back, so every page of rows the list loads is remembered here.
 */
const requestKeys = new Map<number, string>();

export function rememberRequestKeys(items: readonly { id: number; event_key: string }[]): void {
  for (const item of items) requestKeys.set(item.id, item.event_key);
}

export function requestKeyForId(id: number): string | undefined {
  return requestKeys.get(id);
}
