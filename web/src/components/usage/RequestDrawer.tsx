import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { AppDrawer } from '../common/AppDrawer';
import { FactList, type Fact } from '../common/FactList';
import { SectionHeading } from '../common/SectionHeading';
import { StatusLabel, type StatusTone } from '../common/StatusLabel';
import { MetaLine } from '../common/MetaLine';
import { CodeBody } from '../common/CodeBody';
import { CopyButton } from '../common/CopyButton';
import { EmptyState } from '../common/EmptyState';
import { LoadFailure } from '../feedback';
import { LoadingRegion, Placeholder } from '../common/Placeholder';
import { Button } from '@/components/ui/button';
import { LeftOutlined, RightOutlined } from '../icons';
import { ModelMark } from '../ModelMark';
import { formatTokensFull } from '../../types/tokenDisplay';
import { errorLabel, outcomeLabel, type Channel, type Data, type RequestLog, type RouteEvent } from '../../types/relay';
import type { UsageEvent } from '../../types/usageEvents';
import dayjs from '../../utils/time';
import { useTimeZone } from '../../utils/TimeZoneProvider';
import { requestKeyForId } from './requestIds';

function ms(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

function usd(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value < 0.01 ? `$${value.toFixed(6)}` : `$${value.toFixed(4)}`;
}

function outcomeTone(outcome: string): StatusTone {
  if (outcome === 'success') return 'success';
  if (outcome === 'failed') return 'danger';
  return 'warn';
}

/** The machine code behind a failure, from the gateway's error object or string. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.code === 'string') return record.code;
    if (typeof record.type === 'string') return record.type;
  }
  return undefined;
}

/** The upstream's own failure text, for the drawer and the list's failure popover. */
export function errorText(error: unknown): string {
  if (error === null || error === undefined) return '';
  if (typeof error === 'string') return errorLabel(error);
  return JSON.stringify(error, null, 2);
}

const STAGE_LABELS: Record<string, string> = {
  received: '收到请求',
  route: '选择路由',
  routed: '选择路由',
  attempt: '发起尝试',
  upstream: '上游响应',
  retry: '重试',
  failover: '故障转移',
  affinity: '会话亲和',
  prefix: '前缀匹配',
  finished: '完成',
  migration: '会话迁移',
};

export interface RequestDrawerProps {
  eventId: number | null;
  events?: readonly UsageEvent[];
  onSelectEvent?: (id: number) => void;
  onClose: () => void;
}

/** One request, opened from the request list: what was asked, where it went, and what it cost. */
export function RequestDrawer({ eventId, events, onSelectEvent, onClose }: RequestDrawerProps) {
  useTimeZone();
  const requestId = eventId === null ? undefined : requestKeyForId(eventId);
  const detail = useQuery({
    queryKey: ['request-detail', requestId],
    queryFn: () => api.getRequestDetail(requestId!),
    enabled: Boolean(requestId),
  });
  const timeline = useQuery({
    queryKey: ['request-timeline', requestId],
    queryFn: () => api.getRoutingHistory({ request_id: requestId, limit: 200 }),
    enabled: Boolean(requestId),
  });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels, staleTime: 30_000 });
  const channelName = React.useCallback(
    (id: unknown) => {
      if (typeof id !== 'string' || !id) return '—';
      return channels.data?.find((channel: Channel) => channel.id === id)?.name ?? id.slice(0, 8);
    },
    [channels.data],
  );

  const index = events && eventId !== null ? events.findIndex((event) => event.id === eventId) : -1;
  const previous = index > 0 ? events?.[index - 1] : undefined;
  const next = index >= 0 ? events?.[index + 1] : undefined;
  const record = detail.data?.record;
  const event = detail.data?.event;

  const title = event ? (
    <span className="inline-flex min-w-0 items-center gap-2">
      <ModelMark model={event.model} size={18} />
      <span className="truncate font-mono">{event.model_alias || event.model}</span>
      <StatusLabel tone={outcomeTone(record?.outcome ?? '')} variant="chip">{outcomeLabel(record?.outcome ?? '')}</StatusLabel>
    </span>
  ) : '请求详情';

  return (
    <AppDrawer
      open={eventId !== null}
      onClose={onClose}
      widthKey="request-detail"
      width="wide"
      title={title}
      extra={(
        <span className="inline-flex gap-1">
          <Button variant="ghost" size="sm" icon={<LeftOutlined />} disabled={!previous} aria-label="上一条" onClick={() => previous && onSelectEvent?.(previous.id)} />
          <Button variant="ghost" size="sm" icon={<RightOutlined />} disabled={!next} aria-label="下一条" onClick={() => next && onSelectEvent?.(next.id)} />
        </span>
      )}
    >
      {!requestId ? (
        <EmptyState size="compact" title="这条记录已不在当前列表中" />
      ) : detail.isError ? (
        <LoadFailure title="无法读取这条请求" detail={detail.error instanceof Error ? detail.error.message : undefined} onRetry={() => void detail.refetch()} />
      ) : !record || !event ? (
        <LoadingRegion isLoading>
          {[0, 1, 2, 3, 4, 5].map((row) => <Placeholder key={row} row={row} className="placeholder-line" />)}
        </LoadingRegion>
      ) : (
        <RequestDetailBody record={record} event={event} channelName={channelName} timeline={timeline.data} />
      )}
    </AppDrawer>
  );
}

