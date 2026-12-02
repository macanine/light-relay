import React from 'react';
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
import { CopyButton } from '../components/common/CopyButton';
import { AppDrawer } from '../components/common/AppDrawer';
import { AppModal } from '../components/common/AppModal';
import { SectionHeading } from '../components/common/SectionHeading';
import { Table, type ColumnsType } from '@/components/ui/table';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { NumberInput } from '@/components/ui/number-input';
import { Select } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { DeleteOutlined, EditOutlined, HistoryOutlined, PlusOutlined } from '../components/icons';
import { LoadFailure, Notice, useToast } from '../components/feedback';
import { formatTokens } from '../types/tokenDisplay';
import { successRateTone } from '../types/usageEventMetrics';
import { useNavigate } from 'react-router-dom';
import dayjs from '../utils/time';
import type { AccessKey } from '../types/relay';

type StatusKey = 'all' | 'active' | 'idle' | 'disabled';

function relative(at: number | null | undefined): string {
  if (!at) return '—';
  const seconds = Math.max(0, Date.now() / 1000 - at);
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}

export const ApiKeysPage: React.FC = () => {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<StatusKey>('all');
  const [search, setSearch] = React.useState('');
  const [editing, setEditing] = React.useState<AccessKey | 'new' | null>(null);
  const [created, setCreated] = React.useState<{ name: string; key: string } | null>(null);

  const keys = useQuery({ queryKey: ['access-keys'], queryFn: api.getKeys });
  const since = React.useMemo(() => Math.floor(Date.now() / 1000) - 86_400, []);
  const stats = useQuery({ queryKey: ['key-stats', since], queryFn: () => api.getStats({ from: since }), refetchInterval: 60_000 });
  const usage = React.useMemo(() => new Map((stats.data?.by_key ?? []).map((row) => [row.key_id ?? '', row])), [stats.data]);

  const rows = (keys.data ?? []).map((key) => {
    const row = usage.get(key.id);
    const requests = row?.requests ?? 0;
    return {
      key,
      requests,
      successRate: requests > 0 ? ((row?.success ?? 0) / requests) * 100 : null,
      tokens: row?.total_tokens ?? 0,
      lastUsed: row?.last_used_at ?? null,
      state: !key.enabled ? 'disabled' as const : requests > 0 ? 'active' as const : 'idle' as const,
    };
  });
  const counts: Record<StatusKey, number> = {
    all: rows.length,
    active: rows.filter((row) => row.state === 'active').length,
    idle: rows.filter((row) => row.state === 'idle').length,
    disabled: rows.filter((row) => row.state === 'disabled').length,
  };
  const needle = search.trim().toLowerCase();
  const visible = rows
    .filter((row) => status === 'all' || row.state === status)
    .filter((row) => !needle || row.key.name.toLowerCase().includes(needle) || row.key.id.includes(needle))
    .sort((a, b) => b.requests - a.requests || a.key.name.localeCompare(b.key.name));
  const total = rows.reduce((sum, row) => sum + row.requests, 0);
  const success = (stats.data?.by_key ?? []).reduce((sum, row) => sum + row.success, 0);

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['access-keys'] });
  const toggle = useMutation({
    mutationFn: ({ key, enabled }: { key: AccessKey; enabled: boolean }) => api.updateKey(key.id, { enabled }),
    onSuccess: invalidate,
    onError: (err) => toast.error(describeError(err)),
  });
  const remove = useMutation({
    mutationFn: (key: AccessKey) => api.deleteKey(key.id),
    onSuccess: () => { invalidate(); toast.success('密钥已删除'); },
    onError: (err) => toast.error(describeError(err)),
  });

  type Row = (typeof rows)[number];
  const columns: ColumnsType<Row> = [
    {
      key: 'name',
      title: '名称',
      render: (_, { key }) => (
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-medium">{key.name}</span>
          <MetaLine tone="quiet">
            <span key="id" className="font-mono">{key.id.slice(0, 8)}</span>
            <span key="models">{key.models.length ? `${key.models.length} 个模型` : '全部模型'}</span>
            {key.channel_ids.length > 0 && <span key="ch">{key.channel_ids.length} 个渠道</span>}
            {key.expires_at && <span key="exp">{dayjs(key.expires_at * 1000).format('YYYY-MM-DD')} 到期</span>}
          </MetaLine>
        </span>
      ),
    },
    {
      key: 'state',
      title: '状态',
      render: (_, row) => row.state === 'disabled'
        ? <StatusLabel tone="neutral">已停用</StatusLabel>
        : row.key.expires_at && row.key.expires_at * 1000 < Date.now()
          ? <StatusLabel tone="danger">已过期</StatusLabel>
          : row.state === 'active' ? <StatusLabel tone="success">在用</StatusLabel> : <StatusLabel tone="neutral">闲置</StatusLabel>,
    },
    {
      key: 'traffic',
      title: '24 小时流量',
      render: (_, row) => row.requests === 0 ? <span className="text-muted-foreground">无请求</span> : (
        <span className="flex w-36 flex-col gap-1">
          <span className="flex justify-between font-mono text-caption">
            <span>{row.requests.toLocaleString()} 次请求</span>
            <span>{row.successRate?.toFixed(1)}%</span>
          </span>
          <span className="h-1 overflow-hidden rounded-xs bg-surface"><span className="block h-full bg-success" style={{ width: `${row.successRate ?? 0}%` }} /></span>
        </span>
      ),
    },
    { key: 'tokens', title: '24 小时 Token', align: 'right', render: (_, row) => <span className="font-mono">{row.tokens ? formatTokens(row.tokens, 'en-compact') : '—'}</span> },
    {
      key: 'budget',
      title: '本月花费',
      align: 'right',
      render: (_, { key }) => (
        <span className="font-mono">
          ${(key.spent_usd ?? 0).toFixed(2)}
          {key.monthly_budget_usd != null && <span className="text-muted-foreground"> / ${key.monthly_budget_usd}</span>}
        </span>
      ),
    },
    { key: 'last', title: '最近使用', align: 'right', render: (_, row) => <span className="font-mono text-muted-foreground">{relative(row.lastUsed)}</span> },
    {
      key: 'enabled',
      title: '开关',
      align: 'center',
      render: (_, { key }) => <Switch size="small" checked={key.enabled} onChange={(enabled) => toggle.mutate({ key, enabled })} aria-label={`启用 ${key.name}`} />,
    },
    {
      key: 'actions',
      title: '操作',
      align: 'right',
      render: (_, { key }) => (
        <span className="row-actions inline-flex gap-1">
          <ToolButton icon={<HistoryOutlined />} label="请求记录" variant="ghost" onClick={() => navigate(`/requests?preset=24h&api_key=${encodeURIComponent(key.id)}`)} />
          <ToolButton icon={<EditOutlined />} label="编辑" variant="ghost" onClick={() => setEditing(key)} />
          <ConfirmAction title={`删除密钥「${key.name}」？`} description="使用该密钥的客户端会立即无法访问网关。" confirmLabel="删除" isDanger onConfirm={() => remove.mutateAsync(key)}>
            <ToolButton icon={<DeleteOutlined />} label="删除" variant="ghost" />
          </ConfirmAction>
        </span>
      ),
    },
  ];

  return (
    <div className="terminal-page terminal-page-stack keys-page">
      <PageHeader
        title="密钥管理"
        subtitle={(
          <MetaLine>
            <span key="n">共 <b>{counts.all}</b> 个密钥</span>
            <span key="a"><StatusLabel tone="success">24 小时内 {counts.active} 个在用</StatusLabel></span>
          </MetaLine>
        )}
        actions={<Button variant="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>创建访问密钥</Button>}
      />
      {keys.isError && <LoadFailure title="无法读取访问密钥" error={keys.error} onRetry={() => void keys.refetch()} />}
      <StatTiles<StatusKey>
        ariaLabel="按状态筛选"
        selected={status}
        onSelect={setStatus}
        tiles={[
          { key: 'all', label: '全部密钥', value: keys.data ? counts.all : undefined },
          { key: 'active', label: '24 小时内在用', value: keys.data ? counts.active : undefined, tone: 'success' },
          { key: 'idle', label: '闲置', value: keys.data ? counts.idle : undefined },
          { key: 'disabled', label: '已停用', value: keys.data ? counts.disabled : undefined, tone: 'warn' },
        ]}
      />
      <Toolbar
        variant="ruled"
        end={(
          <MetaLine>
            <span key="w" className="text-muted-foreground">近 24 小时</span>
            <span key="t">{total.toLocaleString()} 次请求</span>
            {total > 0 && <span key="r"><StatusLabel tone={successRateTone((success / total) * 100)}>成功率 {((success / total) * 100).toFixed(1)}%</StatusLabel></span>}
          </MetaLine>
        )}
      >
        <SearchInput className="max-w-md" label="按名称搜索" value={search} onChange={setSearch} />
      </Toolbar>
      <Table<Row>
        rowKey={(row) => row.key.id}
        columns={columns}
        dataSource={visible}
        loading={keys.isPending}
        pagination={false}
        locale={{ emptyText: rows.length ? '没有符合条件的密钥' : '还没有访问密钥' }}
      />
      <KeyEditorDrawer
        open={editing !== null}
        accessKey={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
        onCreated={(name, key) => setCreated({ name, key })}
      />
      <AppModal
        open={created !== null}
        title="访问密钥已创建"
        description="密钥只显示这一次，关闭后无法再查看。请立即复制并妥善保存。"
        onCancel={() => setCreated(null)}
        onOk={() => setCreated(null)}
        okText="我已保存"
        footer={(origin) => origin}
      >
        {created && (
          <div className="flex flex-col gap-3">
            <span className="text-muted-foreground">{created.name}</span>
            <div className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2">
              <code className="flex-1 break-all">{created.key}</code>
              <CopyButton text={created.key} label="复制密钥" />
            </div>
          </div>
        )}
      </AppModal>
    </div>
  );
};

function KeyEditorDrawer({
  open,
  accessKey,
  onClose,
  onCreated,
}: {
  open: boolean;
  accessKey: AccessKey | null;
  onClose: () => void;
  onCreated: (name: string, key: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const routes = useQuery({ queryKey: ['models'], queryFn: api.getModels, enabled: open });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels, enabled: open });
  const [name, setName] = React.useState('');
  const [models, setModels] = React.useState<string[]>([]);
  const [channelIds, setChannelIds] = React.useState<string[]>([]);
  const [expires, setExpires] = React.useState('');
  const [budget, setBudget] = React.useState<number | null>(null);
  const [rpm, setRpm] = React.useState<number | null>(null);
  const [ips, setIps] = React.useState('');
  const [enabled, setEnabled] = React.useState(true);
  const [error, setError] = React.useState<string>();
  React.useEffect(() => {
    if (!open) return;
    setName(accessKey?.name ?? '');
    setModels(accessKey?.models ?? []);
    setChannelIds(accessKey?.channel_ids ?? []);
    setExpires(accessKey?.expires_at ? dayjs(accessKey.expires_at * 1000).format('YYYY-MM-DD') : '');
    setBudget(accessKey?.monthly_budget_usd ?? null);
    setRpm(accessKey?.rpm_limit ?? null);
    setIps((accessKey?.ip_allowlist ?? []).join('\n'));
    setEnabled(accessKey?.enabled ?? true);
    setError(undefined);
  }, [open, accessKey]);
  const publicModels = [...new Set((routes.data ?? []).map((route) => route.model))].sort();

  const save = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error('请填写密钥名称');
      const expiresAt = expires ? Math.floor(new Date(`${expires}T23:59:59`).getTime() / 1000) : null;
      const body = {
        name: name.trim(),
        enabled,
        models,
        channel_ids: channelIds,
        expires_at: expiresAt,
        monthly_budget_usd: budget,
        rpm_limit: rpm,
        ip_allowlist: ips.split(/[\s,]+/).map((rule) => rule.trim()).filter(Boolean),
      };
      return accessKey ? api.updateKey(accessKey.id, body) : api.createKey(body);
    },
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['access-keys'] });
      if (result.key) onCreated(result.name, result.key);
      else toast.success('密钥已保存');
      onClose();
    },
    onError: (err) => setError(describeError(err)),
  });

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      widthKey="key-editor"
      width="narrow"
      title={accessKey ? `编辑密钥：${accessKey.name}` : '创建访问密钥'}
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => { setError(undefined); save.mutate(); }}>{accessKey ? '保存' : '创建'}</Button>
        </>
      )}
    >
      <div className="flex flex-col gap-5">
        {error && <Notice tone="error" description={error} />}
        <Field label="名称" required>
          <Input value={name} placeholder="例如 Claude Code 工作站" onChange={(event) => setName(event.target.value)} />
        </Field>
        <SectionHeading level="group" as="h3" title="访问范围" description="不选择表示允许全部。" />
        <Field label="允许的模型">
          <Select
            value={null}
            placeholder={models.length ? `已选 ${models.length} 个模型` : '全部模型'}
            onChange={(model: string) => setModels(models.includes(model) ? models.filter((m) => m !== model) : [...models, model])}
            options={publicModels.map((model) => ({ value: model, label: <span className="font-mono">{models.includes(model) ? '✓ ' : ''}{model}</span> }))}
          />
        </Field>
        {models.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {models.map((model) => (
              <button key={model} type="button" className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-caption" onClick={() => setModels(models.filter((m) => m !== model))}>{model} ×</button>
            ))}
          </div>
        )}
        <Field label="允许的渠道">
          <Select
            value={null}
            placeholder={channelIds.length ? `已选 ${channelIds.length} 个渠道` : '全部渠道'}
            onChange={(id: string) => setChannelIds(channelIds.includes(id) ? channelIds.filter((c) => c !== id) : [...channelIds, id])}
            options={(channels.data ?? []).map((channel) => ({ value: channel.id, label: `${channelIds.includes(channel.id) ? '✓ ' : ''}${channel.name}` }))}
          />
        </Field>
        <SectionHeading level="group" as="h3" title="限制" />
        <div className="grid grid-cols-2 gap-4">
          <Field label="月度预算">
            <NumberInput value={budget} min={0} step={1} prefix="$" placeholder="不限" onChange={setBudget} />
          </Field>
          <Field label="每分钟请求上限">
            <NumberInput value={rpm} min={1} placeholder="不限" onChange={setRpm} />
          </Field>
        </div>
        <Field label="到期日期">
          <Input type="date" value={expires} onChange={(event) => setExpires(event.target.value)} />
        </Field>
        <Field label="IP 白名单" extra="每行一个 IP 或 CIDR">
          <Textarea className="font-mono" rows={3} value={ips} placeholder="203.0.113.0/24" onChange={(event) => setIps(event.target.value)} />
        </Field>
        <Field label="启用">
          <Switch checked={enabled} onChange={setEnabled} />
        </Field>
      </div>
    </AppDrawer>
  );
}
