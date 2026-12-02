"use client";

import { Download, ListFilter, Search, Shuffle, Timer, X, Zap } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { adminPath, useDebounced, useResource } from "../lib/api";
import {
  apiLabels,
  errorLabel,
  formatCompact,
  formatCost,
  formatDate,
  formatMs,
  formatNumber,
  outcomeLabel,
  percentFormat,
  providerLabels,
  query,
  upstreamKeyLabels,
} from "../lib/types";
import type { AccessKey, Api, Channel, Data, LogSummary, ModelRoute, Provider, RequestLog } from "../lib/types";
import { ModelName } from "./model-mark";
import {
  RequestOverview,
  SegmentBar,
  cacheRate,
  errorCode,
  failureCause,
  formatDuration,
  formatRelative,
  formatSpeed,
  tokenSegments,
  tokensPerSecond,
} from "./request-view";
import {
  Badge,
  Button,
  Card,
  Details,
  Drawer,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  NativeSelect,
  Outcome,
  Pagination,
  Panel,
  PanelLink,
  Refresh,
  Segmented,
  Tabs,
  cn,
} from "./ui";

const pageSize = 30;
const outcomeOptions = ["success", "failed", "incomplete", "cancelled"].map((value) => ({
  value,
  label: outcomeLabel(value),
}));
const apiOptions = (Object.entries(apiLabels) as [Api, string][]).map(([value, label]) => ({ value, label }));
const providerOptions = (Object.entries(providerLabels) as [Provider, string][]).map(([value, label]) => ({
  value,
  label,
}));

const tokenFields: Record<string, string> = {
  input_tokens: "输入 Token",
  output_tokens: "输出 Token",
  total_tokens: "总 Token",
  cached_tokens: "缓存命中",
  cache_write_tokens: "写入缓存",
  cache_miss_tokens: "缓存未命中",
  eligible_input_tokens: "可参与缓存的输入",
  billed_uncached_input_tokens: "计费的未缓存输入",
  reasoning_tokens: "推理 Token",
};

function UsageView({ usage }: { usage: Data }) {
  return (
    <div className="space-y-3">
      {usage.meter_mismatch === true && <Badge tone="warn">上游用量字段存在不一致</Badge>}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
        {Object.entries(tokenFields).map(([key, label]) => (
          <div key={key} className="rounded-xl border border-[var(--border)] p-3">
            <div className="text-[var(--text-muted)]">{label}</div>
            <div className="mt-1 text-sm font-semibold tabular-nums">{formatNumber(usage[key])}</div>
          </div>
        ))}
        {typeof usage.cost === "number" && (
          <div className="rounded-xl border border-[var(--border)] p-3">
            <div className="text-[var(--text-muted)]">上游上报费用</div>
            <div className="mt-1 text-sm font-semibold tabular-nums">${usage.cost}</div>
          </div>
        )}
        {typeof usage.source === "string" && (
          <div className="rounded-xl border border-[var(--border)] p-3 col-span-2">
            <div className="text-[var(--text-muted)]">数据来源</div>
            <div className="mt-1 text-xs font-medium mono">{usage.source}</div>
          </div>
        )}
      </div>
      <Details value={usage} title="用量原始 JSON" />
    </div>
  );
}

