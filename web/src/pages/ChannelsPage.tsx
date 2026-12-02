import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, describeError } from '../api/client';
import { PageHeader } from '../components/common/PageHeader';
import { StatTiles } from '../components/common/StatTiles';
import { Toolbar } from '../components/common/Toolbar';
import { SearchInput } from '../components/common/SearchInput';
import { StatusLabel, type StatusTone } from '../components/common/StatusLabel';
import { MetaLine } from '../components/common/MetaLine';
import { Switch } from '../components/common/Switch';
import { ConfirmAction } from '../components/common/ConfirmAction';
import { ToolButton } from '../components/common/ToolButton';
import { Tag } from '../components/common/Tag';
import { Table, type ColumnsType } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined, ThunderboltOutlined } from '../components/icons';
import { LoadFailure, useToast } from '../components/feedback';
import { LobeIcon } from '../components/LobeIcon';
import { PROVIDER_ICONS } from '../components/dashboard/DashboardChannels';
import { ChannelEditorDrawer } from '../components/channels/ChannelEditorDrawer';
import { useIsPhoneViewport } from '../hooks/useIsPhoneViewport';
import { catalogModels, formatCooldown, providerLabels, type Channel, type ChannelRuntimeStatus } from '../types/relay';
import { successRateTone } from '../types/usageEventMetrics';

type StatusKey = 'all' | 'healthy' | 'disabled' | 'attention';

interface ChannelState {
  key: Exclude<StatusKey, 'all'>;
  label: string;
  tone: StatusTone;
}

/** What a channel's runtime says about it right now, in one word. */
function channelState(channel: Channel, runtime: ChannelRuntimeStatus | undefined): ChannelState {
  if (!channel.enabled) return { key: 'disabled', label: '已停用', tone: 'neutral' };
  if (!runtime) return { key: 'healthy', label: '正常', tone: 'success' };
  if (runtime.quarantined) return { key: 'attention', label: `隔离中 ${formatCooldown(runtime.quarantine_ms)}`, tone: 'danger' };
  if (runtime.unreachable_ms > 0) return { key: 'attention', label: `不可达 ${formatCooldown(runtime.unreachable_ms)}`, tone: 'danger' };
  if (runtime.throttle_ms > 0) return { key: 'attention', label: `限流冷却 ${formatCooldown(runtime.throttle_ms)}`, tone: 'warn' };
  if (runtime.models.some((model) => model.circuit === 'open')) return { key: 'attention', label: '部分模型熔断', tone: 'warn' };
  return { key: 'healthy', label: '正常', tone: 'success' };
}

