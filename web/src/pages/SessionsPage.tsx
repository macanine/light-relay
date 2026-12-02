import React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, describeError } from '../api/client';
import { PageHeader } from '../components/common/PageHeader';
import { Toolbar } from '../components/common/Toolbar';
import { StatusLabel } from '../components/common/StatusLabel';
import { MetaLine } from '../components/common/MetaLine';
import { ToolButton } from '../components/common/ToolButton';
import { AppDrawer } from '../components/common/AppDrawer';
import { SectionHeading } from '../components/common/SectionHeading';
import { EmptyState } from '../components/common/EmptyState';
import { CodeBody } from '../components/common/CodeBody';
import { Table, type ColumnsType } from '@/components/ui/table';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Select } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { HistoryOutlined, LinkOutlined } from '../components/icons';
import { LoadFailure, Notice, useToast } from '../components/feedback';
import { LobeIcon } from '../components/LobeIcon';
import { PROVIDER_ICONS } from '../components/dashboard/DashboardChannels';
import { upstreamKeyLabels, type RouteEvent } from '../types/relay';
import dayjs from '../utils/time';

interface SessionRow {
  session_id: string;
  expires_at: number;
  channel_id: string;
  upstream_key_id?: string;
  version: number;
}

const RESOURCE_KINDS: Record<string, string> = {
  response: '响应 (response)',
  conversation: '对话 (conversation)',
  file: '文件 (file)',
  container: '容器 (container)',
  vector_store: '向量存储 (vector_store)',
  prompt: '提示词 (prompt)',
  item: '条目 (item)',
  audio: '音频 (audio)',
};

function remaining(at: number): string {
  const seconds = at - Date.now() / 1000;
  if (seconds <= 0) return '已到期';
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} 分钟后到期`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时后到期`;
  return `${Math.floor(seconds / 86400)} 天后到期`;
}

export const SessionsPage: React.FC = () => {
  const [channelId, setChannelId] = React.useState<string | null>(null);
  const [opened, setOpened] = React.useState<SessionRow | null>(null);
  const [isBinding, setIsBinding] = React.useState(false);
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels });
  const sessions = useQuery({
    queryKey: ['sessions', channelId],
    queryFn: () => api.getSessions({ channel_id: channelId ?? undefined, limit: 200 }) as unknown as Promise<SessionRow[]>,
    refetchInterval: 15_000,
  });
  const channelById = React.useMemo(() => new Map((channels.data ?? []).map((channel) => [channel.id, channel])), [channels.data]);
  const keyNames = React.useMemo(() => upstreamKeyLabels(channels.data ?? []), [channels.data]);

  const columns: ColumnsType<SessionRow> = [
    { key: 'id', title: '会话摘要', render: (_, row) => <span className="font-mono">{row.session_id.slice(0, 24)}</span> },
    {
      key: 'channel',
      title: '绑定渠道',
      render: (_, row) => {
        const channel = channelById.get(row.channel_id);
        return (
          <span className="inline-flex items-center gap-2">
            <LobeIcon iconId={channel ? PROVIDER_ICONS[channel.provider] : undefined} size={18} />
            <span className="flex flex-col">
              <span>{channel?.name ?? '已删除渠道'}</span>
              <span className="text-caption text-muted-foreground">{keyNames.get(row.upstream_key_id ?? row.channel_id) ?? '主密钥'}</span>
            </span>
          </span>
        );
      },
    },
    { key: 'version', title: 'CAS 版本', align: 'right', render: (_, row) => <span className="font-mono">{row.version}</span> },
    {
      key: 'expires',
      title: '到期',
      render: (_, row) => (
        <MetaLine>
          <time key="t" className="font-mono">{dayjs(row.expires_at * 1000).format('MM-DD HH:mm')}</time>
          <span key="r"><StatusLabel tone={row.expires_at * 1000 < Date.now() ? 'neutral' : 'success'}>{remaining(row.expires_at)}</StatusLabel></span>
        </MetaLine>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      align: 'right',
      render: (_, row) => <ToolButton icon={<HistoryOutlined />} label="迁移记录" variant="ghost" onClick={() => setOpened(row)} />,
    },
  ];

  return (
    <div className="terminal-page terminal-page-stack">
      <PageHeader
        title="会话亲和"
        subtitle="客户端携带 X-Session-Id 或 prompt_cache_key 时，网关把续写请求固定到同一渠道与上游密钥。"
        actions={<Button icon={<LinkOutlined />} onClick={() => setIsBinding(true)}>登记资源绑定</Button>}
      />
      {sessions.isError && <LoadFailure title="无法读取会话" error={sessions.error} onRetry={() => void sessions.refetch()} />}
      <Toolbar variant="ruled" end={<span className="text-muted-foreground">{sessions.data?.length ?? 0} 个活跃会话</span>}>
        <Select
          allowClear
          className="min-w-56"
          value={channelId}
          placeholder="全部渠道"
          onChange={(value: string | undefined) => setChannelId(value ?? null)}
          options={(channels.data ?? []).map((channel) => ({ value: channel.id, label: channel.name }))}
        />
      </Toolbar>
      <Table<SessionRow>
        rowKey="session_id"
        columns={columns}
        dataSource={sessions.data ?? []}
        loading={sessions.isPending}
        pagination={false}
        locale={{ emptyText: <EmptyState size="compact" title="暂无活跃会话" /> }}
        onRow={(row) => ({ onClick: () => setOpened(row), className: 'is-clickable' })}
      />
      <MigrationsDrawer session={opened} onClose={() => setOpened(null)} channelName={(id) => channelById.get(id ?? '')?.name ?? '—'} />
      <BindingDrawer open={isBinding} onClose={() => setIsBinding(false)} />
    </div>
  );
};

