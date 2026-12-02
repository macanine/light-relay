import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, describeError } from '../api/client';
import { PageHeader } from '../components/common/PageHeader';
import { StatTiles } from '../components/common/StatTiles';
import { Toolbar } from '../components/common/Toolbar';
import { SearchInput } from '../components/common/SearchInput';
import { StatusLabel } from '../components/common/StatusLabel';
import { MetaLine } from '../components/common/MetaLine';
import { Switch } from '../components/common/Switch';
import { ConfirmAction } from '../components/common/ConfirmAction';
import { ToolButton } from '../components/common/ToolButton';
import { Tag } from '../components/common/Tag';
import { SectionHeading } from '../components/common/SectionHeading';
import { AppDrawer } from '../components/common/AppDrawer';
import { EmptyState } from '../components/common/EmptyState';
import { Panel } from '../components/common/Panel';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Select } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { DeleteOutlined, EditOutlined, PlusOutlined } from '../components/icons';
import { LoadFailure, Notice, useToast } from '../components/feedback';
import { LobeIcon } from '../components/LobeIcon';
import { ModelMark } from '../components/ModelMark';
import { PROVIDER_ICONS } from '../components/dashboard/DashboardChannels';
import { apiLabels, catalogModels, type Api, type Channel, type ModelRoute } from '../types/relay';

type StatusKey = 'all' | 'enabled' | 'disabled' | 'tripped';

interface RouteDraft {
  model: string;
  channelId: string;
  upstreamModel: string;
  apis: Api[];
  enabled: boolean;
  priority: number | null;
  weight: number | null;
}

function draftOf(route: ModelRoute | null, seed?: { channel?: string; upstream?: string }): RouteDraft {
  return {
    model: route?.model ?? seed?.upstream ?? '',
    channelId: route?.channel_id ?? seed?.channel ?? '',
    upstreamModel: route?.upstream_model ?? seed?.upstream ?? '',
    apis: route?.apis ?? ['chat', 'responses'],
    enabled: route?.enabled ?? true,
    priority: route?.priority ?? null,
    weight: route?.weight ?? null,
  };
}

/** One public model and the routes that serve it. */
interface ModelGroup {
  model: string;
  routes: ModelRoute[];
}

