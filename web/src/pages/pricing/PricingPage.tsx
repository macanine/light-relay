import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, describeError } from '../../api/client';
import { PageHeader } from '../../components/common/PageHeader';
import { Toolbar } from '../../components/common/Toolbar';
import { SearchInput } from '../../components/common/SearchInput';
import { StatusLabel, type StatusTone } from '../../components/common/StatusLabel';
import { MetaLine } from '../../components/common/MetaLine';
import { AppDrawer } from '../../components/common/AppDrawer';
import { SectionHeading } from '../../components/common/SectionHeading';
import { ConfirmAction } from '../../components/common/ConfirmAction';
import { Table, type ColumnsType } from '@/components/ui/table';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Select } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { PlusOutlined, RightOutlined, SyncOutlined } from '../../components/icons';
import { LoadFailure, Notice, useToast } from '../../components/feedback';
import { ModelMark } from '../../components/ModelMark';
import type { ModelPrice, PriceSuggestion } from '../../types/relay';

type Filter = 'all' | 'priced' | 'unpriced' | 'suggested';
type PriceState = 'exact' | 'pattern' | 'unpriced';

const STATE: Record<PriceState, { label: string; tone: StatusTone }> = {
  exact: { label: '手动定价', tone: 'success' },
  pattern: { label: '通配匹配', tone: 'success' },
  unpriced: { label: '未定价', tone: 'warn' },
};

/** The price a model is billed at, the way the gateway resolves it: exact name, then longest `prefix*`. */
function resolvePrice(prices: Record<string, ModelPrice>, model: string): { price: ModelPrice; key: string } | null {
  if (prices[model]) return { price: prices[model], key: model };
  let best: { price: ModelPrice; key: string } | null = null;
  for (const [pattern, price] of Object.entries(prices)) {
    if (!pattern.endsWith('*')) continue;
    const prefix = pattern.slice(0, -1);
    if (model.startsWith(prefix) && (!best || prefix.length > best.key.length - 1)) best = { price, key: pattern };
  }
  return best;
}

function usd(value: number | undefined): string {
  if (value === undefined) return '—';
  if (value === 0) return '$0';
  return value < 0.01 ? `$${value.toPrecision(2)}` : `$${value.toFixed(value < 1 ? 3 : 2)}`;
}

const EMPTY_PRICE: ModelPrice = { input_per_1m: 0, output_per_1m: 0, cached_per_1m: 0, cache_write_per_1m: 0 };