function RequestDetailBody({
  record,
  event,
  channelName,
  timeline,
}: {
  record: RequestLog;
  event: UsageEvent;
  channelName: (id: unknown) => string;
  timeline?: RouteEvent[];
}) {
  const usage = (record.usage ?? {}) as Data;
  const failure = record.outcome !== 'success' ? errorText(record.error) : '';
  const tokens = event.tokens;
  const overview: Fact[] = [
    { key: 'time', label: '请求时间', value: <time>{dayjs(event.timestamp_ms).format('YYYY-MM-DD HH:mm:ss')}</time> },
    { key: 'id', label: '请求 ID', value: <span className="inline-flex items-center gap-1 font-mono">{record.request_id}<CopyButton text={record.request_id} label="复制请求 ID" /></span> },
    { key: 'model', label: '请求模型', value: <span className="font-mono">{record.model ?? '—'}</span> },
    { key: 'upstream', label: '上游模型', value: <span className="font-mono">{record.upstream_model ?? '—'}</span> },
    { key: 'channel', label: '渠道', value: channelName(record.channel_id) },
    { key: 'key', label: '访问密钥', value: event.api_key_alias ?? (record.key_id ? record.key_id.slice(0, 8) : '控制台') },
    { key: 'api', label: '接口', value: <span className="font-mono">{record.api === 'responses' ? 'Responses' : 'Chat Completions'}</span> },
    { key: 'origin', label: '入口', value: record.origin === 'anthropic' ? 'Anthropic Messages' : record.origin === 'playground' ? '操练场' : 'OpenAI 兼容' },
    { key: 'status', label: 'HTTP 状态', value: <span className="font-mono">{record.status}</span> },
  ];
  if (record.upstream_request_id) {
    overview.push({ key: 'upstream-id', label: '上游请求 ID', value: <span className="font-mono">{record.upstream_request_id}</span> });
  }
  if (record.session_digest) {
    overview.push({ key: 'session', label: '会话', value: <span className="font-mono">{record.session_digest.slice(0, 16)}</span> });
  }
  const timing: Fact[] = [
    { key: 'elapsed', label: '总耗时', value: ms(record.elapsed_ms) },
    { key: 'ttft', label: '首字耗时', value: ms(record.ttft_ms) },
    { key: 'headers', label: '上游响应头', value: ms(record.upstream_headers_ms) },
    { key: 'body', label: '读取请求体', value: ms(record.request_body_ms) },
  ];
  const tokenFacts: Fact[] = [
    { key: 'input', label: '输入', value: formatTokensFull(tokens.input) },
    { key: 'cached', label: '缓存读', value: formatTokensFull(tokens.cache_read) },
    { key: 'write', label: '缓存写', value: formatTokensFull(tokens.cache_creation) },
    { key: 'output', label: '输出', value: formatTokensFull(tokens.output) },
    { key: 'reasoning', label: '推理', value: formatTokensFull(tokens.reasoning) },
    { key: 'total', label: '合计', value: formatTokensFull(tokens.total) },
    {
      key: 'cost',
      label: '费用',
      value: record.cost_usd === undefined || record.cost_usd === null
        ? '未计价'
        : <>{usd(record.cost_usd)}{record.cost_source === 'upstream' ? '（上游）' : '（价格表）'}</>,
    },
  ];
  const attempts = record.attempts ?? [];
  return (
    <div className="flex flex-col gap-6">
      <MetaLine>
        {record.affinity && <span key="affinity">会话亲和命中</span>}
        {(record.prefix_depth ?? 0) > 0 && <span key="prefix">前缀深度 <b>{record.prefix_depth}</b></span>}
        {(record.retries ?? 0) > 0 && <span key="retries">重试 <b>{record.retries}</b> 次</span>}
        {record.failover && <span key="failover">发生故障转移</span>}
        {Boolean(usage.meter_mismatch) && <span key="meter">计量与上游不一致</span>}
      </MetaLine>
      {failure && (
        <section className="flex flex-col gap-2">
          <SectionHeading level="group" as="h3" title="失败原因" extra={<CopyButton text={failure} label="复制错误" />} />
          {errorCode(record.error) && <p className="m-0 text-body text-danger">{errorLabel(errorCode(record.error)!)}</p>}
          <CodeBody code={failure} lang={failure.startsWith('{') ? 'json' : undefined} />
        </section>
      )}
      <section className="flex flex-col gap-2">
        <SectionHeading level="group" as="h3" title="概览" />
        <FactList facts={overview} />
      </section>
      <section className="flex flex-col gap-2">
        <SectionHeading level="group" as="h3" title="耗时" />
        <FactList facts={timing} />
      </section>
      <section className="flex flex-col gap-2">
        <SectionHeading level="group" as="h3" title="Token 与费用" />
        <FactList facts={tokenFacts} />
      </section>
      {attempts.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionHeading level="group" as="h3" title="上游尝试" count={attempts.length} />
          <ol className="m-0 flex list-none flex-col gap-2 p-0">
            {attempts.map((attempt, i) => {
              const status = typeof attempt.status === 'number' ? attempt.status : undefined;
              const ok = status !== undefined && status < 400;
              return (
                <li key={i} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2">
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <StatusLabel tone={ok ? 'success' : 'danger'}>{status ?? '—'}</StatusLabel>
                    <span className="truncate">{channelName(attempt.channel_id)}</span>
                    <span className="font-mono text-muted-foreground">{String(attempt.upstream_model ?? '')}</span>
                  </span>
                  <MetaLine tone="quiet">
                    {typeof attempt.reason === 'string' && <span key="reason">{errorLabel(attempt.reason)}</span>}
                    <span key="elapsed" className="font-mono">{ms(attempt.elapsed_ms)}</span>
                  </MetaLine>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {timeline && timeline.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionHeading level="group" as="h3" title="路由时间线" count={timeline.length} />
          <ol className="m-0 flex list-none flex-col p-0">
            {timeline.map((step) => (
              <li key={step.seq} className="flex items-baseline justify-between gap-3 border-b-[length:var(--hairline)] border-b-border-soft py-1.5 last:border-b-0">
                <span>{STAGE_LABELS[step.stage] ?? step.stage}{step.channel_id ? <span className="text-muted-foreground">（{channelName(step.channel_id)}）</span> : null}</span>
                <time className="font-mono text-caption text-muted-foreground">{dayjs(step.at * 1000).format('HH:mm:ss')}</time>
              </li>
            ))}
          </ol>
        </section>
      )}
      <section className="flex flex-col gap-2">
        <SectionHeading level="group" as="h3" title="原始记录" extra={<CopyButton text={JSON.stringify(record, null, 2)} label="复制 JSON" />} />
        <CodeBody code={JSON.stringify(record, null, 2)} lang="json" />
      </section>
    </div>
  );
}
