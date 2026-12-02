"use client";

import { ArrowRight, Check, Copy, KeyRound, Network, Server, Zap } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { apiLabels, errorLabel, formatCompact, formatNumber, percentFormat, providerLabels } from "../lib/types";
import type { Data, RequestLog } from "../lib/types";
import { ModelName } from "./model-mark";
import { cn } from "./ui";

// ---------------------------------------------------------------------------------------------
// Derived readings
// ---------------------------------------------------------------------------------------------

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

export type TokenSegment = { key: string; label: string; value: number; color: string };

/**
 * A request's tokens as parts that add up without double counting. Normalized usage reports
 * cache reads and writes inside the input count and reasoning inside the output count, so each is
 * split out of its parent; a count larger than its parent (a provider that reports it beside the
 * parent instead) is drawn as reported and the parent kept whole.
 */
export function tokenSegments(usage: Data | undefined): TokenSegment[] {
  if (!usage) return [];
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cached_tokens);
  const cacheWrite = num(usage.cache_write_tokens);
  const reasoning = num(usage.reasoning_tokens);
  const inside = cacheRead + cacheWrite <= input;
  const freshInput = inside ? input - cacheRead - cacheWrite : input;
  const placedReasoning = reasoning <= output ? reasoning : 0;
  return [
    { key: "cache_read", label: "缓存读", value: cacheRead, color: "var(--series-3)" },
    { key: "cache_write", label: "缓存写", value: cacheWrite, color: "var(--series-5)" },
    { key: "input", label: "输入", value: freshInput, color: "var(--series-1)" },
    { key: "reasoning", label: "推理", value: placedReasoning, color: "var(--series-4)" },
    { key: "output", label: "输出", value: output - placedReasoning, color: "var(--series-2)" },
  ].filter((segment) => segment.value > 0);
}

/** Share of the prompt answered from cache, or undefined when the request reported no input. */
export function cacheRate(usage: Data | undefined): number | undefined {
  const input = num(usage?.input_tokens);
  if (!input) return undefined;
  return Math.min(1, num(usage?.cached_tokens) / input);
}

/**
 * Output speed after the first token: output tokens over the generation time. Undefined when the
 * request has no measurable generation phase (no first token, or a non-streamed response whose
 * first byte was the whole body).
 */
export function tokensPerSecond(log: RequestLog): number | undefined {
  const output = num(log.usage?.output_tokens);
  const elapsed = num(log.elapsed_ms);
  const ttft = num(log.ttft_ms);
  // `ttft_ms` counts from routing (after the body was read); `elapsed_ms` from arrival.
  const generation = elapsed - num(log.request_body_ms) - ttft;
  if (!output || !ttft || generation < 50) return undefined;
  return output / (generation / 1000);
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error === "string") return error || undefined;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const field of ["code", "type", "reason"]) {
      if (typeof record[field] === "string" && record[field]) return record[field] as string;
    }
  }
  return undefined;
}

export type FailureCause = { title: string; hint: string; where: "gateway" | "client" | "upstream" | "unknown" };

const gatewayPolicy = new Set([
  "key_expired",
  "ip_not_allowed",
  "insufficient_quota",
  "rate_limit_exceeded",
  "model_forbidden",
  "bound_channel_forbidden",
]);
const clientInput = new Set([
  "invalid_json",
  "model_required",
  "unsupported_parameter",
  "conflicting_parameters",
  "invalid_parameter",
  "unsupported_content_encoding",
  "body_limit",
  "too_many_resources",
  "resource_scope_conflict",
]);

/**
 * What a failed request most likely ran into, in operator terms: the gateway's own error code
 * when it has one, else the HTTP status. The raw code and status stay beside it in the drawer, so
 * a misread cause never hides the evidence.
 */