export const ModelsPage: React.FC = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const [status, setStatus] = React.useState<StatusKey>('all');
  const [search, setSearch] = React.useState('');
  const seed = searchParams.get('channel') && searchParams.get('upstream')
    ? { channel: searchParams.get('channel')!, upstream: searchParams.get('upstream')! }
    : undefined;
  const [editing, setEditing] = React.useState<ModelRoute | 'new' | null>(seed || searchParams.get('new') === '1' ? 'new' : null);

  const routes = useQuery({ queryKey: ['models'], queryFn: api.getModels });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels });
  const health = useQuery({ queryKey: ['health'], queryFn: api.getHealth, refetchInterval: 10_000 });
  const channelById = React.useMemo(() => new Map((channels.data ?? []).map((channel) => [channel.id, channel])), [channels.data]);

  /** The protocols whose circuit for this route's upstream model is not closed. */
  const trippedApis = React.useCallback((route: ModelRoute): Api[] => {
    const runtime = health.data?.routing.channels[route.channel_id];
    return (runtime?.models ?? [])
      .filter((model) => model.model === route.upstream_model && model.circuit !== 'closed' && route.apis.includes(model.api))
      .map((model) => model.api);
  }, [health.data]);
  const isTripped = React.useCallback((route: ModelRoute) => trippedApis(route).length > 0, [trippedApis]);

  const all = routes.data ?? [];
  const counts: Record<StatusKey, number> = {
    all: all.length,
    enabled: all.filter((route) => route.enabled).length,
    disabled: all.filter((route) => !route.enabled).length,
    tripped: all.filter(isTripped).length,
  };
  const needle = search.trim().toLowerCase();
  const groups = React.useMemo<ModelGroup[]>(() => {
    const filtered = all
      .filter((route) => status === 'all'
        || (status === 'enabled' && route.enabled)
        || (status === 'disabled' && !route.enabled)
        || (status === 'tripped' && isTripped(route)))
      .filter((route) => !needle
        || route.model.toLowerCase().includes(needle)
        || route.upstream_model.toLowerCase().includes(needle)
        || (channelById.get(route.channel_id)?.name.toLowerCase().includes(needle) ?? false));
    const byModel = new Map<string, ModelRoute[]>();
    for (const route of filtered) byModel.set(route.model, [...(byModel.get(route.model) ?? []), route]);
    return [...byModel.entries()]
      .map(([model, list]) => ({ model, routes: list.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)) }))
      .sort((a, b) => a.model.localeCompare(b.model));
  }, [all, status, needle, isTripped, channelById]);

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['models'] });
  const toggle = useMutation({
    mutationFn: ({ route, enabled }: { route: ModelRoute; enabled: boolean }) => api.updateModel(route.id, { enabled }),
    onSuccess: invalidate,
    onError: (err) => toast.error(describeError(err)),
  });
  const remove = useMutation({
    mutationFn: (route: ModelRoute) => api.deleteModel(route.id),
    onSuccess: () => { invalidate(); toast.success('路由已删除'); },
    onError: (err) => toast.error(describeError(err)),
  });

  return (
    <div className="terminal-page terminal-page-stack">
      <PageHeader
        title="模型路由"
        subtitle={(
          <MetaLine>
            <span key="m"><b>{new Set(all.map((route) => route.model)).size}</b> 个公开模型</span>
            <span key="r"><b>{all.length}</b> 条路由</span>
          </MetaLine>
        )}
        actions={<Button variant="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>添加路由</Button>}
      />
      {routes.isError && <LoadFailure title="无法读取模型路由" error={routes.error} onRetry={() => void routes.refetch()} />}
      <StatTiles<StatusKey>
        ariaLabel="按状态筛选"
        selected={status}
        onSelect={setStatus}
        tiles={[
          { key: 'all', label: '全部路由', value: routes.data ? counts.all : undefined },
          { key: 'enabled', label: '启用中', value: routes.data ? counts.enabled : undefined, tone: 'success' },
          { key: 'disabled', label: '已停用', value: routes.data ? counts.disabled : undefined, tone: 'warn' },
          { key: 'tripped', label: '熔断中', value: routes.data ? counts.tripped : undefined, tone: 'danger' },
        ]}
      />
      <Toolbar variant="ruled">
        <SearchInput className="max-w-md" label="搜索公开模型、上游模型或渠道" value={search} onChange={setSearch} />
      </Toolbar>
      {routes.data && groups.length === 0 ? (
        <EmptyState title={all.length ? '没有符合条件的路由' : '还没有模型路由'} description={all.length ? undefined : '把客户端请求的模型名映射到渠道的上游模型。'} />
      ) : (
        <div className="grid grid-cols-2 gap-4 max-lg:grid-cols-1">
          {groups.map((group) => (
            <Panel
              key={group.model}
              title={(
                <span className="inline-flex min-w-0 items-center gap-2">
                  <ModelMark model={group.model} size={18} />
                  <span className="truncate font-mono">{group.model}</span>
                </span>
              )}
              extra={<span className="text-caption text-muted-foreground">{group.routes.length} 条路由</span>}
            >
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {group.routes.map((route) => {
                  const channel = channelById.get(route.channel_id);
                  const tripped = trippedApis(route);
                  return (
                    <li key={route.id} className="flex items-center gap-3 rounded-lg bg-surface px-3 py-2">
                      <LobeIcon iconId={channel ? PROVIDER_ICONS[channel.provider] : undefined} size={18} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{channel?.name ?? '已删除渠道'}<span className="text-muted-foreground"> → </span><span className="font-mono">{route.upstream_model}</span></span>
                        <MetaLine tone="quiet">
                          {route.apis.map((a) => <span key={a}>{apiLabels[a]}</span>)}
                          {route.priority !== null && <span key="p">优先级 <b>{route.priority}</b></span>}
                          {route.weight !== null && <span key="w">权重 <b>{route.weight}</b></span>}
                        </MetaLine>
                      </span>
                      {tripped.length > 0 && <StatusLabel tone={tripped.length === route.apis.length ? 'danger' : 'warn'}>{tripped.length === route.apis.length ? '熔断' : `${tripped.map((a) => apiLabels[a]).join('、')} 熔断`}</StatusLabel>}
                      <Switch size="small" checked={route.enabled} onChange={(enabled) => toggle.mutate({ route, enabled })} aria-label="启用路由" />
                      <span className="row-actions inline-flex">
                        <ToolButton icon={<EditOutlined />} label="编辑" variant="ghost" onClick={() => setEditing(route)} />
                        <ConfirmAction title={`删除路由 ${route.model} → ${route.upstream_model}？`} confirmLabel="删除" isDanger onConfirm={() => remove.mutateAsync(route)}>
                          <ToolButton icon={<DeleteOutlined />} label="删除" variant="ghost" />
                        </ConfirmAction>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Panel>
          ))}
        </div>
      )}
      <RouteEditorDrawer
        open={editing !== null}
        route={editing === 'new' ? null : editing}
        seed={seed}
        channels={channels.data ?? []}
        onClose={() => setEditing(null)}
      />
    </div>
  );
};

function RouteEditorDrawer({
  open,
  route,
  seed,
  channels,
  onClose,
}: {
  open: boolean;
  route: ModelRoute | null;
  seed?: { channel?: string; upstream?: string };
  channels: Channel[];
  onClose: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState<RouteDraft>(() => draftOf(route, seed));
  const [error, setError] = React.useState<string>();
  React.useEffect(() => {
    if (open) {
      setDraft(draftOf(route, seed));
      setError(undefined);
    }
    // The seed is read once, when the drawer opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, route]);
  const set = <K extends keyof RouteDraft>(key: K, value: RouteDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const channel = channels.find((item) => item.id === draft.channelId);
  const upstreamOptions = channel ? catalogModels(channel.catalog) : [];

  const save = useMutation({
    mutationFn: async () => {
      if (!draft.model.trim()) throw new Error('请填写公开模型名');
      if (!draft.channelId) throw new Error('请选择渠道');
      if (!draft.upstreamModel.trim()) throw new Error('请填写上游模型');
      if (draft.apis.length === 0) throw new Error('至少选择一个接口协议');
      const body = {
        model: draft.model.trim(),
        channel_id: draft.channelId,
        upstream_model: draft.upstreamModel.trim(),
        apis: draft.apis,
        enabled: draft.enabled,
        priority: draft.priority,
        weight: draft.weight,
      };
      return route ? api.updateModel(route.id, body) : api.createModel(body);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['models'] });
      toast.success(route ? '路由已保存' : '路由已创建');
      onClose();
    },
    onError: (err) => setError(describeError(err)),
  });

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      widthKey="route-editor"
      width="narrow"
      title={route ? '编辑模型路由' : '添加模型路由'}
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => { setError(undefined); save.mutate(); }}>{route ? '保存' : '创建路由'}</Button>
        </>
      )}
    >
      <div className="flex flex-col gap-5">
        {error && <Notice tone="error" description={error} />}
        <SectionHeading level="group" as="h3" title="映射" description="客户端请求公开模型名时，网关转发到所选渠道的上游模型。* 表示透传任意模型。" />
        <Field label="公开模型名" required>
          <Input className="font-mono" value={draft.model} placeholder="gpt-5.2" onChange={(event) => set('model', event.target.value)} />
        </Field>
        <Field label="渠道" required>
          <Select
            value={draft.channelId || null}
            placeholder="选择渠道"
            onChange={(value: string) => set('channelId', value)}
            options={channels.map((item) => ({
              value: item.id,
              label: <span className="inline-flex items-center gap-2"><LobeIcon iconId={PROVIDER_ICONS[item.provider]} size={16} />{item.name}</span>,
            }))}
          />
        </Field>
        <Field label="上游模型" required extra={upstreamOptions.length ? `渠道目录中有 ${upstreamOptions.length} 个模型` : undefined}>
          {upstreamOptions.length > 0 ? (
            <Select
              value={draft.upstreamModel || null}
              placeholder="选择上游模型"
              onChange={(value: string) => set('upstreamModel', value)}
              options={[{ value: '*', label: <span className="font-mono">* （透传请求的模型名）</span> }, ...upstreamOptions.map((model) => ({
                value: model,
                label: <span className="inline-flex items-center gap-2 font-mono"><ModelMark model={model} size={14} />{model}</span>,
              }))]}
            />
          ) : (
            <Input className="font-mono" value={draft.upstreamModel} placeholder="上游模型 ID" onChange={(event) => set('upstreamModel', event.target.value)} />
          )}
        </Field>
        <Field label="接口协议">
          <span className="flex gap-4">
            {(Object.keys(apiLabels) as Api[]).map((item) => (
              <Checkbox
                key={item}
                checked={draft.apis.includes(item)}
                onCheckedChange={(checked) => set('apis', checked ? [...draft.apis, item] : draft.apis.filter((a) => a !== item))}
              >
                {apiLabels[item]}
              </Checkbox>
            ))}
          </span>
        </Field>
        <SectionHeading level="group" as="h3" title="调度" description="留空沿用渠道的优先级与权重。" />
        <div className="grid grid-cols-2 gap-4">
          <Field label="优先级">
            <NumberInput value={draft.priority} min={0} placeholder={channel ? String(channel.priority) : ''} onChange={(value) => set('priority', value)} />
          </Field>
          <Field label="权重">
            <NumberInput value={draft.weight} min={1} placeholder={channel ? String(channel.weight) : ''} onChange={(value) => set('weight', value)} />
          </Field>
        </div>
        <Field label="启用">
          <Switch checked={draft.enabled} onChange={(checked) => set('enabled', checked)} />
        </Field>
        {channel && <Tag size="small">{channel.name}</Tag>}
      </div>
    </AppDrawer>
  );
}
