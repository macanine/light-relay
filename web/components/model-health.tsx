"use client";

import { Activity, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, useApi } from "../lib/api";
import { apiLabels, formatDate, formatMs } from "../lib/types";
import type { Api, Channel, Health, ModelProbeSample, ModelRoute } from "../lib/types";
import { ModelName } from "./model-mark";
import { Badge, Button, Drawer, Empty, ErrorBox, Field, Input, Loading, NativeSelect, Panel, ProgressBar } from "./ui";

type ProbeRow = {
  route: ModelRoute;
  channel: Channel;
  keyId: string;
  keyName: string;
  api: Api;
  upstream: string | undefined;
  concrete?: string;
  id: string;
};

type History = {
  byTarget: Map<string, ModelProbeSample[]>;
  byAccountApi: Map<string, Map<string, ModelProbeSample>>;
};
const histories = new WeakMap<ModelProbeSample[], History>();
const noHistory: History = { byTarget: new Map(), byAccountApi: new Map() };

function probeId(channel: string, key: string, model: string, api: Api) {
  return JSON.stringify([channel, key, model, api]);
}

function indexHistory(health: Health | undefined): History {
  const samples = health?.probes;
  if (!samples) return noHistory;
  const cached = histories.get(samples);
  if (cached) return cached;
  const history: History = { byTarget: new Map(), byAccountApi: new Map() };
  for (const sample of samples) {
    const id = probeId(sample.channel_id, sample.upstream_key_id, sample.model, sample.api);
    const bucket = history.byTarget.get(id);
    if (bucket) bucket.push(sample);
    else history.byTarget.set(id, [sample]);
    const accountApi = JSON.stringify([sample.channel_id, sample.upstream_key_id, sample.api]);
    const models = history.byAccountApi.get(accountApi);
    if (models) models.set(sample.model, sample);
    else history.byAccountApi.set(accountApi, new Map([[sample.model, sample]]));
  }
  histories.set(samples, history);
  return history;
}

function probeRows(routes: ModelRoute[], channels: Map<string, Channel>, concreteModels: Record<string, string> = {}) {
  const rows = new Map<string, ProbeRow>();
  for (const route of routes) {
    const channel = channels.get(route.channel_id);
    if (!route.enabled || !channel?.enabled || !(route.weight ?? channel.weight)) continue;
    const dynamic = route.model.endsWith("*") && route.upstream_model.endsWith("*");
    const publicPrefix = route.model.slice(0, -1);
    const concrete = dynamic ? (concreteModels[route.model] ?? "").trim() : undefined;
    const upstream = !dynamic ? route.upstream_model :
      concrete?.startsWith(publicPrefix) && concrete.length > publicPrefix.length && !concrete.includes("*")
        ? route.upstream_model.slice(0, -1) + concrete.slice(publicPrefix.length)
        : undefined;
    const keys = [{ id: channel.id, name: "主密钥" }, ...(channel.upstream_keys ?? [])];
    for (const api of route.apis) {
      for (const key of keys) {
        const id = probeId(channel.id, key.id, upstream ?? route.id, api);
        if (!rows.has(id)) {
          rows.set(id, { route, channel, keyId: key.id, keyName: key.name || key.id.slice(-8), api, upstream, concrete, id });
        }
      }
    }
  }
  return [...rows.values()];
}

function wildcardSample(row: ProbeRow, history: History) {
  const upstreamPrefix = row.route.upstream_model.slice(0, -1);
  const samples = history.byAccountApi.get(JSON.stringify([row.channel.id, row.keyId, row.api]));
  let latest: ModelProbeSample | undefined;
  for (const sample of samples?.values() ?? []) {
    if (sample.model.startsWith(upstreamPrefix) && sample.model.length > upstreamPrefix.length &&
        (!latest || latest.at <= sample.at)) latest = sample;
  }
  return latest;
}

function summarize(rows: ProbeRow[], history: History) {
  let available = 0, failed = 0;
  let latest: ModelProbeSample | undefined;
  for (const row of rows) {
    const sample = row.upstream ? history.byTarget.get(row.id)?.at(-1) : wildcardSample(row, history);
    if (!sample) continue;
    if (sample.ok) available++;
    else failed++;
    if (!latest || sample.at >= latest.at) latest = sample;
  }
  const pending = rows.length - available - failed;
  const label = !rows.length ? "未启用" : failed === rows.length ? "异常" : failed ? "部分异常" :
    !available ? "未检测" : pending ? "部分已测" : "正常";
  const tone = !rows.length ? "neutral" : failed === rows.length ? "bad" : failed ? "warn" :
    available && !pending ? "good" : "neutral";
  return { available, failed, pending, latest, label, tone } as const;
}

