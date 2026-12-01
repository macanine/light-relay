"use client";

import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Clock3,
  Coins,
  Database,
  Eye,
  EyeOff,
  Gauge,
  LayoutGrid,
  Layers3,
  Plus,
  RotateCcw,
  Server,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";
import { useApi, useResource } from "../lib/api";
import {
  dashboardColumns,
  defaultLayout,
  loadLayout,
  moveWidget,
  saveLayout,
  updateWidget,
  widgetLabel,
} from "../lib/dashboard-layout";
import type { LayoutItem, WidgetId, WidgetSpan } from "../lib/dashboard-layout";
import {
  apiLabels,
  formatCompact,
  formatCost,
  formatDate,
  formatMs,
  formatNumber,
  formatShortTime,
  percentFormat,
  providerLabels,
  query,
} from "../lib/types";
import type {
  AccessKey,
  Channel,
  DailyUsage,
  Health,
  Metrics,
  ModelRoute,
  RequestLog,
  Stats,
  TimeseriesPoint,
  TimeseriesResponse,
} from "../lib/types";
import {
  ActivityStrip,
  Delta,
  KpiTile,
  ModelTrend,
  RollingNumber,
  TokenHeatmap,
  UsageShare,
  rankSeries,
  tooltipStyle,
} from "./dashboard-widgets";
import type { ShareRow } from "./dashboard-widgets";
import { ChannelProbeSummary, ProbeDrawer, ProbeOverview } from "./model-health";
import {
  Badge,
  Button,
  Card,
  ChannelHealthBadge,
  Empty,
  ErrorBox,
  Loading,
  NativeSelect,
  Outcome,
  Panel,
  PanelLink,
  ProgressBar,
  Refresh,
  Segmented,
  Switch,
  cn,
  useAction,
} from "./ui";

type RangeChoice =
  | { kind: "rolling"; seconds: number }
  | { kind: "calendar"; preset: "today" | "week" | "month" }
  | { kind: "all" };

const rangeOptions: { value: string; label: string; choice: RangeChoice }[] = [
  { value: "r300", label: "最近 5 分钟", choice: { kind: "rolling", seconds: 300 } },
  { value: "r3600", label: "最近 1 小时", choice: { kind: "rolling", seconds: 3600 } },
  { value: "r86400", label: "最近 24 小时", choice: { kind: "rolling", seconds: 86400 } },
  { value: "today", label: "今天", choice: { kind: "calendar", preset: "today" } },
  { value: "week", label: "本周", choice: { kind: "calendar", preset: "week" } },
  { value: "month", label: "本月", choice: { kind: "calendar", preset: "month" } },
  { value: "r604800", label: "最近 7 天", choice: { kind: "rolling", seconds: 604800 } },
  { value: "r2592000", label: "最近 30 天", choice: { kind: "rolling", seconds: 2592000 } },
  { value: "all", label: "全部", choice: { kind: "all" } },
];