export function failureCause(log: RequestLog): FailureCause | undefined {
  if (log.outcome === "success") return undefined;
  const code = errorCode(log.error) ?? "";
  const status = log.status;
  if (log.outcome === "cancelled")
    return { title: "客户端取消了请求", hint: "连接在响应完成前被调用方关闭，通常是用户中止或客户端超时。", where: "client" };
  if (gatewayPolicy.has(code))
    return { title: "被网关策略拦截", hint: "请求没有到达上游。检查该访问密钥的有效期、IP 白名单、预算、限速和模型范围。", where: "gateway" };
  if (code === "model_not_found")
    return { title: "没有匹配的模型路由", hint: "公开模型名没有映射到任何渠道。到「模型」页添加映射，或检查客户端使用的模型名。", where: "gateway" };
  if (clientInput.has(code) || code === "request_body_timeout")
    return { title: "请求本身有问题", hint: "网关在转发前就判定请求无效。这是调用方的问题，重试不会成功。", where: "client" };
  if (code === "no_channel")
    return { title: "没有可用渠道", hint: "候选渠道都处于冷却、熔断、隔离或并发已满。到「渠道」页查看健康状态，或增加备用渠道。", where: "gateway" };
  if (code === "upstream_rate_limited" || status === 429)
    return { title: "上游限流", hint: "上游返回了限流。可以降低并发、给渠道加更多上游密钥，或调低该渠道权重。", where: "upstream" };
  if (code === "upstream_credential_rejected" || status === 401 || status === 403)
    return { title: "渠道凭据被上游拒绝", hint: "上游密钥失效、额度用尽或没有该模型的权限。到「渠道」页测试并更换密钥。", where: "upstream" };
  if (code === "upstream_overloaded" || status === 503 || status === 529)
    return { title: "上游过载", hint: "上游暂时无法处理请求，通常会自行恢复。网关会按熔断设置自动避开该渠道。", where: "upstream" };
  if (code.startsWith("upstream_stream") || code === "upstream_frame_limit")
    return { title: "流式输出中途中断", hint: "上游已经开始输出后断开。已开始的 SSE 不会切换渠道，客户端需要重试。", where: "upstream" };
  if (code === "connect_failure" || code === "upstream_connect_failed" || code === "endpoint_unavailable")
    return { title: "无法连接上游", hint: "网络不通、DNS 失败或 Base URL 填错。到「渠道」页测试连通性。", where: "upstream" };
  if (status === 408 || status === 504 || code.includes("timeout"))
    return { title: "上游超时", hint: "上游在超时时间内没有响应。可以调大渠道超时，或检查上游负载。", where: "upstream" };
  if (code === "attempts_exhausted")
    return { title: "所有重试都失败了", hint: "每个候选渠道都试过且失败。查看「上游尝试」了解每一次的原因。", where: "upstream" };
  if (status >= 500)
    return { title: "上游返回服务器错误", hint: "错误来自上游服务。查看「上游尝试」和原始记录中的响应内容。", where: "upstream" };
  if (status >= 400)
    return { title: "上游拒绝了请求", hint: "上游认为请求无效，常见原因是参数不受支持或上下文过长。", where: "upstream" };
  if (log.outcome === "incomplete")
    return { title: "响应未完整结束", hint: "请求没有收到完整的结束信号，Token 用量可能缺失。", where: "unknown" };
  return { title: "请求失败", hint: "没有更具体的分类，查看原始记录。", where: "unknown" };
}