export function RouteProbeSummary({ routes, channels, health }: {
  routes: ModelRoute[];
  channels: Map<string, Channel>;
  health: Health | undefined;
}) {
  const result = summarize(probeRows(routes, channels), indexHistory(health));
  return <Badge tone={result.tone}>{result.label}</Badge>;
}

export function ChannelProbeSummary({ channel, routes, health }: {
  channel: Channel;
  routes: ModelRoute[];
  health: Health | undefined;
}) {
  if (!channel.enabled) return null;
  const rows = probeRows(routes, new Map([[channel.id, channel]]));
  if (!rows.length) return <span className="text-xs text-[var(--text-muted)]">无启用的模型路由</span>;
  const result = summarize(rows, indexHistory(health));
  return <Badge tone={result.tone}>模型{result.label}</Badge>;
}

function probeFailure(sample: ModelProbeSample) {
  switch (sample.status) {
    case 401: return "上游拒绝了这把密钥，请检查密钥是否有效。";
    case 403: return "上游拒绝访问，请检查该密钥的模型权限。";
    case 404: return "上游未找到该接口或模型，请核对模型映射和协议。";
    case 429: return "上游限流，请稍后复测或检查该密钥的配额。";
    default: return sample.error || "上游未完成推理。";
  }
}

function ProbeTrail({ samples }: { samples: ModelProbeSample[] }) {
  if (!samples.length) return null;
  const title = samples.map((sample) => `${formatDate(sample.at)} ${sample.ok ? "通过" : "失败"} ${formatMs(sample.elapsed_ms)}`).join("\n");
  return (
    <div className="flex shrink-0 items-center gap-1" role="img" aria-label={title} title={title}>
      {Array.from({ length: 8 }, (_, index) => {
        const sample = samples[index - (8 - samples.length)];
        return <span key={index} className={`h-3.5 w-1.5 rounded-sm ${!sample ? "bg-[var(--border)]" : sample.ok ? "bg-[var(--success)]" : "bg-[var(--danger)]"}`} />;
      })}
    </div>
  );
}