function LogDetail({
  id,
  channelNames,
  keyNames,
  upstreamKeys,
  onClose,
}: {
  id: string;
  channelNames: Map<string, string>;
  keyNames: Map<string, string>;
  upstreamKeys: Map<string, string>;
  onClose: () => void;
}) {
  const entry = useResource<RequestLog>(`/logs/${encodeURIComponent(id)}`);
  const [tab, setTab] = useState("overview");
  const log = entry.data;

  return (
    <Drawer
      title="请求详情"
      subtitle={id}
      widthClass="max-w-3xl"
      onClose={onClose}
      extra={<PanelLink href={query("/routing", { request_id: id })}>回放路由</PanelLink>}
    >
      <div className="space-y-4">
        <ErrorBox>{entry.error}</ErrorBox>
        {entry.loading && <Loading />}
        {log && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Outcome value={log.outcome} />
              <Badge>HTTP {log.status}</Badge>
              {log.failover && <Badge tone="warn">故障转移 · {log.retries ?? 0} 次重试</Badge>}
              <span className="ml-auto text-xs text-[var(--text-muted)]">{formatDate(log.at)}</span>
            </div>

            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: "overview", label: "概览" },
                { key: "summary", label: "字段明细" },
                { key: "attempts", label: `上游尝试 (${log.attempts?.length ?? 0})` },
                { key: "usage", label: "Token 用量" },
                { key: "raw", label: "原始记录" },
              ]}
            />

            {tab === "overview" && (
              <RequestOverview
                log={log}
                channelNames={channelNames}
                keyNames={keyNames}
                upstreamKeys={upstreamKeys}
                onShowAttempts={() => setTab("attempts")}
              />
            )}

            {tab === "summary" && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {[
                    ["记录时间", formatDate(log.at)],
                    ["接入协议", log.origin === "anthropic" ? "Anthropic Messages" : log.origin === "playground" ? "管理台 Playground" : "OpenAI 兼容"],
                    ["费用", typeof log.cost_usd === "number" ? `${formatCost(log.cost_usd)}（${log.cost_source === "upstream" ? "上游上报" : "按单价表估算"}）` : "未定价"],
                    ["网关密钥", log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"],
                    ["公开模型", log.model ?? "–"],
                    ["上游模型", log.upstream_model ?? "–"],
                    ["提供商", log.provider ? providerLabels[log.provider] ?? log.provider : "–"],
                    ["命中渠道", log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "–"],
                    ["上游密钥", log.upstream_key_id ? upstreamKeys.get(log.upstream_key_id) ?? log.upstream_key_id : "–"],
                    ["接收请求体", formatMs(log.request_body_ms)],
                    ["收到上游响应头", formatMs(log.upstream_headers_ms)],
                    ["首个模型数据", formatMs(log.ttft_ms)],
                    ["首个可见文本", formatMs(log.first_text_ms)],
                    ["总耗时", formatMs(log.elapsed_ms)],
                    ["重试次数", formatNumber(log.retries)],
                    ["前缀深度", formatNumber(log.prefix_depth)],
                    ["上游请求 ID", log.upstream_request_id ?? "–"],
                    ["会话摘要", log.session_digest ?? "–"],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-xl border border-[var(--border)] px-3.5 py-2.5">
                      <div className="text-[11px] text-[var(--text-muted)]">{k}</div>
                      <div className="mt-0.5 font-medium text-[var(--text)] break-all">{v}</div>
                    </div>
                  ))}
                </div>
                {log.error != null && (
                  <ErrorBox>
                    {typeof log.error === "string" ? `${errorLabel(log.error)}（${log.error}）` : JSON.stringify(log.error)}
                  </ErrorBox>
                )}
              </div>
            )}

            {tab === "attempts" && (
              <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                {(log.attempts ?? []).length === 0 ? (
                  <Empty title="没有记录上游尝试" />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">#</th>
                          <th className="px-3 py-2 text-left font-medium">渠道 / 上游模型</th>
                          <th className="px-3 py-2 text-left font-medium">HTTP / 原因</th>
                          <th className="px-3 py-2 text-right font-medium">耗时</th>
                          <th className="px-3 py-2 text-right font-medium">计费提示</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {(log.attempts ?? []).map((attempt, idx) => (
                          <tr key={idx}>
                            <td className="px-3 py-2 tabular-nums">{idx + 1}</td>
                            <td className="px-3 py-2">
                              <div className="font-medium">
                                {typeof attempt.channel_id === "string"
                                  ? channelNames.get(attempt.channel_id) ?? attempt.channel_id
                                  : "–"}
                              </div>
                              <div className="mono text-[11px] text-[var(--text-muted)]">
                                {typeof attempt.upstream_model === "string" ? attempt.upstream_model : "–"}
                              </div>
                              {typeof attempt.upstream_key_id === "string" && (
                                <div className="text-[11px] text-[var(--text-muted)]">
                                  {upstreamKeys.get(attempt.upstream_key_id) ?? attempt.upstream_key_id}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              <div>{typeof attempt.status === "number" ? `HTTP ${attempt.status}` : "–"}</div>
                              {typeof attempt.reason === "string" && (
                                <div className="text-[11px] text-[var(--text-muted)]" title={attempt.reason}>
                                  {errorLabel(attempt.reason)}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">{formatMs(attempt.elapsed_ms)}</td>
                            <td className="px-3 py-2 text-right">
                              {attempt.possibly_billed === true ? (
                                <Badge tone="warn">可能计费</Badge>
                              ) : attempt.possibly_billed === false ? (
                                "–"
                              ) : (
                                "未知"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {tab === "usage" &&
              (log.usage ? <UsageView usage={log.usage} /> : <Empty title="此请求没有记录 Token 用量" />)}

            {tab === "raw" && <Details value={log} title="完整请求记录 JSON" />}
          </>
        )}
      </div>
    </Drawer>
  );
}

const emptyFilters = {
  q: "",
  model: "",
  channel_id: "",
  key_id: "",
  outcome: "",
  provider: "",
  api: "",
  origin: "",
  status: "",
  failover: "",
  min_elapsed_s: "",
  range: "24h" as RangePreset,
  from: "",
  to: "",
};
type Filters = typeof emptyFilters;
type FilterKey = Exclude<keyof Filters, "range">;
type RangePreset = "1h" | "24h" | "7d" | "all" | "custom";

const rangeOptions: { value: RangePreset; label: string; seconds?: number }[] = [
  { value: "1h", label: "1 小时", seconds: 3600 },
  { value: "24h", label: "24 小时", seconds: 86400 },
  { value: "7d", label: "7 天", seconds: 7 * 86400 },
  { value: "all", label: "全部" },
];
const originOptions = [
  { value: "openai", label: "OpenAI 兼容" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "playground", label: "Playground" },
];
const advancedFilters: FilterKey[] = ["key_id", "provider", "api", "origin", "status", "min_elapsed_s", "from", "to"];
const slowSeconds = "30";

function toLocalInput(seconds: string | null): string {
  const value = Number(seconds);
  if (!seconds || !Number.isFinite(value)) return "";
  const date = new Date(value * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function toSeconds(raw: string) {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

const outcomeTone: Record<string, string> = {
  success: "var(--success)",
  failed: "var(--danger)",
  incomplete: "var(--warning)",
  cancelled: "var(--series-other)",
};

/** Totals for the current filter, read across the top of the list. */
function SummaryStrip({ summary, loading }: { summary?: LogSummary; loading: boolean }) {
  const requests = summary?.requests ?? 0;
  const success = summary?.success ?? 0;
  const input = summary?.input_tokens ?? 0;
  const cached = summary?.cached_tokens ?? 0;
  const outcomes = (["success", "failed", "incomplete", "cancelled"] as const)
    .map((key) => ({ key, label: outcomeLabel(key), value: summary?.[key] ?? 0, color: outcomeTone[key] }))
    .filter((item) => item.value > 0);
  const cells: { label: string; value: string; sub?: ReactNode; tone?: string }[] = [
    {
      label: "请求",
      value: formatNumber(requests),
      sub: requests ? `成功率 ${percentFormat.format(success / requests)}` : undefined,
      tone: requests && success / requests < 0.95 ? "var(--danger)" : undefined,
    },
    {
      label: "Token",
      value: formatCompact(summary?.total_tokens ?? 0),
      sub: `输入 ${formatCompact(input)} · 输出 ${formatCompact(summary?.output_tokens ?? 0)}`,
    },
    {
      label: "缓存命中",
      value: input ? percentFormat.format(cached / input) : "–",
      sub: input ? `${formatCompact(cached)} Token 读自缓存` : undefined,
    },
    {
      label: "费用",
      value: formatCost(summary?.cost_usd ?? 0),
      sub: summary?.unpriced ? `${formatNumber(summary.unpriced)} 条未定价` : "全部已定价",
      tone: summary?.unpriced ? "var(--warning)" : undefined,
    },
    {
      label: "吞吐",
      value: summary?.rpm !== undefined ? `${summary.rpm < 10 ? summary.rpm.toFixed(1) : Math.round(summary.rpm)} RPM` : "–",
      sub: summary?.tpm !== undefined ? `${formatCompact(summary.tpm)} TPM · 时段均值` : undefined,
    },
    {
      label: "首 Token / 耗时",
      value: formatDuration(summary?.avg_ttft_ms ?? undefined),
      sub: summary?.p95_elapsed_ms != null ? `P95 耗时 ${formatDuration(summary.p95_elapsed_ms)}` : undefined,
    },
  ];
  return (
    <Card className={cn("overflow-hidden transition-opacity", loading && summary && "opacity-60")}>
      <div className="grid grid-cols-2 divide-[var(--border)] sm:grid-cols-3 xl:grid-cols-6 xl:divide-x">
        {cells.map((cell) => (
          <div key={cell.label} className="min-w-0 px-4 py-3">
            <div className="text-[11px] text-[var(--text-muted)]">{cell.label}</div>
            <div className="mt-0.5 truncate font-mono text-lg font-semibold tabular-nums text-[var(--text)]">
              {summary ? cell.value : "–"}
            </div>
            <div className="truncate text-[11px]" style={{ color: cell.tone ?? "var(--text-muted)" }}>
              {summary ? cell.sub ?? " " : " "}
            </div>
          </div>
        ))}
      </div>
      {outcomes.length > 0 && (
        <div className="flex items-center gap-3 border-t border-[var(--border)] px-4 py-2">
          <SegmentBar segments={outcomes} className="h-1.5 flex-1" />
          <div className="flex shrink-0 items-center gap-3 text-[11px] text-[var(--text-muted)]">
            {outcomes.map((item) => (
              <span key={item.key} className="hidden items-center gap-1 sm:inline-flex">
                <i className="size-2 rounded-full" style={{ background: item.color }} />
                {item.label} <span className="font-mono tabular-nums text-[var(--text-secondary)]">{formatNumber(item.value)}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function FilterChip({ label, onRemove }: { label: ReactNode; onRemove: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-[var(--primary-border)] bg-[var(--primary-soft)] py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-[var(--primary)]">
      {label}
      <button
        type="button"
        aria-label="移除筛选"
        onClick={onRemove}
        className="rounded-full p-0.5 hover:bg-[var(--primary-border)] cursor-pointer"
      >
        <X className="size-3" />
      </button>
    </span>
  );
}

function ToggleChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
        active
          ? "border-[var(--primary-border)] bg-[var(--primary-soft)] text-[var(--primary)]"
          : "border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)]",
      )}
    >
      {children}
    </button>
  );
}

function LogRow({
  log,
  now,
  channelNames,
  keyNames,
  onOpen,
}: {
  log: RequestLog;
  now: number;
  channelNames: Map<string, string>;
  keyNames: Map<string, string>;
  onOpen: () => void;
}) {
  const segments = tokenSegments(log.usage);
  const rate = cacheRate(log.usage);
  const speed = tokensPerSecond(log);
  const code = errorCode(log.error);
  const cause = failureCause(log);
  return (
    <tr
      className="group cursor-pointer hover:bg-[var(--surface-hover)]"
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter") onOpen();
      }}
      tabIndex={0}
    >
      <td className="relative py-2.5 pl-4 pr-3">
        <span
          aria-hidden
          className="absolute inset-y-1.5 left-0 w-[3px] rounded-r"
          style={{ background: outcomeTone[log.outcome] ?? "var(--series-other)" }}
        />
        <div className="whitespace-nowrap font-medium text-[var(--text)]" title={formatDate(log.at)}>
          {formatRelative(log.at, now)}
        </div>
        <div className="mono max-w-[140px] truncate text-[11px] text-[var(--text-muted)]" title={log.request_id}>
          {log.request_id}
        </div>
      </td>
      <td className="px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <ModelName model={log.model ?? "–"} className="max-w-[220px] font-medium text-[var(--text)]" />
          <Badge className="px-1.5">{log.origin === "anthropic" ? "Messages" : log.api === "chat" ? "Chat" : "Resp"}</Badge>
          {log.origin === "playground" && <Badge tone="primary">Playground</Badge>}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
          <span className="max-w-[180px] truncate">
            {log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "无渠道"}
          </span>
          {log.failover && (
            <span className="inline-flex items-center gap-0.5 text-[var(--warning)]">
              <Shuffle className="size-3" />
              {log.retries ?? 0}
            </span>
          )}
          {log.affinity && <Zap className="size-3 text-[var(--success)]" aria-label="命中会话亲和" />}
        </div>
      </td>
      <td className="max-w-[140px] truncate px-3 py-2.5 text-[var(--text-secondary)]">
        {log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"}
      </td>
      <td className="px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <Outcome value={log.outcome} />
          <span className="font-mono text-[11px] text-[var(--text-muted)]">{log.status}</span>
        </div>
        {cause && (
          <div
            className="mt-0.5 max-w-[200px] truncate text-[11px]"
            style={{ color: log.outcome === "cancelled" ? "var(--text-muted)" : "var(--danger)" }}
            title={code ? `${errorLabel(code)}（${code}）` : undefined}
          >
            {cause.title}
          </div>
        )}
      </td>
      <td className="px-3 py-2.5">
        <div className="ml-auto w-28">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-mono tabular-nums text-[var(--text)]" title={formatNumber(log.usage?.total_tokens)}>
              {log.usage ? formatCompact(log.usage.total_tokens) : "–"}
            </span>
            {rate !== undefined && rate > 0 && (
              <span className="font-mono text-[10px] text-[var(--success)]" title="缓存命中率">
                {percentFormat.format(rate)}
              </span>
            )}
          </div>
          {segments.length > 0 && <SegmentBar segments={segments} className="mt-1 h-1" />}
        </div>
      </td>
      <td className="px-3 py-2.5 text-right">
        <div className="font-mono tabular-nums text-[var(--text)]">{formatDuration(log.elapsed_ms)}</div>
        <div className="whitespace-nowrap font-mono text-[11px] text-[var(--text-muted)]">
          {log.ttft_ms !== undefined ? `首 ${formatDuration(log.ttft_ms)}` : ""}
          {speed !== undefined ? ` · ${formatSpeed(speed)}` : ""}
        </div>
      </td>
      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
        {typeof log.cost_usd === "number" ? formatCost(log.cost_usd) : <span className="text-[var(--text-muted)]">–</span>}
      </td>
      <td className="py-2.5 pl-3 pr-4 text-right" onClick={(event) => event.stopPropagation()}>
        <PanelLink href={query("/routing", { request_id: log.request_id })} className="opacity-60 group-hover:opacity-100">
          回放
        </PanelLink>
      </td>
    </tr>
  );
}

export function Logs({ requestId }: { requestId?: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState(requestId);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState(emptyFilters);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Anchors relative time presets and relative row times; moved forward by refresh.
  const [now, setNow] = useState(() => Date.now());
  // Deep links (heatmap days, dashboard key filter) arrive as query parameters; apply them once
  // after mount so server and client render the same initial markup.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linked: Partial<Filters> = {
      from: toLocalInput(params.get("from")),
      to: toLocalInput(params.get("to")),
      key_id: params.get("key_id") ?? "",
      model: params.get("model") ?? "",
      channel_id: params.get("channel_id") ?? "",
      outcome: params.get("outcome") ?? "",
    };
    const present = Object.fromEntries(Object.entries(linked).filter(([, value]) => value));
    if (Object.keys(present).length) {
      setFilters((previous) => ({
        ...previous,
        ...present,
        range: linked.from || linked.to ? "custom" : previous.range,
      }));
      if (linked.from || linked.to || linked.key_id) setShowAdvanced(true);
    }
  }, []);
  // Filters apply as you type; debouncing keeps keystrokes from firing a query each.
  const settled = useDebounced(filters, 350);
  const scope = useMemo(() => {
    const preset = rangeOptions.find((option) => option.value === settled.range)?.seconds;
    const minSeconds = Number(settled.min_elapsed_s);
    return {
      q: settled.q.trim() || undefined,
      model: settled.model.trim() || undefined,
      channel_id: settled.channel_id || undefined,
      key_id: settled.key_id || undefined,
      provider: settled.provider || undefined,
      api: settled.api || undefined,
      origin: settled.origin || undefined,
      status: settled.status.trim() || undefined,
      failover: settled.failover || undefined,
      min_elapsed_ms: settled.min_elapsed_s && minSeconds > 0 ? Math.round(minSeconds * 1000) : undefined,
      from: preset ? Math.floor(now / 1000) - preset : settled.range === "custom" ? toSeconds(settled.from) : undefined,
      to: settled.range === "custom" ? toSeconds(settled.to) : undefined,
    };
  }, [settled, now]);
  // The summary covers every outcome so the outcome tabs can show their counts; the list narrows.
  const applied = useMemo(() => ({ ...scope, outcome: settled.outcome || undefined }), [scope, settled.outcome]);

  const channels = useResource<Channel[]>("/channels");
  const routes = useResource<ModelRoute[]>("/models");
  const keys = useResource<AccessKey[]>("/keys");
  const requests = useResource<RequestLog[]>(query("/logs", { ...applied, limit: pageSize, offset }), "logs");
  const summary = useResource<LogSummary>(query("/logs/summary", scope), "logs-summary");

  const channelNames = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const keyNames = new Map((keys.data ?? []).map((k) => [k.id, k.name]));
  keyNames.set("playground", "Playground");
  const modelOptions = [...new Set(routes.data?.map((r) => r.model) ?? [])].sort();
  const logs = requests.data ?? [];
  const advancedActive = advancedFilters.filter((key) => filters[key].trim()).length;

  function update(key: keyof Filters, value: string) {
    setFilters((previous) => ({ ...previous, [key]: value }));
    setOffset(0);
  }

  function clearFilters() {
    setFilters(emptyFilters);
    setOffset(0);
  }

  function refresh() {
    setNow(Date.now());
    requests.refresh();
    summary.refresh();
  }

  const labelFor: Record<FilterKey, (value: string) => string> = {
    q: (v) => `搜索：${v}`,
    model: (v) => `模型：${v}`,
    channel_id: (v) => `渠道：${channelNames.get(v) ?? v}`,
    key_id: (v) => `密钥：${keyNames.get(v) ?? v}`,
    outcome: (v) => `结果：${outcomeLabel(v)}`,
    provider: (v) => `提供商：${providerLabels[v as Provider] ?? v}`,
    api: (v) => `协议：${apiLabels[v as Api] ?? v}`,
    origin: (v) => `入口：${originOptions.find((o) => o.value === v)?.label ?? v}`,
    status: (v) => `HTTP ${v}`,
    failover: () => "发生故障转移",
    min_elapsed_s: (v) => `耗时 ≥ ${v}s`,
    from: (v) => `起：${v.replace("T", " ")}`,
    to: (v) => `止：${v.replace("T", " ")}`,
  };
  const chips = (Object.keys(labelFor) as FilterKey[]).filter(
    (key) => filters[key].trim() && key !== "outcome" && (filters.range === "custom" || (key !== "from" && key !== "to")),
  );
  const outcomeTabs = [
    { value: "", label: "全部", count: summary.data?.requests },
    ...(["success", "failed", "incomplete", "cancelled"] as const).map((value) => ({
      value,
      label: outcomeLabel(value),
      count: summary.data?.[value],
    })),
  ];

  return (
    <div className="space-y-4">
      <SummaryStrip summary={summary.data} loading={summary.loading} />

      <Card className="p-4">
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <div className="sm:col-span-2 lg:col-span-1">
              <Input
                icon={<Search className="h-3.5 w-3.5" />}
                placeholder="搜索请求 ID、模型、上游 ID、会话或错误信息"
                value={filters.q}
                onChange={(e) => update("q", e.target.value)}
              />
            </div>
            <Input
              list="logs-model-options"
              aria-label="公开模型"
              placeholder="全部模型"
              value={filters.model}
              onChange={(e) => update("model", e.target.value)}
            />
            <datalist id="logs-model-options">
              {modelOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <NativeSelect
              value={filters.channel_id}
              onChange={(value) => update("channel_id", value)}
              placeholder="全部渠道"
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              aria-label="时间范围"
              value={filters.range === "custom" ? ("" as RangePreset) : filters.range}
              options={rangeOptions.map(({ value, label }) => ({ value, label }))}
              onChange={(value) => {
                setFilters((previous) => ({ ...previous, range: value, from: "", to: "" }));
                setNow(Date.now());
                setOffset(0);
              }}
            />
            {filters.range === "custom" && <Badge tone="primary">自定义时间</Badge>}
            <ToggleChip
              active={filters.failover === "true"}
              onClick={() => update("failover", filters.failover === "true" ? "" : "true")}
            >
              <Shuffle className="size-3.5" /> 故障转移
            </ToggleChip>
            <ToggleChip
              active={filters.min_elapsed_s === slowSeconds}
              onClick={() => update("min_elapsed_s", filters.min_elapsed_s === slowSeconds ? "" : slowSeconds)}
            >
              <Timer className="size-3.5" /> 慢请求 ≥ {slowSeconds}s
            </ToggleChip>
            <Button
              variant="ghost"
              aria-expanded={showAdvanced}
              icon={<ListFilter className="h-3.5 w-3.5" />}
              onClick={() => setShowAdvanced((value) => !value)}
            >
              更多筛选{advancedActive > 0 ? ` (${advancedActive})` : ""}
            </Button>
          </div>

          {showAdvanced && (
            <div className="grid grid-cols-1 gap-3 border-t border-[var(--border)] pt-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="访问密钥">
                <NativeSelect
                  value={filters.key_id}
                  onChange={(value) => update("key_id", value)}
                  placeholder="全部密钥"
                  options={(keys.data ?? []).map((k) => ({ value: k.id, label: k.name }))}
                />
              </Field>
              <Field label="提供商">
                <NativeSelect
                  value={filters.provider}
                  onChange={(value) => update("provider", value)}
                  placeholder="全部提供商"
                  options={providerOptions}
                />
              </Field>
              <Field label="接口协议">
                <NativeSelect value={filters.api} onChange={(value) => update("api", value)} placeholder="全部协议" options={apiOptions} />
              </Field>
              <Field label="接入入口">
                <NativeSelect
                  value={filters.origin}
                  onChange={(value) => update("origin", value)}
                  placeholder="全部入口"
                  options={originOptions}
                />
              </Field>
              <Field label="HTTP 状态码">
                <Input placeholder="如 200, 429, 500" value={filters.status} onChange={(e) => update("status", e.target.value)} />
              </Field>
              <Field label="最短耗时（秒）">
                <Input
                  type="number"
                  min={0}
                  placeholder="不限"
                  value={filters.min_elapsed_s}
                  onChange={(e) => update("min_elapsed_s", e.target.value)}
                />
              </Field>
              <Field label="起始时间">
                <Input
                  type="datetime-local"
                  value={filters.from}
                  onChange={(e) => setFilters((p) => ({ ...p, from: e.target.value, range: "custom" }))}
                />
              </Field>
              <Field label="截止时间">
                <Input
                  type="datetime-local"
                  value={filters.to}
                  onChange={(e) => setFilters((p) => ({ ...p, to: e.target.value, range: "custom" }))}
                />
              </Field>
            </div>
          )}

          {chips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {chips.map((key) => (
                <FilterChip
                  key={key}
                  label={labelFor[key](filters[key])}
                  onRemove={() =>
                    key === "from" || key === "to"
                      ? setFilters((p) => {
                          const next = { ...p, [key]: "" };
                          return { ...next, range: next.from || next.to ? "custom" : "24h" };
                        })
                      : update(key, "")
                  }
                />
              ))}
              <button
                type="button"
                onClick={clearFilters}
                className="ml-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
              >
                全部清除
              </button>
            </div>
          )}
        </div>
      </Card>

      <ErrorBox>{requests.error || summary.error || channels.error}</ErrorBox>

      <Panel
        title={
          <div role="tablist" aria-label="结果状态" className="-my-1 flex items-center gap-1 overflow-x-auto">
            {outcomeTabs.map((tab) => {
              const active = filters.outcome === tab.value;
              return (
                <button
                  key={tab.value || "all"}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => update("outcome", tab.value)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer",
                    active ? "bg-[var(--surface-muted)] text-[var(--text)]" : "text-[var(--text-muted)] hover:text-[var(--text)]",
                  )}
                >
                  {tab.value && <i className="size-1.5 rounded-full" style={{ background: outcomeTone[tab.value] }} />}
                  {tab.label}
                  {tab.count !== undefined && (
                    <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">{formatCompact(tab.count)}</span>
                  )}
                </button>
              );
            })}
          </div>
        }
        action={
          <div className="flex items-center gap-2">
            <a
              href={adminPath + query("/logs/export", applied)}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-hover)]"
              title="按当前筛选条件导出，最多 5 万条"
            >
              <Download className="h-3 w-3" /> 导出 CSV
            </a>
            <Refresh loading={requests.loading} onClick={refresh} />
          </div>
        }
      >
        {requests.loading && !requests.data ? (
          <Loading />
        ) : logs.length === 0 ? (
          <Empty
            title="未找到匹配的请求记录"
            description={chips.length || filters.outcome || filters.range !== "all" ? "试试放宽时间范围或移除部分筛选条件。" : undefined}
          />
        ) : (
          <div className={cn("overflow-x-auto transition-opacity", requests.loading && "opacity-60")}>
            <table className="w-full text-xs">
              <thead className="bg-[var(--surface-muted)]/60 text-[var(--text-muted)]">
                <tr>
                  <th className="py-2.5 pl-4 pr-3 text-left font-medium">时间</th>
                  <th className="px-3 py-2.5 text-left font-medium">模型 / 渠道</th>
                  <th className="px-3 py-2.5 text-left font-medium">密钥</th>
                  <th className="px-3 py-2.5 text-left font-medium">结果</th>
                  <th className="px-3 py-2.5 text-right font-medium">Token</th>
                  <th className="px-3 py-2.5 text-right font-medium">耗时</th>
                  <th className="px-3 py-2.5 text-right font-medium">费用</th>
                  <th className="py-2.5 pl-3 pr-4" aria-label="操作" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {logs.map((log) => (
                  <LogRow
                    key={log.request_id}
                    log={log}
                    now={now}
                    channelNames={channelNames}
                    keyNames={keyNames}
                    onOpen={() => setSelected(log.request_id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {requests.data && (offset > 0 || logs.length >= pageSize) && (
          <Pagination offset={offset} count={logs.length} limit={pageSize} loading={requests.loading} onChange={setOffset} />
        )}
      </Panel>

      {selected && (
        <LogDetail
          key={selected}
          id={selected}
          channelNames={channelNames}
          keyNames={keyNames}
          upstreamKeys={upstreamKeyLabels(channels.data ?? [])}
          onClose={() => {
            setSelected(undefined);
            if (requestId) router.replace("/logs");
          }}
        />
      )}
    </div>
  );
}
