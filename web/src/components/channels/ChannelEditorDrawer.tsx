import React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, describeError } from '../../api/client';
import { AppDrawer } from '../common/AppDrawer';
import { SectionHeading } from '../common/SectionHeading';
import { StatusLabel } from '../common/StatusLabel';
import { MetaLine } from '../common/MetaLine';
import { Switch } from '../common/Switch';
import { Field } from '@/components/ui/field';
import { Input, PasswordInput } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Select } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { DeleteOutlined, PlusOutlined, ThunderboltOutlined } from '../icons';
import { Notice, useToast } from '../feedback';
import { LobeIcon } from '../LobeIcon';
import { PROVIDER_ICONS } from '../dashboard/DashboardChannels';
import { catalogModels, providerDefaultUrls, providerLabels, type Channel, type Provider } from '../../types/relay';

interface ProbeCheck {
  ok?: boolean;
  supported?: boolean;
  status?: number;
  elapsed_ms?: number;
  first_payload_ms?: number;
  count?: number;
  error?: string;
}

interface ProbeReport {
  model_listing?: ProbeCheck;
  usage_limit?: ProbeCheck;
  chat?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
  responses?: { non_stream?: ProbeCheck; stream?: ProbeCheck };
}

type DraftKey = { id: string; name: string } | { key: string; name: string; draft: number };

interface Draft {
  name: string;
  provider: Provider;
  baseUrl: string;
  key: string;
  keys: DraftKey[];
  enabled: boolean;
  priority: number;
  weight: number;
  maxConcurrency: number;
  timeoutMs: number;
  connectTimeoutMs: number;
}

function draftOf(channel?: Channel | null): Draft {
  return {
    name: channel?.name ?? '',
    provider: channel?.provider ?? 'openai',
    baseUrl: channel?.base_url ?? '',
    key: '',
    keys: channel?.upstream_keys?.map((key) => ({ id: key.id, name: key.name })) ?? [],
    enabled: channel?.enabled ?? true,
    priority: channel?.priority ?? 0,
    weight: channel?.weight ?? 10,
    maxConcurrency: channel?.max_concurrency ?? 0,
    timeoutMs: channel?.timeout_ms ?? 600_000,
    connectTimeoutMs: channel?.connect_timeout_ms ?? 10_000,
  };
}

