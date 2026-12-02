import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { PageHeader } from '../../components/common/PageHeader';
import { Panel } from '../../components/common/Panel';
import { SearchInput } from '../../components/common/SearchInput';
import { MetaLine } from '../../components/common/MetaLine';
import { EmptyState } from '../../components/common/EmptyState';
import { Segmented } from '@/components/ui/segmented';
import { Tabs } from '@/components/ui/tabs';
import { QuestionCircleOutlined } from '../../components/icons';
import { Tooltip } from '../../components/common/Tooltip';
import { LoadFailure } from '../../components/feedback';
import { useT } from '../../i18n';
import { decodeInsightsCube, emptyMeasures, groupTotals, type InsightsDimension, type Measures } from '../../types/insightsCube';
import { createInsightsLabelResolver } from '../../hooks/useInsightsLabels';
import { useProviderBranding } from '../../hooks/useProviderBranding';
import { formatRankingDuration, type RankingBoard, type RankingLeaderboardEntry } from '../../types/ranking';
import { RankingPodium } from './RankingPodium';
import { RankingBoardList } from './RankingBoardList';
import { RankingAvatar } from './RankingAvatar';
import styles from './RankingPage.module.css';

type Subject = 'key' | 'provider' | 'call_point';
type Period = 'today' | 'yesterday' | '7d' | '30d' | 'this_month' | 'all';

const SUBJECTS: { value: Subject; label: string }[] = [
  { value: 'key', label: '访问密钥' },
  { value: 'provider', label: '渠道' },
  { value: 'call_point', label: '模型' },
];

const PERIODS: { value: Period; label: string }[] = [
  { value: 'today', label: '今日' },
  { value: 'yesterday', label: '昨日' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'this_month', label: '本月' },
  { value: 'all', label: '累计' },
];

const SPECIALTIES: { board: RankingBoard; title: string }[] = [
  { board: 'cache', title: '缓存命中率' },
  { board: 'success', title: '稳定成功率' },
  { board: 'ttft', title: '首字延迟' },
];

/** The lower bound of the two-sided 95% Wilson interval: a success rate that respects sample size. */
function wilsonLowerBound(successes: number, total: number): number {
  if (total <= 0) return 0;
  const z = 1.96;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total);
  return Math.max(0, (centre - margin) / denominator);
}

interface Scored {
  id: string;
  name: string;
  m: Measures;
  successRate: number;
  wilson: number;
  cacheRate: number | null;
  ttft: number | null;
  latency: number | null;
  overall: number;
}

/** Scores every participant the way the overall board reads them. */
function score(rows: { id: string; name: string; m: Measures }[]): Scored[] {
  const byTokens = [...rows].sort((a, b) => a.m.totalTokens - b.m.totalTokens);
  const percentile = new Map(byTokens.map((row, index) => [row.id, rows.length > 1 ? index / (rows.length - 1) : 1]));
  const maxRequests = Math.max(1, ...rows.map((row) => row.m.requests));
  return rows.map(({ id, name, m }) => {
    const success = m.requests - m.failures;
    const wilson = wilsonLowerBound(success, m.requests);
    const cacheRate = m.inputTokens > 0 ? (m.cacheReadTokens / m.inputTokens) * 100 : null;
    const ttft = m.ttftCount > 0 ? m.ttftSumMs / m.ttftCount : null;
    const ttftScore = ttft === null ? 0 : Math.max(0, 1 - ttft / 8000);
    const coverage = Math.min(1, m.requests / maxRequests);
    const overall = 40 * (percentile.get(id) ?? 0) + 30 * wilson + 20 * ((cacheRate ?? 0) / 100) + 10 * (0.7 * ttftScore + 0.3 * coverage);
    return {
      id,
      name,
      m,
      successRate: m.requests > 0 ? (success / m.requests) * 100 : 0,
      wilson,
      cacheRate,
      ttft,
      latency: m.requests > 0 ? m.latencySumMs / m.requests : null,
      overall,
    };
  });
}

function metricOf(row: Scored, board: RankingBoard): string | null {
  switch (board) {
    case 'overall': return row.overall.toFixed(2);
    case 'usage': return String(Math.round(row.m.totalTokens));
    case 'cache': return row.cacheRate === null ? null : row.cacheRate.toFixed(2);
    case 'success': return (row.wilson * 100).toFixed(2);
    case 'ttft': return row.ttft === null ? null : row.ttft.toFixed(2);
  }
}

function rank(rows: readonly Scored[], board: RankingBoard): RankingLeaderboardEntry[] {
  const withMetric = rows
    .map((row) => ({ row, metric: metricOf(row, board) }))
    .filter((item): item is { row: Scored; metric: string } => item.metric !== null && item.row.m.requests > 0);
  withMetric.sort((a, b) => (board === 'ttft' ? Number(a.metric) - Number(b.metric) : Number(b.metric) - Number(a.metric)));
  return withMetric.map(({ row, metric }, index) => ({
    rank: index + 1,
    client_id: row.id,
    display_name: row.name,
    avatar_id: '',
    metric,
    details: {
      total_tokens: String(Math.round(row.m.totalTokens)),
      request_count: String(row.m.requests),
      success_rate: row.successRate.toFixed(2),
      cache_read_rate: row.cacheRate === null ? null : row.cacheRate.toFixed(2),
      ttft_mean_ms: row.ttft === null ? null : row.ttft.toFixed(2),
      latency_mean_ms: row.latency === null ? null : row.latency.toFixed(2),
    },
  }));
}