export function ProbeDrawer({ title, routes, channels, health, onRefresh, onClose }: {
  title: string;
  routes: ModelRoute[];
  channels: Channel[];
  health: Health | undefined;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const api = useApi();
  const controller = useRef<AbortController | null>(null);
  const [search, setSearch] = useState("");
  const [concreteModels, setConcreteModels] = useState<Record<string, string>>(() => {
    const history = indexHistory(health);
    const channelMap = new Map(channels.map((channel) => [channel.id, channel]));
    const latest = new Map<string, { name: string; at: number }>();
    for (const row of probeRows(routes, channelMap)) {
      if (row.upstream) continue;
      const sample = wildcardSample(row, history);
      if (sample && (latest.get(row.route.model)?.at ?? 0) <= sample.at) {
        const suffix = sample.model.slice(row.route.upstream_model.length - 1);
        latest.set(row.route.model, { name: row.route.model.slice(0, -1) + suffix, at: sample.at });
      }
    }
    return Object.fromEntries([...latest].map(([pattern, result]) => [pattern, result.name]));
  });
  const [local, setLocal] = useState<Record<string, ModelProbeSample>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ total: number; done: number; failed: number }>();
  useEffect(() => () => controller.current?.abort(), []);

  const channelMap = useMemo(() => new Map(channels.map((channel) => [channel.id, channel])), [channels]);
  const rows = useMemo(() => probeRows(routes, channelMap, concreteModels), [routes, channelMap, concreteModels]);
  const fragments = search.toLowerCase().trim().split(/\s+/);
  const visible = rows.filter((row) => fragments.every((term) =>
    [row.route.model, row.upstream ?? row.route.upstream_model, row.channel.name, row.keyName, apiLabels[row.api]].some((item) => item.toLowerCase().includes(term))));
  const patterns = [...new Set(visible.filter(({ route }) => route.model.endsWith("*") && route.upstream_model.endsWith("*")).map(({ route }) => route.model))];
  const history = indexHistory(health);
  const busy = pending.size > 0;

  function recent(row: ProbeRow) {
    const saved = history.byTarget.get(row.id) ?? [];
    const result = local[row.id];
    const last = saved.at(-1);
    return result && (!last || last.at <= result.at) && !saved.some((sample) =>
      sample.at === result.at && sample.elapsed_ms === result.elapsed_ms && sample.source === result.source && sample.ok === result.ok)
      ? [...saved, result].slice(-8)
      : saved;
  }

  async function run(targets: ProbeRow[]) {
    if (controller.current) return;
    const jobs = targets.filter((row) => row.upstream);
    if (!jobs.length) return;
    const current = new AbortController();
    controller.current = current;
    setPending(new Set(jobs.map((job) => job.id)));
    setProgress({ total: jobs.length, done: 0, failed: 0 });
    const byChannel = new Map<string, ProbeRow[]>();
    for (const job of jobs) {
      const queue = byChannel.get(job.channel.id);
      if (queue) queue.push(job);
      else byChannel.set(job.channel.id, [job]);
    }
    const queues = byChannel.values();
    async function worker() {
      for (let queue = queues.next(); !queue.done; queue = queues.next()) {
        for (const row of queue.value) {
          if (current.signal.aborted) return;
          setRunning((ids) => new Set(ids).add(row.id));
          setErrors((prev) => ({ ...prev, [row.id]: "" }));
          let failed = false;
          try {
            const sample = await api<ModelProbeSample>("/health/probes", {
              method: "POST",
              body: { route_id: row.route.id, api: row.api, upstream_key_id: row.keyId, model: row.concrete },
              signal: current.signal,
            });
            failed = !sample.ok;
            if (!current.signal.aborted) setLocal((prev) => ({ ...prev, [row.id]: sample }));
          } catch (error) {
            failed = true;
            if (!current.signal.aborted) setErrors((prev) => ({ ...prev, [row.id]: errorMessage(error) }));
          }
          if (current.signal.aborted) return;
          setRunning((ids) => { const next = new Set(ids); next.delete(row.id); return next; });
          setPending((ids) => { const next = new Set(ids); next.delete(row.id); return next; });
          setProgress((prev) => prev && { ...prev, done: prev.done + 1, failed: prev.failed + Number(failed) });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, byChannel.size) }, () => worker()));
    controller.current = null;
    if (!current.signal.aborted) onRefresh();
  }

  function close() {
    controller.current?.abort();
    onRefresh();
    onClose();
  }

  return (
    <Drawer title={title} subtitle="按模型、协议和上游密钥发送真实推理请求" widthClass="max-w-3xl" onClose={close}>
      {rows.length === 0 ? <Empty title="没有可检测的模型路由" description="启用模型路由及所属渠道后可运行检测。" /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-48 flex-1">
              <Input aria-label="搜索检测项" placeholder="搜索模型、渠道、协议或密钥" icon={<Search className="h-4 w-4" />} value={search} onChange={(event) => setSearch(event.target.value)} />
            </div>
            <Button variant="primary" disabled={busy || !visible.some((row) => row.upstream)} icon={<Activity className="h-4 w-4" />} onClick={() => void run(visible)}>
              检测当前列表
            </Button>
          </div>
          {patterns.map((pattern) => (
            <Field key={pattern} label={`${pattern} 的公开模型名`} hint="通配路由需输入一个实际的公开模型名。">
              <Input disabled={busy} placeholder={pattern.replace(/\*$/, "具体模型")} value={concreteModels[pattern] ?? ""} onChange={(event) => setConcreteModels((prev) => ({ ...prev, [pattern]: event.target.value }))} />
            </Field>
          ))}
          {progress && (
            <div className="space-y-1" role="status">
              <p className="text-xs text-[var(--text-secondary)] tabular-nums">已检测 {progress.done} / {progress.total} · {progress.failed} 项失败</p>
              <ProgressBar value={progress.done} max={progress.total} />
            </div>
          )}
          {!visible.length ? <Empty title="没有匹配的检测项" /> : (
            <ul className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)]">
              {visible.map((row) => {
                const samples = recent(row);
                const latest = samples.at(-1);
                const runtime = health?.routing.channels[row.channel.id];
                const key = runtime?.upstream_keys?.[row.keyId] ?? (row.keyId === row.channel.id ? runtime : undefined);
                const model = key?.models.find((entry) => entry.model === row.upstream && entry.api === row.api);
                const blocked = key?.quarantined ? "Key 已隔离" : key && key.throttle_ms > 0 ? "Key 限流中" :
                  key && key.unreachable_ms > 0 ? "连接冷却中" : model?.circuit === "open" ? "模型熔断中" : undefined;
                const status = !row.upstream ? "需指定模型" : running.has(row.id) ? "检测中" : pending.has(row.id) ? "排队中" :
                  errors[row.id] ? "检测请求失败" : latest?.ok ? "通过" : latest ? "失败" : "未检测";
                return (
                  <li key={row.id} className="space-y-1.5 p-3 sm:px-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
                      <div className="w-full min-w-0 sm:w-auto sm:flex-1">
                        <div className="break-all text-sm font-medium text-[var(--text)]">{row.route.model}</div>
                        <div className="break-all text-xs text-[var(--text-muted)]">{row.channel.name} · {row.keyName} · {apiLabels[row.api]} · {row.upstream ?? row.route.upstream_model}</div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {blocked && <Badge tone="warn">{blocked}</Badge>}
                        <Badge tone={status === "通过" ? "good" : status.includes("失败") ? "bad" : "neutral"}>
                          {status}
                        </Badge>
                        {latest && <span className="text-xs tabular-nums text-[var(--text-secondary)]">{formatMs(latest.elapsed_ms)}</span>}
                        <ProbeTrail samples={samples} />
                        <Button variant="outline" size="sm" disabled={busy || !row.upstream} aria-label={`检测 ${row.route.model} ${row.channel.name} ${row.keyName} ${apiLabels[row.api]}`} onClick={() => void run([row])}>检测</Button>
                      </div>
                    </div>
                    {latest && (
                      <p className="text-xs text-[var(--text-muted)]">
                        {latest.source === "manual" ? "手动" : "定时"} · {formatDate(latest.at)}{latest.status ? ` · HTTP ${latest.status}` : ""}
                      </p>
                    )}
                    <ErrorBox>{errors[row.id] || (latest && !latest.ok ? probeFailure(latest) : undefined)}</ErrorBox>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Drawer>
  );
}

export function ProbeOverview({ routes, channels, health, loading, onRefresh }: {
  routes: ModelRoute[];
  channels: Channel[];
  health: Health | undefined;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [selected, setSelected] = useState<string | undefined>();
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState(false);
  const channelMap = new Map(channels.map((channel) => [channel.id, channel]));
  const history = indexHistory(health);
  const groups = new Map<string, ModelRoute[]>();
  for (const route of routes) {
    const group = groups.get(route.model);
    if (group) group.push(route);
    else groups.set(route.model, [route]);
  }
  const overview = [...groups].map(([name, routes]) => ({ name, ...summarize(probeRows(routes, channelMap), history) }))
    .sort((a, b) => Number(b.failed > 0) - Number(a.failed > 0) || a.name.localeCompare(b.name));
  const visible = overview.filter((row) => filter === "all" || (filter === "failed" ? row.failed > 0 : row.pending > 0 && row.failed === 0));
  return (
    <>
      <Panel title={<span className="inline-flex items-center gap-2"><Activity className="h-4 w-4 text-[var(--primary)]" />模型可用性</span>}
        detail="最近 24 小时 · 真实推理探测"
        action={<Button variant="outline" size="sm" disabled={!overview.some((row) => row.available + row.failed + row.pending > 0)} onClick={() => setSelected("")}>检测模型</Button>}>
        {loading && !health ? <Loading /> : !overview.length ? <Empty title="尚未配置模型路由" /> : (
          <div className="divide-y divide-[var(--border)]">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
              <div className="flex flex-wrap gap-2 text-xs text-[var(--text-muted)]">
                <span>{overview.filter((row) => row.label === "正常").length} 正常</span>
                <span>{overview.filter((row) => row.failed > 0).length} 有异常</span>
                <span>{overview.filter((row) => row.pending > 0 && row.failed === 0).length} 待检测</span>
              </div>
              <div className="w-32">
                <NativeSelect aria-label="筛选模型健康状态" value={filter} onChange={(value) => { setFilter(value); setExpanded(false); }} options={[
                  { value: "all", label: "全部状态" }, { value: "failed", label: "有异常" }, { value: "pending", label: "待检测" },
                ]} />
              </div>
            </div>
            {visible.length === 0 ? <Empty title="没有匹配的模型" /> : (
              <ul className="divide-y divide-[var(--border)]">
                {(expanded ? visible : visible.slice(0, 8)).map((row) => (
                  <li key={row.name}>
                    <button type="button" onClick={() => setSelected(row.name)} className="flex min-h-12 w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-left hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--primary)]">
                      <span className="min-w-32 flex-1"><ModelName model={row.name} className="text-sm font-medium text-[var(--text)]" /></span>
                      {row.name.endsWith("*") && <span className="text-xs text-[var(--text-muted)]">通配样本</span>}
                      <Badge tone={row.tone}>{row.label}</Badge>
                      <span className="w-20 text-right text-xs tabular-nums text-[var(--text-secondary)]" title="最近一次探测耗时">{formatMs(row.latest?.elapsed_ms)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {visible.length > 8 && <div className="px-4 py-2"><Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>{expanded ? "收起列表" : `查看全部 ${visible.length} 个模型`}</Button></div>}
          </div>
        )}
      </Panel>
      {selected !== undefined && <ProbeDrawer title={selected ? `模型检测 · ${selected}` : "模型检测"} routes={selected ? groups.get(selected) ?? [] : routes} channels={channels} health={health} onRefresh={onRefresh} onClose={() => setSelected(undefined)} />}
    </>
  );
}