function ms(value: number | undefined) {
  if (value === undefined) return null;
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

const CHECKS: readonly [string, (report: ProbeReport) => ProbeCheck | undefined][] = [
  ['模型列表', (report) => report.model_listing],
  ['账号用量限制', (report) => report.usage_limit],
  ['Chat 非流式', (report) => report.chat?.non_stream],
  ['Chat 流式', (report) => report.chat?.stream],
  ['Responses 非流式', (report) => report.responses?.non_stream],
  ['Responses 流式', (report) => report.responses?.stream],
];

function ProbeResults({ report }: { report: ProbeReport }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
      {CHECKS.map(([label, pick]) => {
        const check = pick(report);
        if (!check) return null;
        return (
          <li key={label} className="flex flex-col gap-1 rounded-lg bg-surface px-3 py-2">
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span>{label}</span>
              <MetaLine tone="quiet">
                {check.count != null && <span key="count"><b>{check.count}</b> 个模型</span>}
                {check.status != null && <span key="status" className="font-mono">HTTP {check.status}</span>}
                {ms(check.elapsed_ms) && <span key="elapsed" className="font-mono">{ms(check.elapsed_ms)}</span>}
                {ms(check.first_payload_ms) && <span key="ttfb" className="font-mono">首包 {ms(check.first_payload_ms)}</span>}
                <StatusLabel key="state" tone={check.supported === false ? 'neutral' : check.ok ? 'success' : 'danger'}>
                  {check.supported === false ? '不支持' : check.ok ? '通过' : '失败'}
                </StatusLabel>
              </MetaLine>
            </span>
            {check.error && <span className="text-caption text-danger">{check.error}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export interface ChannelEditorDrawerProps {
  open: boolean;
  channel: Channel | null;
  onClose: () => void;
}

/** Creates or edits one channel: its connection, extra upstream keys and scheduling weights. */
export function ChannelEditorDrawer({ open, channel, onClose }: ChannelEditorDrawerProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState<Draft>(() => draftOf(channel));
  const [report, setReport] = React.useState<ProbeReport>();
  const [error, setError] = React.useState<string>();
  const draftSeq = React.useRef(0);
  React.useEffect(() => {
    if (!open) return;
    setDraft(draftOf(channel));
    setReport(undefined);
    setError(undefined);
  }, [open, channel]);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  const savedKeys = channel?.upstream_keys ?? [];
  const keysChanged = draft.keys.length !== savedKeys.length
    || draft.keys.some((key, index) => !('id' in key) || key.id !== savedKeys[index]?.id || key.name !== savedKeys[index]?.name);

  const save = useMutation({
    mutationFn: async () => {
      if (!draft.name.trim()) throw new Error('请填写渠道名称');
      if (!channel && !draft.key.trim()) throw new Error('请填写上游 API 密钥');
      if (draft.keys.some((key) => !('id' in key) && !key.key.trim())) throw new Error('请填写每个新增的上游 API 密钥');
      const body = {
        name: draft.name.trim(),
        provider: draft.provider,
        base_url: draft.baseUrl.trim() || providerDefaultUrls[draft.provider],
        key: draft.key.trim() || undefined,
        upstream_keys: keysChanged
          ? draft.keys.map((key) => ('id' in key ? { id: key.id, name: key.name } : { key: key.key.trim(), name: key.name.trim() }))
          : undefined,
        enabled: draft.enabled,
        priority: draft.priority,
        weight: draft.weight,
        max_concurrency: draft.maxConcurrency,
        timeout_ms: draft.timeoutMs,
        connect_timeout_ms: draft.connectTimeoutMs,
      };
      const saved = channel ? await api.updateChannel(channel.id, body) : await api.createChannel(body);
      if (!channel) {
        try {
          await api.refreshChannelModels(saved.id);
        } catch (err) {
          toast.warning(`渠道已创建，但上游模型目录未能读取：${describeError(err)}`);
        }
      }
      return saved;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['channels'] });
      toast.success(channel ? '渠道已保存' : '渠道已创建');
      onClose();
    },
    onError: (err) => setError(describeError(err)),
  });

  const probe = useMutation({
    mutationFn: async () => {
      setReport(undefined);
      if (channel && !draft.key.trim()) {
        return (await api.testChannel({ channel_id: channel.id })) as ProbeReport;
      }
      if (!draft.key.trim()) throw new Error('请输入上游 API 密钥以测试修改后的配置');
      return (await api.testChannel({
        channel: {
          name: draft.name.trim() || 'Test Channel',
          provider: draft.provider,
          base_url: draft.baseUrl.trim() || providerDefaultUrls[draft.provider],
          key: draft.key.trim(),
          enabled: draft.enabled,
          priority: draft.priority,
          weight: draft.weight,
          max_concurrency: draft.maxConcurrency,
          timeout_ms: draft.timeoutMs,
          connect_timeout_ms: draft.connectTimeoutMs,
        },
      })) as ProbeReport;
    },
    onSuccess: setReport,
    onError: (err) => setError(describeError(err)),
  });

  const refreshModels = useMutation({
    mutationFn: () => api.refreshChannelModels(channel!.id),
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: ['channels'] });
      toast.success(`已刷新 ${catalogModels(saved.catalog).length} 个上游模型`);
    },
    onError: (err) => toast.error(describeError(err)),
  });

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      widthKey="channel-editor"
      width="medium"
      title={(
        <span className="inline-flex items-center gap-2">
          <LobeIcon iconId={PROVIDER_ICONS[draft.provider]} size={20} />
          {channel ? `编辑渠道：${channel.name}` : '新增渠道'}
        </span>
      )}
      footerStart={(
        <Button icon={<ThunderboltOutlined />} loading={probe.isPending} onClick={() => probe.mutate()}>
          测试连接
        </Button>
      )}
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => { setError(undefined); save.mutate(); }}>
            {channel ? '保存' : '创建渠道'}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-6">
        {error && <Notice tone="error" description={error} />}
        <section className="flex flex-col gap-4">
          <SectionHeading level="group" as="h3" title="连接" />
          <Field label="渠道名称" required>
            <Input value={draft.name} placeholder="例如 OpenAI 主账号" onChange={(event) => set('name', event.target.value)} />
          </Field>
          <Field label="上游协议">
            <Select<Provider>
              value={draft.provider}
              onChange={(provider: Provider) => set('provider', provider)}
              options={(Object.keys(providerLabels) as Provider[]).map((provider) => ({
                value: provider,
                label: (
                  <span className="inline-flex items-center gap-2">
                    <LobeIcon iconId={PROVIDER_ICONS[provider]} size={16} />
                    {providerLabels[provider]}
                  </span>
                ),
              }))}
            />
          </Field>
          <Field label="接入点 (Base URL)">
            <Input className="font-mono" value={draft.baseUrl} placeholder={providerDefaultUrls[draft.provider]} onChange={(event) => set('baseUrl', event.target.value)} />
          </Field>
          <Field label="上游 API 密钥" required={!channel} extra={channel?.has_key ? '已保存；留空沿用当前密钥' : undefined}>
            <PasswordInput
              value={draft.key}
              autoComplete="off"
              placeholder={channel?.has_key ? '••••••••' : 'sk-…'}
              revealLabel="显示密钥"
              hideLabel="隐藏密钥"
              onChange={(event) => set('key', event.target.value)}
            />
          </Field>
        </section>

        <section className="flex flex-col gap-3">
          <SectionHeading
            level="group"
            as="h3"
            title="附加上游密钥"
            count={draft.keys.length}
            description="同一账号下的多个密钥轮换使用，失败时互相切换。"
            extra={(
              <Button
                size="sm"
                variant="ghost"
                icon={<PlusOutlined />}
                onClick={() => set('keys', [...draft.keys, { key: '', name: '', draft: ++draftSeq.current }])}
              >
                添加密钥
              </Button>
            )}
          />
          {draft.keys.map((key, index) => (
            <div key={'id' in key ? key.id : `draft-${key.draft}`} className="flex items-center gap-2">
              <Input
                className="w-40"
                value={key.name}
                placeholder="名称"
                onChange={(event) => set('keys', draft.keys.map((item, i) => (i === index ? { ...item, name: event.target.value } : item)))}
              />
              {'id' in key ? (
                <span className="flex-1 truncate font-mono text-muted-foreground">已保存（{key.id.slice(-8)}）</span>
              ) : (
                <PasswordInput
                  className="flex-1"
                  value={key.key}
                  autoComplete="off"
                  placeholder="sk-…"
                  revealLabel="显示密钥"
                  hideLabel="隐藏密钥"
                  onChange={(event) => set('keys', draft.keys.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)))}
                />
              )}
              <Button size="sm" variant="ghost" icon={<DeleteOutlined />} aria-label="移除密钥" onClick={() => set('keys', draft.keys.filter((_, i) => i !== index))} />
            </div>
          ))}
        </section>

        <section className="flex flex-col gap-4">
          <SectionHeading level="group" as="h3" title="调度" />
          <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
            <Field label="优先级" extra="数字越大越先使用">
              <NumberInput value={draft.priority} min={0} onChange={(value) => set('priority', value ?? 0)} />
            </Field>
            <Field label="权重" extra="同优先级内按权重分流">
              <NumberInput value={draft.weight} min={1} onChange={(value) => set('weight', value ?? 1)} />
            </Field>
            <Field label="最大并发" extra="0 不限制">
              <NumberInput value={draft.maxConcurrency} min={0} onChange={(value) => set('maxConcurrency', value ?? 0)} />
            </Field>
            <Field label="请求超时">
              <NumberInput value={draft.timeoutMs} min={1000} step={1000} suffix="ms" onChange={(value) => set('timeoutMs', value ?? 600_000)} />
            </Field>
            <Field label="连接超时">
              <NumberInput value={draft.connectTimeoutMs} min={100} step={1000} suffix="ms" onChange={(value) => set('connectTimeoutMs', value ?? 10_000)} />
            </Field>
            <Field label="启用">
              <Switch checked={draft.enabled} onChange={(checked) => set('enabled', checked)} />
            </Field>
          </div>
        </section>

        {channel && (
          <section className="flex flex-col gap-3">
            <SectionHeading
              level="group"
              as="h3"
              title="上游模型目录"
              count={catalogModels(channel.catalog).length}
              extra={<Button size="sm" variant="ghost" loading={refreshModels.isPending} onClick={() => refreshModels.mutate()}>重新读取</Button>}
            />
            <div className="flex flex-wrap gap-1.5">
              {catalogModels(channel.catalog).slice(0, 60).map((model) => (
                <span key={model} className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-caption">{model}</span>
              ))}
            </div>
          </section>
        )}

        {report && (
          <section className="flex flex-col gap-3">
            <SectionHeading level="group" as="h3" title="测试结果" />
            <ProbeResults report={report} />
          </section>
        )}
      </div>
    </AppDrawer>
  );
}