export const RankingPage: React.FC = () => {
  const t = useT();
  const [board, setBoard] = React.useState<'overall' | 'usage'>('overall');
  const [subject, setSubject] = React.useState<Subject>('key');
  const [period, setPeriod] = React.useState<Period>('7d');
  const [search, setSearch] = React.useState('');
  const cubeQuery = useQuery({
    queryKey: ['ranking-cube', period],
    queryFn: ({ signal }) => api.getInsightsCube(`preset=${period}`, signal),
  });
  const branding = useProviderBranding();
  const cube = React.useMemo(() => (cubeQuery.data ? decodeInsightsCube(cubeQuery.data) : undefined), [cubeQuery.data]);
  const labels = React.useMemo(() => createInsightsLabelResolver({
    cube,
    credentialFiles: branding.credentials,
    configuredProviders: branding.configuredProviders,
    pluginTitles: branding.pluginTitles,
    archivedCredentialsByIndex: branding.archivedCredentialsByIndex,
    archivedProvidersByKey: branding.archivedProvidersByKey,
    t,
  }), [cube, branding, t]);

  const scored = React.useMemo(() => {
    if (!cube) return [];
    const totals = groupTotals(cube, cube.rows, subject as InsightsDimension);
    const rows = [...totals.entries()]
      .filter(([id]) => subject !== 'provider' || id !== '')
      .map(([id, m]) => ({ id, name: labels.label(subject as InsightsDimension, id), m: m ?? emptyMeasures() }));
    return score(rows);
  }, [cube, subject, labels]);

  const entries = React.useMemo(() => rank(scored, board), [scored, board]);
  const needle = search.trim().toLowerCase();
  const visible = needle ? entries.filter((entry) => entry.display_name.toLowerCase().includes(needle) || String(entry.rank) === needle) : entries;
  const subjectLabel = SUBJECTS.find((item) => item.value === subject)!.label;

  return (
    <div className="terminal-page terminal-page-stack">
      <PageHeader
        title="排行榜"
        subtitle={(
          <MetaLine>
            <span key="n"><b>{entries.length}</b> 位上榜{subjectLabel}</span>
            <span key="p">{PERIODS.find((item) => item.value === period)!.label}</span>
          </MetaLine>
        )}
        actions={<Segmented value={subject} options={SUBJECTS} onChange={(next) => setSubject(next as Subject)} aria-label="排行对象" />}
      />
      {cubeQuery.isError && <LoadFailure title="无法读取排行数据" error={cubeQuery.error} onRetry={() => void cubeQuery.refetch()} />}
      <Panel>
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2">
              <Tabs
                activeKey={board}
                onChange={(next) => setBoard(next as 'overall' | 'usage')}
                items={[
                  { key: 'overall', label: t('ranking.boards.overall') },
                  { key: 'usage', label: t('ranking.boards.usage') },
                ]}
              />
              <Tooltip title={t(board === 'overall' ? 'ranking.boards.formula_overall' : 'ranking.boards.formula_usage')}>
                <QuestionCircleOutlined className="text-muted-foreground" aria-label={t('ranking.table.formula_label')} />
              </Tooltip>
            </span>
            <Segmented value={period} options={PERIODS} onChange={(next) => setPeriod(next as Period)} aria-label="统计周期" />
          </div>
          {cube && entries.length === 0 ? (
            <EmptyState title="这个周期还没有请求" />
          ) : (
            <>
              <RankingPodium board={board} entries={entries.slice(0, 3)} />
              {board === 'overall' && (
                <section className="flex flex-col gap-2">
                  <span className="text-caption text-muted-foreground">单项榜</span>
                  <div className="grid grid-cols-3 gap-3 max-md:grid-cols-1">
                    {SPECIALTIES.map((item) => {
                      const leader = rank(scored, item.board)[0];
                      const value = leader
                        ? item.board === 'ttft' ? formatRankingDuration(leader.metric) : item.board === 'cache' ? `${leader.metric}%` : `${leader.metric} 分`
                        : '—';
                      return (
                        <div key={item.board} className="flex flex-col gap-3 rounded-lg bg-surface px-4 py-3">
                          <span className="text-caption text-muted-foreground">{item.title}</span>
                          <span className="flex items-center gap-3">
                            <RankingAvatar name={leader?.display_name} size={28} />
                            <span className="flex-1 truncate font-medium">{leader?.display_name ?? '—'}</span>
                            <span className="font-mono">{value}</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
              <div className="flex items-center justify-between gap-3">
                <span className="text-caption text-muted-foreground">{entries.length} 位参与者</span>
                <SearchInput className={`max-w-xs ${styles['ranking-search'] ?? ''}`} label={t('ranking.table.search_placeholder')} value={search} onChange={setSearch} />
              </div>
              <RankingBoardList
                board={board}
                entries={visible}
                isSelfListed={false}
                leaderMetric={entries[0]?.metric}
                myEntry={null}
                emptyText="没有符合条件的参与者"
              />
            </>
          )}
        </div>
      </Panel>
    </div>
  );
};