export const ChannelsPage: React.FC = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const isPhone = useIsPhoneViewport();
  const [searchParams] = useSearchParams();
  const [status, setStatus] = React.useState<StatusKey>('all');
  const [search, setSearch] = React.useState('');
  const [editing, setEditing] = React.useState<Channel | null | 'new'>(searchParams.get('new') === '1' ? 'new' : null);

  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels });
  const health = useQuery({ queryKey: ['health'], queryFn: api.getHealth, refetchInterval: 10_000 });
  const traffic = useQuery({
    queryKey: ['dashboard-channels', 'preset=24h'],
    queryFn: () => api.getDashboardChannels('preset=24h'),
    refetchInterval: 60_000,
  });

  const focus = searchParams.get('focus');
  React.useEffect(() => {
    if (!focus || !channels.data) return;
    const match = channels.data.find((channel) => channel.id === focus);
    if (match) setEditing(match);
  }, [focus, channels.data]);

  const runtime = health.data?.routing.channels ?? {};
  const trafficById = React.useMemo(
    () => new Map((traffic.data?.providers ?? []).map((row) => [row.id, row])),
    [traffic.data],
  );
  const rows = React.useMemo(() => (channels.data ?? []).map((channel) => ({
    channel,
    state: channelState(channel, runtime[channel.id]),
    traffic: trafficById.get(channel.id),
  })), [channels.data, runtime, trafficById]);
  const counts = React.useMemo(() => {
    const result: Record<StatusKey, number> = { all: rows.length, healthy: 0, disabled: 0, attention: 0 };
    for (const row of rows) result[row.state.key] += 1;
    return result;
  }, [rows]);
  const needle = search.trim().toLowerCase();
  const visible = rows
    .filter((row) => status === 'all' || row.state.key === status)
    .filter((row) => !needle || [row.channel.name, row.channel.base_url, ...catalogModels(row.channel.catalog)].some((text) => text.toLowerCase().includes(needle)))
    .sort((a, b) => b.channel.priority - a.channel.priority || (b.traffic?.total ?? 0) - (a.traffic?.total ?? 0));

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['channels'] });
    void queryClient.invalidateQueries({ queryKey: ['health'] });
  };
  const toggle = useMutation({
    mutationFn: ({ channel, enabled }: { channel: Channel; enabled: boolean }) => api.updateChannel(channel.id, { enabled }),
    onSuccess: (_, { enabled }) => { invalidate(); toast.success(enabled ? '渠道已启用' : '渠道已停用'); },
    onError: (err) => toast.error(describeError(err)),
  });
  const remove = useMutation({
    mutationFn: (channel: Channel) => api.deleteChannel(channel.id),
    onSuccess: () => { invalidate(); toast.success('渠道已删除'); },
    onError: (err) => toast.error(describeError(err)),
  });
  const reset = useMutation({
    mutationFn: (channel: Channel) => api.resetChannel(channel.id),
    onSuccess: () => { invalidate(); toast.success('已清除冷却与熔断状态'); },
    onError: (err) => toast.error(describeError(err)),
  });
  const testAll = useMutation({
    mutationFn: () => api.batchTestChannels({ channel_ids: (channels.data ?? []).filter((c) => c.enabled).map((c) => c.id) }),
    onSuccess: (results) => {
      const failed = results.filter((result) => !result.ok).length;
      if (failed === 0) toast.success(`${results.length} 个渠道全部通过测试`);
      else toast.warning(`${failed} / ${results.length} 个渠道测试失败`);
      invalidate();
    },
    onError: (err) => toast.error(describeError(err)),
  });

  const totals = React.useMemo(() => {
    const total = (traffic.data?.providers ?? []).reduce((sum, row) => sum + row.total, 0);
    const success = (traffic.data?.providers ?? []).reduce((sum, row) => sum + row.success, 0);
    return { total, rate: total > 0 ? (success / total) * 100 : null };
  }, [traffic.data]);

  type Row = (typeof rows)[number];
  const columns: ColumnsType<Row> = [
    {
      key: 'name',
      title: '渠道',
      render: (_, { channel }) => (
        <span className="inline-flex min-w-0 items-center gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-surface"><LobeIcon iconId={PROVIDER_ICONS[channel.provider]} size={20} /></span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium">{channel.name}</span>
            <MetaLine tone="quiet">
              <span key="p">优先级 <b>{channel.priority}</b></span>
              <span key="w">权重 <b>{channel.weight}</b></span>
            </MetaLine>
          </span>
        </span>
      ),
    },
    { key: 'protocol', title: '协议', render: (_, { channel }) => <Tag size="small" tone="accent">{providerLabels[channel.provider]}</Tag> },
    { key: 'url', title: '接入点 (Base URL)', ellipsis: true, render: (_, { channel }) => <span className="font-mono text-muted-foreground">{channel.base_url}</span> },
    {
      key: 'counts',
      title: '模型 / 密钥',
      render: (_, { channel }) => (
        <MetaLine>
          <span key="m"><b>{catalogModels(channel.catalog).length}</b> 模型</span>
          <span key="k"><b>{1 + (channel.upstream_keys?.length ?? 0)}</b> 密钥</span>
        </MetaLine>
      ),
    },
    {
      key: 'traffic',
      title: '24 小时流量',
      render: (_, row) => !row.traffic || row.traffic.total === 0 ? <span className="text-muted-foreground">无请求</span> : (
        <span className="flex w-36 flex-col gap-1">
          <span className="flex justify-between font-mono text-caption">
            <span>{row.traffic.total.toLocaleString()} 次</span>
            <span style={{ color: `var(--${successRateTone(row.traffic.success_rate) === 'success' ? 'success' : successRateTone(row.traffic.success_rate) === 'warn' ? 'warn' : 'danger'})` }}>
              {row.traffic.success_rate?.toFixed(1)}%
            </span>
          </span>
          <span className="h-1 overflow-hidden rounded-xs bg-surface">
            <span className="block h-full bg-success" style={{ width: `${row.traffic.success_rate ?? 0}%` }} />
          </span>
        </span>
      ),
    },
    { key: 'state', title: '状态', render: (_, { state }) => <StatusLabel tone={state.tone}>{state.label}</StatusLabel> },
    {
      key: 'enabled',
      title: '开关',
      align: 'center',
      render: (_, { channel }) => (
        <Switch
          size="small"
          checked={channel.enabled}
          loading={toggle.isPending && toggle.variables?.channel.id === channel.id}
          onChange={(enabled) => toggle.mutate({ channel, enabled })}
          aria-label={`启用 ${channel.name}`}
        />
      ),
    },
    {
      key: 'actions',
      title: '操作',
      align: 'right',
      render: (_, { channel, state }) => (
        <span className="row-actions inline-flex gap-1" onClick={(event) => event.stopPropagation()}>
          {state.key === 'attention' && (
            <ToolButton icon={<ReloadOutlined />} label="清除冷却" variant="ghost" onClick={() => reset.mutate(channel)} />
          )}
          <ToolButton icon={<EditOutlined />} label="编辑" variant="ghost" onClick={() => setEditing(channel)} />
          <ConfirmAction
            title={`删除渠道「${channel.name}」？`}
            description="该渠道下的模型路由会一并删除。"
            confirmLabel="删除"
            isDanger
            onConfirm={() => remove.mutateAsync(channel)}
          >
            <ToolButton icon={<DeleteOutlined />} label="删除" variant="ghost" />
          </ConfirmAction>
        </span>
      ),
    },
  ];

  return (
    <div className="terminal-page terminal-page-stack">
      <PageHeader
        title="渠道管理"
        subtitle={(
          <MetaLine>
            <span key="n">共 <b>{counts.all}</b> 个</span>
            <span key="h"><StatusLabel tone="success">正常 {counts.healthy} 个</StatusLabel></span>
          </MetaLine>
        )}
        actions={(
          <>
            <Button icon={<ThunderboltOutlined />} loading={testAll.isPending} disabled={!channels.data?.length} onClick={() => testAll.mutate()}>
              {isPhone ? '测试' : '测试全部'}
            </Button>
            <Button variant="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>添加渠道</Button>
          </>
        )}
      />
      {channels.isError && <LoadFailure title="无法读取渠道" error={channels.error} onRetry={() => void channels.refetch()} />}
      <StatTiles<StatusKey>
        ariaLabel="按状态筛选"
        selected={status}
        onSelect={setStatus}
        tiles={[
          { key: 'all', label: '全部渠道', value: channels.data ? counts.all : undefined },
          { key: 'healthy', label: '正常', value: channels.data ? counts.healthy : undefined, tone: 'success' },
          { key: 'disabled', label: '已停用', value: channels.data ? counts.disabled : undefined, tone: 'warn' },
          { key: 'attention', label: '需关注', value: channels.data ? counts.attention : undefined, tone: 'danger' },
        ]}
      />
      <Toolbar
        variant="ruled"
        end={(
          <MetaLine>
            <span key="w" className="text-muted-foreground">近 24 小时</span>
            <span key="t">{totals.total.toLocaleString()} 次请求</span>
            {totals.rate !== null && <span key="r"><StatusLabel tone={successRateTone(totals.rate)}>成功率 {totals.rate.toFixed(1)}%</StatusLabel></span>}
          </MetaLine>
        )}
      >
        <SearchInput className="max-w-md" label="搜索名称、接入点或模型" value={search} onChange={setSearch} />
      </Toolbar>
      <Table<Row>
        rowKey={(row) => row.channel.id}
        columns={columns}
        dataSource={visible}
        loading={channels.isPending}
        pagination={false}
        locale={{ emptyText: rows.length > 0 ? '没有符合条件的渠道' : '还没有渠道，先添加一个上游账号' }}
        onRow={(row) => ({ onClick: () => setEditing(row.channel), className: 'is-clickable' })}
      />
      <ChannelEditorDrawer
        open={editing !== null}
        channel={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
      />
    </div>
  );
};
