import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, describeError, setCsrfToken } from '../api/client';
import { PageHeader } from '../components/common/PageHeader';
import { SettingsGroup } from '../components/settings/SettingsGroup';
import { SettingRow } from '../components/common/SettingRow';
import { Switch } from '../components/common/Switch';
import { AppModal } from '../components/common/AppModal';
import { ConsoleAppearance } from '../components/settings/ConsoleAppearance';
import { NumberInput } from '@/components/ui/number-input';
import { Input, PasswordInput } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { DownloadOutlined, LockOutlined, BellOutlined } from '../components/icons';
import { LoadFailure, Notice, useToast } from '../components/feedback';
import type { Settings } from '../types/relay';

type GatewaySettings = Omit<Settings, 'model_prices'>;

const WEBHOOK_FORMATS: { value: Settings['alert_webhook_format']; label: string }[] = [
  { value: 'generic', label: '通用 JSON' },
  { value: 'slack', label: 'Slack' },
  { value: 'feishu', label: '飞书' },
  { value: 'dingtalk', label: '钉钉' },
  { value: 'wecom', label: '企业微信' },
];

function same(a: GatewaySettings, b: GatewaySettings): boolean {
  return (Object.keys(a) as (keyof GatewaySettings)[]).every((key) => a[key] === b[key]);
}

export const SettingsPage: React.FC = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings });
  const [draft, setDraft] = React.useState<GatewaySettings | null>(null);
  const [isPasswordOpen, setIsPasswordOpen] = React.useState(false);
  const saved = React.useMemo<GatewaySettings | null>(() => {
    if (!settings.data) return null;
    const { model_prices: _prices, ...rest } = settings.data;
    return rest;
  }, [settings.data]);
  React.useEffect(() => {
    if (saved && draft === null) setDraft(saved);
  }, [saved, draft]);
  const value = draft ?? saved;
  const isDirty = Boolean(draft && saved && !same(draft, saved));
  const set = <K extends keyof GatewaySettings>(key: K, next: GatewaySettings[K]) => setDraft((current) => (current ? { ...current, [key]: next } : current));

  const save = useMutation({
    mutationFn: () => api.updateSettings(draft!),
    onSuccess: (result) => {
      queryClient.setQueryData(['settings'], result);
      const { model_prices: _prices, ...rest } = result;
      setDraft(rest);
      toast.success('网关设置已保存');
    },
    onError: (err) => toast.error(describeError(err)),
  });
  const testAlert = useMutation({
    mutationFn: () => api.testAlert({ url: value?.alert_webhook_url ?? '', format: value?.alert_webhook_format ?? 'generic' }),
    onSuccess: () => toast.success('测试告警已发送'),
    onError: (err) => toast.error(describeError(err)),
  });

  const seconds = (key: keyof GatewaySettings, min = 1) => (
    <NumberInput
      className="w-40"
      value={(value?.[key] as number | undefined) ?? null}
      min={min}
      suffix="秒"
      disabled={!value}
      onChange={(next) => next !== null && set(key, next as never)}
    />
  );
  const toggle = (key: keyof GatewaySettings) => (
    <Switch checked={Boolean(value?.[key])} disabled={!value} onChange={(checked) => set(key, checked as never)} />
  );

  return (
    <div className="terminal-page omc-settings-page">
      <PageHeader
        title="网关设置"
        actions={(
          <>
            {isDirty && <Button onClick={() => setDraft(saved)}>放弃修改</Button>}
            <Button variant="primary" disabled={!isDirty} loading={save.isPending} onClick={() => save.mutate()}>保存设置</Button>
          </>
        )}
      />
      {settings.isError && <LoadFailure title="无法读取网关设置" error={settings.error} onRetry={() => void settings.refetch()} />}

      <SettingsGroup title="会话亲和">
        <SettingRow label="会话亲和" description="续写请求回到上次服务该会话的渠道与上游密钥。" control={toggle('affinity')} />
        <SettingRow label="会话保留时长" description="会话多久没有请求后解除绑定；0 跟随上游渠道的默认时长。" control={seconds('session_ttl_secs', 0)} />
        <SettingRow label="前缀匹配" description="长会话按提示词前缀复用渠道，提高上游缓存命中。" control={toggle('prefix')} />
        <SettingRow label="前缀保留时长" description="0 跟随上游渠道的默认时长。" control={seconds('prefix_ttl_secs', 0)} />
      </SettingsGroup>

      <SettingsGroup title="故障转移与熔断">
        <SettingRow label="故障转移" description="请求失败时换到其他候选渠道重试。已开始输出的流式响应不会切换。" control={toggle('failover')} />
        <SettingRow label="5xx 也转移" description="上游返回 5xx 时同样换渠道重试。" control={toggle('failover_on_5xx')} />
        <SettingRow
          label="最多尝试次数"
          control={<NumberInput className="w-40" value={value?.max_attempts ?? null} min={1} max={10} disabled={!value} onChange={(next) => next !== null && set('max_attempts', next)} />}
        />
        <SettingRow
          label="熔断失败次数"
          description="同一模型连续失败达到次数后熔断。"
          control={<NumberInput className="w-40" value={value?.breaker_failures ?? null} min={1} disabled={!value} onChange={(next) => next !== null && set('breaker_failures', next)} />}
        />
        <SettingRow label="熔断冷却" control={seconds('breaker_cooldown_secs')} />
        <SettingRow label="隔离冷却" description="上游拒绝凭据或账号异常时，渠道暂停的时长。" control={seconds('quarantine_cooldown_secs')} />
        <SettingRow label="健康探测间隔" description="后台探测熔断中的模型，恢复后自动放行。" control={seconds('probe_interval_secs', 10)} />
      </SettingsGroup>

      <SettingsGroup title="告警通知">
        <SettingRow
          label="Webhook 地址"
          description="渠道隔离、熔断与恢复时推送通知。"
          control={(
            <Input
              className="w-96 max-w-full font-mono"
              value={value?.alert_webhook_url ?? ''}
              placeholder="https://"
              disabled={!value}
              onChange={(event) => set('alert_webhook_url', event.target.value)}
            />
          )}
        />
        <SettingRow
          label="消息格式"
          control={(
            <Select<Settings['alert_webhook_format']>
              className="w-40"
              value={value?.alert_webhook_format ?? 'generic'}
              disabled={!value}
              onChange={(next: Settings['alert_webhook_format']) => set('alert_webhook_format', next)}
              options={WEBHOOK_FORMATS}
            />
          )}
        />
        <SettingRow
          label="发送测试告警"
          control={<Button icon={<BellOutlined />} disabled={!value?.alert_webhook_url} loading={testAlert.isPending} onClick={() => testAlert.mutate()}>发送</Button>}
        />
      </SettingsGroup>

      <SettingsGroup title="管理员">
        <SettingRow label="管理员密码" control={<Button icon={<LockOutlined />} onClick={() => setIsPasswordOpen(true)}>修改密码</Button>} />
        <SettingRow
          label="导出配置"
          description="渠道、模型路由、访问密钥与网关设置，不含任何密钥明文。"
          control={<Button icon={<DownloadOutlined />} href={api.exportConfigUrl()} download>导出 JSON</Button>}
        />
      </SettingsGroup>

      <ConsoleAppearance />

      <PasswordDialog open={isPasswordOpen} onClose={() => setIsPasswordOpen(false)} />
    </div>
  );
};

function PasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [current, setCurrent] = React.useState('');
  const [next, setNext] = React.useState('');
  const [confirm, setConfirm] = React.useState('');
  const [error, setError] = React.useState<string>();
  React.useEffect(() => {
    if (open) {
      setCurrent('');
      setNext('');
      setConfirm('');
      setError(undefined);
    }
  }, [open]);
  const change = useMutation({
    mutationFn: async () => {
      if (next.length < 8) throw new Error('新密码至少需要 8 个字符');
      if (next !== confirm) throw new Error('两次输入的新密码不一致');
      return api.changePassword(current, next);
    },
    onSuccess: (session) => {
      setCsrfToken(session.csrf);
      toast.success('密码已更新');
      onClose();
    },
    onError: (err) => setError(describeError(err)),
  });
  return (
    <AppModal
      open={open}
      title="修改管理员密码"
      onCancel={onClose}
      onOk={() => { setError(undefined); change.mutate(); }}
      okText="保存"
      confirmLoading={change.isPending}
    >
      <div className="flex flex-col gap-4">
        {error && <Notice tone="error" description={error} />}
        <Field label="当前密码"><PasswordInput value={current} autoComplete="current-password" revealLabel="显示" hideLabel="隐藏" onChange={(event) => setCurrent(event.target.value)} /></Field>
        <Field label="新密码"><PasswordInput value={next} autoComplete="new-password" revealLabel="显示" hideLabel="隐藏" onChange={(event) => setNext(event.target.value)} /></Field>
        <Field label="确认新密码"><PasswordInput value={confirm} autoComplete="new-password" revealLabel="显示" hideLabel="隐藏" onChange={(event) => setConfirm(event.target.value)} /></Field>
      </div>
    </AppModal>
  );
}
