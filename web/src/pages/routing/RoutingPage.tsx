import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, describeError } from '../../api/client';
import { PageHeader } from '../../components/common/PageHeader';
import { Panel } from '../../components/common/Panel';
import { StatusLabel, type StatusTone } from '../../components/common/StatusLabel';
import { MetaLine } from '../../components/common/MetaLine';
import { Switch } from '../../components/common/Switch';
import { SectionHeading } from '../../components/common/SectionHeading';
import { EmptyState } from '../../components/common/EmptyState';
import { Select } from '@/components/ui/select';
import { NumberInput } from '@/components/ui/number-input';
import { LoadFailure, useToast } from '../../components/feedback';
import { LobeIcon } from '../../components/LobeIcon';
import { ModelMark } from '../../components/ModelMark';
import { PROVIDER_ICONS } from '../../components/dashboard/DashboardChannels';
import { apiLabels, formatCooldown, type Api, type Channel, type PlanCandidate, type PlanKeyStatus, type Settings } from '../../types/relay';

const KEY_STATUS: Record<PlanKeyStatus, { label: string; tone: StatusTone }> = {
  ready: { label: '可用', tone: 'success' },
  half_open: { label: '半开探测', tone: 'warn' },
  probing: { label: '探测中', tone: 'warn' },
  breaker_open: { label: '熔断', tone: 'danger' },
  throttled: { label: '限流冷却', tone: 'warn' },
  unreachable: { label: '不可达', tone: 'danger' },
  quarantined: { label: '隔离中', tone: 'danger' },
  pending: { label: '等待', tone: 'neutral' },
};

const REASONS: Record<string, string> = {
  lower_priority: '更高层级可用，待命',
  failover_disabled: '故障转移已关闭',
  channel_disabled: '渠道已停用',
  route_disabled: '路由已停用',
  channel_missing: '渠道已删除',
  concurrency_full: '并发已满',
  no_available_key: '没有可用的上游密钥',
  endpoint_unavailable: '上游地址不支持该协议',
  breaker_open: '熔断中',
  half_open: '半开探测中',
};

const CANDIDATE_STATUS: Record<PlanCandidate['status'], { label: string; tone: StatusTone }> = {
  ready: { label: '承接中', tone: 'success' },
  standby: { label: '待命', tone: 'neutral' },
  excluded: { label: '已排除', tone: 'danger' },
};

interface Tier {
  priority: number;
  active: boolean;
  cards: React.ReactNode[];
}

function ChannelCard({ channel, children }: { channel?: Channel; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-52 items-center gap-3 rounded-lg bg-elevated px-3 py-2 shadow-control">
      <LobeIcon iconId={channel ? PROVIDER_ICONS[channel.provider] : undefined} size={20} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{channel?.name ?? '已删除渠道'}</span>
        {children}
      </span>
    </div>
  );
}

function CandidateCard({ candidate, channel }: { candidate: PlanCandidate; channel?: Channel }) {
  const status = CANDIDATE_STATUS[candidate.status];
  return (
    <div className="flex min-w-64 flex-col gap-2 rounded-lg bg-elevated px-3 py-2.5 shadow-control" data-next={candidate.next ? '' : undefined}>
      <div className="flex items-center gap-3">
        <LobeIcon iconId={channel ? PROVIDER_ICONS[channel.provider] : undefined} size={20} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium">{candidate.channel_name ?? channel?.name ?? '已删除渠道'}</span>
          <span className="truncate font-mono text-caption text-muted-foreground">{candidate.upstream_model}</span>
        </span>
        <StatusLabel tone={status.tone}>{candidate.next ? '下一跳' : status.label}</StatusLabel>
      </div>
      <MetaLine tone="quiet">
        {candidate.share !== undefined && <span key="s">分流 <b>{(candidate.share * 100).toFixed(0)}%</b></span>}
        <span key="w">权重 <b>{candidate.effective_weight?.toFixed(1) ?? candidate.base_weight}</b></span>
        {candidate.health_factor !== undefined && <span key="h">健康 <b>{(candidate.health_factor * 100).toFixed(0)}%</b></span>}
        {candidate.limit !== undefined && candidate.limit > 0 && <span key="c">并发 <b>{candidate.in_flight ?? 0}/{candidate.limit}</b></span>}
      </MetaLine>
      {candidate.reason && (
        <span className={`text-caption ${candidate.status === 'excluded' ? 'text-danger' : 'text-muted-foreground'}`}>
          {REASONS[candidate.reason] ?? candidate.reason}
        </span>
      )}
      {candidate.keys.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {candidate.keys.map((key) => (
            <StatusLabel key={key.id} size="small" tone={KEY_STATUS[key.status].tone} data-tip={`${key.name}：${KEY_STATUS[key.status].label}${key.remaining_ms > 0 ? ` ${formatCooldown(key.remaining_ms)}` : ''}`}>
              {key.name}
            </StatusLabel>
          ))}
        </div>
      )}
    </div>
  );
}