export const PricingPage: React.FC = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = React.useState<Filter>('all');
  const [search, setSearch] = React.useState('');
  const editingModel = searchParams.get('model');
  const setEditingModel = (model: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (model === null) next.delete('model');
    else next.set('model', model);
    setSearchParams(next, { replace: true });
  };

  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings });
  const routes = useQuery({ queryKey: ['models'], queryFn: api.getModels });
  const suggestions = useQuery({ queryKey: ['openrouter-prices'], queryFn: api.getOpenRouterPrices, staleTime: 10 * 60_000 });
  const since = React.useMemo(() => Math.floor(Date.now() / 1000) - 30 * 86_400, []);
  const usage = useQuery({ queryKey: ['price-usage', since], queryFn: () => api.getStats({ from: since }) });
  const prices = React.useMemo(() => settings.data?.model_prices ?? {}, [settings.data]);
  const suggestionFor = React.useMemo(
    () => new Map((suggestions.data?.suggestions ?? []).map((item) => [item.model, item])),
    [suggestions.data],
  );

  const rows = React.useMemo(() => {
    const usageBy = new Map((usage.data?.by_model ?? []).map((row) => [row.model ?? '', row]));
    const names = new Set<string>([
      ...(routes.data ?? []).map((route) => route.model).filter((model) => model !== '*'),
      ...Object.keys(prices),
      ...[...usageBy.keys()].filter(Boolean),
    ]);
    return [...names].sort().map((model) => {
      const resolved = resolvePrice(prices, model);
      const state: PriceState = !resolved ? 'unpriced' : resolved.key === model ? 'exact' : 'pattern';
      const stats = usageBy.get(model);
      return {
        model,
        resolved,
        state,
        suggestion: suggestionFor.get(model),
        cost: stats?.cost_usd,
        requests: stats?.requests ?? 0,
      };
    });
  }, [routes.data, prices, usage.data, suggestionFor]);

  const counts = {
    all: rows.length,
    priced: rows.filter((row) => row.state !== 'unpriced').length,
    unpriced: rows.filter((row) => row.state === 'unpriced').length,
    suggested: rows.filter((row) => row.state === 'unpriced' && row.suggestion?.price).length,
  };
  const needle = search.trim().toLowerCase();
  const visible = rows
    .filter((row) => filter === 'all'
      || (filter === 'priced' && row.state !== 'unpriced')
      || (filter === 'unpriced' && row.state === 'unpriced')
      || (filter === 'suggested' && row.state === 'unpriced' && row.suggestion?.price))
    .filter((row) => !needle || row.model.toLowerCase().includes(needle) || (row.suggestion?.matched ?? '').toLowerCase().includes(needle));

  const save = useMutation({
    mutationFn: (next: Record<string, ModelPrice>) => api.updateSettings({ model_prices: next }),
    onSuccess: (result) => {
      queryClient.setQueryData(['settings'], result);
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err) => toast.error(describeError(err)),
  });
  const applyAll = () => {
    const next = { ...prices };
    let added = 0;
    for (const row of rows) {
      if (row.state === 'unpriced' && row.suggestion?.price) {
        next[row.model] = row.suggestion.price;
        added += 1;
      }
    }
    save.mutate(next, { onSuccess: () => toast.success(`已为 ${added} 个模型采用 OpenRouter 价格`) });
  };

  type Row = (typeof rows)[number];
  const priceCell = (pick: keyof ModelPrice) => (_: unknown, row: Row) => (
    <span className={`font-mono ${row.resolved ? '' : 'text-muted-foreground'}`}>
      {row.resolved ? usd(row.resolved.price[pick]) : row.suggestion?.price ? usd(row.suggestion.price[pick]) : '—'}
    </span>
  );
  const columns: ColumnsType<Row> = [
    {
      key: 'model',
      title: '模型',
      render: (_, row) => (
        <span className="inline-flex min-w-0 items-center gap-3">
          <ModelMark model={row.model} size={18} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-mono">{row.model}</span>
            <span className="truncate text-caption text-muted-foreground">
              {row.state === 'pattern' ? `按 ${row.resolved!.key} 计价` : row.suggestion?.matched ?? '未匹配到 OpenRouter 模型'}
            </span>
          </span>
        </span>
      ),
    },
    { key: 'input', title: '输入', align: 'right', render: priceCell('input_per_1m') },
    { key: 'output', title: '输出', align: 'right', render: priceCell('output_per_1m') },
    { key: 'cached', title: '缓存读', align: 'right', render: priceCell('cached_per_1m') },
    { key: 'write', title: '缓存写', align: 'right', render: priceCell('cache_write_per_1m') },
    {
      key: 'state',
      title: '定价方式',
      render: (_, row) => row.state === 'unpriced' && row.suggestion?.price
        ? <StatusLabel tone="accent">有 OpenRouter 建议</StatusLabel>
        : <StatusLabel tone={STATE[row.state].tone}>{STATE[row.state].label}</StatusLabel>,
    },
    {
      key: 'usage',
      title: '近 30 天',
      align: 'right',
      render: (_, row) => (
        <span className="flex flex-col items-end">
          <span className="font-mono">{row.requests ? usd(row.cost ?? 0) : '—'}</span>
          {row.requests > 0 && <span className="text-caption text-muted-foreground">{row.requests.toLocaleString()} 次请求</span>}
        </span>
      ),
    },
    { key: 'open', title: '', width: 32, render: () => <RightOutlined className="text-muted-foreground" /> },
  ];

  return (
    <div className="terminal-page terminal-page-stack">
      <PageHeader
        title="模型定价"
        subtitle={(
          <MetaLine>
            <span key="n"><b>{counts.all}</b> 个模型</span>
            <span key="p"><StatusLabel tone="success">{counts.priced} 已定价</StatusLabel></span>
            {counts.unpriced > 0 && <span key="u"><StatusLabel tone="warn">{counts.unpriced} 未定价</StatusLabel></span>}
            {suggestions.data && <span key="o"><StatusLabel tone="success">OpenRouter 目录 {suggestions.data.catalog_size} 个模型</StatusLabel></span>}
          </MetaLine>
        )}
        actions={(
          <>
            {counts.suggested > 0 && (
              <ConfirmAction
                title={`为 ${counts.suggested} 个未定价模型采用 OpenRouter 价格？`}
                description="已手动定价的模型不受影响。"
                confirmLabel="采用"
                onConfirm={applyAll}
              >
                <Button icon={<SyncOutlined />} loading={save.isPending}>采用全部建议</Button>
              </ConfirmAction>
            )}
            <Button variant="primary" icon={<PlusOutlined />} onClick={() => setEditingModel('')}>添加价格</Button>
          </>
        )}
      />
      {settings.isError && <LoadFailure title="无法读取价格表" error={settings.error} onRetry={() => void settings.refetch()} />}
      <Toolbar variant="ruled" end={<span className="text-muted-foreground">$ / 1M tokens</span>}>
        <SearchInput className="max-w-md" label="搜索模型或 OpenRouter ID" value={search} onChange={setSearch} />
        <Select<Filter>
          className="w-40"
          value={filter}
          onChange={(next: Filter) => setFilter(next)}
          options={[
            { value: 'all', label: `全部 ${counts.all}` },
            { value: 'priced', label: `已定价 ${counts.priced}` },
            { value: 'unpriced', label: `未定价 ${counts.unpriced}` },
            { value: 'suggested', label: `有建议 ${counts.suggested}` },
          ]}
        />
      </Toolbar>
      <Table<Row>
        rowKey="model"
        columns={columns}
        dataSource={visible}
        loading={settings.isPending}
        pagination={false}
        locale={{ emptyText: '没有符合条件的模型' }}
        onRow={(row) => ({ onClick: () => setEditingModel(row.model), className: 'is-clickable' })}
      />
      <PriceDrawer
        model={editingModel}
        prices={prices}
        suggestion={editingModel ? suggestionFor.get(editingModel) : undefined}
        isSaving={save.isPending}
        onSave={(key, price, previousKey) => {
          const next = { ...prices };
          if (previousKey && previousKey !== key) delete next[previousKey];
          if (price) next[key] = price;
          else delete next[key];
          save.mutate(next, {
            onSuccess: () => {
              toast.success(price ? '价格已保存' : '价格已移除');
              setEditingModel(null);
            },
          });
        }}
        onClose={() => setEditingModel(null)}
      />
    </div>
  );
};

