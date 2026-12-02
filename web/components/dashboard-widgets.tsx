"use client";

import { ArrowDown, ArrowUp, Minus } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatCompact, formatCost, formatNumber, formatShortTime, percentFormat } from "../lib/types";
import type { BreakdownPoint } from "../lib/types";
import { ModelName } from "./model-mark";
import { Card, Empty, Segmented, cn } from "./ui";

/** Fixed categorical slots; anything past the sixth series folds into "其他". */
export const seriesColors = [
  "var(--series-1)",
  "var(--series-2)",
  "var(--series-3)",
  "var(--series-4)",
  "var(--series-5)",
  "var(--series-6)",
];
export const otherColor = "var(--series-other)";
export const otherLabel = "其他";
const maxSeries = seriesColors.length;

export const tooltipStyle = {
  backgroundColor: "var(--surface)",
  borderColor: "var(--border)",
  borderRadius: 10,
  fontSize: 12,
  color: "var(--text)",
};

/** Counts up to a new value instead of jumping, like a ticker. */
export function RollingNumber({ value, format }: { value: number | null | undefined; format: (value: number) => string }) {
  const [shown, setShown] = useState(value ?? 0);
  const from = useRef(value ?? 0);
  useEffect(() => {
    if (value == null || !Number.isFinite(value)) return;
    const start = from.current;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced || start === value) {
      from.current = value;
      setShown(value);
      return;
    }
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const progress = Math.min(1, (now - began) / 600);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = start + (value - start) * eased;
      from.current = current;
      setShown(current);
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <>{value == null || !Number.isFinite(value) ? "–" : format(shown)}</>;
}

/**
 * Change against the previous period of equal length. `invert` marks metrics where lower is better
 * (latency); `points` compares ratios in percentage points instead of relative change.
 */
export function Delta({
  current,
  previous,
  invert = false,
  points = false,
}: {
  current: number | null | undefined;
  previous: number | null | undefined;
  invert?: boolean;
  points?: boolean;
}) {
  if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) {
    return null;
  }
  if (!points && previous === 0) return null;
  const change = points ? (current - previous) * 100 : (current - previous) / previous;
  const flat = Math.abs(points ? change : change * 100) < 0.5;
  const better = invert ? change < 0 : change > 0;
  const Icon = flat ? Minus : change > 0 ? ArrowUp : ArrowDown;
  const text = points
    ? `${change > 0 ? "+" : ""}${change.toFixed(1)}pp`
    : percentFormat.format(Math.abs(change));
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 font-mono text-xs font-medium tabular-nums",
        flat ? "text-[var(--text-muted)]" : better ? "text-[var(--success)]" : "text-[var(--danger)]",
      )}
      title={points ? "与上一个等长时段相比（百分点）" : "与上一个等长时段相比"}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {flat ? "持平" : text}
      <span className="sr-only">（与上一时段相比）</span>
    </span>
  );
}

export type SparkPoint = { label: string; value: number | null };