/** Durations read at a glance: milliseconds under a second, seconds under a minute, then m:ss. */
export function formatDuration(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
  const seconds = Math.round(value / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** "刚刚 / 3 分钟前 / 昨天 14:02" for list rows; the absolute time goes in the title. */
export function formatRelative(at: number, now = Date.now()): string {
  const diff = Math.max(0, Math.round(now / 1000 - at));
  if (diff < 10) return "刚刚";
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  const date = new Date(at * 1000);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (diff < 6 * 3600) return `${Math.floor(diff / 3600)} 小时前`;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const start = today.getTime() / 1000;
  if (at >= start) return `今天 ${time}`;
  if (at >= start - 86400) return `昨天 ${time}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

export function formatSpeed(value: number | undefined): string {
  if (value === undefined) return "–";
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} tok/s`;
}

// ---------------------------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------------------------

/** Stacked composition bar; each segment keeps a sliver so a small part never vanishes. */
export function SegmentBar({
  segments,
  className,
}: {
  segments: { key: string; value: number; color: string; label: string }[];
  className?: string;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return <div className={cn("h-1.5 rounded-full bg-[var(--surface-muted)]", className)} />;
  return (
    <div
      role="img"
      aria-label={segments.map((segment) => `${segment.label} ${formatNumber(segment.value)}`).join("，")}
      className={cn("flex h-1.5 gap-px overflow-hidden rounded-full bg-[var(--surface-muted)]", className)}
    >
      {segments.map((segment) => (
        <span
          key={segment.key}
          title={`${segment.label} ${formatNumber(segment.value)}`}
          style={{ width: `${Math.max(1.5, (segment.value / total) * 100)}%`, background: segment.color }}
        />
      ))}
    </div>
  );
}

function Legend({ items }: { items: { key: string; label: string; value: ReactNode; color?: string }[] }) {
  return (
    <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
      {items.map((item) => (
        <div key={item.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <dt className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
            {item.color && <i className="size-2 rounded-[3px]" style={{ background: item.color }} />}
            {item.label}
          </dt>
          <dd className="font-mono tabular-nums text-[var(--text)]">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function OverviewCard({ title, reading, children }: { title: string; reading?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="text-xs font-medium text-[var(--text-muted)]">{title}</h3>
        {reading !== undefined && <strong className="font-mono text-lg font-semibold tabular-nums text-[var(--text)]">{reading}</strong>}
      </div>
      {children}
    </section>
  );
}

function CopyText({ text, label = "复制" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      {copied ? "已复制" : label}
    </button>
  );
}

function FailureSummary({ log, onShowAttempts }: { log: RequestLog; onShowAttempts: () => void }) {
  const cause = failureCause(log);
  if (!cause) return null;
  const code = errorCode(log.error);
  const body = log.error == null ? undefined : typeof log.error === "string" ? log.error : JSON.stringify(log.error, null, 2);
  const tone = log.outcome === "cancelled" ? "warning" : "danger";
  const where = { gateway: "网关", client: "调用方", upstream: "上游", unknown: "未知" }[cause.where];
  return (
    <section
      className="rounded-xl border p-4"
      style={{ borderColor: `var(--${tone}-border)`, background: `var(--${tone}-soft)` }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <strong className="text-sm" style={{ color: `var(--${tone})` }}>
          {cause.title}
        </strong>
        <span className="font-mono text-[11px] text-[var(--text-muted)]">
          出在{where} · HTTP {log.status}
          {code ? ` · ${code}` : ""}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">{cause.hint}</p>
      {code && !errorLabel(code).startsWith(cause.title) && (
        <p className="mt-1 text-xs text-[var(--text-secondary)]">网关记录：{errorLabel(code)}</p>
      )}
      {body && typeof log.error !== "string" && (
        <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-[var(--surface)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
          {body}
        </pre>
      )}
      <div className="mt-2 flex items-center gap-2">
        {body && <CopyText text={body} label="复制错误" />}
        {(log.attempts?.length ?? 0) > 0 && (
          <button
            type="button"
            onClick={onShowAttempts}
            className="text-[11px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
          >
            查看 {log.attempts?.length} 次上游尝试 →
          </button>
        )}
      </div>
    </section>
  );
}

function RouteNode({ icon, label, value, sub }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg bg-[var(--surface-muted)] px-3 py-2">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--surface)] text-[var(--text-secondary)]">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-[10px] text-[var(--text-muted)]">{label}</span>
        <span className="block truncate text-xs font-medium text-[var(--text)]">{value}</span>
        {sub && <span className="block truncate text-[10px] text-[var(--text-muted)]">{sub}</span>}
      </span>
    </li>
  );
}

const arrow = (
  <li aria-hidden className="hidden shrink-0 items-center text-[var(--text-muted)] sm:flex">
    <ArrowRight className="size-3.5" />
  </li>
);

/**
 * The request's first screen: what went wrong (if anything), which way it went, how the time
 * split and where the tokens went, each answered by a picture with the reading beside it. Every
 * value here can also be read in the drawer's other tabs.
 */
export function RequestOverview({
  log,
  channelNames,
  keyNames,
  upstreamKeys,
  onShowAttempts,
}: {
  log: RequestLog;
  channelNames: Map<string, string>;
  keyNames: Map<string, string>;
  upstreamKeys: Map<string, string>;
  onShowAttempts: () => void;
}) {
  const segments = tokenSegments(log.usage);
  const total = num(log.usage?.total_tokens) || segments.reduce((sum, segment) => sum + segment.value, 0);
  const rate = cacheRate(log.usage);
  const speed = tokensPerSecond(log);
  const elapsed = num(log.elapsed_ms);
  const ttft = num(log.ttft_ms);
  const body = num(log.request_body_ms);
  const headers = num(log.upstream_headers_ms);
  // Upstream timings count from routing, i.e. after the request body was read.
  const split = ttft > 0 && body + ttft <= elapsed;
  const origin = log.origin === "anthropic" ? "Anthropic Messages" : log.origin === "playground" ? "Playground" : "OpenAI 兼容";
  const remapped = log.upstream_model && log.model && log.upstream_model !== log.model;
  const timing = [
    { key: "body", label: "接收请求体", value: body, color: "var(--series-other)" },
    { key: "headers", label: "等待响应头", value: split ? Math.min(headers, ttft) : 0, color: "var(--series-5)" },
    { key: "first", label: "等待首 Token", value: split ? Math.max(0, ttft - headers) : 0, color: "var(--series-4)" },
    { key: "generate", label: split ? "生成" : "上游处理", value: split ? elapsed - body - ttft : Math.max(0, elapsed - body), color: "var(--series-1)" },
  ].filter((segment) => segment.value > 0);

  return (
    <div className="space-y-3">
      <FailureSummary log={log} onShowAttempts={onShowAttempts} />

      <OverviewCard title="请求链路">
        <ol className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
          <RouteNode
            icon={<KeyRound className="size-3.5" />}
            label="访问密钥"
            value={log.key_id ? keyNames.get(log.key_id) ?? log.key_id : "–"}
            sub={origin}
          />
          {arrow}
          <RouteNode
            icon={<Server className="size-3.5" />}
            label="命中渠道"
            value={log.channel_id ? channelNames.get(log.channel_id) ?? log.channel_id : "未选中渠道"}
            sub={[log.provider ? providerLabels[log.provider] ?? log.provider : undefined, log.failover ? `切换 ${log.retries ?? 0} 次` : undefined]
              .filter(Boolean)
              .join(" · ")}
          />
          {arrow}
          <RouteNode
            icon={<Network className="size-3.5" />}
            label="上游密钥"
            value={log.upstream_key_id ? upstreamKeys.get(log.upstream_key_id) ?? log.upstream_key_id : "–"}
            sub={log.upstream_request_id}
          />
        </ol>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--text-muted)]">模型</span>
          <ModelName model={log.model ?? "–"} className="font-medium" />
          {remapped && (
            <>
              <ArrowRight className="size-3 text-[var(--text-muted)]" />
              <ModelName model={log.upstream_model!} className="font-mono text-[var(--text-secondary)]" />
            </>
          )}
          <span className="ml-auto text-[var(--text-muted)]">{apiLabels[log.api] ?? log.api}</span>
        </div>
      </OverviewCard>

      <div className="grid gap-3 lg:grid-cols-2">
        <OverviewCard title="耗时" reading={elapsed ? formatDuration(elapsed) : "–"}>
          {timing.length > 0 ? (
            <>
              <SegmentBar segments={timing} className="h-2.5" />
              <Legend
                items={[
                  ...timing.map((segment) => ({ ...segment, value: formatDuration(segment.value) })),
                  ...(speed !== undefined ? [{ key: "speed", label: "输出速度", value: formatSpeed(speed) }] : []),
                ]}
              />
            </>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">没有分阶段的计时（非流式响应或请求未到达上游）。</p>
          )}
        </OverviewCard>

        <OverviewCard title="Token 构成" reading={total ? formatCompact(total) : "–"}>
          {segments.length > 0 ? (
            <>
              <SegmentBar segments={segments} className="h-2.5" />
              <Legend
                items={[
                  ...segments.map((segment) => ({ ...segment, value: formatNumber(segment.value) })),
                  ...(rate !== undefined && rate > 0 ? [{ key: "rate", label: "缓存命中率", value: percentFormat.format(rate) }] : []),
                ]}
              />
              {log.usage?.meter_mismatch === true && (
                <p className="mt-2 text-[11px] text-[var(--warning)]">上游上报的用量字段互相矛盾，构成按原值绘制。</p>
              )}
            </>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">此请求没有记录 Token 用量。</p>
          )}
        </OverviewCard>
      </div>

      <div className="flex flex-wrap gap-1.5 text-[11px]">
        {log.affinity && <Chip icon={<Zap className="size-3" />}>命中会话亲和</Chip>}
        {(log.prefix_depth ?? 0) > 0 && <Chip>前缀深度 {log.prefix_depth}</Chip>}
        {log.session_digest && (
          <Chip>
            会话 <span className="font-mono">{log.session_digest.slice(0, 12)}</span>
          </Chip>
        )}
      </div>
    </div>
  );
}

function Chip({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-0.5 text-[var(--text-secondary)]">
      {icon}
      {children}
    </span>
  );
}
