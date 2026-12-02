import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { DownOutlined, RightOutlined, UpOutlined } from '../icons';
import { api } from '../../api/client';
import { useT } from '../../i18n';
import { LobeIcon } from '../LobeIcon';
import { isSlidingRange, type DashboardRange } from '../../types/dashboard';
import type { Channel, Provider } from '../../types/relay';
import { successRateTone, type VerdictTone } from '../../types/usageEventMetrics';
import { EmptyState } from '../common/EmptyState';
import { SectionHeading } from '../common/SectionHeading';
import { StatusLabel } from '../common/StatusLabel';
import { useIsPhoneViewport } from '../../hooks/useIsPhoneViewport';
import { ProviderActivityStrip } from './ProviderActivityStrip';
import { activityBlocks } from './channelActivity';
import { useTimeZone } from '../../utils/TimeZoneProvider';
import { formatMinuteSpan } from '../../utils/dateTimeFormat';
import { useSwrQuery } from '../../performance/swrContract';
import { dashboardChannelsSwr } from './dashboardQueries';
import './dashboard.css';

const PLAIN_NUMBER_FORMAT = new Intl.NumberFormat('en');
const PREVIEW_LIMIT = 8;

/** The Lobe mark each upstream protocol is drawn with. */
export const PROVIDER_ICONS: Record<Provider, string> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  opencode_go: 'OpenCode',
};

const RATE_TONE_COLOR: Record<VerdictTone, string> = {
  success: 'var(--success)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  neutral: 'var(--meta)',
};

function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : PLAIN_NUMBER_FORMAT.format(value);
}

function formatRate(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(2)}%`;
}

interface ChannelRow {
  id: string;
  name: string;
  provider?: Provider;
  enabled: boolean;
  keys: number;
  total: number;
  successRate: number | null;
  buckets: { start_ms: number; total: number; failure: number }[];
}

export interface DashboardChannelsProps {
  query?: string;
  range?: DashboardRange;
  enabled?: boolean;
}

/** Each channel's traffic over the dashboard's window, busiest first, with its activity strip. */
export const DashboardChannels = React.memo(function DashboardChannels({ query, range, enabled }: DashboardChannelsProps) {
  const t = useT();
  const timeZone = useTimeZone();
  const navigate = useNavigate();
  const isPhone = useIsPhoneViewport();
  const [isExpanded, setIsExpanded] = useState(false);
  const sliding = range ? isSlidingRange(range) : true;
  const channelsQuery = useQuery({ queryKey: ['channels'], queryFn: api.getChannels, staleTime: 30_000 });
  const trafficQuery = useSwrQuery(dashboardChannelsSwr, query ?? '', {
    enabled: enabled !== false,
    refetchInterval: sliding ? 30_000 : false,
  });
  const traffic = trafficQuery.data;
  const fromMs = traffic?.window.from ?? 0;
  const toMs = traffic?.window.to ?? 0;
  const bucketMs = traffic?.bucket_ms ?? 0;
  const starts = traffic?.bucket_starts;

  const rows = useMemo<ChannelRow[]>(() => {
    const configured = new Map<string, Channel>((channelsQuery.data ?? []).map((channel) => [channel.id, channel]));
    const byId = new Map((traffic?.providers ?? []).map((row) => [row.id, row]));
    const ids = new Set([...configured.keys(), ...byId.keys()].filter(Boolean));
    return [...ids]
      .map((id) => {
        const channel = configured.get(id);
        const usage = byId.get(id);
        return {
          id,
          name: channel?.name ?? t('dash.channel_deleted', { id: id.slice(0, 8) }),
          provider: channel?.provider,
          enabled: channel?.enabled ?? false,
          keys: Math.max(1, channel?.upstream_keys?.length ?? 0),
          total: usage?.total ?? 0,
          successRate: usage?.success_rate ?? null,
          buckets: usage?.buckets ?? [],
        };
      })
      .filter((row) => configured.has(row.id) || row.total > 0)
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  }, [channelsQuery.data, traffic, t]);

  const labels = useMemo(
    () => (starts && !isPhone
      ? activityBlocks([], starts, fromMs, toMs, bucketMs).map((block) => formatMinuteSpan(block.startMs, block.endMs, timeZone))
      : []),
    [starts, isPhone, fromMs, toMs, bucketMs, timeZone],
  );
  const isFoldable = rows.length > PREVIEW_LIMIT;
  const visible = isFoldable && !isExpanded ? rows.slice(0, PREVIEW_LIMIT) : rows;

  return (
    <section className="dashboard-section dashboard-providers-section">
      <SectionHeading level="section" as="h2" className="section-heading" title={t('dash.providers')} />
      <div className="terminal-panel provider-list-panel">
        {rows.length === 0 ? (
          <EmptyState size="compact" title={t('dash.empty_providers')} />
        ) : (
          <div className="provider-list-items">
            {visible.map((row) => {
              const blocks = starts && !isPhone ? activityBlocks(row.buckets, starts, fromMs, toMs, bucketMs) : [];
              const open = () => navigate(`/channels?focus=${encodeURIComponent(row.id)}`);
              return (
                <div
                  key={row.id}
                  className="provider-row-enhanced is-clickable"
                  onClick={open}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      open();
                    }
                  }}
                >
                  <div className="provider-main-col">
                    <div className="provider-brand-badge">
                      <LobeIcon iconId={row.provider ? PROVIDER_ICONS[row.provider] : undefined} size={20} className="provider-brand-icon" />
                      <span className={`status-pip ${row.enabled ? 'is-active' : 'is-disabled'}`} />
                    </div>
                    <div className="provider-title-line">
                      <span className="provider-title">{row.name}</span>
                      {!row.enabled && <StatusLabel size="small" tone="danger">{t('dash.providers_status_disabled')}</StatusLabel>}
                      <RightOutlined className="provider-jump-arrow" aria-hidden="true" />
                    </div>
                  </div>
                  <div className="provider-creds-col">
                    <span className="provider-credentials">{t('dash.credentials_n', { n: row.keys })}</span>
                  </div>
                  <div className="provider-total-col">
                    <span className="provider-total">{formatCount(row.total)}</span>
                  </div>
                  <div className="provider-rate-col">
                    <span className="provider-rate" style={{ color: RATE_TONE_COLOR[successRateTone(row.successRate)] }}>
                      {formatRate(row.successRate)}
                    </span>
                  </div>
                  {!isPhone && (
                    <div className="provider-visual-col">
                      {starts && <ProviderActivityStrip name={row.name} blocks={blocks} labels={labels} />}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {isFoldable && (
          <button type="button" className="provider-list-toggle" aria-expanded={isExpanded} onClick={() => setIsExpanded((current) => !current)}>
            {isExpanded ? <UpOutlined aria-hidden="true" /> : <DownOutlined aria-hidden="true" />}
            {isExpanded ? t('dash.providers_show_less') : t('dash.providers_show_all', { n: rows.length })}
          </button>
        )}
      </div>
    </section>
  );
});