function PriceDrawer({
  model,
  prices,
  suggestion,
  isSaving,
  onSave,
  onClose,
}: {
  model: string | null;
  prices: Record<string, ModelPrice>;
  suggestion?: PriceSuggestion;
  isSaving: boolean;
  onSave: (key: string, price: ModelPrice | null, previousKey?: string) => void;
  onClose: () => void;
}) {
  const open = model !== null;
  const [key, setKey] = React.useState('');
  const [price, setPrice] = React.useState<ModelPrice>(EMPTY_PRICE);
  const [error, setError] = React.useState<string>();
  const existing = model ? prices[model] : undefined;
  React.useEffect(() => {
    if (!open) return;
    setKey(model ?? '');
    setPrice(existing ?? suggestion?.price ?? EMPTY_PRICE);
    setError(undefined);
  }, [open, model, existing, suggestion]);
  const field = (name: keyof ModelPrice, label: string) => (
    <Field label={label}>
      <NumberInput value={price[name]} min={0} step={0.01} prefix="$" onChange={(value) => setPrice((current) => ({ ...current, [name]: value ?? 0 }))} />
    </Field>
  );
  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      widthKey="price-editor"
      width="narrow"
      title={model ? `定价：${model}` : '添加价格'}
      footerStart={existing ? (
        <Button danger onClick={() => onSave(model!, null)}>移除价格</Button>
      ) : undefined}
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            loading={isSaving}
            onClick={() => {
              if (!key.trim()) {
                setError('请填写模型名或通配规则');
                return;
              }
              onSave(key.trim(), price, model || undefined);
            }}
          >
            保存
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-5">
        {error && <Notice tone="error" description={error} />}
        <Field label="模型" extra="以 * 结尾匹配前缀，例如 gpt-5*">
          <Input className="font-mono" value={key} placeholder="gpt-5.2" onChange={(event) => setKey(event.target.value)} />
        </Field>
        <SectionHeading level="group" as="h3" title="单价" description="美元 / 每百万 Token。价格在请求发生时锁定，修改不影响历史费用。" />
        <div className="grid grid-cols-2 gap-4">
          {field('input_per_1m', '输入')}
          {field('output_per_1m', '输出')}
          {field('cached_per_1m', '缓存读')}
          {field('cache_write_per_1m', '缓存写')}
        </div>
        {suggestion?.price && (
          <Notice
            tone="info"
            title={`OpenRouter：${suggestion.name ?? suggestion.matched}`}
            description={`输入 ${usd(suggestion.price.input_per_1m)}，输出 ${usd(suggestion.price.output_per_1m)}，缓存读 ${usd(suggestion.price.cached_per_1m)}`}
            action={<Button size="sm" onClick={() => setPrice(suggestion.price!)}>采用</Button>}
          />
        )}
      </div>
    </AppDrawer>
  );
}