function TierLadder({ tiers }: { tiers: Tier[] }) {
  return (
    <ol className="m-0 flex list-none flex-col gap-4 p-0">
      <li className="flex items-center gap-3 px-2">
        <span className="size-2.5 rounded-full bg-accent" />
        <span className="font-medium">请求入口</span>
      </li>
      {tiers.map((tier, index) => (
        <li key={tier.priority}>
          <Panel>
            <div className="flex gap-6 max-sm:flex-col">
              <div className="flex w-28 shrink-0 items-start gap-3">
                <span className={`grid size-6 shrink-0 place-items-center rounded-full text-caption ${tier.active ? 'bg-primary text-primary-foreground' : 'bg-surface'}`}>{index + 1}</span>
                <span className="flex flex-col">
                  <span className="font-medium">层级 {index + 1}</span>
                  <span className="text-caption text-muted-foreground">优先级 {tier.priority}</span>
                </span>
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <span className={`text-caption ${tier.active ? 'font-medium text-foreground' : 'text-muted-foreground'}`}>
                  {tier.active ? '优先尝试，按权重分流' : index === 0 ? '按权重分流' : '待命：上层全部不可用时接管'}
                </span>
                <div className="flex flex-wrap gap-2">{tier.cards}</div>
              </div>
            </div>
          </Panel>
        </li>
      ))}
    </ol>
  );
}