function MigrationsDrawer({ session, onClose, channelName }: { session: SessionRow | null; onClose: () => void; channelName: (id?: string | null) => string }) {
  const migrations = useQuery({
    queryKey: ['session-migrations', session?.session_id],
    queryFn: () => api.getSessionMigrations(session!.session_id) as unknown as Promise<RouteEvent[]>,
    enabled: Boolean(session),
  });
  return (
    <AppDrawer open={session !== null} onClose={onClose} widthKey="session-migrations" width="medium" title="会话迁移记录">
      {session && <p className="mt-0 font-mono text-caption text-muted-foreground">{session.session_id}</p>}
      {migrations.data && migrations.data.length === 0 && <EmptyState size="compact" title="此会话没有发生过迁移" />}
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {(migrations.data ?? []).map((event) => (
          <li key={event.seq} className="flex flex-col gap-2 rounded-lg bg-surface p-3">
            <MetaLine>
              <time key="t" className="font-mono">{dayjs(event.at * 1000).format('MM-DD HH:mm:ss')}</time>
              <span key="c">迁移到 {channelName(event.channel_id)}</span>
            </MetaLine>
            <CodeBody code={JSON.stringify(event.detail, null, 2)} lang="json" />
          </li>
        ))}
      </ol>
    </AppDrawer>
  );
}

function BindingDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const keys = useQuery({ queryKey: ['access-keys'], queryFn: api.getKeys, enabled: open });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.getChannels, enabled: open });
  const [keyId, setKeyId] = React.useState<string | null>(null);
  const [channelId, setChannelId] = React.useState<string | null>(null);
  const [upstreamKeyId, setUpstreamKeyId] = React.useState<string | null>(null);
  const [kind, setKind] = React.useState('response');
  const [rawId, setRawId] = React.useState('');
  const [ttl, setTtl] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string>();
  const channel = channels.data?.find((item) => item.id === channelId);

  const submit = useMutation({
    mutationFn: async () => {
      if (!keyId || !channelId || !rawId.trim()) throw new Error('请选择密钥、渠道并输入上游资源 ID');
      return api.bindResource({
        key_id: keyId,
        channel_id: channelId,
        upstream_key_id: upstreamKeyId || undefined,
        kind,
        raw_id: rawId.trim(),
        ttl_secs: ttl ?? undefined,
      }) as Promise<{ expires_at: number }>;
    },
    onSuccess: (result) => {
      toast.success(`资源绑定已登记，有效期至 ${dayjs(result.expires_at * 1000).format('YYYY-MM-DD HH:mm')}`);
      setRawId('');
      onClose();
    },
    onError: (err) => setError(describeError(err)),
  });

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      widthKey="resource-binding"
      width="narrow"
      title="登记资源绑定"
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={submit.isPending} onClick={() => { setError(undefined); submit.mutate(); }}>登记</Button>
        </>
      )}
    >
      <div className="flex flex-col gap-5">
        <SectionHeading level="group" as="h3" title="把上游资源固定到持有它的上游密钥" description="引用该资源的后续请求会直接路由到登记的渠道与密钥。" />
        {error && <Notice tone="error" description={error} />}
        <Field label="访问密钥" required>
          <Select value={keyId} placeholder="选择访问密钥" onChange={(value: string) => setKeyId(value)} options={(keys.data ?? []).map((key) => ({ value: key.id, label: key.name }))} />
        </Field>
        <Field label="渠道" required>
          <Select value={channelId} placeholder="选择渠道" onChange={(value: string) => { setChannelId(value); setUpstreamKeyId(null); }} options={(channels.data ?? []).map((item) => ({ value: item.id, label: item.name }))} />
        </Field>
        {channel && (channel.upstream_keys?.length ?? 0) > 0 && (
          <Field label="上游密钥">
            <Select
              value={upstreamKeyId ?? channel.id}
              onChange={(value: string) => setUpstreamKeyId(value === channel.id ? null : value)}
              options={[{ value: channel.id, label: '主密钥' }, ...(channel.upstream_keys ?? []).map((key) => ({ value: key.id, label: key.name || key.id }))]}
            />
          </Field>
        )}
        <Field label="资源类型">
          <Select value={kind} onChange={(value: string) => setKind(value)} options={Object.entries(RESOURCE_KINDS).map(([value, label]) => ({ value, label }))} />
        </Field>
        <Field label="上游资源 ID" required>
          <Input className="font-mono" value={rawId} placeholder="resp_…" onChange={(event) => setRawId(event.target.value)} />
        </Field>
        <Field label="有效期">
          <NumberInput value={ttl} min={60} suffix="秒" placeholder="默认" onChange={setTtl} />
        </Field>
      </div>
    </AppDrawer>
  );
}
