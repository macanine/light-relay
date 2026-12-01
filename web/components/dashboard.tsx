"use client";

import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  Coins,
  Cpu,
  KeyRound,
  Layers3,
  Plus,
  RotateCcw,
  Server,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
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
  Health,
  ModelRoute,
  RequestLog,
  Stats,
  TimeseriesResponse,
} from "../lib/types";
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
  useAction,
} from "./ui";

const shortPeriods = [
  { label: "1 分钟", value: 60 },
  { label: "5 分钟", value: 300 },
  { label: "10 分钟", value: 600 },
];

const longPeriods = [
  { label: "1 小时", value: 3600 },
  { label: "24 小时", value: 86400 },
  { label: "7 天", value: 604800 },
  { label: "30 天", value: 2592000 },
  { label: "全部", value: 0 },
];

export function Dashboard() {
  const router = useRouter();
  const api = useApi();
  const resetAction = useAction();
  const [range, setRange] = useState(() => ({ seconds: 86400, end: Math.floor(Date.now() / 1000) }));
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [chartTab, setChartTab] = useState<"traffic" | "tokens" | "latency">("traffic");

  const shortRange = range.seconds > 0 && range.seconds <= 600;
  const from = range.seconds ? range.end - range.seconds : undefined;
  const to = range.seconds ? range.end : undefined;
  const stats = useResource<Stats>(query("/stats", { from, to }), range.seconds);
  const timeseries = useResource<TimeseriesResponse>(query("/stats/timeseries", { from, to }), range.seconds);
  const health = useResource<Health>("/health");
  const logs = useResource<RequestLog[]>(query("/logs", { from, to, limit: 8 }), range.seconds);
  const channels = useResource<Channel[]>("/channels");
  const models = useResource<ModelRoute[]>("/models");
  const keys = useResource<AccessKey[]>("/keys");

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      if (range.seconds) {
        setRange((prev) => ({ ...prev, end: Math.floor(Date.now() / 1000) }));
      } else {
        stats.refresh();
        timeseries.refresh();
        logs.refresh();
      }
      health.refresh();
    }, shortRange ? 5_000 : 10_000);
    return () => clearInterval(id);
  }, [autoRefresh, range.seconds, shortRange, stats.refresh, timeseries.refresh, logs.refresh, health.refresh]);

  function refreshAll() {
    const end = Math.floor(Date.now() / 1000);
    if (!range.seconds || end === range.end) {
      stats.refresh();
      timeseries.refresh();
      logs.refresh();
    }
    setRange((prev) => ({ ...prev, end }));
    health.refresh();
    channels.refresh();
    models.refresh();
    keys.refresh();
  }

  const data = stats.data;
  const channelList = channels.data ?? [];
  const channelNames = new Map(channelList.map((c) => [c.id, c.name]));
  const keyNames = new Map((keys.data ?? []).map((k) => [k.id, k.name]));
  const runtimeChannels = health.data?.routing?.channels ?? {};

  const firstStep =
    !channels.data || !models.data || !keys.data
      ? undefined
      : !channels.data.some((c) => c.enabled)
        ? { title: "配置上游渠道", description: "添加或启用上游渠道后，可一键同步模型与测试连接。", href: "/channels" }
        : !models.data.some((r) => r.enabled && channels.data?.some((c) => c.enabled && c.id === r.channel_id))
          ? { title: "配置模型映射", description: "在渠道内批量勾选模型或配置映射，暴露公开模型名。", href: "/channels" }
          : !keys.data.some((k) => k.enabled)
            ? { title: "签发网关 API 密钥", description: "创建用于访问 /v1 接口的网关密钥。", href: "/keys" }
            : undefined;

  const totalRequests = data?.requests ?? 0;
  const inputTokens = data?.input_tokens ?? 0;
  const cachedTokens = data?.cached_tokens ?? 0;
  const cacheRate = inputTokens > 0 ? cachedTokens / inputTokens : null;
  const effectiveCost =
    data?.estimated_cost && data.estimated_cost > 0 ? data.estimated_cost : (data?.cost ?? 0);

  const channelTraffic = [...(data?.by_channel ?? [])].sort((a, b) => b.requests - a.requests);
  const modelTraffic = [...(data?.by_model ?? [])].sort((a, b) => b.requests - a.requests);
  const keyTraffic = [...(data?.by_key ?? [])].sort((a, b) => b.requests - a.requests);

  const totalConfiguredWeight = channelList
    .filter((c) => c.enabled)
    .reduce((acc, c) => acc + c.weight, 0);

  const bucketSecs = timeseries.data?.bucket_secs ?? 3600;
  const series = timeseries.data?.series ?? [];
  const visibleSeries = shortRange && from !== undefined && series.length > 0
    ? (() => {
        const byTime = new Map(series.map((point) => [point.ts, point]));
        const first = Math.floor(from / bucketSecs) * bucketSecs;
        const count = Math.floor((range.end - first) / bucketSecs) + 1;
        return Array.from({ length: count }, (_, index) => {
          const ts = first + index * bucketSecs;
          return byTime.get(ts) ?? {
            ts, success: 0, failed: 0, incomplete: 0, cancelled: 0,
            input_tokens: 0, output_tokens: 0, cached_tokens: 0, avg_ttft_ms: null, avg_elapsed_ms: null,
          };
        });
      })()
    : series;
  const chartData = visibleSeries.map((point) => ({
    ...point,
    label: formatShortTime(point.ts, bucketSecs),
    uncached_input: Math.max(0, point.input_tokens - point.cached_tokens),
  }));
  const granularity = bucketSecs >= 86400 ? "按天" : bucketSecs >= 3600 ? "按小时" : bucketSecs === 60 ? "按分钟" : `每 ${bucketSecs} 秒`;

  const anyLoading = stats.loading || timeseries.loading || health.loading || logs.loading;

  async function handleResetHealth(channelId: string, name: string) {
    await resetAction.run(async () => {
      await api(`/channels/${encodeURIComponent(channelId)}/reset`, { method: "POST" });
      toast.success(`已重置「${name}」的运行态健康指标`);
      health.refresh();
    });
  }

  const unhealthyCount = channelList.filter((ch) => {
    const rt = runtimeChannels[ch.id];
    if (!ch.enabled || !rt) return false;
    return rt.quarantined || rt.throttle_ms > 0 || rt.unreachable_ms > 0 || rt.models.some((m) => m.circuit === "open");
  }).length;

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            aria-label="短时统计范围"
            value={range.seconds}
            options={shortPeriods}
            onChange={(seconds) => setRange({ seconds, end: Math.floor(Date.now() / 1000) })}
          />
          <div className="w-32">
            <NativeSelect
              aria-label="更长统计时段"
              value={shortRange ? "" : String(range.seconds)}
              options={longPeriods.map(({ label, value }) => ({ label, value: String(value) }))}
              placeholder="更长时段"
              onChange={(seconds) => {
                if (seconds) setRange({ seconds: Number(seconds), end: Math.floor(Date.now() / 1000) });
              }}
            />
          </div>
        </div>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)] cursor-pointer select-none">
            <Switch checked={autoRefresh} onChange={setAutoRefresh} aria-label="自动刷新" />
            <span>{autoRefresh ? `每 ${shortRange ? 5 : 10} 秒刷新` : "已暂停"}</span>
          </label>
          <Refresh loading={anyLoading} onClick={refreshAll} />
        </div>
      </div>

      <ErrorBox>{stats.error || timeseries.error || health.error || channels.error || models.error || keys.error}</ErrorBox>

      {unhealthyCount > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-soft)] px-4 py-2.5 text-xs text-[var(--warning)]">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>当前有 <strong>{unhealthyCount}</strong> 个已启用渠道处于隔离、限流或部分熔断状态。</span>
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

      {/* 5 KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>总请求数</span>
            <Activity className="h-4 w-4 text-[var(--primary)]" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-[var(--text)]">
            {formatNumber(data?.requests)}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)] tabular-nums">
            <span>重试 {formatNumber(data?.retries)}</span>
            <span>·</span>
            <span>切换 {formatNumber(data?.failover)}</span>
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>请求成功率</span>
            <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-[var(--text)]">
            {totalRequests ? percentFormat.format((data?.success ?? 0) / totalRequests) : "–"}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)] tabular-nums">
            <span className="text-[var(--danger)]">失败 {formatNumber(data?.failed)}</span>
            <span>·</span>
            <span>亲和 {totalRequests ? percentFormat.format((data?.affinity ?? 0) / totalRequests) : "–"}</span>
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>平均首 Token (TTFT)</span>
            <Clock3 className="h-4 w-4 text-[var(--warning)]" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-[var(--text)]">
            {formatMs(data?.avg_ttft_ms)}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)] tabular-nums">
            <span>P95 TTFT {formatMs(data?.p95_ttft_ms)}</span>
            <span>·</span>
            <span>总耗时 {formatMs(data?.avg_elapsed_ms)}</span>
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Token 吞吐</span>
            <Layers3 className="h-4 w-4 text-[var(--primary)]" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-[var(--text)]">
            {formatCompact(data?.total_tokens)}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)] tabular-nums">
            <span>缓存命中 {cacheRate !== null ? percentFormat.format(cacheRate) : "–"}</span>
            <span>·</span>
            <span>推理 {formatCompact(data?.reasoning_tokens)}</span>
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>估算费用</span>
            <Coins className="h-4 w-4 text-[var(--success)]" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-[var(--text)]">
            {formatCost(effectiveCost)}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>前缀命中 {formatNumber(data?.prefix_hits)}</span>
            <PanelLink href="/settings">单价</PanelLink>
          </div>
        </Card>
      </div>

      {/* Time-Series Analytics Chart Panel */}
      <Panel
        title="流量与性能趋势"
        detail={timeseries.data ? `聚合粒度 ${granularity}` : undefined}
        action={
          <Segmented
            aria-label="趋势图维度"
            value={chartTab}
            onChange={(v) => setChartTab(v as typeof chartTab)}
            options={[
              { label: "请求趋势", value: "traffic" },
              { label: "Token 构成", value: "tokens" },
              { label: "延迟走势", value: "latency" },
            ]}
          />
        }
        padded
      >
        {timeseries.loading && !timeseries.data ? (
          <Loading />
        ) : chartData.length === 0 ? (
          <Empty title="当前时间范围暂无时序数据" description="发起请求后将自动生成请求量、Token 与延迟趋势图表。" />
        ) : (
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              {chartTab === "traffic" ? (
                <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} width={40} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "var(--surface)",
                      borderColor: "var(--border)",
                      borderRadius: 10,
                      fontSize: 12,
                      color: "var(--text)",
                    }}
                  />
                  <Bar dataKey="success" name="成功" stackId="req" fill="#10b981" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="incomplete" name="未完成" stackId="req" fill="#f59e0b" />
                  <Bar dataKey="failed" name="失败" stackId="req" fill="#f43f5e" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="cancelled" name="已取消" stackId="req" fill="var(--text-muted)" />
                </BarChart>
              ) : chartTab === "tokens" ? (
                <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--text-muted)" }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tickFormatter={(v) => formatCompact(Number(v))}
                  />
                  <Tooltip
                    formatter={(value) => formatNumber(Number(value))}
                    contentStyle={{
                      backgroundColor: "var(--surface)",
                      borderColor: "var(--border)",
                      borderRadius: 10,
                      fontSize: 12,
                      color: "var(--text)",
                    }}
                  />
                  <Area type="monotone" dataKey="cached_tokens" name="缓存命中" stackId="tok" stroke="#10b981" fill="#10b981" fillOpacity={0.28} />
                  <Area type="monotone" dataKey="uncached_input" name="未缓存输入" stackId="tok" stroke="#6366f1" fill="#6366f1" fillOpacity={0.24} />
                  <Area type="monotone" dataKey="output_tokens" name="输出 Token" stackId="tok" stroke="#f59e0b" fill="#f59e0b" fillOpacity={0.24} />
                </AreaChart>
              ) : (
                <LineChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--text-muted)" }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tickFormatter={(v) => `${Math.round(Number(v))}ms`}
                  />
                  <Tooltip
                    formatter={(value) => formatMs(Number(value))}
                    contentStyle={{
                      backgroundColor: "var(--surface)",
                      borderColor: "var(--border)",
                      borderRadius: 10,
                      fontSize: 12,
                      color: "var(--text)",
                    }}
                  />
                  <Line type="monotone" dataKey="avg_ttft_ms" name="平均首字延迟" stroke="var(--primary)" strokeWidth={2} dot={shortRange} connectNulls={!shortRange} />
                  <Line type="monotone" dataKey="avg_elapsed_ms" name="平均总耗时" stroke="var(--warning)" strokeWidth={2} dot={shortRange} connectNulls={!shortRange} />
                </LineChart>
              )}
            </ResponsiveContainer>
          </div>
        )}
      </Panel>

      {/* Live Channel Pool Monitor */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Server className="h-4 w-4 text-[var(--primary)]" />
            <span>实时渠道池监控</span>
          </span>
        }
        detail={`配置版本 v${health.data?.version ?? "–"} · 前缀索引 ${formatNumber(health.data?.routing?.prefixes ?? 0)} 条`}
        action={<PanelLink href="/channels">管理渠道</PanelLink>}
        padded
      >
        {channels.loading && !channels.data ? (
          <Loading />
        ) : channelList.length === 0 ? (
          <Empty title="尚未配置渠道" action={<PanelLink href="/channels">添加第一个渠道</PanelLink>} />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {channelList.map((ch) => {
              const rt = runtimeChannels[ch.id];
              const inFlight = rt?.in_flight ?? 0;
              const maxConc = rt?.max_concurrency ?? ch.max_concurrency;
              const avgEwma =
                rt && rt.models.length > 0
                  ? rt.models.reduce((s, m) => s + m.success_ewma, 0) / rt.models.length
                  : null;
              const avgLat =
                rt && rt.models.some((m) => m.latency_ms > 0)
                  ? rt.models.filter((m) => m.latency_ms > 0).reduce((s, m) => s + m.latency_ms, 0) /
                    rt.models.filter((m) => m.latency_ms > 0).length
                  : null;
              const isAlert =
                rt &&
                (rt.quarantined ||
                  rt.throttle_ms > 0 ||
                  rt.unreachable_ms > 0 ||
                  rt.models.some((m) => m.circuit !== "closed"));
              const traffic = channelTraffic.find((t) => t.channel_id === ch.id);
              const actualShare = totalRequests > 0 && traffic ? traffic.requests / totalRequests : 0;
              const configShare =
                ch.enabled && totalConfiguredWeight > 0 ? ch.weight / totalConfiguredWeight : 0;

              return (
                <div
                  key={ch.id}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/30 p-3.5 space-y-2.5"
                >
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
                    <div className="flex items-center gap-1.5 shrink-0">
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

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums">
                      <span>实时并发槽位</span>
                      <span className="font-medium text-[var(--text)]">
                        {inFlight} / {maxConc}
                      </span>
                    </div>
                    <ProgressBar
                      value={inFlight}
                      max={maxConc}
                      tone={inFlight >= maxConc ? "bad" : inFlight > maxConc * 0.75 ? "warn" : "primary"}
                    />
                  </div>

                  <div className="grid grid-cols-3 gap-2 pt-1 border-t border-[var(--border)]/70 text-[11px] tabular-nums">
                    <div>
                      <div className="text-[var(--text-muted)]">健康度</div>
                      <div className="font-medium text-[var(--text)]">
                        {avgEwma !== null ? percentFormat.format(avgEwma) : "–"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)]">均值延迟</div>
                      <div className="font-medium text-[var(--text)]">{formatMs(avgLat)}</div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)]">流量 / 权重比</div>
                      <div className="font-medium text-[var(--text)]">
                        {percentFormat.format(actualShare)} / {percentFormat.format(configShare)}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      {/* Distribution & Top Rankings */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel title="渠道流量分布" action={<PanelLink href="/channels">渠道</PanelLink>} padded>
          {!data && stats.loading ? (
            <Loading />
          ) : channelTraffic.length ? (
            <div className="space-y-3">
              {channelTraffic.slice(0, 6).map((entry) => {
                const name = entry.channel_id ? channelNames.get(entry.channel_id) ?? entry.channel_id : "无渠道";
                const share = totalRequests ? entry.requests / totalRequests : 0;
                const okRate = entry.requests ? entry.success / entry.requests : 0;
                return (
                  <div key={entry.channel_id ?? "unassigned"} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[var(--text)] truncate">{name}</span>
                      <span className="text-[var(--text-muted)] tabular-nums shrink-0">
                        {formatNumber(entry.requests)} ({percentFormat.format(share)}) · 成功 {percentFormat.format(okRate)}
                      </span>
                    </div>
                    <ProgressBar value={share * 100} tone={okRate < 0.8 ? "warn" : "primary"} />
                  </div>
                );
              })}
            </div>
          ) : (
            <Empty title="暂无渠道流量" />
          )}
        </Panel>

        <Panel
          title={
            <span className="inline-flex items-center gap-1.5">
              <Cpu className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>模型活动排行</span>
            </span>
          }
          action={<PanelLink href="/models">模型</PanelLink>}
        >
          {modelTraffic.length === 0 ? (
            <Empty title="暂无模型流量" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                  <tr>
                    <th className="px-3.5 py-2 text-left font-medium">公开模型</th>
                    <th className="px-3 py-2 text-right font-medium">请求</th>
                    <th className="px-3 py-2 text-right font-medium">Token</th>
                    <th className="px-3 py-2 text-right font-medium">TTFT</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {modelTraffic.slice(0, 6).map((entry) => (
                    <tr key={entry.model ?? "unassigned"} className="hover:bg-[var(--surface-hover)]">
                      <td className="px-3.5 py-2 font-medium text-[var(--text)] truncate max-w-[140px]">
                        {entry.model ?? "无模型"}
                      </td>
                      <td className="px-3.5 py-2 text-right tabular-nums">{formatNumber(entry.requests)}</td>
                      <td className="px-3.5 py-2 text-right tabular-nums text-[var(--text-muted)]">
                        {formatCompact(entry.total_tokens)}
                      </td>
                      <td className="px-3.5 py-2 text-right tabular-nums text-[var(--text-muted)]">
                        {formatMs(entry.avg_ttft_ms)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title={
            <span className="inline-flex items-center gap-1.5">
              <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>API 密钥消耗</span>
            </span>
          }
          action={<PanelLink href="/keys">密钥</PanelLink>}
        >
          {keyTraffic.length === 0 ? (
            <Empty title="暂无密钥调用" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                  <tr>
                    <th className="px-3.5 py-2 text-left font-medium">密钥</th>
                    <th className="px-3.5 py-2 text-right font-medium">请求</th>
                    <th className="px-3 py-2 text-right font-medium">Token</th>
                    <th className="px-3 py-2 text-right font-medium">缓存</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {keyTraffic.slice(0, 6).map((entry) => (
                    <tr key={entry.key_id ?? "unknown"} className="hover:bg-[var(--surface-hover)]">
                      <td className="px-3.5 py-2 font-medium text-[var(--text)] truncate max-w-[140px]">
                        {entry.key_id ? keyNames.get(entry.key_id) ?? entry.key_id : "–"}
                      </td>
                      <td className="px-3.5 py-2 text-right tabular-nums">{formatNumber(entry.requests)}</td>
                      <td className="px-3.5 py-2 text-right tabular-nums text-[var(--text-muted)]">
                        {formatCompact(entry.total_tokens)}
                      </td>
                      <td className="px-3.5 py-2 text-right tabular-nums text-[var(--success)]">
                        {formatCompact(entry.cached_tokens)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      {/* Recent Requests */}
      <Panel
        title={
          <span className="inline-flex items-center gap-1.5">
            <Zap className="h-3.5 w-3.5 text-[var(--primary)]" />
            <span>最近请求</span>
          </span>
        }
        action={<PanelLink href="/logs">全部日志</PanelLink>}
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
                  <th className="px-4 py-2.5 text-left font-medium">渠道</th>
                  <th className="px-4 py-2.5 text-left font-medium">结果</th>
                  <th className="px-4 py-2.5 text-right font-medium">TTFT / 总耗时</th>
                  <th className="px-4 py-2.5 text-right font-medium">Token</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {(logs.data ?? []).map((log) => (
                  <tr key={log.request_id} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-2.5 whitespace-nowrap text-[var(--text-muted)]">{formatDate(log.at)}</td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-[var(--text)]">{log.model ?? "–"}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{apiLabels[log.api] ?? log.api}</div>
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                      {log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "–"}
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
                      {formatNumber(log.usage?.total_tokens)}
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
    </div>
  );
}