export const RoutingPage: React.FC = () => {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [model, setModel] = React.useState<string | null>(null);
  const [protocol, setProtocol] = React.useState<Api>('chat');
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels });
  const routes = useQuery({ queryKey: ['models'], queryFn: api.getModels });
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings });
  const plan = useQuery({
    queryKey: ['routing-plan', model, protocol],
    queryFn: () => api.getRoutingPlan({ model: model!, api: protocol }),
    enabled: Boolean(model),
    refetchInterval: 5_000,
  });
  const channelById = React.useMemo(() => new Map((channels.data ?? []).map((channel) => [channel.id, channel])), [channels.data]);
  const models = [...new Set((routes.data ?? []).filter((route) => route.enabled).map((route) => route.model))].sort();

  const update = useMutation({
    mutationFn: (patch: Partial<Settings>) => api.updateSettings(patch),
    onSuccess: (saved) => {
      queryClient.setQueryData(['settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['routing-plan'] });
      toast.success('网关策略已更新');
    },
    onError: (err) => toast.error(describeError(err)),
  });

  let tiers: Tier[] = [];
  if (model) {
    const current = plan.data?.plans.find((item) => item.api === protocol) ?? plan.data?.plans[0];
    tiers = (current?.tiers ?? []).map((tier) => ({
      priority: tier.priority,
      active: tier.active,
      cards: tier.candidates.map((candidate) => (
        <CandidateCard key={`${candidate.route_id}`} candidate={candidate} channel={channelById.get(candidate.channel_id)} />
      )),
    }));
  } else {
    const byPriority = new Map<number, Channel[]>();
    for (const channel of channels.data ?? []) {
      if (!channel.enabled) continue;
      byPriority.set(channel.priority, [...(byPriority.get(channel.priority) ?? []), channel]);
    }
    tiers = [...byPriority.entries()].sort((a, b) => b[0] - a[0]).map(([priority, list], index) => ({
      priority,
      active: index === 0,
      cards: list.map((channel) => (
        <button key={channel.id} type="button" className="text-left" onClick={() => navigate(`/channels?focus=${channel.id}`)}>
          <ChannelCard channel={channel}>
            <MetaLine tone="quiet">
              <span key="w">权重 <b>{channel.weight}</b></span>
              <span key="k"><b>{1 + (channel.upstream_keys?.length ?? 0)}</b> 个密钥</span>
            </MetaLine>
          </ChannelCard>
        </button>
      )),
    }));
  }

  const s = settings.data;
  const policy = (key: keyof Settings, label: string, description: string) => (
    <div className="flex items-start justify-between gap-4 py-2">
      <span className="flex flex-col">
        <span className="font-medium">{label}</span>
        <span className="text-caption text-muted-foreground">{description}</span>
      </span>
      <Switch checked={Boolean(s?.[key])} disabled={!s || update.isPending} onChange={(checked) => update.mutate({ [key]: checked } as Partial<Settings>)} />
    </div>
  );

  return (
    <div className="terminal-page">
      <PageHeader title="路由编排" subtitle="同一优先级内按权重与健康度分流；上层全部不可用时由下一层接管。" />
      {(channels.isError || settings.isError) && <LoadFailure title="无法读取路由配置" onRetry={() => { void channels.refetch(); void settings.refetch(); }} />}
      <div className="grid grid-cols-[minmax(0,1fr)_320px] gap-6 max-lg:grid-cols-1">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap justify-end gap-2">
            {model && (
              <Select<Api>
                value={protocol}
                onChange={(value: Api) => setProtocol(value)}
                options={(Object.keys(apiLabels) as Api[]).map((item) => ({ value: item, label: apiLabels[item] }))}
              />
            )}
            <Select
              allowClear
              className="min-w-64"
              value={model}
              placeholder="选择模型预览路由"
              onChange={(value: string | undefined) => setModel(value ?? null)}
              options={models.map((item) => ({ value: item, label: <span className="inline-flex items-center gap-2 font-mono"><ModelMark model={item} size={14} />{item}</span> }))}
            />
          </div>
          {plan.isError && <LoadFailure title="无法读取调度计划" error={plan.error} onRetry={() => void plan.refetch()} />}
          {tiers.length === 0 ? (
            <EmptyState title={model ? '该模型在此协议下没有可用路由' : '还没有启用的渠道'} />
          ) : (
            <TierLadder tiers={tiers} />
          )}
          {model && plan.data?.plans[0]?.failover_blocked && (
            <span className="text-caption text-warn">故障转移已关闭：当前层级失败时不会切换到下一层。</span>
          )}
        </div>
        <Panel className="self-start">
          <div className="flex flex-col gap-2">
            <SectionHeading level="group" as="h2" title="网关策略" description="作用于所有模型的路由与重试规则。" />
            {policy('affinity', '会话亲和', '同一会话的续写回到上次服务它的渠道与密钥')}
            {policy('prefix', '前缀匹配', '长会话按提示词前缀复用渠道，提高缓存命中')}
            {policy('failover', '故障转移', '请求失败时切换到其他候选渠道重试')}
            {policy('failover_on_5xx', '5xx 也转移', '上游返回 5xx 时同样换渠道重试')}
            <div className="grid grid-cols-2 gap-3 pt-2">
              <label className="flex flex-col gap-1">
                <span className="text-caption text-muted-foreground">最多尝试次数</span>
                <NumberInput value={s?.max_attempts ?? null} min={1} max={10} disabled={!s} onChange={(value) => value && update.mutate({ max_attempts: value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-caption text-muted-foreground">熔断失败次数</span>
                <NumberInput value={s?.breaker_failures ?? null} min={1} disabled={!s} onChange={(value) => value && update.mutate({ breaker_failures: value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-caption text-muted-foreground">熔断冷却</span>
                <NumberInput value={s?.breaker_cooldown_secs ?? null} min={1} suffix="秒" disabled={!s} onChange={(value) => value && update.mutate({ breaker_cooldown_secs: value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-caption text-muted-foreground">隔离冷却</span>
                <NumberInput value={s?.quarantine_cooldown_secs ?? null} min={1} suffix="秒" disabled={!s} onChange={(value) => value && update.mutate({ quarantine_cooldown_secs: value })} />
              </label>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
};