/** Window bounds in Unix seconds; calendar presets start at local midnight / Monday / the 1st. */
function windowFor(choice: RangeChoice, now: number): { from?: number; to?: number } {
  if (choice.kind === "all") return {};
  if (choice.kind === "rolling") return { from: now - choice.seconds, to: now };
  const start = new Date(now * 1000);
  start.setHours(0, 0, 0, 0);
  if (choice.preset === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (choice.preset === "month") start.setDate(1);
  return { from: Math.floor(start.getTime() / 1000), to: now };
}

const spanClasses: Record<WidgetSpan, string> = {
  1: "sm:col-span-1 lg:col-span-1",
  2: "sm:col-span-2 lg:col-span-2",
  3: "sm:col-span-2 lg:col-span-3",
  4: "sm:col-span-2 lg:col-span-4",
};
const spanOptions = [
  { value: "1", label: "1/4 宽" },
  { value: "2", label: "1/2 宽" },
  { value: "3", label: "3/4 宽" },
  { value: "4", label: "整行" },
];

function costOf(metrics: Metrics | undefined): number {
  if (!metrics) return 0;
  return metrics.estimated_cost && metrics.estimated_cost > 0 ? metrics.estimated_cost : (metrics.cost ?? 0);
}

function cacheRateOf(metrics: Metrics | undefined): number | null {
  const input = metrics?.input_tokens ?? 0;
  return input > 0 ? (metrics?.cached_tokens ?? 0) / input : null;
}

const emptyPoint = (ts: number): TimeseriesPoint => ({
  ts, requests: 0, success: 0, failed: 0, incomplete: 0, cancelled: 0, failover: 0, retries: 0,
  input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
  total_tokens: 0, cost: 0, estimated_cost: 0, avg_ttft_ms: null, avg_elapsed_ms: null,
});

export function Dashboard() {
  const router = useRouter();
  const api = useApi();
  const resetAction = useAction();
  const [rangeKey, setRangeKey] = useState("r86400");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [keyId, setKeyId] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [chartTab, setChartTab] = useState<"traffic" | "tokens" | "latency">("traffic");
  const [shareLens, setShareLens] = useState<"models" | "keys">("models");
  const [probeChannelId, setProbeChannelId] = useState<string>();
  const [layout, setLayout] = useState<LayoutItem[]>(defaultLayout);
  const [editing, setEditing] = useState(false);

  // Layout lives in this browser only; read it after mount so server and client markup agree.
  useEffect(() => setLayout(loadLayout()), []);
  function changeLayout(next: LayoutItem[]) {
    setLayout(next);
    saveLayout(next);
  }

  const choice = rangeOptions.find((option) => option.value === rangeKey)?.choice ?? rangeOptions[2].choice;
  const { from, to } = windowFor(choice, now);
  const span = from !== undefined && to !== undefined ? to - from : undefined;
  const scope = `${rangeKey}:${keyId}`;
  const key = keyId || undefined;
  const stats = useResource<Stats>(query("/stats", { from, to, key_id: key }), scope);
  const previous = useResource<Stats>(
    span ? query("/stats", { from: from! - span, to: from, key_id: key }) : null,
    scope,
  );
  const recent = useResource<Stats>(query("/stats", { from: now - 300, to: now, key_id: key }), keyId);
  const timeseries = useResource<TimeseriesResponse>(query("/stats/timeseries", { from, to, key_id: key }), scope);
  const tzOffset = -new Date().getTimezoneOffset();
  const daily = useResource<DailyUsage>(query("/stats/daily", { days: 371, tz_offset: tzOffset, key_id: key }), keyId);
  const health = useResource<Health>("/health?probes=1");
  const logs = useResource<RequestLog[]>(query("/logs", { from, to, key_id: key, limit: 8 }), scope);
  const channels = useResource<Channel[]>("/channels");
  const models = useResource<ModelRoute[]>("/models");
  const keys = useResource<AccessKey[]>("/keys");

  const refreshMs = span !== undefined && span <= 600 ? 5_000 : 10_000;
  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      // Moving the window end re-queries every window-bound resource.
      setNow(Math.floor(Date.now() / 1000));
      health.refresh();
    }, refreshMs);
    return () => clearInterval(id);
  }, [autoRefresh, refreshMs, health.refresh]);

  function refreshAll() {
    setNow(Math.floor(Date.now() / 1000));
    for (const resource of [stats, previous, recent, timeseries, daily, logs, health, channels, models, keys]) {
      resource.refresh();
    }
  }

  async function handleResetHealth(channelId: string, name: string) {
    await resetAction.run(async () => {
      await api(`/channels/${encodeURIComponent(channelId)}/reset`, { method: "POST" });
      toast.success(`已重置「${name}」的运行态健康指标`);
      health.refresh();
    });
  }

  const data = stats.data;
  const before = previous.data;
  const channelList = channels.data ?? [];
  const channelNames = new Map(channelList.map((c) => [c.id, c.name]));
  const keyNames = new Map((keys.data ?? []).map((k) => [k.id, k.name]));
  keyNames.set("playground", "Playground");
  const runtimeChannels = health.data?.routing?.channels ?? {};
  const routesByChannel = useMemo(() => {
    const map = new Map<string, ModelRoute[]>();
    for (const route of models.data ?? []) {
      const routes = map.get(route.channel_id);
      if (routes) routes.push(route);
      else map.set(route.channel_id, [route]);
    }
    return map;
  }, [models.data]);
  const probeChannel = channelList.find((channel) => channel.id === probeChannelId);

  const firstStep =
    !channels.data || !models.data || !keys.data
      ? undefined
      : !channels.data.some((c) => c.enabled)
        ? { title: "配置上游渠道", description: "添加或启用上游渠道后，可一键同步模型与测试连接。", href: "/channels?new=1" }
        : !models.data.some((r) => r.enabled && channels.data?.some((c) => c.enabled && c.id === r.channel_id))
          ? { title: "配置模型映射", description: "在渠道内批量勾选模型或配置映射，暴露公开模型名。", href: "/channels" }
          : !keys.data.some((k) => k.enabled)
            ? { title: "签发网关 API 密钥", description: "创建用于访问 /v1 接口的网关密钥。", href: "/keys?new=1" }
            : undefined;

  const totalRequests = data?.requests ?? 0;
  const successRate = totalRequests ? (data?.success ?? 0) / totalRequests : null;
  const previousSuccessRate = before?.requests ? before.success / before.requests : null;
  const pricedShare =
    data && (data.priced ?? 0) + (data.unpriced ?? 0) > 0
      ? { priced: data.priced ?? 0, total: (data.priced ?? 0) + (data.unpriced ?? 0) }
      : undefined;
  const unhealthyChannels = channelList.filter((ch) => {
    const rt = runtimeChannels[ch.id];
    if (!ch.enabled || !rt) return false;
    return rt.quarantined || rt.throttle_ms > 0 || rt.unreachable_ms > 0 || rt.models.some((m) => m.circuit === "open");
  });
  const enabledChannels = channelList.filter((ch) => ch.enabled);

  const bucketSecs = timeseries.data?.bucket_secs ?? 3600;
  const series = timeseries.data?.series ?? [];
  // Fill empty buckets across the window so the time axis is stable and gaps read as zero.
  const firstBucket = from === undefined ? 0 : Math.floor(from / bucketSecs) * bucketSecs;
  const bucketCount = from === undefined || to === undefined ? 0 : Math.floor((to - firstBucket) / bucketSecs) + 1;
  const points: TimeseriesPoint[] = useMemo(() => {
    if (from === undefined || !series.length || bucketCount > 500) return series;
    const byTime = new Map(series.map((point) => [point.ts, point]));
    return Array.from({ length: bucketCount }, (_, index) => {
      const ts = firstBucket + index * bucketSecs;
      return byTime.get(ts) ?? emptyPoint(ts);
    });
  }, [series, from, bucketCount, firstBucket, bucketSecs]);
  const chartData = points.map((point) => ({
    ...point,
    label: formatShortTime(point.ts, bucketSecs),
    uncached_input: Math.max(0, point.input_tokens - point.cached_tokens - (point.cache_write_tokens ?? 0)),
  }));
  const modelSeries = useMemo(() => rankSeries(points), [points]);
  const granularity = bucketSecs >= 86400 ? "按天" : bucketSecs >= 3600 ? "按小时" : bucketSecs === 60 ? "按分钟" : `每 ${bucketSecs} 秒`;

  const shareRows = useMemo(() => {
    const models: ShareRow[] = (data?.by_model ?? []).map((row) => ({
      name: row.model ?? "未知模型",
      tokens: row.total_tokens ?? 0,
      requests: row.requests,
      cost: costOf(row),
    }));
    const keyRows: ShareRow[] = (data?.by_key ?? []).map((row) => ({
      name: row.key_id ? keyNames.get(row.key_id) ?? row.key_id : "未知密钥",
      tokens: row.total_tokens ?? 0,
      requests: row.requests,
      cost: costOf(row),
    }));
    return { models, keys: keyRows };
    // keyNames is rebuilt each render from keys.data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, keys.data]);

  const anyLoading = stats.loading || timeseries.loading || health.loading || logs.loading;
  const recentMinutes = 5;

  const widgets: Record<WidgetId, () => ReactNode> = {
    requests: () => (
      <KpiTile
        label="请求数"
        icon={<Activity className="h-4 w-4 text-[var(--primary)]" />}
        value={<RollingNumber value={data?.requests} format={(v) => formatNumber(Math.round(v))} />}
        delta={<Delta current={data?.requests} previous={span ? before?.requests : undefined} />}
        footer={
          <>
            <span>重试 {formatNumber(data?.retries)}</span>
            <span>切换 {formatNumber(data?.failover)}</span>
          </>
        }
      />
    ),
    success: () => (
      <KpiTile
        label="成功率"
        icon={<CheckCircle2 className="h-4 w-4 text-[var(--success)]" />}
        value={successRate === null ? "–" : percentFormat.format(successRate)}
        delta={<Delta current={successRate} previous={span ? previousSuccessRate : undefined} points />}
        footer={
          <>
            <span className="text-[var(--danger)]">失败 {formatNumber(data?.failed)}</span>
            <span>亲和 {totalRequests ? percentFormat.format((data?.affinity ?? 0) / totalRequests) : "–"}</span>
          </>
        }
      />
    ),
    tokens: () => (
      <KpiTile
        label="Token 用量"
        icon={<Layers3 className="h-4 w-4 text-[var(--primary)]" />}
        value={<RollingNumber value={data?.total_tokens ?? 0} format={formatCompact} />}
        delta={<Delta current={data?.total_tokens} previous={span ? before?.total_tokens : undefined} />}
        footer={
          <>
            <span>输入 {formatCompact(data?.input_tokens)}</span>
            <span>输出 {formatCompact(data?.output_tokens)}</span>
            <span>推理 {formatCompact(data?.reasoning_tokens)}</span>
            <span>缓存读 {formatCompact(data?.cached_tokens)}</span>
          </>
        }
      />
    ),
    cost: () => (
      <KpiTile
        label="费用"
        icon={<Coins className="h-4 w-4 text-[var(--success)]" />}
        value={<RollingNumber value={costOf(data)} format={formatCost} />}
        delta={<Delta current={costOf(data)} previous={span ? costOf(before) : undefined} invert />}
        footer={
          <>
            <span>{totalRequests ? `每请求 ${formatCost(costOf(data) / totalRequests)}` : "每请求 –"}</span>
            {pricedShare && pricedShare.priced < pricedShare.total ? (
              <Link href="/settings" className="text-[var(--warning)] hover:underline" title="部分请求的模型没有单价，费用未计入">
                已定价 {formatNumber(pricedShare.priced)}/{formatNumber(pricedShare.total)}
              </Link>
            ) : (
              <PanelLink href="/settings">单价</PanelLink>
            )}
          </>
        }
      />
    ),
    rpm: () => (
      <KpiTile
        label={`实时 RPM · 最近 ${recentMinutes} 分钟`}
        icon={<Gauge className="h-4 w-4 text-[var(--primary)]" />}
        value={<RollingNumber value={(recent.data?.requests ?? 0) / recentMinutes} format={(v) => v.toFixed(1)} />}
        footer={
          <>
            <span>TPM {formatCompact((recent.data?.total_tokens ?? 0) / recentMinutes)}</span>
            <span>失败 {formatNumber(recent.data?.failed ?? 0)}</span>
          </>
        }
      />
    ),
    cache: () => (
      <KpiTile
        label="缓存命中率"
        icon={<Database className="h-4 w-4 text-[var(--success)]" />}
        value={cacheRateOf(data) === null ? "–" : percentFormat.format(cacheRateOf(data)!)}
        delta={<Delta current={cacheRateOf(data)} previous={span ? cacheRateOf(before) : undefined} points />}
        footer={
          <>
            <span title="缓存读取 Token / 输入 Token">缓存读 / 输入</span>
            <span>前缀命中 {formatNumber(data?.prefix_hits)}</span>
          </>
        }
      />
    ),
    latency: () => (
      <KpiTile
        label="平均首 Token 延迟"
        icon={<Clock3 className="h-4 w-4 text-[var(--warning)]" />}
        value={formatMs(data?.avg_ttft_ms)}
        delta={<Delta current={data?.avg_ttft_ms} previous={span ? before?.avg_ttft_ms : undefined} invert />}
        footer={
          <>
            <span>P95 {formatMs(data?.p95_ttft_ms)}</span>
            <span>总耗时 {formatMs(data?.avg_elapsed_ms)}</span>
          </>
        }
      />
    ),
    channels_health: () => (
      <KpiTile
        label="渠道健康"
        icon={<Server className="h-4 w-4 text-[var(--primary)]" />}
        value={
          enabledChannels.length ? `${enabledChannels.length - unhealthyChannels.length} / ${enabledChannels.length}` : "–"
        }
        delta={
          unhealthyChannels.length ? (
            <span className="inline-flex items-center gap-1 text-[var(--warning)]">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              {unhealthyChannels.length} 个异常
            </span>
          ) : enabledChannels.length ? (
            <span className="text-[var(--success)]">全部正常</span>
          ) : undefined
        }
        footer={<PanelLink href="/channels">管理渠道</PanelLink>}
      />
    ),
    model_trend: () => (
      <Panel title="模型 Token 趋势" detail={`按模型堆叠 · ${granularity}`} padded className="h-full">
        {timeseries.loading && !timeseries.data ? (
          <Loading />
        ) : (
          <ModelTrend points={points} bucketSecs={bucketSecs} series={modelSeries} />
        )}
      </Panel>
    ),
    model_share: () => (
      <Panel title="用量占比" detail="当前时段" padded className="h-full">
        {stats.loading && !data ? <Loading /> : <UsageShare rows={shareRows} lens={shareLens} onLens={setShareLens} />}
      </Panel>
    ),
    traffic: () => (
      <Panel
        title="流量与性能趋势"
        detail={timeseries.data ? `聚合粒度 ${granularity}` : undefined}
        action={
          <Segmented
            aria-label="趋势图维度"
            value={chartTab}
            onChange={setChartTab}
            options={[
              { label: "请求趋势", value: "traffic" },
              { label: "Token 构成", value: "tokens" },
              { label: "延迟走势", value: "latency" },
            ]}
          />
        }
        padded
        className="h-full"
      >
        {timeseries.loading && !timeseries.data ? (
          <Loading />
        ) : chartData.length === 0 ? (
          <Empty title="当前时间范围暂无时序数据" description="发起请求后将自动生成请求量、Token 与延迟趋势图表。" />
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              {chartTab === "traffic" ? (
                <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} minTickGap={24} />
                  <YAxis tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} width={40} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="success" name="成功" stackId="req" fill="#10b981" />
                  <Bar dataKey="incomplete" name="未完成" stackId="req" fill="#f59e0b" />
                  <Bar dataKey="failed" name="失败" stackId="req" fill="#f43f5e" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="cancelled" name="已取消" stackId="req" fill="var(--text-muted)" />
                </BarChart>
              ) : chartTab === "tokens" ? (
                <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} minTickGap={24} />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--text-muted)" }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tickFormatter={(v) => formatCompact(Number(v))}
                  />
                  <Tooltip formatter={(value) => formatNumber(Number(value))} contentStyle={tooltipStyle} />
                  <Area type="monotone" dataKey="cached_tokens" name="缓存命中" stackId="tok" stroke="var(--series-3)" fill="var(--series-3)" fillOpacity={0.28} />
                  <Area type="monotone" dataKey="uncached_input" name="未缓存输入" stackId="tok" stroke="var(--series-1)" fill="var(--series-1)" fillOpacity={0.24} />
                  <Area type="monotone" dataKey="output_tokens" name="输出 Token" stackId="tok" stroke="var(--series-2)" fill="var(--series-2)" fillOpacity={0.24} />
                </AreaChart>
              ) : (
                <LineChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} minTickGap={24} />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--text-muted)" }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tickFormatter={(v) => `${Math.round(Number(v))}ms`}
                  />
                  <Tooltip formatter={(value) => formatMs(Number(value))} contentStyle={tooltipStyle} />
                  <Line type="monotone" dataKey="avg_ttft_ms" name="平均首字延迟" stroke="var(--series-1)" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="avg_elapsed_ms" name="平均总耗时" stroke="var(--series-2)" strokeWidth={2} dot={false} connectNulls />
                </LineChart>
              )}
            </ResponsiveContainer>
          </div>
        )}
      </Panel>
    ),
    heatmap: () => (
      <Panel title="Token 活动热力图" detail="最近一年 · 按天" padded className="h-full">
        {daily.loading && !daily.data ? (
          <Loading />
        ) : (
          <TokenHeatmap
            days={daily.data?.data ?? []}
            onSelect={(day) => router.push(query("/logs", { from: day, to: day + 86399, key_id: key }))}
          />
        )}
      </Panel>
    ),
    probes: () => (
      <ProbeOverview
        routes={models.data ?? []}
        channels={channelList}
        health={health.data}
        loading={health.loading || models.loading || channels.loading}
        onRefresh={health.refresh}
      />
    ),
    channels: () => (
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Server className="h-4 w-4 text-[var(--primary)]" />
            <span>渠道池监控</span>
          </span>
        }
        detail={`配置版本 v${health.data?.version ?? "–"} · 前缀索引 ${formatNumber(health.data?.routing?.prefixes ?? 0)} 条`}
        action={<PanelLink href="/channels">管理渠道</PanelLink>}
        padded
        className="h-full"
      >
        {channels.loading && !channels.data ? (
          <Loading />
        ) : channelList.length === 0 ? (
          <Empty title="尚未配置渠道" action={<PanelLink href="/channels?new=1">添加第一个渠道</PanelLink>} />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {channelList.map((ch) => {
              const rt = runtimeChannels[ch.id];
              const inFlight = rt?.in_flight ?? 0;
              const maxConc = rt?.max_concurrency ?? ch.max_concurrency;
              const isAlert =
                rt && (rt.quarantined || rt.throttle_ms > 0 || rt.unreachable_ms > 0 || rt.models.some((m) => m.circuit !== "closed"));
              const traffic = data?.by_channel.find((t) => t.channel_id === ch.id);
              const share = totalRequests > 0 && traffic ? traffic.requests / totalRequests : 0;
              const okRate = traffic?.requests ? traffic.success / traffic.requests : null;
              return (
                <div key={ch.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/30 p-3.5 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <strong className="text-sm font-semibold text-[var(--text)] truncate">{ch.name}</strong>
                        <Badge>{providerLabels[ch.provider]}</Badge>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate">
                        优先级 {ch.priority} · 权重 {ch.weight}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      <ChannelHealthBadge enabled={ch.enabled} runtime={rt} />
                      {isAlert && (
                        <Button
                          variant="ghost"
                          size="xs"
                          title="重置渠道隔离/熔断状态"
                          loading={resetAction.busy}
                          onClick={() => void handleResetHealth(ch.id, ch.name)}
                          icon={<RotateCcw className="h-3 w-3" />}
                          className="h-6 px-1.5"
                        />
                      )}
                    </div>
                  </div>
                  <ActivityStrip points={points.map((point) => ({ ts: point.ts, value: point.by_channel?.[ch.id] }))} bucketSecs={bucketSecs} />
                  <div className="grid grid-cols-3 gap-2 text-[11px] tabular-nums">
                    <div>
                      <div className="text-[var(--text-muted)]">流量占比</div>
                      <div className="font-medium text-[var(--text)]">{percentFormat.format(share)}</div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)]">成功率</div>
                      <div className="font-medium text-[var(--text)]">{okRate === null ? "–" : percentFormat.format(okRate)}</div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)]">并发</div>
                      <div className="font-medium text-[var(--text)]">
                        {inFlight} / {maxConc}
                      </div>
                    </div>
                  </div>
                  <ProgressBar value={inFlight} max={maxConc} tone={inFlight >= maxConc ? "bad" : inFlight > maxConc * 0.75 ? "warn" : "primary"} />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <ChannelProbeSummary channel={ch} routes={routesByChannel.get(ch.id) ?? []} health={health.data} />
                    {ch.enabled && (routesByChannel.get(ch.id) ?? []).some((route) => route.enabled) && (
                      <Button variant="outline" size="xs" aria-label={`检测渠道 ${ch.name}`} onClick={() => setProbeChannelId(ch.id)}>
                        测活
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>
    ),
    recent: () => (
      <Panel
        title={
          <span className="inline-flex items-center gap-1.5">
            <Zap className="h-3.5 w-3.5 text-[var(--primary)]" />
            <span>最近请求</span>
          </span>
        }
        action={<PanelLink href={query("/logs", { key_id: key })}>全部日志</PanelLink>}
        className="h-full"
      >
        <ErrorBox className="m-4">{logs.error}</ErrorBox>
        {logs.loading && !logs.data ? (
          <Loading />
        ) : (logs.data ?? []).length === 0 ? (
          <Empty title="暂无请求记录" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">时间</th>
                  <th className="px-4 py-2.5 text-left font-medium">模型 / 接口</th>
                  <th className="px-4 py-2.5 text-left font-medium">渠道 / 密钥</th>
                  <th className="px-4 py-2.5 text-left font-medium">结果</th>
                  <th className="px-4 py-2.5 text-right font-medium">TTFT / 总耗时</th>
                  <th className="px-4 py-2.5 text-right font-medium">Token / 费用</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {(logs.data ?? []).map((log) => (
                  <tr key={log.request_id} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-2.5 whitespace-nowrap text-[var(--text-muted)]">{formatDate(log.at)}</td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-[var(--text)]">{log.model ?? "–"}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {log.origin === "anthropic" ? "Anthropic Messages" : apiLabels[log.api] ?? log.api}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                      <div>{log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "–"}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <Outcome value={log.outcome} />
                        {log.failover && <Badge tone="warn">Failover</Badge>}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-[var(--text-secondary)]">
                      {formatMs(log.ttft_ms)} / {formatMs(log.elapsed_ms)}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-[var(--text-muted)]">
                      <div>{formatNumber(log.usage?.total_tokens)}</div>
                      {typeof log.cost_usd === "number" && <div className="text-[11px]">{formatCost(log.cost_usd)}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Link
                        href={query("/logs", { request_id: log.request_id })}
                        className="inline-flex items-center gap-1 text-[var(--primary)] hover:underline font-medium"
                      >
                        详情
                        <ArrowRight className="h-3 w-3" />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    ),
  };

  const visible = layout.filter((item) => !item.hidden);
  const hidden = layout.filter((item) => item.hidden);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-36">
            <NativeSelect
              aria-label="统计时段"
              value={rangeKey}
              options={rangeOptions.map(({ value, label }) => ({ value, label }))}
              onChange={(value) => {
                setRangeKey(value);
                setNow(Math.floor(Date.now() / 1000));
              }}
            />
          </div>
          <div className="w-40">
            <NativeSelect
              aria-label="按密钥筛选"
              value={keyId}
              placeholder="全部密钥"
              options={[
                ...(keys.data ?? []).map((k) => ({ value: k.id, label: k.name })),
                { value: "playground", label: "Playground" },
              ]}
              onChange={setKeyId}
            />
          </div>
          {span !== undefined && <span className="text-[11px] text-[var(--text-muted)]">环比对比上一个等长时段</span>}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)] cursor-pointer select-none">
            <Switch checked={autoRefresh} onChange={setAutoRefresh} aria-label="自动刷新" />
            <span>{autoRefresh ? `每 ${refreshMs / 1000} 秒刷新` : "已暂停"}</span>
          </label>
          <Button
            variant={editing ? "primary" : "outline"}
            icon={<LayoutGrid className="h-3.5 w-3.5" />}
            onClick={() => {
              if (editing) toast.success("看板布局已保存在此浏览器");
              setEditing(!editing);
            }}
          >
            {editing ? "完成" : "自定义布局"}
          </Button>
          <Refresh loading={anyLoading} onClick={refreshAll} />
        </div>
      </div>

      {editing && (
        <Card className="flex flex-wrap items-center gap-2 border-dashed p-3 text-xs">
          <span className="text-[var(--text-secondary)]">用箭头调整顺序、选择宽度或隐藏组件。</span>
          {hidden.length > 0 && <span className="text-[var(--text-muted)]">已隐藏：</span>}
          {hidden.map((item) => (
            <Button
              key={item.id}
              variant="outline"
              size="xs"
              icon={<Eye className="h-3 w-3" />}
              onClick={() => changeLayout(updateWidget(layout, item.id, { hidden: false }))}
            >
              {widgetLabel(item.id)}
            </Button>
          ))}
          <Button variant="ghost" size="xs" icon={<RotateCcw className="h-3 w-3" />} className="ml-auto" onClick={() => changeLayout(defaultLayout())}>
            恢复默认
          </Button>
        </Card>
      )}

      <ErrorBox>{stats.error || timeseries.error || health.error || channels.error || models.error || keys.error}</ErrorBox>

      {unhealthyChannels.length > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-soft)] px-4 py-2.5 text-xs text-[var(--warning)]">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              当前有 <strong>{unhealthyChannels.length}</strong> 个已启用渠道处于隔离、限流或部分熔断状态。
            </span>
          </div>
          <PanelLink href="/channels" className="text-[var(--warning)]">
            前往处理
          </PanelLink>
        </div>
      )}

      {firstStep && (
        <Card className="border-[var(--primary-border)] bg-[var(--primary-soft)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text)]">{firstStep.title}</h2>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{firstStep.description}</p>
            </div>
            <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => router.push(firstStep.href)}>
              开始配置
            </Button>
          </div>
        </Card>
      )}

      {visible.length === 0 ? (
        <Empty title="所有组件都已隐藏" description="在上方的「已隐藏」列表中恢复组件。" />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {visible.map((item, index) => (
            <div key={item.id} className={cn("relative min-w-0", spanClasses[item.span], editing && "rounded-xl ring-2 ring-dashed ring-[var(--primary-border)]")}>
              {editing && (
                <div className="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1 shadow-sm">
                  <span className="px-1 text-[11px] font-medium text-[var(--text-secondary)]">{widgetLabel(item.id)}</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="前移"
                    disabled={index === 0}
                    icon={item.span === dashboardColumns ? <ArrowUp className="h-3 w-3" /> : <ArrowLeft className="h-3 w-3" />}
                    onClick={() => changeLayout(moveWidget(layout, item.id, -1))}
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="后移"
                    disabled={index === visible.length - 1}
                    icon={item.span === dashboardColumns ? <ArrowDown className="h-3 w-3" /> : <ArrowRight className="h-3 w-3" />}
                    onClick={() => changeLayout(moveWidget(layout, item.id, 1))}
                  />
                  <div className="w-24">
                    <NativeSelect
                      aria-label="宽度"
                      value={String(item.span)}
                      options={spanOptions}
                      onChange={(value) => changeLayout(updateWidget(layout, item.id, { span: Number(value) as WidgetSpan }))}
                    />
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="隐藏"
                    icon={<EyeOff className="h-3 w-3" />}
                    onClick={() => changeLayout(updateWidget(layout, item.id, { hidden: true }))}
                  />
                </div>
              )}
              {widgets[item.id]()}
            </div>
          ))}
        </div>
      )}

      {probeChannel && (
        <ProbeDrawer
          title={`渠道测活 · ${probeChannel.name}`}
          routes={routesByChannel.get(probeChannel.id) ?? []}
          channels={[probeChannel]}
          health={health.data}
          onRefresh={health.refresh}
          onClose={() => setProbeChannelId(undefined)}
        />
      )}
    </div>
  );
}