/** Borderless area sparkline that fills the bottom of a stat card. */
export function Sparkline({
  data,
  color,
  format,
  className,
}: {
  data: SparkPoint[];
  color: string;
  format: (value: number) => string;
  className?: string;
}) {
  const gradient = `spark-${useId().replace(/:/g, "")}`;
  if (data.length < 2) {
    return <div className={cn("flex items-end", className)}><div className="h-px w-full bg-[var(--border)]" /></div>;
  }
  return (
    <div className={className}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.28} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <YAxis hide domain={[0, "auto"]} />
          <XAxis dataKey="label" hide />
          <Tooltip
            cursor={{ stroke: "var(--border-strong)", strokeDasharray: "3 3" }}
            contentStyle={tooltipStyle}
            labelStyle={{ color: "var(--text-muted)", marginBottom: 2 }}
            formatter={(value) => [format(Number(value)), null]}
            separator=""
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke={color}
            strokeWidth={1.75}
            fill={`url(#${gradient})`}
            connectNulls
            isAnimationActive={false}
            activeDot={{ r: 3, strokeWidth: 0, fill: color }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export type StatItem = { label: string; value: ReactNode; tone?: "good" | "bad" | "warn"; title?: string };

/**
 * Headline metric card: label (+ optional link), big monospace value with its period-over-period
 * change, a row of secondary figures, and a trend sparkline along the bottom edge.
 */
export function StatCard({
  label,
  value,
  delta,
  action,
  stats,
  spark,
  size = "compact",
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  delta?: ReactNode;
  action?: ReactNode;
  stats?: StatItem[];
  spark?: { data: SparkPoint[]; color: string; format: (value: number) => string };
  size?: "hero" | "compact";
  className?: string;
}) {
  const hero = size === "hero";
  return (
    <Card className={cn("flex h-full flex-col overflow-hidden", hero ? "min-h-[248px]" : "min-h-[200px]", className)}>
      <div className={cn("px-5", hero ? "pt-5" : "pt-4")}>
        <div className="flex items-center justify-between gap-2 text-[13px] text-[var(--text-muted)]">
          <span className="truncate">{label}</span>
          {action}
        </div>
        <div className={cn("flex flex-wrap items-baseline gap-x-2.5 gap-y-1", hero ? "mt-3" : "mt-2.5")}>
          <span
            className={cn(
              "font-mono font-medium tracking-tight tabular-nums text-[var(--text)]",
              hero ? "text-[34px] leading-none" : "text-[26px] leading-none",
            )}
          >
            {value}
          </span>
          {delta}
        </div>
        {stats && stats.length > 0 && (
          <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]", hero ? "mt-4" : "mt-3")}>
            {stats.map((item, index) => (
              <span key={index} className="inline-flex items-center gap-1.5 whitespace-nowrap" title={item.title}>
                {item.tone === "good" && index === 0 && <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--success)]" />}
                {item.label}
                <span
                  className={cn(
                    "font-mono tabular-nums",
                    item.tone === "bad" ? "text-[var(--danger)]" : item.tone === "warn" ? "text-[var(--warning)]" : "text-[var(--text)]",
                  )}
                >
                  {item.value}
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
      {spark ? (
        <Sparkline data={spark.data} color={spark.color} format={spark.format} className={cn("mt-auto w-full px-3 pb-3", hero ? "h-28 pt-4" : "h-20 pt-3")} />
      ) : (
        <div className="pb-5" />
      )}
    </Card>
  );
}

type Series = { name: string; color: string; total: number };

/** Ranks breakdown keys by total tokens and assigns colors; the long tail becomes "其他". */
export function rankSeries(points: { by_model?: Record<string, BreakdownPoint> }[]): Series[] {
  const totals = new Map<string, number>();
  for (const point of points) {
    for (const [name, value] of Object.entries(point.by_model ?? {})) {
      totals.set(name, (totals.get(name) ?? 0) + value.tokens);
    }
  }
  const ranked = [...totals.entries()].sort((left, right) => right[1] - left[1]);
  const head = ranked.slice(0, ranked.length > maxSeries ? maxSeries - 1 : maxSeries);
  const series: Series[] = head.map(([name, total], index) => ({ name: name || "未知模型", color: seriesColors[index], total }));
  const tail = ranked.slice(head.length);
  if (tail.length) series.push({ name: otherLabel, color: otherColor, total: tail.reduce((sum, [, total]) => sum + total, 0) });
  return series;
}

export function ModelTrend({
  points,
  bucketSecs,
  series,
}: {
  points: { ts: number; by_model?: Record<string, BreakdownPoint> }[];
  bucketSecs: number;
  series: Series[];
}) {
  const [focus, setFocus] = useState<string>();
  const named = new Set(series.filter((entry) => entry.name !== otherLabel).map((entry) => entry.name));
  const data = useMemo(
    () =>
      points.map((point) => {
        const row: Record<string, number | string> = { label: formatShortTime(point.ts, bucketSecs) };
        let other = 0;
        for (const [name, value] of Object.entries(point.by_model ?? {})) {
          const key = name || "未知模型";
          if (named.has(key)) row[key] = ((row[key] as number) ?? 0) + value.tokens;
          else other += value.tokens;
        }
        for (const entry of series) row[entry.name] ??= entry.name === otherLabel ? other : 0;
        return row;
      }),
    // `named` is derived from `series`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, bucketSecs, series],
  );
  if (!series.length) return <Empty title="当前时段没有模型用量" />;
  return (
    <div className="space-y-4">
      <SeriesLegend series={series} focus={focus} onFocus={setFocus} format={formatCompact} />
      <div className="h-60 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 4, right: 4, left: 0, bottom: 0 }} barCategoryGap="28%">
            <CartesianGrid stroke="var(--border)" vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-muted)" }} axisLine={false} tickLine={false} minTickGap={24} />
            <YAxis
              tick={{ fontSize: 11, fill: "var(--text-muted)" }}
              axisLine={false}
              tickLine={false}
              width={44}
              tickFormatter={(value) => formatCompact(Number(value))}
            />
            <Tooltip cursor={{ fill: "var(--surface-hover)" }} formatter={(value) => formatNumber(Number(value))} contentStyle={tooltipStyle} />
            {series.map((entry, index) => (
              <Bar
                key={entry.name}
                dataKey={entry.name}
                name={entry.name}
                stackId="tokens"
                fill={entry.color}
                fillOpacity={!focus || focus === entry.name ? 1 : 0.15}
                maxBarSize={36}
                radius={index === series.length - 1 ? [3, 3, 0, 0] : 0}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function SeriesLegend({
  series,
  focus,
  onFocus,
  format,
}: {
  series: Series[];
  focus?: string;
  onFocus: (name: string | undefined) => void;
  format: (value: number) => string;
}) {
  return (
    <ul aria-label="图例（点击高亮单个系列）" className="flex flex-wrap gap-2">
      {series.map((entry) => (
        <li key={entry.name}>
          <button
            type="button"
            aria-pressed={focus === entry.name}
            onClick={() => onFocus(focus === entry.name ? undefined : entry.name)}
            className={cn(
              "inline-flex items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition",
              focus === entry.name
                ? "border-[var(--border-strong)] bg-[var(--surface-muted)]"
                : "border-[var(--border)] hover:bg-[var(--surface-hover)]",
              focus && focus !== entry.name && "opacity-50",
            )}
          >
            <span aria-hidden="true" className="size-2.5 rounded-[3px]" style={{ backgroundColor: entry.color }} />
            {entry.name === otherLabel ? (
              <span className="text-[var(--text-secondary)]">其他模型</span>
            ) : (
              <ModelName model={entry.name} className="max-w-[200px] font-mono text-[var(--text-secondary)]" />
            )}
            <span className="font-mono tabular-nums text-[var(--text-muted)]">{format(entry.total)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export type ShareRow = { name: string; tokens: number; requests: number; cost: number };

/** Share of usage as one segmented bar plus a labeled list (labels double as the table view). */
export function UsageShare({
  rows,
  lens,
  onLens,
}: {
  rows: { models: ShareRow[]; keys: ShareRow[] };
  lens: "models" | "keys";
  onLens: (lens: "models" | "keys") => void;
}) {
  const [metric, setMetric] = useState<"tokens" | "requests" | "cost">("tokens");
  const source = [...rows[lens]].sort((left, right) => right[metric] - left[metric]);
  const head = source.slice(0, source.length > maxSeries ? maxSeries - 1 : maxSeries);
  const tail = source.slice(head.length);
  const merged: (ShareRow & { color: string; other?: boolean })[] = head.map((row, index) => ({ ...row, color: seriesColors[index] }));
  if (tail.length) {
    merged.push({
      name: `${otherLabel}（${tail.length} 项）`,
      color: otherColor,
      other: true,
      tokens: tail.reduce((sum, row) => sum + row.tokens, 0),
      requests: tail.reduce((sum, row) => sum + row.requests, 0),
      cost: tail.reduce((sum, row) => sum + row.cost, 0),
    });
  }
  const total = merged.reduce((sum, row) => sum + row[metric], 0);
  const format = metric === "cost" ? formatCost : metric === "tokens" ? formatCompact : formatNumber;
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-[var(--border)] px-4">
        <div role="tablist" aria-label="统计对象" className="flex gap-4">
          {(
            [
              { label: "模型", value: "models" },
              { label: "密钥", value: "keys" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={lens === tab.value}
              onClick={() => onLens(tab.value)}
              className={cn(
                "-mb-px border-b-2 px-0.5 py-3 text-sm transition-colors",
                lens === tab.value
                  ? "border-[var(--text)] font-medium text-[var(--text)]"
                  : "border-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="py-2">
          <Segmented
            aria-label="统计口径"
            value={metric}
            onChange={setMetric}
            options={[
              { label: "Token", value: "tokens" },
              { label: "请求", value: "requests" },
              { label: "费用", value: "cost" },
            ]}
          />
        </div>
      </div>
      <div className="flex-1 p-4">
        {total <= 0 ? (
          <Empty title="当前时段没有可统计的用量" />
        ) : (
          <div className="space-y-4">
            <div aria-hidden="true" className="flex h-2 w-full gap-[3px]">
              {merged
                .filter((row) => row[metric] > 0)
                .map((row) => (
                  <span
                    key={row.name}
                    title={`${row.name}：${format(row[metric])}`}
                    className="rounded-full"
                    style={{ flexGrow: row[metric], flexBasis: 0, minWidth: 4, backgroundColor: row.color }}
                  />
                ))}
            </div>
            <ul className="space-y-0.5 text-[13px]">
              {merged.map((row) => (
                <li key={row.name} className="flex items-center justify-between gap-3 rounded-md px-1 py-1.5 hover:bg-[var(--surface-hover)]">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: row.color }} />
                    {lens === "models" && !row.other ? (
                      <ModelName model={row.name} className="font-mono text-[var(--text)]" />
                    ) : (
                      <span className="truncate text-[var(--text)]">{row.name}</span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-4 font-mono text-xs tabular-nums">
                    {metric !== "cost" && row.cost > 0 && <span className="hidden text-[var(--text-muted)] sm:inline">{formatCost(row.cost)}</span>}
                    <span className="text-[var(--text-secondary)]">{format(row[metric])}</span>
                    <span className="w-11 text-right text-[var(--text-muted)]">{percentFormat.format(row[metric] / total)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

const dayMs = 86_400_000;
const weekdayLabels = ["一", "", "三", "", "五", "", "日"];

/**
 * GitHub-style yearly activity grid: one column per week (Monday first), one cell per day,
 * shaded on a sequential ramp by token volume. Selecting a day opens its request log.
 */
export function TokenHeatmap({
  days,
  onSelect,
}: {
  days: { day: number; requests: number; tokens: number; cost_usd: number }[];
  onSelect: (dayStartSecs: number) => void;
}) {
  const [hover, setHover] = useState<{ date: Date; requests: number; tokens: number }>();
  const { weeks, thresholds, total, activeDays } = useMemo(() => {
    const byDay = new Map<string, { requests: number; tokens: number }>();
    for (const entry of days) {
      const date = new Date(entry.day * 1000);
      byDay.set(date.toDateString(), { requests: entry.requests, tokens: entry.tokens });
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today.getTime() - 52 * 7 * dayMs);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    const weeks: { date: Date; requests: number; tokens: number }[][] = [];
    for (let cursor = new Date(start); cursor <= today; ) {
      const week = [];
      for (let weekday = 0; weekday < 7; weekday += 1) {
        const value = byDay.get(cursor.toDateString()) ?? { requests: 0, tokens: 0 };
        week.push({ date: new Date(cursor), ...value });
        cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
      }
      weeks.push(week);
    }
    // Quartiles of active days keep one heavy day from washing out the rest of the year.
    const active = [...byDay.values()].map((value) => value.tokens || value.requests).filter((value) => value > 0).sort((a, b) => a - b);
    const quantile = (q: number) => active[Math.min(active.length - 1, Math.floor(q * active.length))] ?? 0;
    return {
      weeks,
      thresholds: [quantile(0.25), quantile(0.5), quantile(0.75)],
      total: days.reduce((sum, entry) => sum + entry.tokens, 0),
      activeDays: active.length,
    };
  }, [days]);
  const level = (value: number) =>
    value <= 0 ? 0 : value <= thresholds[0] ? 1 : value <= thresholds[1] ? 2 : value <= thresholds[2] ? 3 : 4;
  const today = new Date();
  const monthLabels = weeks.map((week, index) => {
    const first = week[0].date;
    const previous = weeks[index - 1]?.[0].date;
    return !previous || previous.getMonth() !== first.getMonth() ? `${first.getMonth() + 1}月` : "";
  });

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-[var(--text-muted)]">
        <span>
          过去一年 {formatNumber(activeDays)} 天有请求，共 {formatCompact(total)} Token
        </span>
        <span aria-live="polite" className="tabular-nums text-[var(--text-secondary)]">
          {hover
            ? `${hover.date.toLocaleDateString("zh-CN")} · ${formatNumber(hover.requests)} 次请求 · ${formatCompact(hover.tokens)} Token`
            : "悬停查看某天，点击打开当天日志"}
        </span>
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="inline-grid gap-[3px]" style={{ gridTemplateColumns: `auto repeat(${weeks.length}, 11px)` }}>
          <span />
          {monthLabels.map((text, index) => (
            <span key={index} className="h-3 text-[9px] leading-3 whitespace-nowrap text-[var(--text-muted)]">
              {text}
            </span>
          ))}
          {weekdayLabels.map((text, weekday) => (
            <div key={weekday} className="contents">
              <span className="pr-1 text-[9px] leading-[11px] text-[var(--text-muted)]">{text}</span>
              {weeks.map((week, column) => {
                const cell = week[weekday];
                if (cell.date > today) return <span key={column} />;
                const value = cell.tokens || cell.requests;
                return (
                  <button
                    key={column}
                    type="button"
                    disabled={cell.requests === 0}
                    aria-label={`${cell.date.toLocaleDateString("zh-CN")}：${cell.requests} 次请求，${cell.tokens} Token`}
                    onMouseEnter={() => setHover(cell)}
                    onFocus={() => setHover(cell)}
                    onMouseLeave={() => setHover(undefined)}
                    onClick={() => onSelect(Math.floor(cell.date.getTime() / 1000))}
                    className="size-[11px] rounded-[2px] outline-offset-1 enabled:cursor-pointer enabled:hover:outline enabled:hover:outline-1 enabled:hover:outline-[var(--text-muted)]"
                    style={{ backgroundColor: `var(--seq-${level(value)})` }}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center justify-end gap-1 text-[10px] text-[var(--text-muted)]" aria-hidden="true">
        <span>少</span>
        {[0, 1, 2, 3, 4].map((step) => (
          <span key={step} className="size-[10px] rounded-[2px]" style={{ backgroundColor: `var(--seq-${step})` }} />
        ))}
        <span>多</span>
      </div>
    </div>
  );
}

/** Per-bucket request bars for one channel; height is volume, color reflects success rate. */
export function ActivityStrip({ points, bucketSecs }: { points: { ts: number; value?: BreakdownPoint }[]; bucketSecs: number }) {
  const peak = Math.max(1, ...points.map((point) => point.value?.requests ?? 0));
  const idle = points.filter((point) => !point.value?.requests).length;
  return (
    <div>
      <div className="flex h-6 items-end gap-px" role="img" aria-label={`请求活动：${points.length - idle} 个时段有请求，${idle} 个时段空闲`}>
        {points.map((point) => {
          const requests = point.value?.requests ?? 0;
          const rate = requests ? (point.value?.success ?? 0) / requests : 1;
          const color = !requests
            ? "var(--border)"
            : rate >= 0.95
              ? "var(--primary)"
              : rate >= 0.8
                ? "var(--warning)"
                : "var(--danger)";
          return (
            <span
              key={point.ts}
              title={`${formatShortTime(point.ts, bucketSecs)} · ${requests ? `${requests} 次请求，成功 ${percentFormat.format(rate)}` : "无请求"}`}
              className="min-w-[2px] flex-1 rounded-t-[1px]"
              style={{ height: `${requests ? Math.max(12, (requests / peak) * 100) : 8}%`, backgroundColor: color }}
            />
          );
        })}
      </div>
    </div>
  );
}
