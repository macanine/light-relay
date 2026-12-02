import type { AuditEntry } from './relay';
import type { AuditEvent } from './audit';

/**
 * Light Relay records each console write as `METHOD /path` with its HTTP status. These rules name
 * that write the way the audit trail reads actions: a dotted category and verb, with the record
 * it touched as the target.
 */
const RULES: readonly [RegExp, string, string][] = [
  [/^POST \/login$/, 'auth.login', ''],
  [/^POST \/logout$/, 'auth.logout', ''],
  [/^PUT \/password$/, 'auth.password', ''],
  [/^POST \/channels$/, 'channel.create', 'channel'],
  [/^PUT \/channels\/([^/]+)$/, 'channel.update', 'channel'],
  [/^DELETE \/channels\/([^/]+)$/, 'channel.delete', 'channel'],
  [/^PUT \/channels\/([^/]+)\/routes$/, 'channel.routes', 'channel'],
  [/^POST \/channels\/([^/]+)\/reset$/, 'channel.reset', 'channel'],
  [/^POST \/channels\/([^/]+)\/catalog\/verify$/, 'channel.verify', 'channel'],
  [/^POST \/channels\/([^/]+)\/models\/refresh$/, 'channel.refresh_models', 'channel'],
  [/^POST \/channels\/test-batch$/, 'channel.test', 'channel'],
  [/^POST \/channel-tests$/, 'channel.test', 'channel'],
  [/^POST \/channel-models$/, 'channel.fetch_models', 'channel'],
  [/^POST \/models$/, 'model.create', 'model'],
  [/^PUT \/models\/([^/]+)$/, 'model.update', 'model'],
  [/^DELETE \/models\/([^/]+)$/, 'model.delete', 'model'],
  [/^POST \/keys$/, 'key.create', 'key'],
  [/^PUT \/keys\/([^/]+)$/, 'key.update', 'key'],
  [/^DELETE \/keys\/([^/]+)$/, 'key.delete', 'key'],
  [/^PUT \/settings$/, 'settings.update', 'settings'],
  [/^POST \/settings\/alert-test$/, 'settings.alert_test', 'settings'],
  [/^POST \/resource-bindings$/, 'routing.bind', 'binding'],
  [/^POST \/health\/probes$/, 'routing.probe', 'model'],
  [/^POST \/playground\/chat$/, 'playground.chat', ''],
];

export function auditEventOf(entry: AuditEntry): AuditEvent {
  const raw = entry.action;
  let action = raw;
  let targetType = '';
  let targetId = '';
  for (const [pattern, name, type] of RULES) {
    const match = raw.match(pattern);
    if (match) {
      action = name;
      targetType = type;
      targetId = match[1] ? decodeURIComponent(match[1]) : '';
      break;
    }
  }
  const status = typeof entry.status === 'number' ? entry.status : 0;
  return {
    id: entry.id,
    occurred_at_ms: entry.at * 1000,
    action,
    target_type: targetType,
    target_id: targetId,
    result: status >= 200 && status < 400 ? 'success' : status === 401 || status === 403 ? 'denied' : 'failure',
    request_id: '',
    source_summary: entry.ip ?? '',
    details: { method: entry.method, path: entry.target, status, ip: entry.ip ?? null },
  };
}
